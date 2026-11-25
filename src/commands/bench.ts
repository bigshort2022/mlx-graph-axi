import { BENCH_WORKLOAD, benchSpec, MAX_STEPS, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { loadGraph } from "../graph/input.js";
import { AxiError, UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitKV, emitList } from "../output/toon.js";
import { benchmark } from "../worker/run.js";
import { pythonOption, runtimeToon } from "./doctor.js";
import { graphOperand, graphSource } from "./inspect.js";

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
    const { graph, sha256, nodes, edges, features, benchmarkReasons } = await loadGraph(path);
    if (benchmarkReasons.length > 0) {
      throw new AxiError(`graph is not benchmark eligible: ${benchmarkReasons.join("; ")}`, `${TOOL} inspect ${graphOperand(path)}`);
    }
    const measured = await benchmark(python, graph, requestedDevice, steps);
    const timing = { usedDevice: measured.usedDevice, samples: measured.samples, medianMs: measured.medianMs, p95Ms: measured.p95Ms };
    respond(parsed, { workload: BENCH_WORKLOAD, requestedDevice, ...measured, sha256, nodes, edges, features }, [
      `${TOOL} inspect ${graphOperand(path)}`,
      `${TOOL} doctor --json`,
    ], () => [
      emitKV([["workload", BENCH_WORKLOAD], ["requestedDevice", requestedDevice], ["aggregation", measured.aggregation], ["seed", measured.seed]]),
      emitList("timing", [timing], ["usedDevice", "samples", "medianMs", "p95Ms"]),
      emitList("graph", [{ nodes, edges, features, sha256 }], ["nodes", "edges", "features", "sha256"]),
      ...runtimeToon(measured.runtime),
    ]);
    return 0;
  },
};
