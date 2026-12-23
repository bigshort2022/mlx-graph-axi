import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AxiError } from "../src/output/errors.js";
import { benchmark, probeRuntime, runWorker, workerDeadlineMs } from "../src/worker/run.js";
import { HOST_CPU, LEASE_SUMMARY, RUNTIME } from "./coordination-fixtures.js";

const dirs: string[] = [];
const graph = { schema_version: 1 as const, num_nodes: 2, edge_index: [[0, 1], [1, 0]] as [number[], number[]], node_features: [[1], [2]] };
const native = process.platform === "darwin" && process.arch === "arm64";

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mlx graph worker "));
  dirs.push(dir);
  return dir;
}

function interpreter(script: string) {
  const path = join(tempDir(), "python double");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o700);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("worker transport", () => {
  it("names a missing interpreter without falling back", async () => {
    const path = join(tempDir(), "missing python");
    const promise = runWorker(path, { action: "probe" });
    await expect(promise).rejects.toBeInstanceOf(AxiError);
    await expect(promise).rejects.toMatchObject({ suggestion: expect.stringContaining(path) });
  });

  it.each([
    ["invalid JSON", "not-json"],
    ["wrong protocol version", '{"version":1,"ok":true,"result":{}}'],
    ["bad result fields", '{"version":2,"ok":true,"result":{"cpu":true}}'],
    ["multiple payloads", '{"version":2,"ok":true,"result":{}} {}'],
  ])("rejects %s on stdout", async (_, payload) => {
    const path = interpreter(`cat >/dev/null\nprintf '%s\\n' '${payload}'`);
    await expect(runWorker(path, { action: "probe" })).rejects.toThrow(/invalid.*response/i);
  });

  it("rejects a worker returning an unchanged verdict without comparison evidence", async () => {
    const path = replying({ version: 2, ok: true, result: { status: "unchanged" } });
    await expect(runWorker(path, { action: "diff", before: "a", after: "b", limit: 20 }))
      .rejects.toThrow(/unexpected result fields/);
  });

  it("rejects a profile from another graph or device even when the timings look valid", async () => {
    const request = { action: "profile", workload: "gcn", device: "cpu", sha256: "a".repeat(64), graph } as const;
    const profile = { version: 1, workload: "gcn", device: "cpu", mlx: "0.32.5", input: request.sha256,
      revision: "b".repeat(64), recordedAt: "2026-12-19T01:02:03Z", memory: null,
      samples: Array.from({ length: 5 }, () => ({ buildNs: 1000, evalWaitNs: 2000 })) };
    for (const change of [{ input: "c".repeat(64) }, { device: "gpu" }]) {
      const path = replying({ version: 2, ok: true, result: { ...profile, ...change } });
      await expect(runWorker(path, request)).rejects.toThrow(/unexpected result fields/);
    }
  });

  it("rejects a GPU attention profile for the wrong fixture", async () => {
    const result = { version: 1, workload: "attention", device: "gpu", mlx: "0.32.5", input: "a".repeat(64),
      revision: "b".repeat(64), recordedAt: "2026-12-19T01:02:03Z", memory: null,
      samples: Array.from({ length: 5 }, () => ({ buildNs: 1000, evalWaitNs: 2000 })) };
    await expect(runWorker(replying({ version: 2, ok: true, result }), {
      action: "profile", workload: "attention", device: "gpu",
    })).rejects.toThrow(/unexpected result fields/);
  });

  it("rejects a trace for a different device", async () => {
    const capture = {
      schema_version: 1, workload: "attention-v1", device: "cpu", mlx_version: "0.32.5",
      revision: "a".repeat(64), inputs_sha256: "b".repeat(64), dot_sha256: "c".repeat(64),
      capture_point: "post-forward-pre-eval", anchors: ["attention", "query", "key", "value", "causal_mask"],
      selected_outputs: { attention: { shape: [1, 1, 32, 64], dtype: "float32" } },
    };
    const result = { capture, runtime: { pythonVersion: "3.12.13", mlxVersion: "0.32.5" } };
    await expect(runWorker(replying({ version: 2, ok: true, result }), {
      action: "trace", workload: "attention", device: "gpu", out: tempDir(),
    })).rejects.toThrow(/unexpected result fields/);
  });

  it("bounds output from a worker that does not stop writing", async () => {
    const path = interpreter("exec yes noisy");
    await expect(runWorker(path, { action: "probe" })).rejects.toThrow(/output limit/i);
  });

  it("times out an unresponsive subprocess", async () => {
    const path = interpreter("exec sleep 60");
    await expect(runWorker(path, { action: "probe" }, 100)).rejects.toThrow(/timed out/i);
  });
});

