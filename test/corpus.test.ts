import { describe, expect, it } from "vitest";
import {
  compareGraph,
  createEllipticCollector,
  float32Text,
  repeatabilityVerdicts,
  serializeGraph,
  symmetrize,
  tuUnion,
} from "../scripts/corpus/lib.mjs";

describe("float32Text", () => {
  it.each([
    [0.1, "0.1"],
    [1, "1"],
    [1 / 3, "0.33333334"],
    [1e-7, "1e-7"],
  ])("writes %d with the fewest digits that keep its float32", (value, text) => {
    expect(float32Text(value)).toBe(text);
  });

  it("keeps every published value's float32 bits while shortening the text", () => {
    for (const value of [-0.1714692896288031, 0.0047836484305484, 12345.678901234, -1.0763143326632e-05]) {
      const text = float32Text(value);
      expect(Math.fround(Number(text))).toBe(Math.fround(value));
      expect(text.length).toBeLessThan(String(value).length);
    }
  });

  it("preserves negative zero", () => {
    expect(float32Text(-0)).toBe("-0");
  });

  it("rejects values that overflow float32", () => {
    expect(() => float32Text(1e39)).toThrow(/float32/);
  });
});

describe("symmetrize", () => {
  it("adds reverse edges, removes duplicates and self-loops, and sorts by source then destination", () => {
    expect(symmetrize([0, 2, 2, 1, 0], [1, 1, 2, 0, 1])).toEqual([[0, 1, 1, 2], [1, 0, 2, 1]]);
  });
});

describe("tuUnion", () => {
  const texts = {
    A: "1, 2\n2, 1\n3, 4\n4, 3\n4, 5\n5, 4\n",
    graph_indicator: "1\n1\n2\n2\n2\n",
    node_labels: "0\n2\n0\n1\n2\n",
  };

  it("batches every graph with one-hot labels over the dataset's distinct labels", () => {
    expect(tuUnion(texts, null)).toEqual({
      numNodes: 5,
      sources: [0, 1, 2, 3, 3, 4],
      destinations: [1, 0, 3, 2, 4, 3],
      rows: ["1,0,0", "0,0,1", "1,0,0", "0,1,0", "0,0,1"],
    });
  });

  it("keeps only the leading graphs and their edges, but one-hot columns for every dataset label", () => {
    expect(tuUnion(texts, 1)).toEqual({ numNodes: 2, sources: [0, 1], destinations: [1, 0], rows: ["1,0,0", "0,0,1"] });
  });
});

describe("Elliptic step collector", () => {
  it("splits transactions by time step in file order and keeps only the selected feature columns", () => {
    const collector = createEllipticCollector({ firstFeature: 2, lastFeature: 3 });
    for (const line of ["10,1,0.1,0.2,9", "11,2,1,2,9", "12,1,3,-0.5,9"]) collector.addFeatureLine(line);
    for (const line of ["txId1,txId2", "12,10"]) collector.addEdgeLine(line);
    expect([...collector.steps()]).toEqual([
      [1, { numNodes: 2, sources: [1], destinations: [0], rows: ["0.1,0.2", "3,-0.5"] }],
      [2, { numNodes: 1, sources: [], destinations: [], rows: ["1,2"] }],
    ]);
  });

  it("fails on an edge between time steps instead of dropping it", () => {
    const collector = createEllipticCollector({ firstFeature: 2, lastFeature: 2 });
    for (const line of ["10,1,0.1", "11,2,1"]) collector.addFeatureLine(line);
    expect(() => collector.addEdgeLine("10,11")).toThrow(/time step/);
  });
});

describe("serializeGraph", () => {
  it("writes compact single-line graph input v1 in the specified key order", () => {
    expect(serializeGraph({ numNodes: 2, sources: [0, 1], destinations: [1, 0], rows: ["1,0", "0,1"] })).toBe(
      '{"schema_version":1,"num_nodes":2,"edge_index":[[0,1],[1,0]],"node_features":[[1,0],[0,1]]}',
    );
  });
});

describe("compareGraph", () => {
  const inspect = {
    nodes: 2, edges: 2, features: 2, isolatedNodes: 0, selfLoops: 0, duplicateEdges: 0,
    benchmarkEligible: true, benchmarkReasons: [],
  };

  it("accepts a build that matches the manifest", () => {
    expect(compareGraph({ sha256: "ab", bytes: 9, inspect }, { sha256: "ab", bytes: 9, inspect })).toEqual([]);
  });

  it("names each differing field with expected and actual values", () => {
    const mismatches = compareGraph(
      { sha256: "ab", bytes: 9, inspect },
      { sha256: "cd", bytes: 9, inspect: { ...inspect, benchmarkEligible: false } },
    );
    expect(mismatches).toEqual([
      "sha256: expected ab, got cd",
      "inspect.benchmarkEligible: expected true, got false",
    ]);
  });

  it("compares an expected input error with the actual one", () => {
    expect(compareGraph(
      { sha256: "ab", bytes: 9, error: "Graph input exceeds 8 MiB." },
      { sha256: "ab", bytes: 9, error: "Graph input exceeds 8 MiB." },
    )).toEqual([]);
    expect(compareGraph(
      { sha256: "ab", bytes: 9, error: "Graph input exceeds 8 MiB." },
      { sha256: "ab", bytes: 9, inspect },
    )).toEqual(["error: expected Graph input exceeds 8 MiB., got none"]);
  });
});

