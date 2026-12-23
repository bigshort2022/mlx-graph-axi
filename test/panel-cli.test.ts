import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit"); child.kill("SIGTERM"); await exited;
  }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
function run(...args: string[]) {
  return spawnSync(process.execPath, [bin, "panel", ...args, "--json"], { encoding: "utf8", timeout: 3000 });
}
async function launch(...args: string[]) {
  const cwd = await mkdtemp(join(tmpdir(), "panel-cli-")); dirs.push(cwd);
  const child = spawn(process.execPath, [bin, "panel", "--no-open", "--json", "--python", "/missing-python", ...args], {
    cwd, env: { ...process.env, MLX_GRAPH_AXI_GPU_AXI: "/missing-gpu-axi" }, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, "line"); lines.close();
  return { child, startup: JSON.parse(line) };
}

describe("panel CLI", () => {
  it.each(["MLX_GRAPH_AXI_GPU_AXI", "GPU_AXI_HELPER"])("refuses --shared-gpu with %s", key => {
    const result = spawnSync(process.execPath, [bin, "panel", "--shared-gpu", "--no-open", "--json"], {
      env: { ...process.env, [key]: "/private/SECRET_SENTINEL" }, encoding: "utf8", timeout: 3000,
    });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).error).toContain("override");
    expect(result.stdout).not.toContain("SECRET_SENTINEL");
  });

  it.each(["-1", "80", "1023", "65536", "1.2", "x", "00"])("rejects invalid port %s before I/O", port => {
    const result = run("--port", port);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).error).toContain("--port");
  });
  it("provides help with no Python and rejects unsupported controls", () => {
    const help = run("--help", "--python", "/missing-python");
    expect(help.status).toBe(0);
    expect(JSON.parse(help.stdout).summary).toContain("read-only");
    expect(run("--kill", "123").status).toBe(2);
    expect(run("--host", "0.0.0.0").status).toBe(2);
  });
  it("requires an explicit capture root before opening a panel", () => {
    const result = run("--show-capture", "--no-open");
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).error).toContain("--session-dir");
  });
  it.each([false, true])("keeps telemetry available without Python (show capture: %s)", async showCapture => {
    const directory = await mkdtemp(join(tmpdir(), "panel-capture-"));
    dirs.push(directory);
    const dot = `digraph {
{ rank=source; "x"; }
{ 1 [label ="Square", shape=rectangle]; }
"x" -> 1
{ rank=sink; "y"; }
1 -> "y"
}
`;
    await writeFile(join(directory, "graph.dot"), dot);
    await writeFile(join(directory, "capture.json"), JSON.stringify({
      schema_version: 1, revision: "base", workload: "unary", device: "cpu", mlx_version: "0.32.5",
      capture_point: "pre-eval", inputs_sha256: "1".repeat(64), dot_sha256: createHash("sha256").update(dot).digest("hex"),
      anchors: ["x", "y"], selected_outputs: { y: { dtype: "float32", shape: [1] } },
    }));
    const { startup } = await launch("--session-dir", directory, ...(showCapture ? ["--show-capture"] : []));
    const url = new URL(startup.url);
    const headers = { authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}` };
    const topology = await fetch(`${url.origin}/api/topology`, { headers });
    expect(topology.status).toBe(showCapture ? 422 : 404);
    const failure = await topology.json();
    expect(failure).toEqual({ error: expect.any(String) });
    expect(JSON.stringify(failure)).not.toMatch(/missing-python|panel-capture-|Traceback/);
    const snapshot = await fetch(`${url.origin}/api/snapshot`, { headers });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toMatchObject({
      sources: expect.arrayContaining([expect.objectContaining({ id: "host" })]),
    });
  });
  it("rejects an explicit inaccessible session directory without leaking it", () => {
    const result = run("--session-dir", "/nonexistent-secret-sentinel-panel");
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("nonexistent-secret-sentinel");
  });
  it("starts without default artifacts/Python and shuts down after SIGINT", async () => {
    const { child, startup } = await launch();
    expect(startup).toMatchObject({ pid: child.pid, sessionDirectoryAvailable: false, sources: ["host", "processes", "gpu"] });
    const url = new URL(startup.url);
    expect(url.hostname).toBe("127.0.0.1");
    expect(new URLSearchParams(url.hash.slice(1)).get("token")).toMatch(/^[a-f0-9]{64}$/);
    expect((await fetch(url.origin)).status).toBe(200);
    const exited = once(child, "exit"); child.kill("SIGINT");
    expect((await exited)[0]).toBe(0);
    await expect(fetch(url.origin)).rejects.toThrow();
  });
  it("fails on an occupied explicit port instead of silently rebinding", async () => {
    const { startup } = await launch();
    const result = run("--port", new URL(startup.url).port, "--no-open");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain("port");
  });
});
