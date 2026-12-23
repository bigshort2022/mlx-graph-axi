import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const native = process.platform === "darwin" && process.arch === "arm64";
let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "mlx trace ")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [bin, "trace", ...args, "--json"], {
    cwd, timeout: 5000, encoding: "utf8", env: { ...process.env, MLX_GRAPH_AXI_PYTHON: join(cwd, "missing") },
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  return { status: result.status, data: JSON.parse(result.stdout) };
}

it.each([
  ["./run.py", "--fixture", "--device", "gpu"], ["constructor", "--fixture", "--device", "gpu"],
  ["attention", "missing.json", "--device", "gpu"], ["attention", "--fixture", "--device", "cpu"],
  ["gcn", "missing.json"], ["gcn", "--device", "cpu"], ["gcn", "missing.json", "--device", "cpu", "--fixture"],
  ["gcn", "missing.json", "--device", "gpu", "--steps", "2"], ["gcn", "missing.json", "--device", "gpu", "--coordinate"],
])("rejects invalid input before opening files: %s", (...args) => {
  expect(run(...args, "--out", "capture").status).toBe(2);
  expect(existsSync(join(cwd, "capture"))).toBe(false);
});

it("requires an explicit fresh destination and refuses an ineligible graph before Python selection", () => {
  expect(run("gcn", "--fixture", "--device", "cpu").status).toBe(2);
  writeFileSync(join(cwd, "data"), JSON.stringify({ schema_version: 1, num_nodes: 2,
    node_features: [[0], [1]], edge_index: [[0], [1]] }));
  const result = run("gcn", "data", "--device", "cpu", "--out", "capture");
  expect(result.status).toBe(1);
  expect(result.data.error).toMatch(/reverse edge/);
  expect(existsSync(join(cwd, "capture"))).toBe(false);
});

const attention = ["attention", "--fixture", "--device", "gpu", "--out", "capture"];
it("does not publish metadata for a missing interpreter", () => {
  const result = run(...attention);
  expect(result.status).toBe(1);
  expect(result.data).not.toHaveProperty("dot_sha256");
  expect(existsSync(join(cwd, "capture", "capture.json"))).toBe(false);
});

describe.skipIf(!native)("private capture publication", () => {
  function worker(body: string) {
    const python = join(cwd, "python");
    writeFileSync(python, `#!/bin/sh\ncat >/dev/null\ntouch ran\n${body}\n`, { mode: 0o700 });
    return run(...attention, "--python", python, "--full");
  }

  it("refuses a symlink without starting the worker or changing its target", () => {
    writeFileSync(join(cwd, "capture.json"), "untouched");
    symlinkSync(cwd, join(cwd, "capture"));
    expect(worker("exit 1").status).toBe(1);
    expect(existsSync(join(cwd, "ran"))).toBe(false);
    expect(readFileSync(join(cwd, "capture.json"), "utf8")).toBe("untouched");
  });

  it("surfaces a Metal refusal without retrying or leaking native diagnostics", () => {
    const result = worker(`echo call >> attempts
echo 'private tensor diagnostic' >&2
echo '{"version":2,"ok":false,"error":"GPU (Metal) unavailable; no device fallback"}'
exit 1`);
    expect(result.status).toBe(1);
    expect(result.data.error).toContain("GPU (Metal) unavailable");
    expect(JSON.stringify(result.data)).not.toContain("private tensor");
    expect(readFileSync(join(cwd, "attempts"), "utf8")).toBe("call\n");
    expect(existsSync(join(cwd, "capture", "capture.json"))).toBe(false);
  });

  it("does not certify a partial export or reuse an interrupted directory", () => {
    const result = worker("echo partial > capture/graph.dot\nexit 1");
    expect(result.status).toBe(1);
    expect(existsSync(join(cwd, "capture", "capture.json"))).toBe(false);
    expect(worker("echo overwrite > capture/graph.dot").status).toBe(1);
    expect(readFileSync(join(cwd, "capture", "graph.dot"), "utf8")).toBe("partial\n");
  });

  it("does not publish a successful response for different DOT bytes", () => {
    const capture = {
      schema_version: 1, workload: "attention-v1", device: "gpu", mlx_version: "0.32.5",
      revision: "a".repeat(64), inputs_sha256: "b".repeat(64), dot_sha256: "c".repeat(64),
      capture_point: "post-forward-pre-eval", anchors: ["attention", "query", "key", "value", "causal_mask"],
      selected_outputs: { attention: { shape: [1, 1, 32, 64], dtype: "float32" } },
    };
    const result = { capture, runtime: { pythonVersion: "3.12.13", mlxVersion: "0.32.5" } };
    const response = worker(`echo unexpected > capture/graph.dot\necho '${JSON.stringify({ version: 2, ok: true, result })}'`);
    expect(response.status).toBe(1);
    expect(response.data.error).toMatch(/digest/i);
    expect(existsSync(join(cwd, "capture", "capture.json"))).toBe(false);
  });
});
