import { TOOL, workloadsSpec } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { workloads } from "../cli/workloads.js";
import { respond } from "../output/report.js";
import { emitList } from "../output/toon.js";

export const workloadsCommand: CommandModule = {
  spec: workloadsSpec,
  run(parsed) {
    respond(parsed, { workloads }, [`${TOOL} trace --help`, `${TOOL} bench --help`], () => [
      emitList("workloads", workloads.map(({ id, inputs, operations, devices }) => ({
        id, inputs: inputs.join("|"), operations: operations.join("|"), devices: devices.join("|"),
      })), ["id", "inputs", "operations", "devices"]),
    ]);
    return 0;
  },
};
