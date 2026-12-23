import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Profile } from "../src/worker/profile.js";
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

function fakePython(dir: string, reply: object) {
  const path = join(dir, "python double");
  const output = JSON.stringify(reply).replaceAll("'", "'\\''");
  writeFileSync(path, `#!/bin/sh
dir="\${0%/*}"
cat > "$dir/request.json"
printf x >> "$dir/calls"
printf '%s\\n' '${output}'
`);
  chmodSync(path, 0o700);
  return path;
}

describe("standalone CLI", () => {
  it("shows live unavailability without failing the home view", () => {
    const result = run("--json");
    expect(result.status).toBe(0);
    expect(result.json()).toMatchObject({ runtimeStatus: "unavailable" });
  });

  it.each([[], ["doctor"], ["inspect"], ["bench"], ["workloads"], ["trace"], ["diff"], ["profile"]])("provides help with no interpreter: %s", (...command) => {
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

  it("discovers operation-specific support without a Python interpreter", () => {
    const result = run("workloads", "--json");
    expect(result.status).toBe(0);
    expect(result.json().workloads).toEqual([
      { id: "attention", inputs: ["fixture"], operations: ["trace", "profile"], devices: ["gpu"] },
      { id: "gcn", inputs: ["fixture", "graph.json"], operations: ["inspect", "bench", "trace", "profile"], devices: ["cpu", "gpu"] },
    ]);
    expect(run("workloads").stdout).toContain("workloads[2]{id,inputs,operations,devices}:");
  });

  it("rejects invalid profile operands and flags before file or worker I/O", () => {
    const dir = tempDir();
    const python = fakePython(dir, { version: 2, ok: false, error: "worker must not run" });
    for (const args of [
      [],
      ["unknown", "/missing", "--device", "cpu"],
      ["attention", "--fixture", "--device", "cpu"],
      ["attention", "/missing", "--device", "gpu"],
      ["attention", "--fixture", "/missing", "--device", "gpu"],
      ["attention", "--device", "gpu"],
      ["gcn", "/missing"],
      ["gcn", "--fixture"],
      ["gcn", "--device", "cpu"],
      ["gcn", "--fixture", "/missing", "--device", "cpu"],
      ["gcn", "/missing", "/also-missing", "--device", "cpu"],
      ["gcn", "/missing", "--device", "metal"],
      ["gcn", "/missing", "--device", "cpu", "--python="],
      ["gcn", "/missing", "--device", "cpu", "--out", "x"],
      ["gcn", "/missing", "--device", "cpu", "--steps", "5"],
      ["gcn", "/missing", "--device", "cpu", "--coordinate"],
      ["gcn", "/missing", "--device", "cpu", "--wait", "0"],
      ["gcn", "/missing", "--device", "cpu", "--fixture=false"],
    ]) {
      const result = runWith({ MLX_GRAPH_AXI_PYTHON: python }, "profile", ...args, "--json");
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.json()).toMatchObject({ error: expect.any(String), suggestion: expect.any(String) });
      expect(result.json()).not.toHaveProperty("profile");
    }
    expect(existsSync(join(dir, "request.json"))).toBe(false);
  });

  it("reports unavailable profile runtime without fabricated samples", () => {
    for (const args of [
      ["gcn", "--fixture", "--device", "cpu"],
      ["attention", "--fixture", "--device", "gpu"],
    ]) {
      const result = run("profile", ...args, "--json");
      expect(result.status).toBe(1);
      expect(result.json()).toMatchObject({ error: expect.any(String), suggestion: expect.any(String) });
      expect(result.json()).not.toHaveProperty("profile");
      expect(result.json()).not.toHaveProperty("samples");
    }
  });

  it("keeps a workload name valid as a graph path", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "attention"), readFileSync(fixture));
    for (const command of ["inspect", "bench"]) {
      const result = spawnSync(process.execPath, [bin, command, "attention", "--json"], {
        cwd, encoding: "utf8", env: { ...process.env, MLX_GRAPH_AXI_PYTHON: noPython }, timeout: 5000,
      });
      const data = JSON.parse(result.stdout);
      if (command === "inspect") expect(data.benchmarkEligible).toBe(true);
      else expect(data.error).toMatch(/MLX|arm64/);
    }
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

describe.skipIf(!native)("profile output and selection", () => {
  const graphBytes = readFileSync(fixture);
  const graph = JSON.parse(graphBytes.toString("utf8"));
  const profile: Profile = {
    version: 1, workload: "gcn", device: "cpu", mlx: "0.32.5",
    revision: "a".repeat(64), input: createHash("sha256").update(graphBytes).digest("hex"),
    recordedAt: "2026-12-19T01:02:03Z",
    samples: Array.from({ length: 5 }, (_, index) => ({ buildNs: 1000 + index, evalWaitNs: 2000 + index })),
    memory: {
      baselineBytes: 100, peakBytes: 160, aboveBaselineBytes: 60, heldBytes: 140,
      releasedActiveBytes: 104, releasedCacheBytes: 32,
    },
  };

  it("profiles an eligible GCN file with its raw-byte identity on the selected device", () => {
    const dir = tempDir();
    const path = join(dir, "graph file.json");
    const customGraph = { ...graph, node_features: [[2], [3], [4], [5]] };
    const bytes = JSON.stringify(customGraph, null, 2) + "\n";
    writeFileSync(path, bytes);
    const input = createHash("sha256").update(bytes).digest("hex");
    const expected = { ...profile, input, device: "gpu" };
    const python = fakePython(dir, { version: 2, ok: true, result: expected });
    const result = run("profile", "gcn", path, "--device", "gpu", "--python", python, "--full", "--json");
    expect(result.status).toBe(0);
    expect(result.json()).toEqual({ profile: expected, help: ["mlx-graph-axi panel --help"] });
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8"))).toEqual({
      version: 2, action: "profile", workload: "gcn", device: "gpu", graph: customGraph, sha256: input,
    });
  });

  it("selects attention without a graph and preserves unavailable allocator evidence", () => {
    const dir = tempDir();
    const input = createHash("sha256").update('{"fixture":"causal-32x64-v1"}').digest("hex");
    const expected = { ...profile, workload: "attention", device: "gpu", input, memory: null };
    const python = fakePython(dir, { version: 2, ok: true, result: expected });
    const args = ["profile", "attention", "--fixture", "--device", "gpu", "--python", python];
    const result = run(...args, "--json");
    expect(result.status).toBe(0);
    expect(result.json()).toEqual({ profile: expected, help: ["mlx-graph-axi panel --help"] });
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8"))).toEqual({
      version: 2, action: "profile", workload: "attention", device: "gpu",
    });
    const toon = run(...args);
    expect(toon.status).toBe(0);
    expect(toon.stdout).toContain("workload: attention\ndevice: gpu");
    expect(toon.stdout).toContain("memory: null");
    expect(toon.stdout).not.toContain("baselineBytes");
  });

  it("reports source identity, timestamp, samples and allocator bytes in TOON", () => {
    const dir = tempDir();
    const python = fakePython(dir, { version: 2, ok: true, result: profile });
    const result = runWith({ MLX_GRAPH_AXI_PYTHON: python }, "profile", "gcn", "--fixture", "--device", "cpu");
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8"))).toEqual({
      version: 2, action: "profile", workload: "gcn", device: "cpu", graph, sha256: profile.input,
    });
    expect(result.stdout).toContain("version: 1\nworkload: gcn\ndevice: cpu\nmlx: 0.32.5");
    expect(result.stdout).toContain(`revision: ${profile.revision}\ninput: ${profile.input}`);
    expect(result.stdout).toContain('recordedAt: "2026-12-19T01:02:03Z"');
    expect(result.stdout).toContain("samples[5]{buildNs,evalWaitNs}:\n  1000,2000\n  1001,2001\n  1002,2002\n  1003,2003\n  1004,2004");
    expect(result.stdout).toContain("baselineBytes: 100\npeakBytes: 160\naboveBaselineBytes: 60\nheldBytes: 140\nreleasedActiveBytes: 104\nreleasedCacheBytes: 32");
    expect(result.stdout).toContain("help[1]: mlx-graph-axi panel --help");
    expect(result.stdout).not.toContain("medianMs");
  });

  it("rejects ineligible GCN inputs before starting Python", () => {
    const dir = tempDir();
    const input = join(dir, "no edges.json");
    writeFileSync(input, JSON.stringify({ ...graph, edge_index: [[], []] }));
    const python = fakePython(dir, { version: 2, ok: true, result: profile });
    const result = run("profile", "gcn", input, "--device", "cpu", "--python", python, "--json");
    expect(result.status).toBe(1);
    expect(result.json().error).toMatch(/at least one edge/);
    expect(result.json().suggestion).toContain("mlx-graph-axi inspect");
    expect(result.json()).not.toHaveProperty("profile");
    expect(existsSync(join(dir, "request.json"))).toBe(false);
  });

  it("does not fall back from an explicit unavailable interpreter to the environment", () => {
    const dir = tempDir();
    const python = fakePython(dir, { version: 2, ok: true, result: profile });
    const result = runWith({ MLX_GRAPH_AXI_PYTHON: python },
      "profile", "gcn", "--fixture", "--device", "cpu", "--python", noPython, "--json");
    expect(result.status).toBe(1);
    expect(result.json()).not.toHaveProperty("profile");
    expect(existsSync(join(dir, "request.json"))).toBe(false);
  });

  it("does not retry another device after a worker refusal", () => {
    const dir = tempDir();
    const error = "profile unavailable (RuntimeError); no device fallback";
    const python = fakePython(dir, { version: 2, ok: false, error });
    const result = run("profile", "gcn", "--fixture", "--device", "gpu", "--python", python, "--json");
    expect(result.status).toBe(1);
    expect(result.json().error).toContain(error);
    expect(result.json()).not.toHaveProperty("profile");
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8")).device).toBe("gpu");
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("x");
  });

  it.each([
    { device: "cpu" },
    { workload: "attention" },
    { input: "b".repeat(64) },
  ])("refuses profile evidence for another request: %s", change => {
    const dir = tempDir();
    const python = fakePython(dir, { version: 2, ok: true, result: { ...profile, device: "gpu", ...change } });
    const result = run("profile", "gcn", "--fixture", "--device", "gpu", "--python", python, "--json");
    expect(result.status).toBe(1);
    expect(result.json().error).toContain("invalid worker response");
    expect(result.json()).not.toHaveProperty("profile");
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("x");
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
