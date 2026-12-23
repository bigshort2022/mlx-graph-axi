import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readTopology } from "../src/worker/run.js";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const oracle = fileURLToPath(new URL("./trace_oracle.py", import.meta.url));
const worker = fileURLToPath(new URL("../dist/worker", import.meta.url));
const python = process.env.MLX_GRAPH_AXI_PYTHON ?? fileURLToPath(new URL("../.venv/bin/python", import.meta.url));

function sha256(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args, "--python", python, "--json"], {
    encoding: "utf8", timeout: 35_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout || result.stderr).toBe(0);
  expect(result.stdout).not.toContain("digraph {");
  return JSON.parse(result.stdout);
}

describe.skipIf(process.env.MLX_GRAPH_AXI_REAL !== "1")("native MLX traces", () => {
  it.each([
    ["gcn", "cpu"], ["gcn", "gpu"], ["attention", "gpu"],
  ])("exports reproducible %s/%s dependencies and matches an independent reference", async (workload, device) => {
    const dir = mkdtempSync(join(tmpdir(), "mlx graph trace "));
    try {
      const before = join(dir, "before"), after = join(dir, "after");
      const trace = (out: string) => cli("trace", workload, "--fixture", "--device", device, "--out", out);
      const report = trace(before);
      const dot = readFileSync(join(before, "graph.dot"));
      const capture = readFileSync(join(before, "capture.json"));
      expect(readdirSync(before).sort()).toEqual(["capture.json", "graph.dot"]);
      for (const path of [before, join(before, "capture.json"), join(before, "graph.dot")]) {
        expect(statSync(path).mode & 0o077).toBe(0);
      }
      expect(dot.length).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect(capture.length).toBeLessThanOrEqual(32 * 1024);
      const meta = JSON.parse(capture.toString());
      const gcn = workload === "gcn";
      const view = await readTopology(python, before);
      expect(view.digest).toBe(meta.dot_sha256);
      const root = view.nodes[view.roots[0]!]!;
      expect(root.label).toBe(gcn ? "output" : "attention");
      const producer = view.nodes[root.deps[0]![1]]!;
      expect(producer.label).toBe(gcn ? (device === "cpu" ? "Scatter Sum" : "SpMMCOO") : "ScaledDotProductAttention");
      const sources = gcn ? ["graph.py", "trace.py"] : ["trace.py"];
      expect(meta).toEqual({
        schema_version: 1, workload: `${workload}-v1`, device, mlx_version: "0.32.5",
        revision: sha256(JSON.stringify(Object.fromEntries(sources.map(name => [name, sha256(readFileSync(join(worker, name)))])))),
        capture_point: "post-forward-pre-eval", inputs_sha256: expect.stringMatching(/^[a-f0-9]{64}$/), dot_sha256: sha256(dot),
        anchors: expect.any(Array),
        selected_outputs: gcn ? { output: { shape: [4, 16], dtype: "float32" } }
          : { attention: { shape: [1, 1, 32, 64], dtype: "float32" } },
      });
      expect([...meta.anchors].sort()).toEqual(gcn ? ["edges", "features", "output", "weight"]
        : ["attention", "causal_mask", "key", "query", "value"]);
      expect(report).toMatchObject({ ...meta, destination: before });
      expect(report.runtime).toEqual({
        pythonVersion: expect.stringMatching(/^3\.12\./), mlxVersion: "0.32.5",
        ...(gcn ? { graphVersion: "0.6.1", clusterVersion: "0.1.4" } : {}),
      });
      for (const key of ["samples", "medianMs", "p95Ms", "gpuLease", "hostCpu"]) expect(report).not.toHaveProperty(key);
      if (gcn) {
        expect(report).toMatchObject({ seed: 7, aggregation: device === "cpu" ? "gather-scatter" : "fused-auto" });
      }
      const check = spawnSync(python, ["-B", oracle, worker, before], {
        input: JSON.stringify(report), encoding: "utf8", timeout: 30_000,
      });
      expect(check.error).toBeUndefined();
      expect(check.status, check.stderr || check.stdout).toBe(0);

      const input = gcn ? fileURLToPath(new URL("../fixtures/four-node.json", import.meta.url)) : "--fixture";
      const repeated = spawnSync(process.execPath, [bin, "trace", workload, input, "--device", device, "--out", after, "--python", python], {
        encoding: "utf8", timeout: 35_000,
      });
      expect(repeated.status, repeated.stderr || repeated.stdout).toBe(0);
      expect(repeated.stdout).toContain(`inputs_sha256: ${meta.inputs_sha256}`);
      expect(repeated.stdout).not.toMatch(/digraph \{|medianMs|gpuLease/);
      expect(cli("diff", before, after)).toMatchObject({ status: "unchanged" });
      if (!gcn) {
        // Keep the unused query declaration: being a named root doesn't make it reachable.
        const changed = join(dir, "rewired");
        mkdirSync(changed, { mode: 0o700 });
        const rewired = dot.toString().replace(/"query"(?=\s*->)/, '"key"');
        writeFileSync(join(changed, "graph.dot"), rewired);
        writeFileSync(join(changed, "capture.json"), JSON.stringify({ ...meta, dot_sha256: sha256(rewired) }));
        const diff = cli("diff", before, changed);
        expect(diff.status).toBe("changed");
        expect(diff.changes.edges_rewired).toEqual([
          { consumer: "attention/producer:0", slot: "input:0", before: "query", after: "key" },
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 100_000);
});
