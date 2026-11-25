import { createRequire } from "node:module";
import { homeSpec, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { AxiError, errorData } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitKV, print } from "../output/toon.js";
import { probeRuntime } from "../worker/run.js";
import { pythonOption, runtimeToon } from "./doctor.js";

export const homeCommand: CommandModule = {
  spec: homeSpec,
  async run(parsed) {
    if (parsed.flags.version) {
      const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };
      print(parsed.flags.json ? JSON.stringify({ version }) : emitKV([[TOOL, version]]));
      return 0;
    }
    const python = pythonOption(parsed);
    let runtime;
    try {
      runtime = await probeRuntime(python);
    } catch (err) {
      if (!(err instanceof AxiError)) throw err;
      const { error, suggestion } = errorData(err, !!parsed.flags.full);
      const state = { runtimeStatus: "unavailable", reason: error, suggestion };
      respond(parsed, state, [`${TOOL} doctor`, `${TOOL} inspect --fixture`], () => [emitKV(Object.entries(state))]);
      return 0;
    }
    respond(parsed, { runtimeStatus: "ready", ...runtime }, [
      `${TOOL} inspect --fixture`,
      `${TOOL} bench --fixture --device ${runtime.gpu ? "gpu" : "cpu"} --steps 5`,
    ], () => ["runtimeStatus: ready", ...runtimeToon(runtime)]);
    return 0;
  },
};
