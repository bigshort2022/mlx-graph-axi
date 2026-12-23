import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createInterface } from "node:readline";

const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), "mlx graph package "));
const npm = process.env.npm_execpath;
assert.ok(npm, "Run this check through npm run test:package");

function run(command, args, cwd, env = process.env, status = 0) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

try {
  // prepack must produce the build; no separate build step may hide a broken hook.
  run(process.execPath, [npm, "pack", "--pack-destination", temporary], root);
  const archives = readdirSync(temporary).filter((name) => name.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  const prefix = join(temporary, "installed");
  run(process.execPath, [npm, "install", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", join(temporary, archives[0])], temporary);
  const installed = join(prefix, "node_modules", "mlx-graph-axi");
  // These are part of the distribution contract, including the native worker's imports.
  for (const file of ["LICENSE", "pyproject.toml", "uv.lock", "skills/mlx-graph-axi/SKILL.md",
    "dist/worker/graph.py", "dist/worker/coordination.py", "dist/worker/activity.py",
    "dist/worker/graph_diff.py", "dist/worker/profiling.py", "dist/worker/trace.py",
    "dist/worker/process_commands.py", "dist/worker/linux_activity.py", "dist/worker/vm_activity.py",
    "dist/worker/process_sampler.py", "dist/worker/monitor.py", "dist/panel/public/index.html", "dist/panel/public/app.js",
    "dist/panel/public/admin.js", "dist/panel/public/topology.js", "dist/panel/public/profile.js"]) {
    accessSync(join(installed, file));
  }
  const bin = join(prefix, "node_modules", ".bin", "mlx-graph-axi");
  const env = { ...process.env, MLX_GRAPH_AXI_PYTHON: join(temporary, "missing-python") };
  for (const command of [[], ["doctor"], ["inspect"], ["bench"], ["panel"], ["workloads"], ["trace"], ["profile"], ["diff"]]) {
    const help = run(bin, [...command, "--help"], temporary, env);
    assert.match(help, /examples\[/);
  }
  const discovery = JSON.parse(run(bin, ["workloads", "--json"], temporary, env));
  assert.deepEqual(discovery.workloads.map(row => row.id), ["attention", "gcn"]);
  for (const workload of discovery.workloads) assert.ok(workload.operations.includes("profile"));
  for (const [revision, label] of [["base", "Square"], ["candidate", "Negative"]]) {
    const dir = join(temporary, revision);
    mkdirSync(dir);
    const dot = `digraph {
{ rank=source; "x"; }
{ 1 [label ="${label}", shape=rectangle]; }
"x" -> 1
{ rank=sink; "y"; }
1 -> "y"
}
`;
    writeFileSync(join(dir, "graph.dot"), dot);
    writeFileSync(join(dir, "capture.json"), JSON.stringify({
      schema_version: 1, revision, workload: "unary", device: "cpu", mlx_version: "0.32.5",
      capture_point: "pre-eval", inputs_sha256: "1".repeat(64), dot_sha256: createHash("sha256").update(dot).digest("hex"),
      anchors: ["x", "y"], selected_outputs: { y: { dtype: "float32", shape: [1] } },
    }));
  }
  const diff = JSON.parse(run(bin, ["diff", "base", "candidate", "--python", "python3", "--json"], temporary, env));
  assert.equal(diff.status, "changed");
  assert.deepEqual(diff.changes.nodes_changed, [{ path: "y/producer:0", before: "Square", after: "Negative" }]);
  const graph = JSON.parse(run(bin, ["inspect", "--fixture", "--json"], temporary, env));
  assert.deepEqual(
    [graph.nodes, graph.edges, graph.features, graph.isolatedNodes, graph.benchmarkEligible, graph.benchmarkReasons],
    [4, 4, 2, 1, true, []],
  );
  const fileGraph = JSON.parse(run(bin, ["inspect", join(installed, "fixtures/four-node.json"), "--json"], temporary, env));
  assert.equal(fileGraph.sha256, graph.sha256);
  for (const command of [["doctor"], ["bench", "--fixture"]]) {
    const failure = JSON.parse(run(bin, [...command, "--json"], temporary, env, 1));
    assert.equal(typeof failure.error, "string");
    assert.equal(typeof failure.suggestion, "string");
    assert.equal(Object.hasOwn(failure, "medianMs"), false);
  }
  for (const showCapture of [false, true]) {
    const args = ["panel", "--no-open", "--json"];
    if (showCapture) args.push("--show-capture", "--session-dir", join(temporary, "base"), "--python", "python3");
    const panel = spawn(bin, args, { cwd: temporary, env, stdio: ["ignore", "pipe", "pipe"] });
    const lines = createInterface({ input: panel.stdout });
    const deadline = setTimeout(() => panel.kill("SIGTERM"), 10_000);
    try {
      const startup = await Promise.race([
        once(lines, "line").then(([line]) => JSON.parse(line)),
        once(panel, "exit").then(() => { throw new Error("Packaged panel exited before startup"); }),
      ]);
      // A reader deferred to the first HTTP request would see an invalid bundle.
      if (showCapture) writeFileSync(join(temporary, "base", "capture.json"), "{}");
      const url = new URL(startup.url);
      const headers = { authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}` };
      assert.equal((await fetch(url.origin)).status, 200);
      const snapshot = await fetch(`${url.origin}/api/snapshot`, { headers });
      assert.equal(snapshot.status, 200);
      const state = await snapshot.json();
      assert.equal(state.version, 1);
      assert.equal(Object.hasOwn(state, "topology"), false);
      if (showCapture) {
        const topologyURL = `${url.origin}/api/topology`;
        assert.equal((await fetch(topologyURL)).status, 401);
        const loadTopology = async () => {
          const response = await fetch(topologyURL, { headers });
          assert.equal(response.status, 200);
          return response.json();
        };
        const view = await loadTopology();
        assert.deepEqual(view.nodes.map(node => node.label).sort(), ["Square", "x", "y"]);
        const serialized = JSON.stringify(view);
        assert.equal(serialized.includes(temporary), false);
        assert.equal(serialized.includes("digraph"), false);
        writeFileSync(join(temporary, "base", "graph.dot"), "changed after start");
        assert.deepEqual(await loadTopology(), view);
      }
    } finally {
      clearTimeout(deadline);
      lines.close();
      if (panel.exitCode === null && panel.signalCode === null) {
        const exited = once(panel, "exit"); panel.kill("SIGTERM"); await exited;
      }
    }
  }
  console.log("package: installed help, workloads, inspection, offline diff, runtime diagnostics, native payload, panel and capture passed");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
