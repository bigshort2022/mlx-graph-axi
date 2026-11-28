import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadGraph } from "../dist/graph/input.js";
import { AxiError } from "../dist/output/errors.js";

const maxBytes = 8 * 1024 * 1024;
const fixture = {
  schema_version: 1,
  num_nodes: 4,
  edge_index: [[0, 1, 1, 2], [1, 0, 2, 1]],
  node_features: [[1, 0], [0, 1], [1, 1], [2, 3]],
};

describe("bundled graph input", () => {
  it("resolves the fixture from the installed module and hashes its original bytes", async () => {
    const bytes = await readFile(new URL("../fixtures/four-node.json", import.meta.url));
    await expect(loadGraph()).resolves.toEqual({
      graph: fixture,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      nodes: 4,
      edges: 4,
      features: 2,
      selfLoops: 0,
      duplicateEdges: 0,
      isolatedNodes: 1,
      benchmarkReasons: [],
    });
  });
});

describe("local graph input", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mlx-graph-axi-input-"));
    path = join(dir, "graph.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function expectInputError(message: RegExp, inputPath = path) {
    await expect(loadGraph(inputPath)).rejects.toEqual(expect.objectContaining({
      message: expect.stringMatching(message),
      suggestion: expect.stringMatching(/\S/),
      exitCode: 1,
    }));
  }

  it("counts ordered repetitions, repeated self-loops, and incidence in either direction", async () => {
    const graph = { ...fixture, edge_index: [[0, 0, 0, 1, 1, 1], [1, 1, 1, 1, 1, 2]] };
    const bytes = JSON.stringify(graph, null, 2) + "\n";
    await writeFile(path, bytes);
    const loaded = await loadGraph(path);
    expect(loaded.graph).toEqual(graph);
    expect(loaded.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(loaded).toMatchObject({ edges: 6, selfLoops: 2, duplicateEdges: 3, isolatedNodes: 1 });
    expect(loaded.benchmarkReasons).toEqual(expect.arrayContaining([
      expect.stringMatching(/reverse/i),
      expect.stringMatching(/duplicate/i),
      expect.stringMatching(/self-loop/i),
    ]));
  });

  it("accepts the widest supported feature rows", async () => {
    const graph = { ...fixture, node_features: Array(4).fill(Array(1024).fill(0.5)) };
    await writeFile(path, JSON.stringify(graph));
    await expect(loadGraph(path)).resolves.toMatchObject({ nodes: 4, features: 1024, benchmarkReasons: [] });
  });

  it("accepts empty topology for inspection but not benchmarking", async () => {
    await writeFile(path, JSON.stringify({ ...fixture, edge_index: [[], []] }));
    const loaded = await loadGraph(path);
    expect(loaded).toMatchObject({ edges: 0, isolatedNodes: 4, duplicateEdges: 0, selfLoops: 0 });
    expect(loaded.benchmarkReasons).toEqual([expect.stringMatching(/at least one edge/i)]);
  });

  it.each([
    ["array root", [], /object/i],
    ["extra field", { ...fixture, extra: true }, /fields/i],
    ["missing field", { ...fixture, edge_index: undefined }, /fields/i],
    ["wrong schema version", { ...fixture, schema_version: "1" }, /schema_version/i],
    ["zero nodes", { ...fixture, num_nodes: 0 }, /num_nodes/i],
    ["too many nodes", { ...fixture, num_nodes: 10_001 }, /num_nodes/i],
    ["wrong edge shape", { ...fixture, edge_index: [[0]] }, /edge_index/i],
    ["unequal edge lengths", { ...fixture, edge_index: [[0], []] }, /edge_index/i],
    ["too many edges", { ...fixture, edge_index: [Array(100_001).fill(0), Array(100_001).fill(1)] }, /edge_index/i],
    ["fractional endpoint", { ...fixture, edge_index: [[0.5], [1]] }, /endpoint/i],
    ["negative endpoint", { ...fixture, edge_index: [[0], [-1]] }, /endpoint/i],
    ["out-of-bounds endpoint", { ...fixture, edge_index: [[4], [0]] }, /endpoint/i],
    ["wrong feature row count", { ...fixture, node_features: [[0, 0]] }, /node_features/i],
    ["ragged features", { ...fixture, node_features: [[0, 0], [0], [0, 0], [0, 0]] }, /node_features/i],
    ["empty features", { ...fixture, node_features: [[], [], [], []] }, /node_features/i],
    ["wide features", { ...fixture, node_features: Array(4).fill(Array(1025).fill(0)) }, /node_features/i],
    ["nonnumeric features", { ...fixture, node_features: [["0", 0], [0, 0], [0, 0], [0, 0]] }, /float32/i],
    ["float32 overflow", { ...fixture, node_features: [[1e39, 0], [0, 0], [0, 0], [0, 0]] }, /float32/i],
  ] as const)("rejects %s", async (_label, input, message) => {
    await writeFile(path, JSON.stringify(input));
    await expectInputError(message);
  });

  it("rejects malformed JSON and invalid UTF-8 separately", async () => {
    await writeFile(path, "{ broken }");
    await expectInputError(/JSON/i);
    await writeFile(path, Buffer.from([0x22, 0xC3, 0x28, 0x22]));
    await expectInputError(/UTF-8/i);
  });

  it("accepts exactly 8 MiB and rejects larger input before JSON validation", async () => {
    const text = JSON.stringify(fixture).padEnd(maxBytes, " ");
    await writeFile(path, text);
    await expect(loadGraph(path)).resolves.toMatchObject({ graph: fixture });
    await truncate(path, maxBytes + 1);
    await expectInputError(/8 MiB/i);
  });

  it("reports a missing path as an actionable AxiError", async () => {
    await expect(loadGraph(path)).rejects.toBeInstanceOf(AxiError);
    await expectInputError(/read/i);
  });

  it("rejects a directory", async () => {
    await expectInputError(/regular file/i, dir);
  });

  it.skipIf(process.platform === "win32")("rejects a FIFO, even through a symlink, without a writer", async () => {
    const fifo = join(dir, "graph-pipe");
    execFileSync("mkfifo", [fifo]);
    await symlink(fifo, path);
    await expectInputError(/regular file/i);
  });
});
