import { TOOL } from "./cli/commands.js";
import { dispatch } from "./cli/router.js";
import { benchCommand } from "./commands/bench.js";
import { doctorCommand } from "./commands/doctor.js";
import { homeCommand } from "./commands/home.js";
import { inspectCommand } from "./commands/inspect.js";

process.exitCode = await dispatch(TOOL, homeCommand, [doctorCommand, inspectCommand, benchCommand], process.argv.slice(2));
