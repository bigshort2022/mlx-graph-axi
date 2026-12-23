import { diffSpec, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitBlock, emitKV, emitList } from "../output/toon.js";
import { categories, changeFields } from "../worker/evidence.js";
import { compareBundles } from "../worker/run.js";
import { pythonOption } from "./doctor.js";

export const diffCommand: CommandModule = {
  spec: diffSpec,
  async run(parsed) {
    const [before, after] = parsed.positionals;
    const raw = String(parsed.flags.limit);
    if (!before || !after || !/^(0|[1-9]\d?|100)$/.test(raw)) {
      throw new UsageError("diff needs two directories and an integer --limit from 0 to 100", `${TOOL} diff --help`);
    }
    const result = await compareBundles(pythonOption(parsed), before, after, Number(raw));
    respond(parsed, result, [`${TOOL} diff --help`, `${TOOL} workloads`], () => [
      emitKV([["status", result.status], ["matching", result.matching], ["truncated", result.truncated]]),
      emitList("captures", (["before", "after"] as const).map(side => ({
        side, revision: result[side], dot_sha256: result.dot_sha256[side], anonymousLeaves: result.anonymous_leaf_counts[side],
      })), ["side", "revision", "dot_sha256", "anonymousLeaves"]),
      emitBlock("selected_outputs", result.selected_outputs),
      emitList("counts", [result.counts], categories),
      ...categories.filter(key => result.changes[key].length).map(key => emitList(key, result.changes[key], changeFields[key])),
    ]);
    return 0;
  },
};
