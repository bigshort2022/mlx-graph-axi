import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ADMITTED, fakeGpuAxi, HOST_CPU, LEASE_SUMMARY, RUNTIME } from "./coordination-fixtures.js";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/four-node.json", import.meta.url));
const noPython = "/never-an-installed-mlx-graph-axi-interpreter";
const native = process.platform === "darwin" && process.arch === "arm64";
const dirs: string[] = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mlx graph cli "));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runWith(env: NodeJS.ProcessEnv, ...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env: { ...process.env, MLX_GRAPH_AXI_PYTHON: noPython, ...env },
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  return { ...result, json: () => JSON.parse(result.stdout) };
}

function run(...args: string[]) {
  return runWith({}, ...args);
}

describe("standalone CLI", () => {
  it("shows live unavailability without failing the home view", () => {
    const result = run("--json");
    expect(result.status).toBe(0);
    expect(result.json()).toMatchObject({ runtimeStatus: "unavailable" });
  });

  it.each([[], ["doctor"], ["inspect"], ["bench"]])("provides help with no interpreter: %s", (...command) => {
    const result = run(...command, "--help");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("flags[");
    expect(result.stdout).toContain("examples[");
  });

  it("inspects the fixture and identical file with no interpreter", () => {
    const result = run("inspect", "--fixture", "--json");
    expect(result.status).toBe(0);
    const graph = result.json();
    expect(graph).toMatchObject({
      nodes: 4, edges: 4, features: 2, isolatedNodes: 1, benchmarkEligible: true, benchmarkReasons: [],
    });
    expect(run("inspect", fixture, "--json").json().sha256).toBe(graph.sha256);
    expect(run("inspect", "--fixture").stdout).toContain("graph[1]{nodes,edges,features,isolatedNodes}:");
  });

  it.each([
    ["inspect"],
    ["inspect", "--fixture", "/missing"],
    ["inspect", "/missing", "/also-missing"],
    ["inspect", "--bogus"],
    ["bench", "/missing", "--steps", "0"],
    ["bench", "/missing", "--device", "metal"],
    ["constructor"],
  ])("reports usage rather than attempting I/O: %s", (...command) => {
    const result = run(...command, "--json");
    expect(result.status).toBe(2);
    expect(result.json()).toMatchObject({ error: expect.any(String), suggestion: expect.any(String) });
  });

  it("diagnoses missing runtime without fabricating timings", () => {
    const result = run("doctor", "--json");
    expect(result.status).toBe(1);
    expect(result.json()).toMatchObject({ error: expect.any(String), suggestion: expect.any(String) });
    const bench = run("bench", "--fixture", "--json");
    expect(bench.status).toBe(1);
    expect(bench.json()).not.toHaveProperty("medianMs");
  });
});

describe("coordinated bench contract", () => {
  it.each([
    ["bench", "/missing", "--wait", "10"],
    ["bench", "/missing", "--coordinate", "--device", "cpu", "--wait", "0"],
    ["bench", "/missing", "--coordinate", "--wait", "601"],
    ["bench", "/missing", "--coordinate", "--wait", "1.5"],
  ])("rejects --wait misuse before I/O: %s", (...command) => {
    const result = run(...command, "--json");
    expect(result.status).toBe(2);
    expect(result.json().error).toMatch(/^--wait (needs|must)/);
  });

  it("fails without gpu-axi and never runs uncoordinated", () => {
    const result = runWith({ MLX_GRAPH_AXI_GPU_AXI: "/never-gpu-axi" }, "bench", "--fixture", "--coordinate", "--json");
    expect(result.status).toBe(1);
    expect(result.json()).toEqual({
      error: expect.any(String), code: "GPU_AXI_UNAVAILABLE", suggestion: expect.stringContaining("MLX_GRAPH_AXI_GPU_AXI"),
    });
  });

  it("ignores gpu-axi without --coordinate", () => {
    const result = runWith({ MLX_GRAPH_AXI_GPU_AXI: "/never-gpu-axi" }, "bench", "--fixture", "--json");
    expect(result.status).toBe(1);
    expect(result.json()).not.toHaveProperty("code");
  });
});

