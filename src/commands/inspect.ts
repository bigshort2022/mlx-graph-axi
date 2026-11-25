import type { Parsed } from "../cli/args.js";
import { inspectSpec, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { loadGraph } from "../graph/input.js";
import { UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitBlock, emitKV, emitList } from "../output/toon.js";

export function graphSource(parsed: Parsed, command: string): string | undefined {
  const fixture = parsed.flags.fixture === true;
  const path = parsed.positionals[0];
  if (parsed.positionals.length !== (fixture ? 0 : 1) || (!fixture && !path)) {
    throw new UsageError("choose exactly one graph path or --fixture", `${TOOL} ${command} --help`);
  }
  return path;
}

export function graphOperand(path: string | undefined): string {
  if (path === undefined) return "--fixture";
  const normalized = path.startsWith("-") ? `./${path}` : path;
  return "'" + normalized.replaceAll("'", "'\\''") + "'";
}

export const inspectCommand: CommandModule = {
  spec: inspectSpec,
  async run(parsed) {
    const path = graphSource(parsed, inspectSpec.name);
    const { sha256, nodes, edges, features, isolatedNodes, selfLoops, duplicateEdges, benchmarkReasons } = await loadGraph(path);
    const benchmarkEligible = benchmarkReasons.length === 0;
    const graph = { nodes, edges, features, isolatedNodes };
    const help = benchmarkEligible
      ? [`${TOOL} doctor`, `${TOOL} bench ${graphOperand(path)} --device gpu --steps 5`]
      : [`${TOOL} inspect --help`, `${TOOL} inspect --fixture`];
    respond(parsed, { ...graph, sha256, selfLoops, duplicateEdges, benchmarkEligible, benchmarkReasons }, help, () => [
      emitList("graph", [graph], ["nodes", "edges", "features", "isolatedNodes"]),
      emitKV([["sha256", sha256], ["selfLoops", selfLoops], ["duplicateEdges", duplicateEdges], ["benchmarkEligible", benchmarkEligible]]),
      ...(benchmarkEligible ? [] : [emitBlock("benchmarkReasons", benchmarkReasons)]),
    ]);
    return 0;
  },
};
