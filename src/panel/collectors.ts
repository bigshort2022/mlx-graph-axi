import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { cpus, freemem, totalmem, type CpuInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { pythonCandidates } from "../worker/python.js";
import { resolveGpuAxi } from "../worker/gpu-axi.js";
import { finiteOrNull, isRecord, MAX_FRAME_BYTES, unavailableSource, type SourceId, type SourceState } from "./protocol.js";

export const CADENCE: Record<SourceId, number> = { host: 1000, processes: 2000, gpu: 2000, vm: 5000 };
const name = (v: unknown): string | null => typeof v === "string" && /^[A-Za-z0-9_.+@-]{1,128}$/.test(v) ? v : null;
const count = (v: unknown): number => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : 0;
const commandStatuses = ["captured", "unavailable", "pid-reused", "exited"];
function base(id: SourceId): SourceState {
  return { ...unavailableSource(id, CADENCE[id], "warming_up"), status: "measured", reason: null,
    observedAt: new Date().toISOString(), ageMs: 0, observerPids: [process.pid] };
}
function command(v: unknown): string | null {
  return typeof v === "string" && v.length <= 4096 && !/[\\/\x00-\x1f\x7f]/.test(v) ? v : null;
}
/** Explicit projection; unknown fields and diagnostics never cross the wire. */
export function projectNative(value: unknown, id: "processes" | "vm"): SourceState {
  if (!isRecord(value) || value.version !== 1 || value.ok !== true || value.id !== id ||
      !["measured", "unavailable"].includes(String(value.status))) throw new Error("invalid_monitor_reply");
  const out = base(id);
  if (value.status === "unavailable") return unavailableSource(id, CADENCE[id],
    value.reason === "guest_discontinuity" ? "guest_discontinuity" : `${id}_unavailable`);
  out.intervalMs = finiteOrNull(value.intervalMs);
  out.collectionMs = finiteOrNull(value.collectionMs) ?? 0;
  out.truncated = count(value.truncated);
  out.observerPids = Array.isArray(value.observerPids) ? value.observerPids.filter(v => Number.isSafeInteger(v) && v > 0).slice(0, 8) : [];
  const metrics = isRecord(value.metrics) ? value.metrics : {};
  out.metrics = id === "vm" ? { cpuBusyPct: finiteOrNull(metrics.cpuBusyPct), observerCpuPct: finiteOrNull(metrics.observerCpuPct) }
    : { observerCpuPct: finiteOrNull(metrics.observerCpuPct) };
  out.units = id === "vm" ? { cpuBusyPct: "percent of guest capacity", observerCpuPct: "percent of one core" } : { observerCpuPct: "percent of one core" };
  const attrs = isRecord(value.attributes) ? value.attributes : {};
  const fields = id === "vm" ? ["clockTicks", "tickResolutionMs", "cores", "guestObserverPid", "unreadable", "coverageGaps",
    "hostRpcMs", "guestScanMs", "sampleIntervalMinMs", "sampleIntervalMaxMs"] : ["listed", "readable", "unreadable", "scanTruncated"];
  for (const key of fields) out.attributes[key] = finiteOrNull(attrs[key]);
  if (id === "vm") {
    out.coverage = "Guest snapshot-end intervals; host and guest clocks are not aligned";
    out.attributes.clockDomain = "guest-monotonic";
    out.attributes.containerStatus = ["captured", "unavailable", "measured", "partial"].includes(String(attrs.containerStatus)) ? String(attrs.containerStatus) : "unknown";
    if (!Array.isArray(value.containers)) throw new Error("invalid_monitor_reply");
    out.containers = value.containers.slice(0, 100).filter(isRecord).filter(r => typeof r.id === "string" && /^[a-f0-9]{64}$/.test(r.id)).map(r => ({
      id: r.id as string, name: name(r.name), cpuPct: finiteOrNull(r.cpuPct), readBytesPerSec: finiteOrNull(r.readBytesPerSec),
      writeBytesPerSec: finiteOrNull(r.writeBytesPerSec), memoryBytes: finiteOrNull(r.memoryBytes),
    }));
    out.truncated += Math.max(0, value.containers.length - 100);
  } else {
    out.coverage = "Readable processes only; processes between scans are not observed; 100% CPU is one logical core";
    if (!Array.isArray(value.processes)) throw new Error("invalid_monitor_reply");
    out.processes = value.processes.slice(0, 200).filter(isRecord).filter(r => count(r.pid) > 0 && typeof r.startId === "string" && /^\d{1,32}$/.test(r.startId)).map(r => ({
      pid: r.pid as number, startId: r.startId as string, name: name(r.name), commandLine: command(r.commandLine),
      commandStatus: commandStatuses.includes(String(r.commandStatus)) ? String(r.commandStatus) : "unavailable",
      cpuPct: finiteOrNull(r.cpuPct), readBytesPerSec: finiteOrNull(r.readBytesPerSec), writeBytesPerSec: finiteOrNull(r.writeBytesPerSec),
      intervalMs: finiteOrNull(r.intervalMs), observer: r.observer === true,
    }));
    out.truncated += Math.max(0, value.processes.length - 200);
  }
  return boundSource(out);
}
export function boundSource(out: SourceState): SourceState {
  let bytes = Buffer.byteLength(JSON.stringify(out));
  while (bytes > MAX_FRAME_BYTES - 17 * 1024) {
    const rows = out.processes?.length ? out.processes : out.containers;
    if (!rows?.length) return unavailableSource(out.id, out.cadenceMs, "payload_too_large");
    const removed = rows.pop()!;
    bytes -= Buffer.byteLength(JSON.stringify(removed)) + (rows.length ? 1 : 0);
    const digits = String(out.truncated).length;
    out.truncated++;
    bytes += String(out.truncated).length - digits;
  }
  return out;
}

export class HostCollector {
  private previous: { counters: CpuInfo[]; at: number } | undefined;
  reset(): void { this.previous = undefined; }
  sample(): SourceState {
    const start = performance.now(), counters = cpus(), previous = this.previous;
    this.previous = { counters, at: start };
    let busy: number | null = null;
    if (previous && counters.length === previous.counters.length && counters.length) {
      let total = 0, idle = 0, valid = true;
      counters.forEach((cpu, i) => {
        for (const key of ["user", "nice", "sys", "idle", "irq"] as const) {
          const delta = cpu.times[key] - previous.counters[i]!.times[key];
          if (delta < 0) valid = false;
          total += delta; if (key === "idle") idle += delta;
        }
      });
      if (valid && total > 0) busy = 100 * (total - idle) / total;
    }
    const total = totalmem(), free = freemem();
    return { ...base("host"), intervalMs: previous ? start - previous.at : null,
      metrics: { cpuBusyPct: busy, cores: counters.length, totalBytes: total, freeBytes: free, nonFreeBytes: total - free },
      units: { cpuBusyPct: "percent of host capacity", cores: "cores", totalBytes: "bytes", freeBytes: "bytes", nonFreeBytes: "bytes" },
      coverage: "OS aggregate CPU; non-free memory is total minus free, not application RSS or memory pressure",
      collectionMs: performance.now() - start };
  }
}

// libuv on macOS times with mach_continuous_time, so timers keep running through
// system sleep and SIGSTOP. A deadline callback that runs over a second late was
// suspended, not left unanswered: restart the full wait instead of failing the
// request that was in flight when the host stopped. Returns a cancel function.
const SUSPENDED_MS = 1000;
export function deadline(ms: number, expire: () => void): () => void {
  let timer: NodeJS.Timeout;
  const arm = (): void => {
    const due = performance.now() + ms;
    timer = setTimeout(() => { if (performance.now() - due > SUSPENDED_MS) arm(); else expire(); }, ms);
  };
  arm();
  return () => clearTimeout(timer);
}

/** Single request slot, bounded stdout, discarded stderr, and no restart after failure. */
export class NativeCollector {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private pending?: { resolve: (v: unknown) => void; reject: (error: Error) => void; cancel: () => void };
  private buffer = Buffer.alloc(0);
  private failed = false;
  private closed = false;
  private closedPromise?: Promise<void>;
  constructor(private options: { python?: string; vm?: boolean }) {}
  get busy(): boolean { return !!this.pending; }
  private fail(): void {
    this.failed = true;
    if (this.pending) {
      this.pending.cancel(); this.pending.reject(new Error("monitor_unavailable")); this.pending = undefined;
    }
    void this.close();
  }
  private receive(chunk: Buffer): void {
    if (this.buffer.length + chunk.length > MAX_FRAME_BYTES) { this.fail(); return; }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const end = this.buffer.indexOf(10);
    if (end < 0) return;
    if (!this.pending || end !== this.buffer.length - 1) { this.fail(); return; }
    let reply: unknown;
    try { reply = JSON.parse(this.buffer.subarray(0, end).toString("utf8")); } catch { this.fail(); return; }
    this.buffer = Buffer.alloc(0);
    const pending = this.pending; this.pending = undefined; pending.cancel(); pending.resolve(reply);
  }
  private response(): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject, cancel: deadline(8000, () => this.fail()) };
    });
  }
  private async start(): Promise<void> {
    if (this.failed || this.closed) throw new Error("monitor_unavailable");
    if (!this.ready) this.ready = (async () => {
      let python = this.options.python ?? process.env.MLX_GRAPH_AXI_PYTHON;
      if (python === undefined) {
        for (const candidate of pythonCandidates()) {
          try { if ((await stat(candidate)).isFile()) { python = candidate; break; } } catch { /* Optional interpreter. */ }
        }
      }
      if (!python || this.closed) throw new Error("monitor_unavailable");
      const hello = this.response();
      this.child = spawn(python, ["-B", "-u", fileURLToPath(new URL("../worker/monitor.py", import.meta.url)), ...(this.options.vm ? ["--vm"] : [])], { stdio: ["pipe", "pipe", "ignore"] });
      this.child.stdout!.on("data", chunk => this.receive(chunk));
      this.child.stdin!.on("error", () => this.fail());
      this.child.on("error", () => this.fail());
      this.child.on("exit", () => this.fail());
      const reply = await hello;
      if (!isRecord(reply) || reply.version !== 1 || reply.ready !== true) throw new Error("monitor_unavailable");
    })().catch(() => { this.fail(); throw new Error("monitor_unavailable"); });
    return this.ready;
  }
  async request(request: Record<string, unknown>): Promise<unknown> {
    await this.start();
    if (this.pending || this.failed || this.closed) throw new Error("monitor_unavailable");
    const response = this.response();
    this.child!.stdin!.write(JSON.stringify(request) + "\n");
    return response;
  }
  async sample(id: "processes" | "vm"): Promise<SourceState> {
    try { return projectNative(await this.request({ op: "sample", source: id }), id); }
    catch { this.fail(); return unavailableSource(id, CADENCE[id], "monitor_unavailable"); }
  }
  async reset(): Promise<void> {
    if (!this.ready || this.failed || this.closed) return;
    try {
      const reply = await this.request({ op: "reset" });
      if (!isRecord(reply) || reply.version !== 1 || reply.ok !== true) this.fail();
    } catch { this.fail(); }
  }
  close(): Promise<void> {
    if (this.closedPromise) return this.closedPromise;
    this.closed = true;
    if (this.pending) { this.pending.cancel(); this.pending.reject(new Error("monitor_closed")); this.pending = undefined; }
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    this.closedPromise = new Promise(resolve => {
      const term = setTimeout(() => child.kill("SIGTERM"), 200);
      const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
      child.once("close", () => { clearTimeout(term); clearTimeout(kill); resolve(); });
      child.stdin!.end();
    });
    return this.closedPromise;
  }
}