it.skipIf(!native)("does not fall back from a GPU availability failure", async () => {
  const path = interpreter(`cat >/dev/null\nprintf '%s\\n' 'Metal initialization failed' >&2\nprintf '%s\\n' '{"version":2,"ok":false,"error":"GPU unavailable"}'\nexit 1`);
  await expect(benchmark(path, graph, "gpu", 1)).rejects.toMatchObject({
    message: expect.stringContaining("GPU unavailable"),
    suggestion: expect.stringContaining(path),
  });
});

it.skipIf(native)("reports unsupported architecture before selecting Python", async () => {
  await expect(probeRuntime("/no/python")).rejects.toThrow(/macOS arm64/i);
});

const timing = { runtime: RUNTIME, usedDevice: "gpu", aggregation: "fused-auto", medianMs: 0.24, p95Ms: 0.31, samples: 1, seed: 7, hostCpu: HOST_CPU };
const coordinate = { gpuAxi: "/fake/gpu-axi", wait: 0, purpose: "mlx-graph-axi bench gpu sha256:0123456789ab steps:1" };
const benchRequest = { action: "bench" as const, graph, device: "gpu" as const, steps: 1 };

function replying(body: object, requestLog?: string) {
  return interpreter(`${requestLog ? `cat > '${requestLog}'` : "cat >/dev/null"}\nprintf '%s\\n' '${JSON.stringify(body)}'`);
}

it("extends the deadline only for coordinated benchmarks", () => {
  expect(workerDeadlineMs({ action: "probe" })).toBe(30_000);
  expect(workerDeadlineMs(benchRequest)).toBe(30_000);
  expect(workerDeadlineMs({ ...benchRequest, coordinate: { ...coordinate, wait: 60 } })).toBe(110_000);
});

describe.skipIf(process.platform === "win32")("coordinated worker protocol", () => {
  it("sends the coordination request and accepts a lease summary", async () => {
    const requestLog = join(tempDir(), "request.json");
    const path = replying({ version: 2, ok: true, result: { ...timing, gpuLease: LEASE_SUMMARY } }, requestLog);
    await expect(runWorker(path, { ...benchRequest, coordinate })).resolves.toMatchObject({ gpuLease: { label: "clean" } });
    expect(JSON.parse(readFileSync(requestLog, "utf8"))).toMatchObject({ version: 2, action: "bench", coordinate });
  });

  it.each([
    ["a coordinated result without gpuLease", { ...timing }, true],
    ["an uncoordinated result with gpuLease", { ...timing, gpuLease: LEASE_SUMMARY }, false],
    ["a lease with an unknown label", { ...timing, gpuLease: { ...LEASE_SUMMARY, label: "quiet" } }, true],
  ])("rejects %s", async (_, result, coordinated) => {
    const path = replying({ version: 2, ok: true, result });
    await expect(runWorker(path, { ...benchRequest, ...(coordinated ? { coordinate } : {}) }))
      .rejects.toThrow(/unexpected result fields/);
  });

  it("rejects a result without host CPU conditions", async () => {
    const { hostCpu: _, ...withoutHostCpu } = timing;
    await expect(runWorker(replying({ version: 2, ok: true, result: withoutHostCpu }), benchRequest))
      .rejects.toThrow(/unexpected result fields/);
  });

  it("accepts unmeasured host CPU conditions as null", async () => {
    const path = replying({ version: 2, ok: true, result: { ...timing, hostCpu: { ghz: null, ipc: null } } });
    await expect(runWorker(path, benchRequest)).resolves.toMatchObject({ hostCpu: { ghz: null, ipc: null } });
  });

  it("keeps gpu-axi's code and suggestion from a coded failure", async () => {
    const path = replying({ version: 2, ok: false, error: "gpu-axi lease claim: lease declined", code: "GPU_CONTENDED", suggestion: "gpu-axi status" });
    await expect(runWorker(path, { ...benchRequest, coordinate })).rejects.toMatchObject({
      message: "gpu-axi lease claim: lease declined", code: "GPU_CONTENDED", suggestion: "gpu-axi status", exitCode: 1,
    });
  });
});
