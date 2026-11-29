import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Graph } from "../graph/input.js";
import { AxiError } from "../output/errors.js";

export type Runtime = {
  pythonPath: string;
  pythonVersion: string;
  mlxVersion: string;
  graphVersion: string;
  clusterVersion: string;
  cpu: boolean;
  gpu: boolean;
  hardware: string;
  os: string;
};

type Device = "cpu" | "gpu";

export type ContentionLabel = "clean" | "contended" | "unknown";
export type OtherGpuUser = { pid: number; process: string; port: number | null; gpuPct: number | null; gpuMs: number | null };
/** Lease-window summary from gpu-axi release, plus the claim's admission and calibration (specs/commands.md). */
export type GpuLease = {
  id: string;
  label: ContentionLabel;
  reasons: string[];
  durationMs: number | null;
  ownGpuMs: number | null;
  otherGpuMs: number | null;
  otherGpuPct: number | null;
  deviceActivePct: number | null;
  meanMHz: number | null;
  topOther: OtherGpuUser[];
  exitedPids: number[];
  endReason: string | null;
  admission: { label: ContentionLabel; reasons: string[]; otherGpuPct: number | null };
  calibration: { result: string; code?: string | null } | null;
};
export type GpuAdmission = {
  admitted: boolean;
  label: ContentionLabel;
  reasons: string[];
  otherGpuPct: number | null;
  topOther: OtherGpuUser[];
  ram: string;
  attribution: string;
};

/** Effective clock and instructions per cycle of the worker over the timed passes; null when unmeasured. */
export type HostCpu = { ghz: number | null; ipc: number | null };

export type Benchmark = {
  runtime: Runtime;
  usedDevice: Device;
  aggregation: "gather-scatter" | "fused-auto";
  medianMs: number;
  p95Ms: number;
  samples: number;
  seed: number;
  hostCpu: HostCpu;
  gpuLease?: GpuLease;
  gpuAdmission?: GpuAdmission;
};

/** What the worker needs to coordinate with gpu-axi. */
export type Coordinate = { gpuAxi: string; wait: number; purpose: string };

type ProbeRequest = { action: "probe" };
type BenchRequest = { action: "bench"; graph: Graph; device: Device; steps: number; coordinate?: Coordinate };
type Request = ProbeRequest | BenchRequest;

const version = 2;
const worker = fileURLToPath(new URL("./graph.py", import.meta.url));
const packagePython = fileURLToPath(new URL("../../.venv/bin/python", import.meta.url));
const maxPipeBytes = 64 * 1024;
const deadlineMs = 30_000;
/** gpu-axi claim with automatic calibration (15 s helper watchdog), RAM gate, and release. */
const coordinationBudgetMs = 20_000;
const labels = new Set(["clean", "contended", "unknown"]);

export function workerDeadlineMs(request: Request): number {
  return request.action === "bench" && request.coordinate
    ? deadlineMs + coordinationBudgetMs + request.coordinate.wait * 1000
    : deadlineMs;
}

function suggestion(action: Request["action"], paths: string[]): string {
  const command = action === "probe" ? "doctor" : "bench";
  return `For ${action} (mlx-graph-axi ${command}), check Python ${paths.map(path => JSON.stringify(path)).join(" or ")} and worker ${JSON.stringify(worker)}; run uv sync in the package/project or select a working interpreter with --python or MLX_GRAPH_AXI_PYTHON.`;
}

async function selectPython(explicit: string | undefined, action: Request["action"]): Promise<string> {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new AxiError("Native MLX requires macOS arm64.", `Run mlx-graph-axi ${action === "probe" ? "doctor" : "bench"} on Apple Silicon; inspect works without MLX.`);
  }
  const configured = explicit ?? process.env.MLX_GRAPH_AXI_PYTHON;
  if (configured !== undefined) return configured;
  const candidates = [...new Set([packagePython, resolve(".venv/bin/python")])];
  for (const path of candidates) {
    try {
      if ((await stat(path)).isFile()) return path;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new AxiError(`Cannot inspect Python interpreter: ${String(error)}`, suggestion(action, [path]));
      }
    }
  }
  throw new AxiError("No Python interpreter found for MLX.", suggestion(action, candidates));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function stableCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]*$/.test(value);
}

function label(value: unknown): value is ContentionLabel {
  return typeof value === "string" && labels.has(value);
}

function codes(value: unknown): boolean {
  return Array.isArray(value) && value.every(nonempty);
}

function rows(value: unknown): boolean {
  return Array.isArray(value) && value.every(record);
}

function isRuntime(value: unknown): value is Runtime {
  return record(value) && typeof value.cpu === "boolean" && typeof value.gpu === "boolean" &&
    [value.pythonPath, value.pythonVersion, value.mlxVersion, value.graphVersion,
      value.clusterVersion, value.hardware, value.os].every(nonempty);
}