export function projectGpu(value: unknown): SourceState {
  if (!isRecord(value)) throw new Error("invalid_gpu_reply");
  const out = base("gpu");
  out.metrics = { deviceActivePct: finiteOrNull(value.deviceActivePct), meanMHz: finiteOrNull(value.meanMHz) };
  if (out.metrics.deviceActivePct !== null && out.metrics.deviceActivePct! > 100) out.metrics.deviceActivePct = null;
  out.intervalMs = finiteOrNull(value.windowMs);
  out.units = { deviceActivePct: "percent", meanMHz: "MHz" };
  out.attributes = {
    readiness: ["clean", "ready", "contended", "unknown", "unavailable", "busy"].includes(String(value.readiness)) ? String(value.readiness) : "unknown",
    attribution: ["verified", "unknown", "unavailable", "partial", "unverified"].includes(String(value.attribution)) ? String(value.attribution) : "unknown",
    gpuUsersTotal: finiteOrNull(value.gpuUsersTotal),
    reasons: Array.isArray(value.reasons) ? value.reasons.filter(v => typeof v === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(v)).slice(0, 16).join(", ") : null,
  };
  out.coverage = "Read-only gpu-axi status window; no admission, calibration or lease changes";
  if (Array.isArray(value.gpuUsers)) {
    out.gpuUsers = value.gpuUsers.slice(0, 100).filter(isRecord).filter(row => count(row.pid) > 0).map(row => ({
      pid: row.pid as number, name: name(row.process), gpuPct: finiteOrNull(row.gpuPct),
    }));
    out.truncated = Math.max(0, count(value.gpuUsersTotal) - out.gpuUsers.length, value.gpuUsers.length - 100);
  }
  if (out.metrics.deviceActivePct === null && out.metrics.meanMHz === null) { out.status = "unavailable"; out.reason = "gpu_metrics_unavailable"; }
  return out;
}

