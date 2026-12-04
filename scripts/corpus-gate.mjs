// Measurement gates over the benchmark-eligible pilot corpus (specs/corpus.md).
//   node scripts/corpus-gate.mjs correctness    worker GCN output vs a float64 reference, CPU and GPU
//   node scripts/corpus-gate.mjs repeatability  five `bench --coordinate --steps 30` processes per graph and device
// Optional `--only <regex>` limits the graphs. Run `npm run corpus:build` first (macOS arm64, locked runtime).

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repeatabilityVerdicts, withHostCpuBand } from "./corpus/lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNS = 5;
const STEPS = 30;
const DEVICES = ["cpu", "gpu"];

const gate = process.argv[2];
const vm = process.argv.includes("--vm");
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt > 0 ? new RegExp(process.argv[onlyAt + 1] ?? "") : null;
if ((gate !== "correctness" && gate !== "repeatability") || (vm && gate !== "repeatability")) {
  console.log("usage: node scripts/corpus-gate.mjs correctness|repeatability [--only <regex>] [--vm (repeatability only)]");
  process.exit(2);
}

const manifest = JSON.parse(await readFile(join(root, "corpus", "manifest.json"), "utf8"));
const graphs = manifest.graphs.filter((entry) => entry.inspect?.benchmarkEligible && (!only || only.test(entry.id)));
for (const entry of graphs) {
  entry.path = join(root, ".corpus", "graphs", `${entry.id}.json`);
  const bytes = existsSync(entry.path) ? await readFile(entry.path) : null;
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
    console.log(`error: ${entry.id} is missing or differs from the manifest; run 'npm run corpus:build'`);
    process.exit(1);
  }
}

function run(command, args, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => resolve({ code: 1, stdout: "", stderr: error.message }));
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
  });
}

if (gate === "correctness") {
  const python = process.env.MLX_GRAPH_AXI_PYTHON ?? join(root, ".venv", "bin", "python");
  let failures = 0;
  for (const device of DEVICES) {
    const result = await run(python, [
      join(root, "scripts", "corpus", "reference.py"), join(root, "dist", "worker"), device, ...graphs.map((g) => g.path),
    ]);
    const rows = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    if (rows.length !== graphs.length) {
      console.log(`error: ${device}: reference checked ${rows.length} of ${graphs.length} graphs: ${result.stderr.trim().slice(-800)}`);
      failures++;
      continue;
    }
    const bad = rows.filter((row) => !row.pass);
    failures += bad.length;
    for (const row of bad) console.log(`fail: ${row.graph} ${device}: worst error ${row.worstFirst.toFixed(3)}/${row.worstLast.toFixed(3)} of tolerance`);
    const worstSeen = Math.max(...rows.flatMap((row) => [row.worstFirst, row.worstLast]));
    console.log(`correctness ${device} (${rows[0].aggregation}): ${rows.length - bad.length}/${rows.length} graphs within tolerance; ` +
      `worst error ${worstSeen.toFixed(3)} of tolerance`);
  }
  process.exit(failures === 0 ? 0 : 1);
}

if (vm) {
  const probe = await run("colima", ["ssh", "--", "python3", "-c",
    "import json,pathlib;print(json.dumps({'linux':pathlib.Path('/proc/stat').is_file(),'cgroupV2':pathlib.Path('/sys/fs/cgroup/cgroup.controllers').exists()}))"]);
  let guest;
  try { guest = JSON.parse(probe.stdout); } catch {}
  if (probe.code !== 0 || guest?.linux !== true || guest?.cgroupV2 !== true) {
    console.error("error: --vm requires an already-running Colima Linux guest with Python 3 and cgroup v2; check colima status");
    process.exit(1);
  }
}

