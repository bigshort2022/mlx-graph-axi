import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const oracle = fileURLToPath(new URL("./gcn_oracle.py", import.meta.url));
const worker = fileURLToPath(new URL("../dist/worker", import.meta.url));

describe.skipIf(process.env.MLX_GRAPH_AXI_REAL !== "1")("native MLX GCN benchmark", () => {
  it.each(["cpu", "gpu"] as const)("runs the bin and matches a dense oracle on %s", (device) => {
    const result = spawnSync(process.execPath, [bin, "bench", "--fixture", "--device", device, "--steps", "3", "--json"], {
      encoding: "utf8",
      timeout: 35_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout || result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      requestedDevice: device,
      usedDevice: device,
      aggregation: device === "cpu" ? "gather-scatter" : "fused-auto",
      samples: 3,
      seed: 7,
      runtime: { cpu: true, [device]: true, pythonPath: expect.any(String) },
    });
    for (const ms of [report.medianMs, report.p95Ms]) {
      expect(Number.isFinite(ms)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(0);
    }

    const check = spawnSync(report.runtime.pythonPath, [oracle, worker, device], { encoding: "utf8", timeout: 30_000 });
    expect(check.error).toBeUndefined();
    expect(check.status, check.stderr || check.stdout).toBe(0);
  }, 70_000);
});
