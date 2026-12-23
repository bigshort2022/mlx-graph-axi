import { TOOL } from "./cli/commands.js";
import { dispatch } from "./cli/router.js";
import { benchCommand } from "./commands/bench.js";
import { doctorCommand } from "./commands/doctor.js";
import { homeCommand } from "./commands/home.js";
import { inspectCommand } from "./commands/inspect.js";
import { panelCommand } from "./commands/panel.js";
import { workloadsCommand } from "./commands/workloads.js";
import { traceCommand } from "./commands/trace.js";
import { diffCommand } from "./commands/diff.js";
import { profileCommand } from "./commands/profile.js";

process.exitCode = await dispatch(TOOL, homeCommand, [
  doctorCommand, inspectCommand, benchCommand, panelCommand, workloadsCommand, traceCommand, diffCommand, profileCommand,
], process.argv.slice(2));
