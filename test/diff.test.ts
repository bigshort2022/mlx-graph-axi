import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore } from "../src/panel/sessions.js";
import { readTopology } from "../src/worker/run.js";
import { isTopology } from "../src/worker/topology.js";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const dirs: string[] = [];
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const dot = (...lines: string[]) => ["digraph {", ...lines, "}", ""].join("\n");
const source = (name: string) => `{ rank=source; "${name}"; }`;
const sink = (name: string) => `{ rank=sink; "${name}"; }`;
const op = (id: number, label: string) => `{ ${id} [label ="${label}", shape=rectangle]; }`;
const array = { shape: [4, 16], dtype: "float32" };
const simple = dot(source("x"), sink("pool"), op(3, "Abs"), '"x" -> 3', '3 -> "pool"');

function bundle(graph: string | Buffer = simple, fields: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "revision bundle "));
  dirs.push(dir);
  const meta = {
    schema_version: 1, workload: "pool-v1", revision: "base", mlx_version: "0.32.5", device: "cpu",
    capture_point: "post-forward-pre-eval", inputs_sha256: digest("fixed"), dot_sha256: digest(graph),
    anchors: ["pool", "x"], selected_outputs: { pool: array }, ...fields,
  };
  writeFileSync(join(dir, "graph.dot"), graph);
  writeFileSync(join(dir, "capture.json"), JSON.stringify(meta));
  return { dir, meta };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(before: string, after: string, ...flags: string[]) {
  const result = spawnSync(process.execPath, [bin, "diff", before, after, "--python", "python3", ...flags], {
    encoding: "utf8", timeout: 5_000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, MLX_GRAPH_AXI_PYTHON: "/missing-python" },
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  return result;
}

function diff(before: string, after: string, ...flags: string[]) {
  const result = run(before, after, "--json", ...flags);
  expect(result.status, result.stdout).toBe(0);
  return JSON.parse(result.stdout);
}

function refused(before: string, after: string) {
  const result = run(before, after, "--json", "--full");
  expect(result.status, result.stdout).toBe(1);
  const failure = JSON.parse(result.stdout);
  expect(failure).toMatchObject({ error: expect.any(String), suggestion: expect.any(String) });
  expect(failure).not.toHaveProperty("status");
  expect(result.stdout).not.toMatch(/Traceback|digraph|PRIVATE_VALUE/);
  return failure.error as string;
}

function files(dir: string) {
  const paths = [dir, ...readdirSync(dir).map((name) => join(dir, name))];
  return paths.map((path) => [path, statSync(path, { bigint: true }).ctimeNs]);
}

describe("offline capture topology", () => {
  it("rejects a valid replacement capture under the pinned session path", async () => {
    const original = bundle();
    const replacement = bundle(simple, { workload: "replacement" });
    const store = await SessionStore.open(original.dir, true);
    try {
      const moved = original.dir + "-moved";
      renameSync(original.dir, moved);
      dirs.push(moved);
      renameSync(replacement.dir, original.dir);
      const identity = await store.rootIdentity();
      await expect(readTopology("python3", moved, identity)).resolves.toMatchObject({ workload: "pool-v1" });
      await expect(readTopology("python3", original.dir, identity)).rejects.toThrow(/directory identity/);
      await expect(readTopology("python3", original.dir)).resolves.toMatchObject({ workload: "replacement" });
    } finally {
      store.close();
    }
  });
  it.each(["0.32.4", "0.32.5"])("projects only reachable slot-preserving data for %s", async (mlx_version) => {
    const capture = bundle(dot(
      source("x"), sink("pool"), sink("other"), op(901, "Add"), op(42, "Arange"),
      '"x" -> 901', '"x" -> 901', '901 -> "pool"', '42 -> "other"',
    ), { mlx_version, anchors: ["x", "pool", "other"] });
    const view = await readTopology("python3", capture.dir);
    expect(view).toMatchObject({
      version: 1, mlx: mlx_version, digest: capture.meta.dot_sha256, device: "cpu",
      workload: "pool-v1", point: "post-forward-pre-eval",
    });
    expect(view.nodes.map(node => node.label).sort()).toEqual(["Add", "pool", "x"]);
    const add = view.nodes.findIndex(node => node.label === "Add");
    const input = view.nodes.findIndex(node => node.label === "x");
    expect(view.roots.map(id => view.nodes[id])).toEqual([{ label: "pool", deps: [["producer:0", add]] }]);
    expect(view.nodes[add]!.deps).toEqual([["input:0", input], ["input:1", input]]);

    writeFileSync(join(capture.dir, "graph.dot"), simple + "\n");
    await expect(readTopology("python3", capture.dir)).rejects.toThrow(/dot_sha256/);
  });

  it("keeps native output slots and one shared producer across sorted selections", async () => {
    const capture = bundle(dot(
      source("hidden"), sink("z"), sink("unused"), sink("a"), op(91, "Split"),
      '"hidden" -> 91', '91 -> "z"', '91 -> "unused"', '91 -> "a"',
    ), { anchors: ["z", "a"], selected_outputs: { z: array, a: array } });
    const { roots, nodes } = await readTopology("python3", capture.dir);
    const split = nodes.findIndex(node => node.label === "Split");
    expect(roots.map(id => nodes[id])).toEqual([
      { label: "a", deps: [["producer:2", split]] },
      { label: "z", deps: [["producer:0", split]] },
    ]);
    expect(nodes.map(node => node.label).sort()).toEqual(["Split", "a", "array", "z"]);
  });

  it("rejects malformed transport data rather than exposing impossible dependency paths", () => {
    const output = { label: "pool", deps: [["producer:0", 1]] };
    const op = { label: "Scatter Sum", deps: [["input:0", 2]] };
    const leaf = { label: "x", deps: [] };
    const view = {
      version: 1, mlx: "0.32.5", digest: digest(simple), device: "cpu", workload: "pool-v1",
      point: "post-forward-pre-eval", roots: [0], nodes: [output, op, leaf],
    };
    expect(isTopology(view)).toBe(true);
    for (const change of [
      { directory: "/private" }, { device: "/private" }, { mlx: "0.32.4" }, { digest: "a".repeat(63) },
      { roots: [-1] }, { roots: [0, 0] }, { roots: [] }, { nodes: [output, op] },
      { nodes: [output, op, { ...leaf, label: "<script>" }] },
      { nodes: [output, op, { ...leaf, path: "/private" }] },
      { nodes: [output, op, leaf, { label: "orphan", deps: [] }] },
      { nodes: [output, { ...op, deps: [["input:0", 2], ["input:0", 2]] }, leaf] },
      { nodes: [output, { ...op, deps: [["input:0", 0]] }] },
    ]) expect(isTopology({ ...view, ...change })).toBe(false);
  });

  it("bounds repeated inputs across the whole projection without truncating valid slots", async () => {
    const capture = bundle(dot(source("x"), sink("pool"), op(8, "Concatenate"),
      '"x" -> 8\n'.repeat(49_999).trimEnd(), '8 -> "pool"'));
    const view = await readTopology("python3", capture.dir);
    const input = view.nodes.findIndex(node => node.label === "x");
    const deps = view.nodes.find(node => node.label === "Concatenate")!.deps;
    expect(deps.at(-1)).toEqual(["input:49998", input]);
    deps.push(["input:49999", input]);
    expect(isTopology(view)).toBe(false);
  });
});

describe("offline revision comparison", () => {
  it.each(["0.32.4", "0.32.5"])("ignores generated IDs and unrelated roots without changing %s bundles", (mlx_version) => {
    function capture(id: number, leaf: string, other: string) {
      const label = mlx_version === "0.32.5" ? "Scatter Sum" : "Gather";
      return dot(source("x"), source(leaf), sink("pool"), sink("extra"), op(id, label), op(9, other),
        `"x" -> ${id}`, `"${leaf}" -> ${id}`, `"${leaf}" -> ${id}`, `${id} -> "pool"`, '9 -> "extra"');
    }
    const before = bundle(capture(33796276888, "A", "Arange"), { mlx_version, anchors: ["pool", "extra", "x"] });
    const after = bundle(capture(42, "ZZ", "RandomBits"), { mlx_version, anchors: ["x", "pool", "extra"], revision: "next" });
    const original = [files(before.dir), files(after.dir)];
    expect(diff(before.dir, after.dir)).toEqual({
      status: "unchanged", before: "base", after: "next", selected_outputs: ["pool"], help: expect.any(Array),
      dot_sha256: { before: before.meta.dot_sha256, after: after.meta.dot_sha256 },
      matching: "stable anchors and positional paths; not inferred node identity",
      anonymous_leaf_counts: { before: 1, after: 1 }, truncated: false,
      counts: { nodes_added: 0, nodes_removed: 0, nodes_changed: 0, edges_added: 0, edges_removed: 0, edges_rewired: 0 },
      changes: { nodes_added: [], nodes_removed: [], nodes_changed: [], edges_added: [], edges_removed: [], edges_rewired: [] },
    });
    expect([files(before.dir), files(after.dir)]).toEqual(original);
  });

  it("preserves v1 decimal identifiers and whitespace across reordered declarations", () => {
    const legacy = { mlx_version: "0.32.4" };
    const reordered = dot('"x" -> ٣', '٣ -> "pool"', source("x"), sink("pool"),
      op(3, "Abs").replace("3 ", "٣\u2003")).replaceAll("\n", "\u2028");
    expect(diff(bundle(simple, legacy).dir, bundle(reordered, legacy).dir).status).toBe("unchanged");
  });

  it("reports every change category at the nearest reachable anchor and renders it in TOON", () => {
    const capture = (name: string, label: string) => bundle(dot(
      source("x"), '{ "u"; }', '{ "v"; }', sink("pool"), op(11, "Cos"), op(12, "Sin"), op(13, label),
      '"x" -> 11', '11 -> "u"', '"x" -> 12', '12 -> "v"', `"${name}" -> 13`, '"x" -> 13', '13 -> "pool"',
    ), { anchors: ["pool", "x", "u", "v"] }).dir;
    const before = capture("u", "Multiply"), after = capture("v", "Add");
    expect(diff(before, after)).toMatchObject({
      status: "changed", truncated: false,
      counts: { nodes_added: 2, nodes_removed: 2, nodes_changed: 1, edges_added: 2, edges_removed: 2, edges_rewired: 1 },
      changes: {
        nodes_added: [{ path: "v", node: "array" }, { path: "v/producer:0", node: "Sin" }],
        nodes_removed: [{ path: "u", node: "array" }, { path: "u/producer:0", node: "Cos" }],
        nodes_changed: [{ path: "pool/producer:0", before: "Multiply", after: "Add" }],
        edges_added: [
          { consumer: "v", slot: "producer:0", target: "v/producer:0" },
          { consumer: "v/producer:0", slot: "input:0", target: "x" },
        ],
        edges_removed: [
          { consumer: "u", slot: "producer:0", target: "u/producer:0" },
          { consumer: "u/producer:0", slot: "input:0", target: "x" },
        ],
        edges_rewired: [{ consumer: "pool/producer:0", slot: "input:0", before: "u", after: "v" }],
      },
    });
    const toon = run(before, after);
    expect(toon.status).toBe(0);
    expect(toon.stdout).toContain("status: changed");
    expect(toon.stdout).toContain("counts[1]{nodes_added,nodes_removed,nodes_changed,edges_added,edges_removed,edges_rewired}");
    expect(toon.stdout).toContain("edges_rewired");
    expect(toon.stdout).toContain("pool/producer:0");
    expect(toon.stdout).toContain("input:0");
  });

  it("distinguishes a split anonymous dependency from three uses of one leaf", () => {
    const shared = (last: string) => bundle(dot(source("x"), source("A"), source("B"), sink("pool"),
      op(6, "Concatenate"), '"A" -> 6', '"A" -> 6', `"${last}" -> 6`, '6 -> "pool"')).dir;
    expect(diff(shared("A"), shared("B"))).toMatchObject({
      anonymous_leaf_counts: { before: 1, after: 2 },
      changes: {
        nodes_added: [{ path: "pool/producer:0/input:2", node: "array" }],
        edges_rewired: [{ consumer: "pool/producer:0", slot: "input:2", before: "pool/producer:0/input:0", after: "pool/producer:0/input:2" }],
      },
    });
  });

  it("preserves native producer slots and breaks equal-distance ties by anchor, not export order", () => {
    const split = (label: string, first: string, second: string) => bundle(dot(
      source("x"), sink("z"), sink("a"), op(31, label), '"x" -> 31', `31 -> "${first}"`, `31 -> "${second}"`,
    ), { anchors: ["z", "a", "x"], selected_outputs: { z: array, a: array } }).dir;
    const before = split("Split", "z", "a");
    expect(diff(before, split("Pair", "z", "a"))).toMatchObject({
      selected_outputs: ["a", "z"],
      changes: { nodes_changed: [{ path: "a/producer:1", before: "Split", after: "Pair" }] },
    });
    expect(diff(before, split("Split", "a", "z")).changes.edges_removed).toEqual([
      { consumer: "a", slot: "producer:1", target: "a/producer:1" },
      { consumer: "a/producer:1", slot: "input:0", target: "x" },
      { consumer: "z", slot: "producer:0", target: "a/producer:1" },
    ]);
  });
});

function chain(depth: number, fanIn = 0) {
  const lines = [sink("pool"), source("x")];
  let output = "pool";
  for (let i = 1; i <= depth; i++) {
    const input = `A${i}`;
    lines.push(i === depth && !fanIn ? source(input) : `{ "${input}"; }`, op(i, "Abs"), `"${input}" -> ${i}`, `${i} -> "${output}"`);
    output = input;
  }
  if (fanIn) {
    lines.push(op(99, "Concatenate"));
    for (let i = 0; i < fanIn; i++) lines.push(source(`B${i}`), `"B${i}" -> 99`);
    lines.push(`99 -> "${output}"`);
  }
  return dot(...lines);
}

describe("comparison bounds", () => {
  it.each(["-1", "1.5", "101", ""])("refuses invalid limit %s before trying to read missing artifacts", limit => {
    const response = run("missing-a", "missing-b", "--limit", limit, "--json");
    expect(response.status).toBe(2);
    expect(JSON.parse(response.stdout).error).toContain("--limit");
  });

  it("keeps complete counts and independent lexical prefixes, including more than 64 KiB of detail", () => {
    const before = bundle(chain(40)).dir, after = bundle(chain(40, 117)).dir;
    const opPath = `pool${"/producer:0/input:0".repeat(40)}/producer:0`;
    const paths = [opPath, ...Array.from({ length: 117 }, (_, i) => `${opPath}/input:${i}`)].sort();
    for (const limit of [0, 20, 100]) {
      const args = limit === 20 ? [] : ["--limit", String(limit), "--full"];
      const result = diff(before, after, ...args);
      expect(result).toMatchObject({ status: "changed", truncated: true, counts: { nodes_added: 118, edges_added: 118 } });
      expect(result.changes.nodes_added.map(({ path }: { path: string }) => path)).toEqual(paths.slice(0, limit));
      expect(result.changes.edges_added).toHaveLength(limit);
      if (limit === 100) expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(64 * 1024);
    }
  });

  it("bounds even valid metadata padded with JSON whitespace", () => {
    const after = bundle();
    writeFileSync(join(after.dir, "capture.json"), JSON.stringify(after.meta).padEnd(32 * 1024 + 1));
    expect(refused(bundle().dir, after.dir)).toContain("capture.json");
  });

  it.each([
    { kind: "path", graph: () => chain(60) },
    { kind: "node", graph: () => dot(source("x"), sink("pool"), ...Array.from({ length: 9_999 }, (_, i) => source(`N${i}`))) },
    { kind: "edge", graph: () => dot(source("x"), sink("pool"), op(2, "Add"), '"x" -> 2\n'.repeat(50_000).trimEnd(), '2 -> "pool"') },
    { kind: "graph.dot", graph: () => simple.padEnd(2 * 1024 * 1024 + 1) },
  ])("rejects the $kind limit even with --full", ({ kind, graph }) => {
    expect(refused(bundle().dir, bundle(graph()).dir)).toContain(kind);
  });
});

describe("refusing incomplete or incompatible bundles", () => {
  it("names all mismatches rather than comparing unlike captures", () => {
    const after = bundle(simple, {
      mlx_version: "0.32.4", device: "gpu", workload: "other", capture_point: "post-eval", inputs_sha256: digest("new"),
      anchors: ["pool"], selected_outputs: { pool: { shape: [3], dtype: "float16" } },
    });
    const message = refused(bundle().dir, after.dir);
    for (const field of ["mlx_version", "workload", "device", "capture_point", "inputs_sha256", "anchors", "selected_outputs"]) {
      expect(message).toContain(field);
    }
  });

  it.each([
    { shape: [4, 16], dtype: "float16" },
    { shape: [8, 8], dtype: "float32" },
  ])("requires identical output metadata: %o", (pool) => {
    expect(refused(bundle().dir, bundle(simple, { selected_outputs: { pool } }).dir)).toContain("selected_outputs");
  });

  it("keeps the 0.32.5 Scatter Sum label out of the 0.32.4 grammar", () => {
    const fields = { mlx_version: "0.32.4" };
    refused(bundle(simple, fields).dir, bundle(simple.replace("Abs", "Scatter Sum"), fields).dir);
  });

  it.each([
    ["unknown MLX", { mlx_version: "0.32.6" }], ["schema", { schema_version: true }],
    ["uppercase digest", { inputs_sha256: "A".repeat(64) }], ["extra field", { results: "PRIVATE_VALUE" }],
    ["duplicate anchors", { anchors: ["pool", "pool"] }], ["absent anchor", { anchors: ["pool", "bad"] }],
    ["unanchored output", { anchors: ["x"] }], ["empty outputs", { selected_outputs: {} }],
    ["boolean dimension", { selected_outputs: { pool: { shape: [true], dtype: "float32" } } }],
    ["negative dimension", { selected_outputs: { pool: { shape: [-1], dtype: "float32" } } }],
    ["oversized dimension", { selected_outputs: { pool: { shape: [2 ** 63], dtype: "float32" } } }],
    ["invalid dtype", { selected_outputs: { pool: { shape: [], dtype: "foo bar" } } }],
    ["invalid revision", { revision: "../PRIVATE_VALUE" }],
  ] as const)("rejects %s even when both sidecars agree", (_, fields) => {
    refused(bundle(simple, fields).dir, bundle(simple, fields).dir);
  });

  it("binds sidecars to exact bytes and rejects duplicate nested JSON keys", () => {
    const before = bundle(), after = bundle();
    writeFileSync(join(before.dir, "graph.dot"), simple + "\n");
    expect(refused(before.dir, after.dir)).toMatch(/digest|dot_sha256/i);
    const raw = JSON.stringify(after.meta).replace('"shape":', '"shape":[],"shape":');
    writeFileSync(join(after.dir, "capture.json"), raw);
    expect(refused(bundle().dir, after.dir)).toMatch(/duplicate/i);
  });

  it.each([
    ["invalid UTF-8", Buffer.concat([Buffer.from(simple), Buffer.from([0xff])])],
    ["generic DOT", 'digraph { "x" -> "pool"; }'],
    ["extra text", simple + "PRIVATE_VALUE"],
    ["duplicate array", simple.replace(source("x"), `${source("x")}\n${source("x")}`)],
    ["duplicate op", simple.replace(op(3, "Abs"), `${op(3, "Abs")}\n${op(3, "Sin")}`)],
    ["non-native label", simple.replace("Abs", "PRIVATE_VALUE here")],
    ["overlong label", simple.replace("Abs", "N".repeat(97))],
    ["missing node", simple.replace('"x" -> 3', '"unknown" -> 3')],
    ["array-to-array edge", dot(source("x"), sink("pool"), '"x" -> "pool"')],
    ["two producers", simple.replace('3 -> "pool"', '3 -> "pool"\n3 -> "pool"')],
    ["source with producer", simple.replace(sink("pool"), source("pool"))],
    ["missing producer", simple.replace(source("x"), '{ "x"; }')],
    ["unrelated sink without producer", simple.replace(source("x"), `${source("x")}\n${sink("extra")}`)],
    ["interior blank statement", simple.replace(source("x"), `${source("x")}\n`)],
    ["orphan operation", simple.replace(op(3, "Abs"), `${op(3, "Abs")}\n${op(7, "Arange")}`)],
    ["disconnected cycle", simple.replace(/\}\n$/, '{ "L"; }\n{ 7 [label ="Log", shape=rectangle]; }\n"L" -> 7\n7 -> "L"\n}\n')],
  ] as const)("rejects %s with a valid digest", (_, graph) => {
    refused(bundle().dir, bundle(graph).dir);
  });

  it.each(["capture.json", "graph.dot"])("will not follow a %s symlink", (name) => {
    const before = bundle(), after = bundle();
    const artifact = join(after.dir, name);
    renameSync(artifact, artifact + ".original");
    symlinkSync(artifact + ".original", artifact);
    refused(before.dir, after.dir);
  });

  it("refuses a linked bundle directory and a non-regular artifact", () => {
    const before = bundle(), after = bundle();
    const link = join(before.dir, "link");
    symlinkSync(after.dir, link);
    refused(before.dir, link + "/");
    const path = join(after.dir, "graph.dot");
    rmSync(path);
    mkdirSync(path);
    refused(before.dir, after.dir);
  });
});