describe.skipIf(!native)("coordinated bench output", () => {
  function fakePython(dir: string, reply: object) {
    const path = join(dir, "python double");
    writeFileSync(path, `#!/bin/sh\ncat > '${join(dir, "request.json")}'\nprintf '%s\\n' '${JSON.stringify(reply)}'\n`);
    chmodSync(path, 0o700);
    return path;
  }
  const gpuResult = (extra: object) => ({
    version: 2, ok: true,
    result: { runtime: RUNTIME, usedDevice: "gpu", aggregation: "fused-auto", medianMs: 0.24, p95Ms: 0.31, samples: 3, seed: 7, hostCpu: HOST_CPU, ...extra },
  });
  const setup = (reply: object) => {
    const dir = tempDir();
    return { dir, env: { MLX_GRAPH_AXI_PYTHON: fakePython(dir, reply), MLX_GRAPH_AXI_GPU_AXI: fakeGpuAxi(dir).path } };
  };
  const retry = "mlx-graph-axi bench --fixture --device gpu --coordinate --wait 60";

  it("passes the resolved gpu-axi and reports the lease beside the timings", () => {
    const { dir, env } = setup(gpuResult({ gpuLease: LEASE_SUMMARY }));
    const out = runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate", "--wait", "5", "--json");
    expect(out.status).toBe(0);
    expect(out.json()).toMatchObject({ medianMs: 0.24, gpuLease: LEASE_SUMMARY });
    expect(out.json().help[0]).not.toBe("gpu-axi status");
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8")).coordinate).toEqual({
      gpuAxi: env.MLX_GRAPH_AXI_GPU_AXI, wait: 5,
      purpose: expect.stringMatching(/^mlx-graph-axi bench gpu sha256:[0-9a-f]{12} steps:3$/),
    });
    const toon = runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate").stdout;
    expect(toon).toMatch(/timing\[1\][^\n]*\n[^\n]*\ngpuLease\[1\]\{label,otherGpuPct,ownGpuMs,durationMs,id\}:\n {2}clean,0\.4,12\.1,812\.5,/);
    expect(toon).toContain("gpuLeaseReasons[0]:");
    expect(toon).toContain("gpuLeaseTopOther[1]{pid,process,port,gpuMs}:\n  53214,mlx-lm-go,8082,3.2");
    expect(toon).toContain("gpuLeaseAdmission: clean\ngpuLeaseCalibration: passed");
  });

  it("keeps timings and adds retry help when the lease is contended", () => {
    const { env } = setup(gpuResult({ gpuLease: { ...LEASE_SUMMARY, label: "contended", reasons: ["GPU_CONTENDED"] } }));
    const out = runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate", "--json");
    expect(out.status).toBe(0);
    expect(out.json()).toMatchObject({ medianMs: 0.24, gpuLease: { label: "contended" } });
    expect(out.json().help.slice(0, 2)).toEqual(["gpu-axi status", retry]);
  });

  it("fails a declined claim with gpu-axi's code and a waiting retry", () => {
    const error = "gpu-axi lease claim: lease declined: the GPU window is contended; top other GPU user: mlx-lm-go pid 53214 port 8082";
    const { env } = setup({ version: 2, ok: false, error, code: "GPU_CONTENDED", suggestion: "gpu-axi status" });
    const out = runWith(env, "bench", "--fixture", "--coordinate", "--json");
    expect(out.status).toBe(1);
    expect(out.json()).toEqual({ error, code: "GPU_CONTENDED", suggestion: retry });
  });

  it("keeps gpu-axi's suggestion for codes that waiting cannot clear", () => {
    const { env } = setup({ version: 2, ok: false, error: "gpu-axi lease claim: lease declined: memory pressure", code: "RAM_PRESSURE", suggestion: "ram-axi status" });
    expect(runWith(env, "bench", "--fixture", "--coordinate", "--json").json()).toMatchObject({ code: "RAM_PRESSURE", suggestion: "ram-axi status" });
  });

  it("reports CPU admission beside the timings without a wait", () => {
    const { dir, env } = setup({
      version: 2, ok: true,
      result: { runtime: RUNTIME, usedDevice: "cpu", aggregation: "gather-scatter", medianMs: 0.5, p95Ms: 0.6, samples: 3, seed: 7, hostCpu: HOST_CPU, gpuAdmission: ADMITTED },
    });
    const out = runWith(env, "bench", "--fixture", "--device", "cpu", "--steps", "3", "--coordinate", "--json");
    expect(out.status).toBe(0);
    expect(out.json().gpuAdmission).toEqual(ADMITTED);
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8")).coordinate.wait).toBe(0);
    expect(runWith(env, "bench", "--fixture", "--device", "cpu", "--steps", "3", "--coordinate").stdout)
      .toContain("gpuAdmission[1]{label,admitted,otherGpuPct,ram,attribution}:\n  clean,true,0.3,normal,verified");
  });

  it("reports host CPU conditions in JSON and in TOON before the graph", () => {
    const { env } = setup(gpuResult({ gpuLease: LEASE_SUMMARY }));
    expect(runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate", "--json").json().hostCpu).toEqual(HOST_CPU);
    const toon = runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate").stdout;
    expect(toon).toMatch(/gpuLeaseCalibration: passed\nhostCpu\[1\]\{ghz,ipc\}:\n {2}3\.74,6\.37\ngraph\[1\]/);
  });
});
