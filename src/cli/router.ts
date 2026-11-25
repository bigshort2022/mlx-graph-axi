import type { CommandSpec } from "./spec.js";
import { parseArgs } from "./args.js";
import type { Parsed } from "./args.js";
import { helpData, renderHelp } from "./help.js";
import { AxiError, errorData, UsageError } from "../output/errors.js";
import { emitKV, emitList, print } from "../output/toon.js";

export interface CommandModule {
  spec: CommandSpec;
  run(parsed: Parsed): number | Promise<number>;
}

export async function dispatch(tool: string, root: CommandModule, commands: CommandModule[], argv: string[]): Promise<number> {
  const end = argv.indexOf("--");
  const flags = end < 0 ? argv : argv.slice(0, end);
  const json = flags.includes("--json");
  try {
    const first = argv[0];
    const hasCommand = first !== undefined && !first.startsWith("-");
    const mod = hasCommand ? commands.find(({ spec }) => spec.name === first) : root;
    if (!mod) {
      throw new UsageError(`unknown command '${first}'`, `valid commands: ${commands.map(c => c.spec.name).join(", ")}`);
    }
    const parsed = parseArgs(hasCommand ? argv.slice(1) : argv, mod.spec);
    if (parsed.help) {
      const rows = commands.map(({ spec }) => ({ command: spec.name, summary: spec.summary }));
      print(json
        ? JSON.stringify({ ...helpData(tool, mod.spec), ...(hasCommand ? {} : { commands: rows }) })
        : [renderHelp(tool, mod.spec), ...(hasCommand ? [] : [emitList("commands", rows, ["command", "summary"])])].join("\n"));
      return 0;
    }
    return await mod.run(parsed);
  } catch (err) {
    const error = err instanceof AxiError ? err : new AxiError(
      `unexpected failure: ${err instanceof Error ? err.message : String(err)}`,
      "retry the same command; report the diagnostic if it persists",
    );
    const data = errorData(error, flags.includes("--full"));
    print(json ? JSON.stringify(data) : emitKV(Object.entries(data)));
    return error.exitCode;
  }
}
