import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Parsed } from "../cli/args.js";
import { TOOL, traceSpec } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { workloads } from "../cli/workloads.js";
import { loadGraph } from "../graph/input.js";
import { AxiError, UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitKV, emitList } from "../output/toon.js";
import type { TraceRequest, TraceResult } from "../worker/evidence.js";
import { captureTrace } from "../worker/run.js";
import { pythonOption } from "./doctor.js";
import { graphOperand, graphSource } from "./inspect.js";

async function traceRequest(parsed: Parsed): Promise<TraceRequest> {
  const [id, ...positionals] = parsed.positionals;
  const { device, out } = parsed.flags;
  const workload = workloads.find(row => row.id === id);
  const help = `${TOOL} trace --help`;
  if (!workload) throw new UsageError("unknown trace workload", `${TOOL} workloads`);
  if (typeof out !== "string" || !out.trim() || (device !== "cpu" && device !== "gpu")) {
    throw new UsageError("trace requires --out and --device", help);
  }
  const destination = resolve(out);
  if (workload.id === "attention") {
    if (device !== "gpu" || positionals.length || !parsed.flags.fixture) {
      throw new UsageError("attention accepts only --fixture --device gpu", help);
    }
    return { action: "trace", workload: workload.id, out: destination, device };
  }
  const path = graphSource({ ...parsed, positionals }, traceSpec.name);
  const { graph, sha256, benchmarkReasons } = await loadGraph(path);
  if (benchmarkReasons.length) {
    throw new AxiError(`graph is not trace eligible: ${benchmarkReasons.join("; ")}`, `${TOOL} inspect ${graphOperand(path)}`);
  }
  return { action: "trace", workload: workload.id, out: destination, device, graph, sha256 };
}

// Only the parent publishes the completion marker, after the child exits successfully.
async function publish(out: string, capture: TraceResult["capture"]) {
  const file = await open(join(out, "graph.dot"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 2 * 1024 * 1024) throw new Error("invalid graph.dot size or type");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false, end: stat.size })) hash.update(chunk);
    if (hash.digest("hex") !== capture.dot_sha256) throw new Error("graph.dot digest mismatch");
  } finally {
    await file.close();
  }
  const metadata = JSON.stringify(capture) + "\n";
  if (Buffer.byteLength(metadata) > 32768) throw new Error("oversized capture metadata");
  const pending = join(out, ".capture.pending");
  await writeFile(pending, metadata, { mode: 0o600, flag: "wx" });
  // link, unlike rename, cannot replace a file placed here during capture.
  await link(pending, join(out, "capture.json"));
  await unlink(pending);
}

export const traceCommand: CommandModule = {
  spec: traceSpec,
  async run(parsed) {
    const python = pythonOption(parsed);
    const request = await traceRequest(parsed);
    const destination = request.out;
    let result: TraceResult;
    try {
      await mkdir(destination, { mode: 0o700 });
      result = await captureTrace(python, request);
      await publish(destination, result.capture);
    } catch (error) {
      if (error instanceof AxiError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new AxiError(`Cannot publish trace: ${reason}`, "Use a fresh --out directory under an existing writable parent.");
    }
    const { capture, runtime, ...details } = result;
    const { selected_outputs, anchors, ...identity } = capture;
    respond(parsed, { destination, ...capture, runtime, ...details }, [`${TOOL} diff --help`, `${TOOL} workloads`], () => [
      emitKV(Object.entries({ destination, ...identity, ...runtime, ...details })),
      emitList("selected_outputs", Object.entries(selected_outputs).map(([name, value]) => ({
        name, shape: value.shape.join("x"), dtype: value.dtype,
      })), ["name", "shape", "dtype"]),
      emitKV([["anchors", anchors.join("|")]]),
    ]);
    return 0;
  },
};