const bin = join(root, "bin", "mlx-graph-axi.js");
const gpuAxi = process.env.MLX_GRAPH_AXI_GPU_AXI ?? "gpu-axi";
const preflight = await run(gpuAxi, ["admit", "--json"]);
let admission;
try {
  admission = JSON.parse(preflight.stdout);
} catch {
  admission = null;
}
if (admission?.label !== "clean") {
  const top = admission?.topOther?.[0];
  console.log(`error: this Mac is not quiet: gpu-axi admit reports ${admission?.label ?? `no result (exit ${preflight.code})`}` +
    (admission?.reasons?.length ? ` (${admission.reasons.join(", ")})` : "") +
    (top ? `; top other GPU user ${top.process} pid ${top.pid} at ${top.gpuPct}%` : ""));
  console.log("suggestion: rerun when 'gpu-axi admit' reports clean, for example with the display asleep");
  process.exit(1);
}
const runs = [];
const started = new Date();
const reportDir = join(root, ".corpus", "gate");
const stamp = started.toISOString().replaceAll(":", "-");
const activityDir = join(reportDir, `activity-${stamp}`);
await mkdir(activityDir, { recursive: true });
const journalPath = join(reportDir, `repeatability-${stamp}.jsonl`);
await appendFile(journalPath, `${JSON.stringify({
  event: "gate-start", started: started.toISOString(), steps: STEPS, rounds: RUNS, vm: vm ? "colima" : null,
  graphs: graphs.map((entry) => entry.id), devices: DEVICES,
})}\n`, { flag: "wx" });
console.log(`journal: ${journalPath}`);
async function recordRun(run) {
  const { activity, ...record } = run;
  await appendFile(journalPath, `${JSON.stringify({ event: "run-result", at: new Date().toISOString(), run: record })}\n`);
  runs.push(run);
  if (run.error !== undefined) console.log(`fail-run: round ${run.round} ${run.graph} ${run.device}: ${run.error}`);
}
for (let round = 1; round <= RUNS; round++) {
  // Rounds, not five back-to-back runs, so a graph's runs are spread over the whole gate.
  for (const entry of graphs) {
    for (const device of DEVICES) {
      await appendFile(journalPath, `${JSON.stringify({
        event: "run-start", at: new Date().toISOString(), round, graph: entry.id, device,
      })}\n`);
      const args = [bin, "bench", entry.path, "--device", device, "--steps", String(STEPS), "--coordinate", "--json"];
      if (device === "gpu") args.push("--wait", "60");
      const activityPath = join(activityDir, `${entry.id}-${device}-r${round}.json`);
      const result = await run(process.execPath, args, {
        ...process.env, MLX_GRAPH_AXI_ACTIVITY_PATH: activityPath, MLX_GRAPH_AXI_VM_COLIMA: vm ? "1" : "0",
      });
      let reply;
      try {
        reply = JSON.parse(result.stdout);
      } catch {
        reply = { error: `no JSON from bench (exit ${result.code}): ${result.stderr.trim().slice(-300)}` };
      }
      if (result.code !== 0 || reply.error !== undefined) {
        await recordRun({ round, graph: entry.id, device, error: [reply.code, reply.error].filter(Boolean).join(": ") });
        continue;
      }
      let activity;
      try {
        activity = JSON.parse(await readFile(activityPath, "utf8"));
        if (activity.version !== 1 || activity.passes?.length !== STEPS) throw new Error("invalid activity capture");
        if (vm && activity.vm?.status !== "measured") throw new Error("missing VM activity capture");
      } catch (error) {
        await recordRun({ round, graph: entry.id, device, error: `process activity: ${error.message}` });
        continue;
      }
      const condition = device === "gpu" ? reply.gpuLease : reply.gpuAdmission;
      await recordRun({
        round, graph: entry.id, device, label: condition.label, otherGpuPct: condition.otherGpuPct ?? null,
        meanMHz: condition.meanMHz ?? null, deviceActivePct: condition.deviceActivePct ?? null,
        hostCpuGhz: reply.hostCpu.ghz, hostCpuIpc: reply.hostCpu.ipc, medianMs: reply.medianMs, p95Ms: reply.p95Ms,
        condition, activityPath, activity,
      });
    }
  }
  console.log(`round ${round}/${RUNS}: ${runs.length} runs, ${runs.filter((r) => r.error === undefined && r.label !== "clean").length} not clean, ` +
    `${runs.filter((r) => r.error !== undefined).length} failed`);
}

const verdicts = repeatabilityVerdicts(runs, RUNS);
const reportPath = join(reportDir, `repeatability-${stamp}.json`);
await writeFile(reportPath, `${JSON.stringify({ started: started.toISOString(), instrumented: true, vm: vm ? "colima" : null, steps: STEPS, runs: withHostCpuBand(runs), verdicts }, null, 1)}\n`);

for (const verdict of verdicts.filter((v) => !v.pass)) {
  console.log(`fail: ${verdict.graph} ${verdict.device}: ${verdict.reasons.join("; ")} ` +
    `(${verdict.judged} judged, ${verdict.outOfBand} out of band; in-band medians ${verdict.minMs?.toFixed(3)}–${verdict.maxMs?.toFixed(3)} ms)`);
}
for (const device of DEVICES) {
  const mine = verdicts.filter((v) => v.device === device);
  const spreads = mine.map((v) => v.spread).filter((s) => s !== null).sort((a, b) => a - b);
  console.log(`repeatability ${device}: ${mine.filter((v) => v.pass).length}/${mine.length} graphs pass; ` +
    `${mine.reduce((n, v) => n + v.judged, 0)} runs judged, ${mine.reduce((n, v) => n + v.outOfBand, 0)} out of band; ` +
    `in-band spread median ${(100 * spreads[Math.floor(spreads.length / 2)]).toFixed(1)}%, max ${(100 * spreads.at(-1)).toFixed(1)}%`);
}
console.log(`report: ${reportPath}`);
process.exit(verdicts.every((v) => v.pass) ? 0 : 1);