function gpuUnavailable(): SourceState {
  return unavailableSource("gpu", CADENCE.gpu, "gpu_unavailable");
}

interface StatusReader {
  pid: number;
  read(signal: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
}

// Optional Apple Silicon module: a static import would break standalone installs.
// Resolve only within this installation, never through cwd, PATH or a CLI override.
export async function openSharedGpu(signal: AbortSignal): Promise<StatusReader> {
  const { openPanelReader } = await import(new URL("../../node_modules/gpu-axi/dist/status.js", import.meta.url).href);
  signal.throwIfAborted();
  return openPanelReader(signal);
}

// A wall-clock correction relative to the monotonic clock. Sleep itself is caught
// by the missed-period checks: libuv's monotonic clock counts sleep on macOS.
function clockChanged(offset: number): boolean {
  return Math.abs(Date.now() - performance.now() - offset) > 100;
}

/** A legacy CLI exits after its first JSON document. A polling CLI waits for a single byte. */
export class GpuCollector {
  private child?: ChildProcess;
  private stopped = false;
  private failed = false;
  private active?: Promise<SourceState>;
  private pending?: { resolve: (source: SourceState) => void; cancel: () => void };
  private controller?: AbortController;
  private pollId = 0;
  private output = "";
  private bytes = 0;

  private reader?: StatusReader;
  private release?: Promise<void>;
  private lastStart = 0;
  private clockOffset = 0;

