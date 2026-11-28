import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { AxiError } from "../output/errors.js";

export type Graph = {
  schema_version: 1;
  num_nodes: number;
  edge_index: [number[], number[]];
  node_features: number[][];
};

const fixture = new URL("../../fixtures/four-node.json", import.meta.url);
const maxBytes = 8 * 1024 * 1024;
const maxFeatures = 1024;
const graphFields = ["schema_version", "num_nodes", "edge_index", "node_features"];

function invalidGraph(message: string): never {
  throw new AxiError(message, "Use the bundled fixtures/four-node.json as an example of the schema_version 1 format.");
}

function requireRegularFile(isFile: boolean): void {
  if (!isFile) throw new AxiError("Graph input must be a regular file.", "Save the graph to a local JSON file first, or use --fixture.");
}

function oversized(): never {
  throw new AxiError("Graph input exceeds 8 MiB.", "Use a graph JSON file no larger than 8 MiB.");
}

async function readGraphBytes(path: string | URL): Promise<Buffer> {
  try {
    requireRegularFile((await stat(path)).isFile());
    // A path can become a FIFO after stat; opening it must not block.
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      requireRegularFile(info.isFile());
      if (info.size > maxBytes) oversized();

      // The extra byte distinguishes EOF at the limit from an oversized file.
      let buffer = Buffer.allocUnsafe(info.size + 1);
      let length = 0;
      while (true) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) return buffer.subarray(0, length);
        length += bytesRead;
        if (length > maxBytes) oversized();
        if (length === buffer.length) {
          const expanded = Buffer.allocUnsafe(Math.min(maxBytes + 1, Math.max(4096, 2 * length)));
          buffer.copy(expanded);
          buffer = expanded;
        }
      }
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof AxiError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new AxiError(`Could not read graph input${code ? ` (${code})` : ""}.`, "Check that the graph path exists and is readable, or use --fixture.");
  }
}

function parseGraph(bytes: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AxiError("Graph input is not valid UTF-8.", "Save the graph as UTF-8 JSON.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AxiError("Graph input is not valid JSON.", "Check the graph file for JSON syntax errors and save it without a byte order mark.");
  }
}

export async function loadGraph(path?: string): Promise<{
  graph: Graph;
  sha256: string;
  nodes: number;
  edges: number;
  features: number;
  selfLoops: number;
  duplicateEdges: number;
  isolatedNodes: number;
  benchmarkReasons: string[];
}> {
  const bytes = await readGraphBytes(path ?? fixture);
  const input = parseGraph(bytes);
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    invalidGraph("Graph JSON must be an object.");
  }
  if (Object.keys(input).length !== graphFields.length || !graphFields.every((field) => Object.hasOwn(input, field))) {
    invalidGraph(`Graph JSON must have exactly these fields: ${graphFields.join(", ")}.`);
  }
  const { schema_version, num_nodes: nodes, edge_index, node_features } = input as Record<string, unknown>;
  if (schema_version !== 1) invalidGraph("schema_version must be the integer 1.");
  if (typeof nodes !== "number" || !Number.isInteger(nodes) || nodes < 1 || nodes > 10_000) {
    invalidGraph("num_nodes must be an integer from 1 to 10,000.");
  }
  if (!Array.isArray(edge_index) || edge_index.length !== 2 || !Array.isArray(edge_index[0]) || !Array.isArray(edge_index[1])) {
    invalidGraph("edge_index must contain exactly two arrays: sources and destinations.");
  }
  const sources: unknown[] = edge_index[0];
  const destinations: unknown[] = edge_index[1];
  const edges = sources.length;
  if (edges !== destinations.length || edges > 100_000) {
    invalidGraph("edge_index arrays must have equal lengths and at most 100,000 entries each.");
  }
  if (!Array.isArray(node_features) || node_features.length !== nodes) {
    invalidGraph("node_features must have exactly num_nodes rows.");
  }
  const firstRow: unknown = node_features[0];
  if (!Array.isArray(firstRow) || firstRow.length < 1 || firstRow.length > maxFeatures) {
    invalidGraph(`node_features rows must have between 1 and ${maxFeatures} columns.`);
  }
  const features = firstRow.length;
  for (let rowIndex = 0; rowIndex < nodes; rowIndex++) {
    const row: unknown = node_features[rowIndex];
    if (!Array.isArray(row) || row.length !== features) {
      invalidGraph(`node_features row ${rowIndex} must have ${features} columns.`);
    }
    for (let column = 0; column < features; column++) {
      const value: unknown = row[column];
      if (typeof value !== "number" || !Number.isFinite(Math.fround(value))) {
        invalidGraph(`node_features[${rowIndex}][${column}] must be a number that stays finite as float32.`);
      }
    }
  }

  const seen = new Set<number>();
  const incident = new Uint8Array(nodes);
  let isolatedNodes = nodes;
  let selfLoops = 0;
  let duplicateEdges = 0;
  for (let i = 0; i < edges; i++) {
    const source = sources[i];
    const destination = destinations[i];
    if (typeof source !== "number" || !Number.isInteger(source) || source < 0 || source >= nodes ||
        typeof destination !== "number" || !Number.isInteger(destination) || destination < 0 || destination >= nodes) {
      invalidGraph(`edge_index entry ${i} must have integer endpoints in [0, ${nodes}).`);
    }
    if (source === destination) selfLoops++;
    if (incident[source] === 0) {
      incident[source] = 1;
      isolatedNodes--;
    }
    if (incident[destination] === 0) {
      incident[destination] = 1;
      isolatedNodes--;
    }
    // With at most 10,000 nodes, the base-N ordered pair ID is exactly representable.
    const id = source * nodes + destination;
    if (seen.has(id)) duplicateEdges++;
    else seen.add(id);
  }

  const benchmarkReasons: string[] = [];
  if (edges === 0) benchmarkReasons.push("Benchmarking requires at least one edge.");
  if (selfLoops > 0) benchmarkReasons.push("Benchmarking does not accept user-supplied self-loops.");
  if (duplicateEdges > 0) benchmarkReasons.push("Benchmarking does not accept duplicate directed edges.");
  for (const id of seen) {
    const reverse = (id % nodes) * nodes + Math.floor(id / nodes);
    if (!seen.has(reverse)) {
      benchmarkReasons.push("Benchmarking requires a reverse edge for every directed edge.");
      break;
    }
  }

  return {
    graph: input as Graph,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    nodes,
    edges,
    features,
    selfLoops,
    duplicateEdges,
    isolatedNodes,
    benchmarkReasons,
  };
}