function isGpuLease(value: unknown): value is GpuLease {
  return record(value) && nonempty(value.id) && label(value.label) && codes(value.reasons) && rows(value.topOther) &&
    record(value.admission) && label(value.admission.label) && (value.calibration === null || record(value.calibration));
}

function isGpuAdmission(value: unknown): value is GpuAdmission {
  return record(value) && typeof value.admitted === "boolean" && label(value.label) && codes(value.reasons) && rows(value.topOther);
}

/** gpuLease for coordinated GPU, gpuAdmission for coordinated CPU, neither without --coordinate. */
function hasCoordination(value: Record<string, unknown>, request: BenchRequest): boolean {
  if (!request.coordinate) return !("gpuLease" in value) && !("gpuAdmission" in value);
  return request.device === "gpu"
    ? isGpuLease(value.gpuLease) && !("gpuAdmission" in value)
    : isGpuAdmission(value.gpuAdmission) && !("gpuLease" in value);
}

function duration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isHostCpu(value: unknown): value is HostCpu {
  return record(value) &&
    [value.ghz, value.ipc].every((v) => v === null || (typeof v === "number" && Number.isFinite(v) && v > 0));
}

function isBenchmark(value: unknown, request: BenchRequest): value is Benchmark {
  return record(value) && isRuntime(value.runtime) && value.usedDevice === request.device &&
    value.aggregation === (request.device === "cpu" ? "gather-scatter" : "fused-auto") &&
    value.runtime[request.device] && duration(value.medianMs) && duration(value.p95Ms) &&
    value.samples === request.steps && value.seed === 7 && isHostCpu(value.hostCpu) && hasCoordination(value, request);
}

export function runWorker(python: string, request: ProbeRequest, timeoutMs?: number): Promise<Runtime>;
export function runWorker(python: string, request: BenchRequest, timeoutMs?: number): Promise<Benchmark>;
export async function runWorker(python: string, request: Request, timeoutMs = Infinity): Promise<Runtime | Benchmark> {
  const failure = (message: string) => new AxiError(`MLX ${request.action}: ${message}`, suggestion(request.action, [python]));
  let child: ChildProcessWithoutNullStreams;
  let payload: string;
  try {
    payload = JSON.stringify({ version, ...request });
    child = spawn(python, ["-B", worker], { stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    throw failure(String(error));
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    let inputError: Error | undefined;
    const timeout = Math.min(timeoutMs, workerDeadlineMs(request));
    const timer = setTimeout(() => abort(`worker timed out after ${timeout} ms`), timeout);

    function abort(message: string) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (child.pid !== undefined) child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      reject(failure(message));
    }

    function collect(pipe: typeof child.stdout, name: string): Buffer[] {
      const chunks: Buffer[] = [];
      let total = 0;
      pipe.on("error", (error: Error) => abort(`${name}: ${error.message}`));
      pipe.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxPipeBytes) abort(`${name} exceeded the worker output limit`);
        else chunks.push(chunk);
      });
      return chunks;
    }

    const stdout = collect(child.stdout, "stdout");
    const stderr = collect(child.stderr, "stderr");
    child.on("error", (error) => abort(error.message));
    child.stdin.on("error", (error: Error) => { inputError = error; });
    child.on("close", (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const diagnostics = Buffer.concat(stderr).toString("utf8").trim();
      const fail = (message: string) => reject(failure(diagnostics ? `${message}: ${diagnostics}` : message));
      let reply: unknown;
      try {
        reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(stdout)));
      } catch {
        // A worker that could not start may only have reported diagnostics to stderr.
      }
      if (record(reply) && reply.version === version && reply.ok === false && nonempty(reply.error)) {
        if (stableCode(reply.code)) {
          // Coordination failure: keep gpu-axi's code and suggestion (specs/commands.md).
          reject(new AxiError(reply.error, nonempty(reply.suggestion) ? reply.suggestion : suggestion(request.action, [python]), reply.code));
        } else {
          fail(reply.error);
        }
      } else if (code !== 0) {
        fail(signal ? `worker terminated by ${signal}` : `worker exited with status ${code}`);
      } else if (inputError) {
        fail(`cannot write worker request: ${inputError.message}`);
      } else if (!record(reply) || reply.version !== version || reply.ok !== true) {
        fail("invalid worker response (expected one versioned JSON object)");
      } else if (request.action === "probe" && isRuntime(reply.result)) {
        resolve(reply.result);
      } else if (request.action === "bench" && isBenchmark(reply.result, request)) {
        resolve(reply.result);
      } else {
        fail("invalid worker response (unexpected result fields)");
      }
    });
    child.stdin.end(payload);
  });
}

export async function probeRuntime(python?: string): Promise<Runtime> {
  return runWorker(await selectPython(python, "probe"), { action: "probe" });
}

export async function benchmark(python: string | undefined, graph: Graph, device: Device, steps: number, coordinate?: Coordinate): Promise<Benchmark> {
  return runWorker(await selectPython(python, "bench"), { action: "bench", graph, device, steps, ...(coordinate ? { coordinate } : {}) });
}
