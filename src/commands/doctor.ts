import type { Parsed } from "../cli/args.js";
import { doctorSpec, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitKV, emitList } from "../output/toon.js";
import { probeRuntime, type Runtime } from "../worker/run.js";

export function pythonOption(parsed: Parsed): string | undefined {
  const python = parsed.flags.python as string | undefined;
  if (python === "") throw new UsageError("--python requires a nonempty path", "pass --python .venv/bin/python");
  return python;
}

export function runtimeToon(runtime: Runtime): string[] {
  return [
    emitList("runtime", [runtime], ["pythonVersion", "mlxVersion", "graphVersion", "clusterVersion"]),
    emitKV([["pythonPath", runtime.pythonPath], ["cpu", runtime.cpu], ["gpu", runtime.gpu], ["hardware", runtime.hardware], ["os", runtime.os]]),
  ];
}

export const doctorCommand: CommandModule = {
  spec: doctorSpec,
  async run(parsed) {
    const runtime = await probeRuntime(pythonOption(parsed));
    respond(parsed, runtime, [
      `${TOOL} inspect --fixture`,
      `${TOOL} bench --fixture --device ${runtime.gpu ? "gpu" : "cpu"} --steps 5`,
    ], () => runtimeToon(runtime));
    return 0;
  },
};