  constructor(private readonly openShared?: typeof openSharedGpu) {}

  get observerPid(): number | undefined {
    return this.reader?.pid ?? this.child?.pid;
  }

  private releaseShared(): Promise<void> | undefined {
    if (this.reader) {
      this.release = this.reader.close();
      this.reader = undefined;
    }
    return this.release;
  }

  private async sharedSample(open: typeof openSharedGpu, signal: AbortSignal): Promise<SourceState> {
    const now = performance.now();
    if (this.reader && (clockChanged(this.clockOffset) || now - this.lastStart >= 2 * CADENCE.gpu)) {
      await this.releaseShared();
      signal.throwIfAborted();
    }
    this.lastStart = performance.now();
    this.clockOffset = Date.now() - this.lastStart;
    const reader = this.reader ??= await open(signal);
    if (signal.aborted) {
      await this.releaseShared();
      signal.throwIfAborted();
    }
    let reply: unknown;
    try {
      reply = await reader.read(signal);
    } catch (error) {
      if (signal.aborted || !clockChanged(this.clockOffset)) throw error;
    }
    signal.throwIfAborted();
    if (clockChanged(this.clockOffset) || performance.now() - this.lastStart >= CADENCE.gpu) {
      await this.releaseShared();
      return unavailableSource("gpu", CADENCE.gpu, "gpu_discontinuity");
    }
    const source = projectGpu(reply);
    source.observerPids.push(reader.pid);
    return source;
  }

