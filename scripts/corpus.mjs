// Builds the pilot corpus defined by corpus/manifest.json (specs/corpus.md).
//   node scripts/corpus.mjs build   rebuild and compare with the manifest; exit 1 on any mismatch
//   node scripts/corpus.mjs freeze  record current source and graph results in the manifest
// Run `npm run build` first: graphs are validated with the CLI's own loadGraph from dist/.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  compareGraph, createEllipticCollector, INSPECT_FIELDS, serializeGraph, symmetrize, tuUnion,
} from "./corpus/lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(root, "corpus", "manifest.json");
const cache = join(root, ".corpus");

const mode = process.argv[2];
if (mode !== "build" && mode !== "freeze") {
  console.log("usage: node scripts/corpus.mjs build|freeze");
  process.exit(2);
}

let loadGraph;
try {
  ({ loadGraph } = await import(new URL("../dist/graph/input.js", import.meta.url).href));
} catch {
  console.log("error: dist/ not found — run 'npm run build' first");
  process.exit(1);
}

const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const failures = [];

async function sha256File(path) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

/** Cached source path; downloads when missing or when the cached file's hash is wrong. */
async function fetchSource(id, source) {
  const path = join(cache, "raw", `${id}.zip`);
  if (existsSync(path)) {
    const cached = await sha256File(path);
    if (cached.sha256 === source.sha256) return { path, ...cached, downloaded: false };
  }
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.partial`;
  const response = await fetch(source.url);
  if (!response.ok || !response.body) throw new Error(`source ${id}: HTTP ${response.status} from ${source.url}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  const got = await sha256File(partial);
  if (mode === "build" && got.sha256 !== source.sha256) {
    await rm(partial);
    throw new Error(`source ${id}: sha256 expected ${source.sha256}, got ${got.sha256} from ${source.url}`);
  }
  await rename(partial, path);
  return { path, ...got, downloaded: true };
}

/** Streams one archive member line by line without unpacking it to disk. */
async function* memberLines(zip, member) {
  const child = spawn("unzip", ["-p", zip, member], { stdio: ["ignore", "pipe", "pipe"] });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exited = new Promise((resolve) => child.on("close", resolve));
  yield* createInterface({ input: child.stdout, crlfDelay: Infinity });
  const code = await exited;
  if (code !== 0) throw new Error(`unzip -p ${zip} ${member} exited ${code}: ${Buffer.concat(stderr).toString().trim()}`);
}

async function memberText(zip, member) {
  const out = [];
  for await (const line of memberLines(zip, member)) out.push(line);
  return out.join("\n");
}

const sourcePaths = {};
let downloads = 0;
for (const [id, source] of Object.entries(manifest.sources)) {
  try {
    const got = await fetchSource(id, source);
    sourcePaths[id] = got.path;
    if (got.downloaded) downloads++;
    if (mode === "freeze") Object.assign(source, { sha256: got.sha256, bytes: got.bytes });
    else if (got.bytes !== source.bytes) failures.push(`source ${id}: bytes expected ${source.bytes}, got ${got.bytes}`);
  } catch (error) {
    failures.push(error.message);
  }
}
if (failures.length > 0) finish();

let elliptic;
async function ellipticSteps() {
  if (!elliptic) {
    const collector = createEllipticCollector();
    for await (const line of memberLines(sourcePaths["elliptic-features"], "elliptic_txs_features.csv")) {
      if (line.length > 0) collector.addFeatureLine(line);
    }
    for await (const line of memberLines(sourcePaths["elliptic-edgelist"], "elliptic_txs_edgelist.csv")) {
      if (line.length > 0) collector.addEdgeLine(line);
    }
    elliptic = new Map(collector.steps());
  }
  return elliptic;
}

async function buildGraph(entry) {
  if (entry.recipe === "tu-union") {
    const { dataset, graphs } = entry.params;
    const zip = sourcePaths[entry.sources[0]];
    const texts = {};
    for (const part of ["A", "graph_indicator", "node_labels"]) {
      texts[part] = await memberText(zip, `${dataset}/${dataset}_${part}.txt`);
    }
    return tuUnion(texts, graphs);
  }
  if (entry.recipe === "elliptic-step") {
    const graph = (await ellipticSteps()).get(entry.params.step);
    if (!graph) throw new Error(`Elliptic has no time step ${entry.params.step}`);
    if (entry.params.edges === "directed") return graph;
    const [sources, destinations] = symmetrize(graph.sources, graph.destinations);
    return { ...graph, sources, destinations };
  }
  throw new Error(`unknown recipe ${entry.recipe}`);
}

const graphDir = join(cache, "graphs");
await mkdir(graphDir, { recursive: true });
for (const entry of manifest.graphs) {
  try {
    const text = serializeGraph(await buildGraph(entry));
    const path = join(graphDir, `${entry.id}.json`);
    await writeFile(path, text);
    const actual = { sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text) };
    try {
      const result = await loadGraph(path);
      actual.inspect = Object.fromEntries(INSPECT_FIELDS.map((key) => [key, result[key] ?? null]));
      actual.inspect.benchmarkEligible = result.benchmarkReasons.length === 0;
    } catch (error) {
      actual.error = error.message;
    }
    if (mode === "freeze") {
      delete entry.inspect;
      delete entry.error;
      Object.assign(entry, actual);
    } else {
      for (const mismatch of compareGraph(entry, actual)) failures.push(`graph ${entry.id}: ${mismatch}`);
    }
  } catch (error) {
    failures.push(`graph ${entry.id}: ${error.message}`);
  }
}

if (mode === "freeze" && failures.length === 0) {
  // One line per source and per graph keeps manifest diffs reviewable per graph.
  const sources = Object.entries(manifest.sources).map(([id, source]) => `    ${JSON.stringify(id)}: ${JSON.stringify(source)}`);
  const graphs = manifest.graphs.map((entry) => `    ${JSON.stringify(entry)}`);
  await writeFile(manifestPath, `{\n  "version": ${manifest.version},\n  "sources": {\n${sources.join(",\n")}\n  },\n` +
    `  "graphs": [\n${graphs.join(",\n")}\n  ]\n}\n`);
}
finish();

function finish() {
  for (const failure of failures) console.log(`error: ${failure}`);
  if (failures.length > 0) {
    console.log(`corpus: ${failures.length} mismatch(es); see specs/corpus.md`);
    process.exit(1);
  }
  const verb = mode === "freeze" ? "froze" : "verified";
  console.log(`corpus: ${verb} ${Object.keys(manifest.sources).length} sources (${downloads} downloaded) and ` +
    `${manifest.graphs.length} graphs in .corpus/graphs`);
  process.exit(0);
}
