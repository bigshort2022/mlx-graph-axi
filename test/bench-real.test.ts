import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fakeGpuAxi, GRANTED } from "./coordination-fixtures.js";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const oracle = fileURLToPath(new URL("./gcn_oracle.py", import.meta.url));
const worker = fileURLToPath(new URL("../dist/worker", import.meta.url));
const orderDriver = fileURLToPath(new URL("./claim_order_driver.py", import.meta.url));
const python = process.env.MLX_GRAPH_AXI_PYTHON ?? fileURLToPath(new URL("../.venv/bin/python", import.meta.url));

describe.skipIf(process.env.MLX_GRAPH_AXI_REAL !== "1")("native MLX GCN benchmark", () => {
  it("claims the GPU lease after the warm-ups and releases it after the timed passes", () => {
    const dir = mkdtempSync(join(tmpdir(), "mlx graph claim order "));
    try {
      const fake = fakeGpuAxi(dir);
      const result = spawnSync(python, [orderDriver, worker, fake.path, "3"], { encoding: "utf8", timeout: 35_000 });
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const out = JSON.parse(result.stdout);
      expect(out).toMatchObject({ label: "clean", samples: 3 });
      expect(out.events).toEqual([...Array(5).fill("forward"), "claim", ...Array(3).fill("forward"), "release"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70_000);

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
    // An Apple Silicon core runs at most a few GHz and retires at most ~10 instructions per cycle.
    expect(report.hostCpu.ghz).toBeGreaterThan(0.5);
    expect(report.hostCpu.ghz).toBeLessThan(6);
    expect(report.hostCpu.ipc).toBeGreaterThan(0.05);
    expect(report.hostCpu.ipc).toBeLessThan(12);

    const check = spawnSync(report.runtime.pythonPath, [oracle, worker, device], { encoding: "utf8", timeout: 30_000 });
    expect(check.error).toBeUndefined();
    expect(check.status, check.stderr || check.stdout).toBe(0);
  }, 70_000);

  it.each(["cpu", "gpu"] as const)("coordinates %s through a fake gpu-axi from the worker process", (device) => {
    const dir = mkdtempSync(join(tmpdir(), "mlx graph coordinate "));
    try {
      const fake = fakeGpuAxi(dir);
      const result = spawnSync(process.execPath, [bin, "bench", "--fixture", "--device", device, "--steps", "3", "--coordinate", "--json"], {
        encoding: "utf8",
        timeout: 55_000,
        env: { ...process.env, MLX_GRAPH_AXI_GPU_AXI: fake.path },
      });
      expect(result.status, result.stdout || result.stderr).toBe(0);
      const report = JSON.parse(result.stdout);
      const calls = readFileSync(fake.log, "utf8").trim().split("\n");
      if (device === "gpu") {
        expect(report.gpuLease).toMatchObject({ id: GRANTED.lease, label: "clean" });
        expect(calls.map((line) => line.split(" ").slice(1, 3).join(" "))).toEqual(["lease claim", "lease release"]);
        // The fake exits 3 unless --pid is its parent, so the claim came from the worker with the worker's own PID.
        const [parent, , , , pid] = calls[0]!.split(" ");
        expect(pid).toBe(parent);
        expect(Number(pid)).not.toBe(result.pid);
      } else {
        expect(report.gpuAdmission).toMatchObject({ label: "clean", admitted: true });
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatch(/^\d+ admit --json$/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70_000);
});