  sample(): Promise<SourceState> {
    if (this.active) return this.active;
    if (this.stopped || this.failed) return Promise.resolve(gpuUnavailable());
    const started = performance.now();
    this.active = this.request().catch(() => {
      this.fail();
      return gpuUnavailable();
    }).then(source => {
      source.collectionMs = performance.now() - started;
      this.active = undefined;
      return source;
    });
    return this.active;
  }

  private async request(): Promise<SourceState> {
    const open = this.openShared;
    if (open) {
      const controller = this.controller = new AbortController();
      return new Promise<SourceState>(resolve => {
        this.pending = { resolve, cancel: deadline(5000, () => this.fail()) };
        void this.sharedSample(open, controller.signal).then(source => {
          if (!controller.signal.aborted) this.finish(source);
        }).catch(() => { if (!controller.signal.aborted) this.fail(); });
      });
    }
    const reuse = this.child !== undefined;
    if (!reuse) {
      const executable = await resolveGpuAxi();
      if (this.stopped) return gpuUnavailable();
      const child = this.child = spawn(executable, ["status", "--json"], {
        env: { ...process.env, GPU_AXI_STATUS_POLL: "1" }, stdio: ["pipe", "pipe", "ignore"],
      });
      child.on("error", () => this.fail());
      child.stdin.on("error", () => this.fail());
      child.stdout.on("error", () => this.fail());
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.receive(chunk));
      child.once("close", code => {
        if (this.child !== child) return;
        if (code === 0 && !this.pollId && this.pending) this.decode(true);
        else this.fail();
        this.child = undefined;
      });
    }
    return new Promise<SourceState>(resolve => {
      this.pending = { resolve, cancel: deadline(5000, () => this.fail()) };
      if (reuse) this.child!.stdin!.write("?");
    });
  }

  private receive(chunk: string): void {
    this.bytes += Buffer.byteLength(chunk);
    if (!this.pending || this.bytes > 1024 * 1024) { this.fail(); return; }
    const firstNewline = chunk.indexOf("\n");
    const completeLine = firstNewline !== -1 && firstNewline === chunk.length - 1 && !this.output.includes("\n");
    this.output += chunk;
    if (completeLine) this.decode(false);
    else if (this.pollId && firstNewline !== -1) this.fail();
  }

  private decode(exited: boolean): void {
    let reply: unknown;
    try { reply = JSON.parse(this.output); }
    catch {
      // A legacy executable can pretty-print a single JSON document.
      if (exited || this.pollId) this.fail();
      return;
    }
    if (!isRecord(reply)) { this.fail(); return; }
    if ("pollVersion" in reply || "pollId" in reply || this.pollId) {
      if (exited || reply.pollVersion !== 1 || reply.pollId !== this.pollId + 1) { this.fail(); return; }
      this.pollId++;
    } else if (!exited) {
      // Do not accept an unversioned response until the process exits successfully.
      return;
    }
    this.finish(projectGpu(reply));
  }

  private finish(source: SourceState): void {
    if (!this.pending) return;
    const { cancel, resolve } = this.pending;
    this.pending = undefined;
    this.controller = undefined;
    cancel();
    this.output = "";
    this.bytes = 0;
    if (this.child?.pid) source.observerPids.push(this.child.pid);
    resolve(source);
  }

  private fail(): void {
    this.failed = true;
    this.controller?.abort();
    void this.releaseShared();
    this.child?.kill("SIGKILL");
    this.finish(gpuUnavailable());
  }

  async pause(): Promise<void> {
    // Drain a request before releasing the reader. The hub discards the old generation.
    await this.active;
    if (this.openShared) return this.releaseShared();
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.pollId = 0;
    await new Promise<void>(resolve => {
      const deadline = setTimeout(() => child.kill("SIGKILL"), 500);
      child.once("close", () => { clearTimeout(deadline); resolve(); });
      child.stdin!.end();
    });
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.pending) this.fail();
    await this.pause();
  }
}
