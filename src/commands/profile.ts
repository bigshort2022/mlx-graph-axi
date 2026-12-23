import type { Parsed } from "../cli/args.js";
import { profileSpec, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { loadGraph } from "../graph/input.js";
import { AxiError, UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitKV, emitList } from "../output/toon.js";
import type { ProfileRequest } from "../worker/profile.js";
import { runProfile } from "../worker/run.js";
import { pythonOption } from "./doctor.js";
import { graphOperand, graphSource } from "./inspect.js";

async function profileRequest(parsed: Parsed): Promise<ProfileRequest> {
  const [workload, ...positionals] = parsed.positionals;
  const { device, fixture } = parsed.flags;
  const help = `${TOOL} profile --help`;
  if (workload !== "gcn" && workload !== "attention") {
    throw new UsageError("unknown profile workload", `${TOOL} workloads`);
  }
  if (device !== "cpu" && device !== "gpu") throw new UsageError("profile requires --device", help);
  if (workload === "attention") {
    if (device !== "gpu" || fixture !== true || positionals.length) {
      throw new UsageError("attention accepts only --fixture --device gpu", help);
    }
    return { action: "profile", workload, device };
  }
  const path = graphSource({ ...parsed, positionals }, profileSpec.name);
  const { graph, sha256, benchmarkReasons } = await loadGraph(path);
  if (benchmarkReasons.length) {
    throw new AxiError(`graph is not profile eligible: ${benchmarkReasons.join("; ")}`, `${TOOL} inspect ${graphOperand(path)}`);
  }
  return { action: "profile", workload, device, graph, sha256 };
}

export const profileCommand: CommandModule = {
  spec: profileSpec,
  async run(parsed) {
    const python = pythonOption(parsed);
    const request = await profileRequest(parsed);
    const profile = await runProfile(python, request);
    respond(parsed, { profile }, [`${TOOL} panel --help`], () => {
      const { samples, memory, ...metadata } = profile;
      return [
        emitKV(Object.entries(metadata)),
        emitList("samples", samples, ["buildNs", "evalWaitNs"]),
        memory === null ? emitKV([["memory", null]]) : emitKV(Object.entries(memory)),
      ];
    });
    return 0;
  },
};
