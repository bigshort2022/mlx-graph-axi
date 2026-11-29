import type { Parsed } from "../cli/args.js";
import { BENCH_WORKLOAD, benchSpec, MAX_STEPS, MAX_WAIT_SECONDS, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { loadGraph } from "../graph/input.js";
import { coordinationToon, measuredLabel } from "../output/coordination.js";
import { AxiError, UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitKV, emitList } from "../output/toon.js";
import { resolveGpuAxi } from "../worker/gpu-axi.js";
import { benchmark, type Benchmark } from "../worker/run.js";
import { pythonOption, runtimeToon } from "./doctor.js";
import { graphOperand, graphSource } from "./inspect.js";

/** gpu-axi codes that a waiting claim can clear (specs/commands.md). */
const WAITABLE = new Set(["GPU_CONTENDED", "GPU_UNKNOWN", "LEASE_ACTIVE", "WAIT_TIMEOUT"]);

function waitOption(parsed: Parsed, device: "cpu" | "gpu"): number {
  const raw = parsed.flags.wait;
  if (raw === undefined) return 0;
  if (parsed.flags.coordinate !== true || device !== "gpu") {
    throw new UsageError("--wait needs --coordinate --device gpu", `${TOOL} bench --help`);
  }
  if (!/^(0|[1-9]\d*)$/.test(String(raw)) || Number(raw) > MAX_WAIT_SECONDS) {
    throw new UsageError(`--wait must be an integer from 0 to ${MAX_WAIT_SECONDS}`, `${TOOL} bench --help`);
  }
  return Number(raw);
}

export const benchCommand: CommandModule = {
  spec: benchSpec,
  async run(parsed) {
    const path = graphSource(parsed, benchSpec.name);
    const python = pythonOption(parsed);
    const rawSteps = String(parsed.flags.steps);
    const steps = Number(rawSteps);
    if (!/^[1-9]\d*$/.test(rawSteps) || steps > MAX_STEPS) {
      throw new UsageError(`--steps must be an integer from 1 to ${MAX_STEPS}`, `${TOOL} bench --help`);
    }
    const requestedDevice = parsed.flags.device === "cpu" ? "cpu" : "gpu";
    const wait = waitOption(parsed, requestedDevice);
    const { graph, sha256, nodes, edges, features, benchmarkReasons } = await loadGraph(path);
    if (benchmarkReasons.length > 0) {
      throw new AxiError(`graph is not benchmark eligible: ${benchmarkReasons.join("; ")}`, `${TOOL} inspect ${graphOperand(path)}`);
    }
    const operand = graphOperand(path);
    const rerun = `${TOOL} bench ${operand} --device ${requestedDevice} --coordinate${requestedDevice === "gpu" ? " --wait 60" : ""}`;
    const coordinate = parsed.flags.coordinate === true
      ? { gpuAxi: await resolveGpuAxi(), wait, purpose: `${TOOL} bench ${requestedDevice} sha256:${sha256.slice(0, 12)} steps:${steps}` }
      : undefined;
    let measured: Benchmark;
    try {
      measured = await benchmark(python, graph, requestedDevice, steps, coordinate);
    } catch (error) {
      if (error instanceof AxiError && error.code !== undefined && WAITABLE.has(error.code)) error.suggestion = rerun;
      throw error;
    }
    const timing = { usedDevice: measured.usedDevice, samples: measured.samples, medianMs: measured.medianMs, p95Ms: measured.p95Ms };
    const label = measuredLabel(measured);
    const help = [`${TOOL} inspect ${operand}`, `${TOOL} doctor --json`];
    respond(parsed, { workload: BENCH_WORKLOAD, requestedDevice, ...measured, sha256, nodes, edges, features },
      label === undefined || label === "clean" ? help : ["gpu-axi status", rerun, ...help], () => [
        emitKV([["workload", BENCH_WORKLOAD], ["requestedDevice", requestedDevice], ["aggregation", measured.aggregation], ["seed", measured.seed]]),
        emitList("timing", [timing], ["usedDevice", "samples", "medianMs", "p95Ms"]),
        ...coordinationToon(measured),
        emitList("hostCpu", [measured.hostCpu], ["ghz", "ipc"]),
        emitList("graph", [{ nodes, edges, features, sha256 }], ["nodes", "edges", "features", "sha256"]),
        ...runtimeToon(measured.runtime),
      ]);
    return 0;
  },
};
