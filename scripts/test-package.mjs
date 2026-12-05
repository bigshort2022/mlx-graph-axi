import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
    "dist/worker/process_commands.py", "dist/worker/linux_activity.py", "dist/worker/vm_activity.py"]) {
    accessSync(join(installed, file));
  }
  const bin = join(prefix, "node_modules", ".bin", "mlx-graph-axi");
  const env = { ...process.env, MLX_GRAPH_AXI_PYTHON: join(temporary, "missing-python") };
  for (const command of [[], ["doctor"], ["inspect"], ["bench"]]) {
    const help = run(bin, [...command, "--help"], temporary, env);
    assert.match(help, /examples\[/);
  }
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
  console.log("package: installed CLI help, fixture inspection, runtime diagnostics, and native payload passed");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