describe("repeatabilityVerdicts", () => {
  const run = (medianMs: number, label = "clean", hostCpuGhz: number | null = 3.8, hostCpuIpc: number | null = 6, device = "gpu") =>
    ({ graph: "g", device, label, medianMs, p95Ms: medianMs * 2, hostCpuGhz, hostCpuIpc });

  it("passes five clean, in-band runs whose medians spread at most 20%", () => {
    expect(repeatabilityVerdicts([1, 1.1, 1.2, 1.05, 1.15].map((ms) => run(ms)), 5)).toEqual([
      {
        graph: "g", device: "gpu", runs: 5, judged: 5, outOfBand: 0, labels: { clean: 5 },
        minMs: 1, maxMs: 1.2, spread: 0.2, pass: true, reasons: [],
      },
    ]);
  });

  it("does not judge a slow CPU run whose clock or IPC fell more than 10% below the graph's best", () => {
    const cpu = (ms: number, ghz = 3.8, ipc = 6) => run(ms, "clean", ghz, ipc, "cpu");
    const runs = [cpu(1), cpu(1.05), cpu(1.1), cpu(1.6, 3.3), cpu(1.5, 3.8, 5.3)];
    expect(repeatabilityVerdicts(runs, 5)[0]).toMatchObject({ judged: 3, outOfBand: 2, maxMs: 1.1, pass: true });
  });

  it("judges a GPU run on clock only, so low host IPC alone keeps it in band", () => {
    const runs = [run(1), run(1), run(1), run(1), run(1.1, "clean", 3.8, 3.0)];
    expect(repeatabilityVerdicts(runs, 5)[0]).toMatchObject({ judged: 5, outOfBand: 0 });
  });

  it("still judges a GPU run out of band when its clock fell more than 10%", () => {
    const runs = [run(1), run(1), run(1), run(1), run(1.9, "clean", 3.3, 6)];
    expect(repeatabilityVerdicts(runs, 5)[0]).toMatchObject({ judged: 4, outOfBand: 1, maxMs: 1 });
  });

  it("treats an unmeasured host CPU as out of band", () => {
    const runs = [run(1), run(1), run(1), run(1), run(1.9, "clean", null, null)];
    expect(repeatabilityVerdicts(runs, 5)[0]).toMatchObject({ judged: 4, outOfBand: 1, pass: true });
  });

  it("fails when fewer than 3 runs are in band", () => {
    const runs = [run(1), run(1), run(1.3, "clean", 3.0, 6), run(1.3, "clean", 3.0, 6), run(1.3, "clean", 3.0, 6)];
    expect(repeatabilityVerdicts(runs, 5)[0]).toMatchObject({
      judged: 2, pass: false, reasons: ["2 of 5 runs within 10% of the best host CPU; 3 needed"],
    });
  });

  it("still fails a run that is not clean when it is out of band", () => {
    const runs = [run(1), run(1), run(1), run(1), run(1.5, "contended", 3.0, 6)];
    expect(repeatabilityVerdicts(runs, 5)[0]).toMatchObject({ outOfBand: 1, pass: false, reasons: ["1 run(s) not clean"] });
  });

  it("fails a spread above 20%", () => {
    const [verdict] = repeatabilityVerdicts([1, 1, 1, 1, 1.21].map((ms) => run(ms)), 5);
    expect(verdict).toMatchObject({ pass: false, reasons: ["median spread 21.0% exceeds 20%"] });
  });

  it("fails, without dropping it, a run that is not clean", () => {
    const [verdict] = repeatabilityVerdicts([run(1), run(1), run(1), run(1), run(1, "contended")], 5);
    expect(verdict).toMatchObject({ runs: 5, labels: { clean: 4, contended: 1 }, pass: false, reasons: ["1 run(s) not clean"] });
  });

  it("fails missing runs and failed processes", () => {
    const failed = { graph: "g", device: "gpu", error: "MLX bench: worker timed out" };
    const [verdict] = repeatabilityVerdicts([run(1), run(1), run(1), failed], 5);
    expect(verdict).toMatchObject({
      runs: 3, pass: false, reasons: ["3 of 5 runs completed", "MLX bench: worker timed out"],
    });
  });
});
