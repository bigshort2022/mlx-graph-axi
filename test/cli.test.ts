import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/four-node.json", import.meta.url));
const noPython = "/never-an-installed-mlx-graph-axi-interpreter";

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env: { ...process.env, MLX_GRAPH_AXI_PYTHON: noPython },
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  return { ...result, json: () => JSON.parse(result.stdout) };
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
