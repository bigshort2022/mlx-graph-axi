import { constants } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isProfile, type Profile } from "../worker/profile.js";
import { finiteOrNull, isRecord, type ContainerRow, type EvidenceWindow, type ProcessRow,
  type RunDetail, type RunSummary, type SessionPage, type SessionSummary } from "./protocol.js";

const RECORD_LIMIT = 1024 * 1024;
const PROFILE_LIMIT = 32 * 1024;
const SIDECAR_LIMIT = 32 * 1024 * 1024;
const REPORT_LIMIT = 64 * 1024 * 1024;
const TAIL_BUDGET = 4 * 1024 * 1024;
const RUN_LIMIT = 1000;
const STATE_LIMIT = 8;
const SESSION_LIMIT = 10_000;
const STATE_BYTE_LIMIT = 32 * 1024 * 1024;
const NAME = /^[A-Za-z0-9_.+@-]{1,128}$/;
const GRAPH = /^[A-Za-z0-9_.-]{1,128}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
type RecordValue = Record<string, unknown>;
interface Attempt { run: RunSummary; started: boolean; resultHash: string | null; activityPath: string | null; lease: EvidenceWindow | null }
const PREFIX_FLAGS = ["-u", "-B", "-E", "-I", "-O", "-OO", "-s", "-S", "-q", "-v", "--no-warnings", "--expose-gc"];
const PREFIX_VALUES = ["-W", "-X", "--check-hash-based-pycs", "-r", "--require", "--import", "--loader", "--experimental-loader"];
interface Entry { id: string; stem: string; summary: SessionSummary; refreshed: number; revision: string | null }
interface State {
  attempts: Map<string, Attempt>;
  summary: SessionSummary;
  checked: number;
  selectedAt: number;
  bytes: number;
  identity: string | null;
  offset: number;
  mtime: number;
  anchor: Buffer;
  parts: Buffer[];
  pendingBytes: number;
  skipping: boolean;
  reportSignature: string | null;
  reportRuns: Map<string, Attempt> | null;
  reportStarted: string | null;
  reportVerdict: "pass" | "fail" | null;
  reportCount: number;
}

function timestamp(value: unknown): string | null {
  return typeof value === "string" && STAMP.test(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
function attemptKey(value: unknown): string | null {
  if (!isRecord(value) || typeof value.graph !== "string" || !GRAPH.test(value.graph) ||
    (value.device !== "cpu" && value.device !== "gpu") || !Number.isSafeInteger(value.round) || Number(value.round) < 1) return null;
  return `${value.round}:${value.graph}:${value.device}`;
}
function warning(summary: { warnings: string[] }, code: string): void {
  if (!summary.warnings.includes(code) && summary.warnings.length < 32) summary.warnings.push(code);
}
function errorCategory(value: unknown): string {
  if (typeof value !== "string") return "benchmark-failed";
  const code = value.split(":", 1)[0]!;
  if (["RAM_PRESSURE", "GPU_BUSY", "GPU_NOT_ADMITTED", "ADMISSION_REJECTED", "RAM_INSUFFICIENT", "LEASE_DENIED"].includes(code)) return "admission-rejected";
  if (code === "GPU_AXI_UNAVAILABLE") return "gpu-unavailable";
  if (code === "GPU_AXI_INVALID_RESPONSE") return "gpu-invalid-response";
  if (value.startsWith("process activity:")) return "activity-capture-failed";
  return "benchmark-failed";
}

/** Validate the persisted process_commands.py grammar, never trust a claimed sanitized status. */
function sanitizedCommand(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096) return null;
  const tokens = value.match(/'[^']*'|[^ ]+/g);
  if (!tokens || tokens.length > 129 || tokens.join(" ") !== value) return null;
  const args = tokens.map((token) => token.startsWith("'") && token.endsWith("'") ? token.slice(1, -1) : token);
  const executable = args[0]!;
  if (!NAME.test(executable) && executable !== "<redacted>") return null;
  const python = /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)$/.test(executable);
  let entry = python || ["node", "nodejs", "bun", "deno", "sh", "bash", "zsh", "fish", "ruby", "perl"].includes(executable);
  let module = false;
  let pending = false;
  let options = true;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "<truncated>" && index === args.length - 1) continue;
    if (module) {
      if (arg !== "<redacted>" && !(arg.length <= 128 && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(arg))) return null;
      module = false; continue;
    }
    if (pending || !options) {
      if (arg !== "<redacted>") return null;
      pending = false; continue;
    }
    if (entry && python && arg === "-m") { module = true; entry = false; continue; }
    if (entry && arg === "<inline-code>") { entry = false; continue; }
    if (arg === "--") { options = false; entry = false; continue; }
    if (/^(?:--[A-Za-z][A-Za-z0-9_-]{0,63}|-[A-Za-z])(?:=<redacted>)?$/.test(arg) || (entry && PREFIX_FLAGS.includes(arg))) {
      if (entry && PREFIX_VALUES.includes(arg)) pending = true;
      else if (entry && !PREFIX_FLAGS.includes(arg) && !arg.includes("=")) entry = false;
      continue;
    }
    if (arg !== "<redacted>" && !(entry && NAME.test(arg) && /\.(?:py|pyw|js|mjs|cjs|ts|tsx|sh|bash|zsh|rb|pl)$/.test(arg))) return null;
    entry = false;
  }
  return module || pending ? null : value;
}

function processRow(value: unknown, guest: boolean, observer: boolean): ProcessRow | null {
  if (!isRecord(value) || !Number.isSafeInteger(value.pid) || Number(value.pid) <= 0 ||
    typeof value.startId !== "string" || !/^\d{1,32}$/.test(value.startId)) return null;
  const measured = finiteOrNull(guest ? value.sampleIntervalMs : value.intervalMs);
  const intervalMs = measured !== null && measured > 0 ? measured : null;
  const commandLine = value.commandStatus === "captured" ? sanitizedCommand(value.commandLine) : null;
  const readBytes = finiteOrNull(value.readBytes), writeBytes = finiteOrNull(value.writeBytes);
  return {
    pid: Number(value.pid), startId: value.startId,
    name: typeof value.process === "string" && NAME.test(value.process) ? value.process : null,
    commandLine, commandStatus: commandLine !== null ? "captured" :
      value.commandStatus === "pid-reused" || value.commandStatus === "exited" ? value.commandStatus : "unavailable",
    cpuPct: intervalMs === null ? null : finiteOrNull(value.cpuPct), intervalMs,
    readBytesPerSec: intervalMs !== null && readBytes !== null ? finiteOrNull(readBytes * 1000 / intervalMs) : null,
    writeBytesPerSec: intervalMs !== null && writeBytes !== null ? finiteOrNull(writeBytes * 1000 / intervalMs) : null,
    observer: observer || value.observer === true,
  };
}

function leaseWindow(value: unknown, device: unknown): EvidenceWindow | null {
  if (!isRecord(value)) return null;
  const metrics: Record<string, number | null> = {};
  for (const key of ["ownGpuMs", "otherGpuMs", "otherGpuPct", "deviceActivePct", "meanMHz"]) metrics[key] = finiteOrNull(value[key]);
  if (Object.values(metrics).every((metric) => metric === null) && finiteOrNull(value.durationMs) === null) return null;
  return { name: device === "gpu" ? "gpu-lease" : "gpu-pre-run-admission",
    intervalMs: finiteOrNull(value.durationMs), coverage: device === "gpu" ? "Longer lease window; not the timed benchmark interval" : "Pre-run admission observation; not a timed-window delta",
    processes: [], metrics, truncated: 0 };
}

function activityWindows(value: unknown, warnings: string[]): EvidenceWindow[] {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.before) || !isRecord(value.during)) {
    warning({ warnings }, "invalid-sidecar"); return [];
  }
  const windows: EvidenceWindow[] = [];
  const vm = isRecord(value.vm) ? value.vm : null;
  if (vm && vm.status !== "measured") warning({ warnings }, "guest-evidence-unavailable");
  for (const guest of [false, true]) {
    const source = guest ? vm : value;
    if (!source || (guest && source.status !== "measured")) continue;
    for (const phase of ["before", "during"]) {
      const data = source[phase];
      if (!isRecord(data)) continue;
      const rows: ProcessRow[] = [];
      let truncated = 0;
      for (const [field, observer] of [["processes", false], ["observer", true]] as const) {
        const raw = data[field];
        if (!Array.isArray(raw)) continue;
        for (const item of raw) {
          if (rows.length === 200) { truncated++; continue; }
          const row = processRow(item, guest, observer);
          if (row) rows.push(row);
          else warning({ warnings }, "invalid-process-evidence");
        }
      }
      const metrics: Record<string, number | null> = {};
      if (guest) {
        const system = isRecord(data.system) ? data.system : {};
        metrics.busyPct = finiteOrNull(system.busyPct);
        metrics.cpuCount = finiteOrNull(system.cpuCount);
        metrics.tickResolutionMs = finiteOrNull(source.tickResolutionMs);
        const bounds = data.sampleIntervalMsBounds;
        if (Array.isArray(bounds) && bounds.length === 2) {
          metrics.intervalLowerMs = finiteOrNull(bounds[0]);
          metrics.intervalUpperMs = finiteOrNull(bounds[1]);
        }
      }
      const coverage = guest && isRecord(data.coverage) ? data.coverage : data;
      for (const field of ["reusedPids", "invalidPids", "appearedPids", "disappearedOrUnreadablePids",
        "unreadableBeforePids", "unreadableAfterPids", "newPids", "disappearedPids", "counterResetPids", "gaps"]) {
        if (Array.isArray(coverage[field])) metrics[`${field}Count`] = coverage[field].length;
      }
      const frames = guest ? source.frames : source.scans;
      if (isRecord(frames)) {
        for (const [edge, key] of [["before", phase === "before" ? "initial" : "before"], ["after", phase === "before" ? "before" : "after"]] as const) {
          const frame = frames[key];
          if (!isRecord(frame)) continue;
          for (const field of guest ? ["hostSendOffsetMs", "hostReceiveOffsetMs", "roundTripMs", "guestScanMs"] :
            ["startOffsetMs", "endOffsetMs", "durationMs", "listed", "readable"]) {
            const amount = frame[field];
            metrics[`${edge}.${field}`] = typeof amount === "number" && Number.isFinite(amount) ? amount : null;
          }
        }
      }
      const window: EvidenceWindow = {
        name: `${guest ? "guest" : "host"}-${phase === "before" ? "before" : "timed"}`,
        intervalMs: guest ? finiteOrNull(data.sampleIntervalMs) : phase === "during" ? finiteOrNull(value.timedDurationMs) : null,
        coverage: guest ? "Guest clock; per-process intervals and snapshot-end container rates; host transport bounds are not clock alignment" :
          phase === "before" ? "Pre-run process deltas; per-process read intervals; short-lived and unreadable processes may be absent" : "Timed-window process deltas; per-process read intervals bracket but do not exactly align with benchmark timers",
        processes: rows, metrics, truncated,
      };
      if (guest && data.status !== "measured") {
        window.processes = []; window.intervalMs = null; window.metrics = {};
        window.coverage = "Guest interval unavailable";
      }
      if (guest && data.status === "measured" && Array.isArray(data.cgroups)) {
        const containers: ContainerRow[] = [];
        for (const group of data.cgroups) {
          if (containers.length === 100) { window.truncated++; continue; }
          if (!isRecord(group) || typeof group.containerId !== "string" || !/^[a-f0-9]{12,64}$/.test(group.containerId)) continue;
          const interval = finiteOrNull(group.sampleIntervalMs);
          containers.push({ id: group.containerId,
            name: typeof group.containerName === "string" && NAME.test(group.containerName) ? group.containerName : null,
            cpuPct: interval && interval > 0 ? finiteOrNull(group.cpuPct) : null,
            readBytesPerSec: interval && interval > 0 ? finiteOrNull(group.readBytesPerSecond) : null,
            writeBytesPerSec: interval && interval > 0 ? finiteOrNull(group.writeBytesPerSecond) : null,
            memoryBytes: finiteOrNull(group.memoryBytes) });
        }
        window.containers = containers;
      }
      windows.push(window);
    }
  }
  return windows;
}

export class SessionStore {
  get available(): boolean { return this.root !== null && !this.closed; }
  private readonly secret = randomBytes(32);
  private readonly entries = new Map<string, Entry>();
  private readonly states = new Map<string, State>();
  private discovered = -Infinity;
  private discoveryTruncated = false;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private directory: string, private root: FileHandle | null,
    private readonly configuredDirectory = directory) {}

  static async open(directory: string, explicit: boolean): Promise<SessionStore> {
    const store = new SessionStore(resolve(directory), null);
    if (!await store.attachRoot() && explicit) throw new Error("session-directory-unavailable");
    return store;
  }

  async rootIdentity(): Promise<{ dev: string; ino: string }> {
    if (!this.root || this.closed) throw new Error("session-directory-unavailable");
    const { dev, ino } = await this.root.stat({ bigint: true });
    return { dev: dev.toString(), ino: ino.toString() };
  }

  private async attachRoot(): Promise<boolean> {
    let handle: FileHandle | null = null;
    try {
      const canonical = await realpath(this.configuredDirectory);
      const before = await lstat(canonical, { bigint: true });
      handle = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const after = await handle.stat({ bigint: true });
      if (this.closed || !after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino ||
        await realpath(this.configuredDirectory) !== canonical) throw new Error();
      this.directory = canonical;
      this.root = handle;
      return true;
    } catch {
      await handle?.close();
      return false;
    }
  }

  private opaque(value: string): string {
    return createHmac("sha256", this.secret).update(value).digest("base64url").slice(0, 32);
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  /** Node has no portable openat: reject links and detect identity changes around each open. */
  private async confined(path: string): Promise<FileHandle> {
    if (!this.root || this.closed || path.length > 4096) throw new Error("evidence-unavailable");
    let rel = isAbsolute(path) ? relative(this.directory, path) : path;
    if (isAbsolute(path) && (rel === ".." || rel.startsWith(`..${sep}`))) rel = relative(this.configuredDirectory, path);
    const components = rel.split(sep);
    if (!rel || isAbsolute(rel) || components.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) throw new Error("evidence-unavailable");
    let file: FileHandle | null = null;
    try {
      const root = await this.root.stat();
      const parents = [];
      let parent = this.directory;
      for (let index = 0; index < components.length; index++) {
        const stat = await lstat(parent);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (index === 0 && (stat.dev !== root.dev || stat.ino !== root.ino))) throw new Error();
        parents.push({ path: parent, stat });
        parent = join(parent, components[index]!);
      }
      const expected = join(this.directory, rel);
      const before = await lstat(expected);
      if (!before.isFile() || before.isSymbolicLink() || await realpath(expected) !== expected) throw new Error();
      file = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const actual = await file.stat();
      const after = await lstat(expected);
      if (!actual.isFile() || await realpath(expected) !== expected ||
        before.dev !== actual.dev || before.ino !== actual.ino || after.dev !== actual.dev || after.ino !== actual.ino ||
        before.ctimeMs !== actual.ctimeMs || after.ctimeMs !== actual.ctimeMs) throw new Error();
      for (const previous of parents) {
        const current = await lstat(previous.path);
        if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== previous.stat.dev ||
          current.ino !== previous.stat.ino || current.ctimeMs !== previous.stat.ctimeMs) throw new Error();
      }
      return file;
    } catch {
      await file?.close();
      throw new Error("evidence-unavailable");
    }
  }

  private async json(path: string, limit: number, kind: "sidecar" | "report", expectedSignature?: string | null): Promise<unknown> {
    const handle = await this.confined(path);
    try {
      const before = await handle.stat();
      if (expectedSignature && expectedSignature !== `${before.dev}:${before.ino}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`) throw new Error("evidence-changed");
      if (before.size > limit) throw new Error(`unsupported-${kind}-size:${before.size}`);
      const buffer = Buffer.allocUnsafe(before.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error(`invalid-${kind}`);
      try { return JSON.parse(decoder.decode(buffer)); } catch { throw new Error(`invalid-${kind}`); }
    } finally { await handle.close(); }
  }

  profile(): Promise<Profile | null> {
    return this.serial(async () => {
      if (this.closed || (!this.root && !await this.attachRoot())) return null;
      const saved = await this.json("profile.json", PROFILE_LIMIT, "sidecar").catch(() => null);
      return isRecord(saved) && isProfile(saved.profile) ? saved.profile : null;
    });
  }

  private empty(id: string): SessionSummary {
    return { id, name: "Repeatability session", started: null, lastEventAt: null, state: "incomplete", verdict: null,
      expectedAttempts: null, attemptsObserved: 0, resultsObserved: 0, warnings: [], runs: [], truncated: 0 };
  }

  private async discover(): Promise<void> {
    if (this.closed || Date.now() - this.discovered < 5000) return;
    this.discovered = Date.now();
    if (!this.root && !await this.attachRoot()) return;
    if (!this.root) return;
    const found = new Map<string, Entry>();
    let count = 0;
    this.discoveryTruncated = false;
    try {
      const root = await this.root.stat();
      const before = await lstat(this.directory);
      if (!before.isDirectory() || root.dev !== before.dev || root.ino !== before.ino) throw new Error();
      const directory = await opendir(this.directory);
      for await (const item of directory) {
        if (++count > SESSION_LIMIT * 4) { this.discoveryTruncated = true; break; }
        if (!item.isFile() || !/^repeatability-.+\.jsonl?$/.test(item.name)) continue;
        const stem = item.name.replace(/\.jsonl?$/, "");
        const id = this.opaque(`session:${stem}`);
        if (!found.has(id) && found.size === SESSION_LIMIT) { this.discoveryTruncated = true; continue; }
        found.set(id, this.entries.get(id) ?? { id, stem, summary: this.empty(id), refreshed: -Infinity, revision: null });
      }
      const after = await lstat(this.directory);
      if (!after.isDirectory() || root.dev !== after.dev || root.ino !== after.ino) throw new Error();
      if (!this.discoveryTruncated) for (const id of this.entries.keys()) if (!found.has(id)) this.states.delete(id);
      this.entries.clear();
      for (const [id, entry] of found) this.entries.set(id, entry);
    } catch {
      // A discovery failure never authorizes a new file; selected evidence is checked on every open.
      for (const entry of this.entries.values()) warning(entry.summary, "session-discovery-unavailable");
    }
  }

  private async revision(entry: Entry): Promise<string> {
    const signatures: string[] = [];
    for (const extension of ["jsonl", "json"]) {
      let handle: FileHandle | null = null;
      try {
        handle = await this.confined(`${entry.stem}.${extension}`);
        const stat = await handle.stat();
        signatures.push(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
      } catch { signatures.push("unavailable"); }
      finally { await handle?.close(); }
    }
    return signatures.join("|");
  }

  private state(entry: Entry, selected: boolean): State {
    let state = this.states.get(entry.id);
    if (state) this.states.delete(entry.id);
    else state = { attempts: new Map(), summary: this.empty(entry.id), checked: -Infinity, selectedAt: -Infinity, bytes: 1024,
      identity: null, offset: 0, mtime: 0, anchor: Buffer.alloc(0), parts: [], pendingBytes: 0, skipping: false,
      reportSignature: null, reportRuns: null, reportStarted: null, reportVerdict: null, reportCount: 0 };
    if (selected) state.selectedAt = Date.now();
    this.states.set(entry.id, state);
    this.evict();
    return state;
  }

  private evict(): void {
    let bytes = 0;
    for (const state of this.states.values()) bytes += state.bytes;
    while (this.states.size > STATE_LIMIT || bytes > STATE_BYTE_LIMIT) {
      let victim = this.states.keys().next().value!;
      // List pagination must not restart actively selected journal tails.
      for (const [id, state] of this.states) if (Date.now() - state.selectedAt > 10_000) { victim = id; break; }
      bytes -= this.states.get(victim)!.bytes;
      this.states.delete(victim);
    }
  }

  private projectRun(raw: RecordValue, id: string, completed: boolean): RunSummary {
    const failed = Object.hasOwn(raw, "error");
    return { id, graph: String(raw.graph), device: raw.device as "cpu" | "gpu", round: Number(raw.round),
      status: completed ? failed ? "failed" : "completed" : "pending",
      label: completed && !failed && ["clean", "contended", "unknown"].includes(String(raw.label)) ? raw.label as RunSummary["label"] : null,
      medianMs: completed && !failed ? finiteOrNull(raw.medianMs) : null,
      p95Ms: completed && !failed ? finiteOrNull(raw.p95Ms) : null,
      hostCpuGhz: completed && !failed ? finiteOrNull(raw.hostCpuGhz) : null,
      hostCpuIpc: completed && !failed ? finiteOrNull(raw.hostCpuIpc) : null,
      error: failed && completed ? errorCategory(raw.error) : null };
  }

  private consume(state: State, entry: Entry, raw: unknown): void {
    if (!isRecord(raw)) { warning(state.summary, "malformed-record"); return; }
    if (raw.event === "gate-start") {
      const started = timestamp(raw.started);
      const graphs = raw.graphs, devices = raw.devices;
      if (!started || !Array.isArray(graphs) || !graphs.every((graph) => typeof graph === "string" && GRAPH.test(graph)) ||
        !Array.isArray(devices) || !devices.every((device) => device === "cpu" || device === "gpu") ||
        !Number.isSafeInteger(raw.rounds) || Number(raw.rounds) < 1 || graphs.length * devices.length * Number(raw.rounds) > Number.MAX_SAFE_INTEGER) {
        warning(state.summary, "malformed-record"); return;
      }
      const expected = new Set(graphs).size * new Set(devices).size * Number(raw.rounds);
      if (state.summary.started && (state.summary.started !== started || state.summary.expectedAttempts !== expected)) warning(state.summary, "conflicting-gate-start");
      else { state.summary.started = started; state.summary.expectedAttempts = expected; }
      state.summary.lastEventAt ??= started;
      return;
    }
    if (raw.event !== "run-start" && raw.event !== "run-result") { warning(state.summary, "unknown-record"); return; }
    const result = raw.event === "run-result";
    const record = result ? raw.run : raw;
    const key = attemptKey(record);
    if (!key || !isRecord(record) || (result && !Object.hasOwn(record, "error") &&
      (finiteOrNull(record.medianMs) === null || finiteOrNull(record.p95Ms) === null))) {
      warning(state.summary, "malformed-record"); return;
    }
    const at = timestamp(raw.at);
    if (at && (!state.summary.lastEventAt || at > state.summary.lastEventAt)) state.summary.lastEventAt = at;
    let attempt = state.attempts.get(key);
    if (!attempt) {
      if (state.attempts.size === RUN_LIMIT) {
        state.summary.truncated++; warning(state.summary, "run-limit-counts-partial"); return;
      }
      attempt = { run: this.projectRun(record, this.opaque(`run:${entry.id}:${key}`), false), started: false,
        resultHash: null, activityPath: null, lease: null };
      state.attempts.set(key, attempt);
    }
    if (!result) { attempt.started = true; return; }
    if (!attempt.started) warning(state.summary, "result-without-start");
    const projected = this.projectRun(record, attempt.run.id, true);
    const resultHash = this.opaque(JSON.stringify(record));
    if (attempt.resultHash) {
      if (attempt.resultHash !== resultHash) warning(state.summary, "conflicting-result");
      return;
    }
    attempt.run = projected; attempt.resultHash = resultHash;
    attempt.activityPath = typeof record.activityPath === "string" && record.activityPath.length <= 4096 ? record.activityPath : null;
    attempt.lease = leaseWindow(record.condition, record.device);
  }

  private reset(state: State): void {
    const summary = this.empty(state.summary.id);
    warning(summary, "evidence-discontinuity");
    state.summary = summary; state.attempts.clear(); state.offset = 0; state.parts = []; state.pendingBytes = 0;
    state.skipping = false; state.anchor = Buffer.alloc(0); state.reportSignature = null;
    state.reportRuns = null; state.reportVerdict = null; state.reportStarted = null;
  }

  private async tail(state: State, entry: Entry): Promise<void> {
    let handle: FileHandle;
    try { handle = await this.confined(`${entry.stem}.jsonl`); }
    catch { if (state.identity) { this.reset(state); warning(state.summary, "journal-unavailable"); } return; }
    try {
      const stat = await handle.stat();
      const identity = `${stat.dev}:${stat.ino}`;
      let changed = state.identity !== null && (state.identity !== identity || stat.size < state.offset || (stat.size === state.offset && stat.mtimeMs !== state.mtime));
      if (!changed && state.anchor.length) {
        const anchor = Buffer.allocUnsafe(state.anchor.length);
        const { bytesRead } = await handle.read(anchor, 0, anchor.length, state.offset - anchor.length);
        changed = bytesRead !== anchor.length || !anchor.equals(state.anchor);
      }
      if (changed) this.reset(state);
      state.identity = identity;
      const end = Math.min(stat.size, state.offset + TAIL_BUDGET);
      while (state.offset < end) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, end - state.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, state.offset);
        if (!bytesRead) break;
        state.offset += bytesRead;
        let start = 0;
        while (start < bytesRead) {
          const newline = chunk.indexOf(10, start);
          const complete = newline !== -1 && newline < bytesRead;
          const stop = complete ? newline : bytesRead;
          const part = chunk.subarray(start, stop);
          if (!state.skipping) {
            if (state.pendingBytes + part.length > RECORD_LIMIT) {
              warning(state.summary, "unsupported-record-size"); state.parts = []; state.pendingBytes = 0; state.skipping = true;
            } else if (complete) {
              const buffer = state.parts.length ? Buffer.concat([...state.parts, part], state.pendingBytes + part.length) : part;
              try { this.consume(state, entry, JSON.parse(decoder.decode(buffer))); }
              catch { warning(state.summary, "malformed-record"); }
              state.parts = []; state.pendingBytes = 0;
            } else { state.parts.push(part); state.pendingBytes += part.length; }
          }
          if (complete) state.skipping = false;
          start = stop + (complete ? 1 : 0);
        }
      }
      state.anchor = Buffer.allocUnsafe(Math.min(256, state.offset));
      const anchored = await handle.read(state.anchor, 0, state.anchor.length, state.offset - state.anchor.length);
      const after = await handle.stat();
      if (anchored.bytesRead !== state.anchor.length || after.size < state.offset || (after.size === stat.size && after.mtimeMs !== stat.mtimeMs)) {
        this.reset(state); return;
      }
      state.mtime = stat.mtimeMs;
      if (state.offset < stat.size) warning(state.summary, "journal-backlog");
      else state.summary.warnings = state.summary.warnings.filter((code) => code !== "journal-backlog");
    } catch { this.reset(state); warning(state.summary, "journal-unavailable"); }
    finally { await handle.close(); }
  }

  private async finalReport(state: State, entry: Entry): Promise<void> {
    let handle: FileHandle;
    try { handle = await this.confined(`${entry.stem}.json`); }
    catch {
      if (state.reportSignature) warning(state.summary, "report-unavailable");
      state.reportSignature = null; state.reportRuns = null; state.reportStarted = null; state.reportVerdict = null; return;
    }
    let signature: string;
    try { const stat = await handle.stat(); signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
    finally { await handle.close(); }
    if (signature === state.reportSignature) return;
    state.reportSignature = signature; state.reportRuns = null; state.reportVerdict = null; state.reportStarted = null;
    try {
      const raw = await this.json(`${entry.stem}.json`, REPORT_LIMIT, "report", signature);
      if (!isRecord(raw) || !timestamp(raw.started) || !Array.isArray(raw.runs) || !Array.isArray(raw.verdicts) ||
        raw.runs.length === 0 || raw.verdicts.length === 0 || raw.runs.some((run) => !attemptKey(run) || !isRecord(run) ||
          (!Object.hasOwn(run, "error") && (finiteOrNull(run.medianMs) === null || finiteOrNull(run.p95Ms) === null))) ||
        raw.verdicts.some((verdict) => !isRecord(verdict) || typeof verdict.graph !== "string" || !GRAPH.test(verdict.graph) ||
          !["cpu", "gpu"].includes(String(verdict.device)) || typeof verdict.pass !== "boolean")) throw new Error("invalid-report");
      const runs = new Map<string, Attempt>();
      const groups = new Set(raw.runs.map((run: RecordValue) => `${run.graph}:${run.device}`));
      const verdictGroups = new Set(raw.verdicts.map((verdict: RecordValue) => `${verdict.graph}:${verdict.device}`));
      if (groups.size !== verdictGroups.size || raw.verdicts.length !== verdictGroups.size || [...groups].some((group) => !verdictGroups.has(group))) throw new Error("invalid-report");
      const seen = new Set<string>();
      for (const record of raw.runs) {
        const key = attemptKey(record)!;
        if (seen.has(key)) throw new Error("invalid-report");
        seen.add(key);
        if (runs.size === RUN_LIMIT) continue;
        runs.set(key, { run: this.projectRun(record, this.opaque(`run:${entry.id}:${key}`), true), started: true,
          resultHash: null, activityPath: typeof record.activityPath === "string" && record.activityPath.length <= 4096 ? record.activityPath : null,
          lease: leaseWindow(record.condition, record.device) });
      }
      state.reportRuns = runs; state.reportStarted = timestamp(raw.started); state.reportCount = raw.runs.length;
      state.reportVerdict = raw.verdicts.every((verdict: RecordValue) => verdict.pass) ? "pass" : "fail";
      if (raw.runs.length > RUN_LIMIT) warning(state.summary, "run-list-truncated");
      state.summary.truncated = Math.max(state.summary.truncated, raw.runs.length - runs.size);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      warning(state.summary, /^unsupported-report-size:\d+$/.test(message) ? message : "invalid-report");
    }
  }

  private async refresh(entry: Entry, selected = false, revision: string | null = null): Promise<State> {
    const state = this.state(entry, selected);
    if (Date.now() - state.checked < 1000) return state;
    state.checked = Date.now();
    await this.tail(state, entry);
    await this.finalReport(state, entry);
    const runs = state.reportRuns ?? state.attempts;
    state.summary.runs = [...runs.values()].map((attempt) => attempt.run);
    state.summary.attemptsObserved = state.reportRuns ? state.reportCount : runs.size;
    state.summary.resultsObserved = state.reportRuns ? state.reportCount : state.summary.runs.filter((run) => run.status !== "pending").length;
    state.summary.state = state.reportVerdict ? "complete" : "incomplete";
    state.summary.verdict = state.reportVerdict;
    if (state.reportStarted) state.summary.started = state.reportStarted;
    state.summary.name = state.summary.started ? `Repeatability ${state.summary.started}` : "Repeatability session";
    if (this.discoveryTruncated) warning(state.summary, "session-discovery-truncated");
    entry.summary = { ...state.summary, runs: [], truncated: state.summary.truncated + state.summary.runs.length };
    entry.refreshed = Date.now();
    entry.revision = revision;
    // Bound retained buffer capacity and UTF-16 metadata, including both journal and report indexes.
    state.bytes = 1024 + state.parts.reduce((bytes, part) => bytes + part.buffer.byteLength, 0);
    for (const attempts of [state.attempts, state.reportRuns]) {
      if (attempts) for (const attempt of attempts.values()) state.bytes += 2048 + (attempt.activityPath?.length ?? 0) * 2;
    }
    this.evict();
    return state;
  }

  async list(cursor?: string): Promise<SessionPage> {
    return this.serial(async () => {
      if (this.closed) return { sessions: [], nextCursor: null, available: false };
      await this.discover();
      if (!this.available) return { sessions: [], nextCursor: null, available: false };
      let offset = 0;
      if (cursor) {
        const match = /^(\d{1,5})_([A-Za-z0-9_-]{32})$/.exec(cursor);
        if (!match || !timingSafeEqual(Buffer.from(match[2]!), Buffer.from(this.opaque(`page:${match[1]}`)))) return { sessions: [], nextCursor: null, available: true };
        offset = Number(match[1]);
      }
      const entries = [...this.entries.values()].sort((left, right) => left.stem.localeCompare(right.stem));
      const selected = entries.slice(offset, offset + 100);
      for (const entry of selected) {
        if (Date.now() - entry.refreshed < 5000) continue;
        const revision = await this.revision(entry);
        if (revision === entry.revision && !entry.summary.warnings.includes("journal-backlog")) {
          entry.refreshed = Date.now();
          continue;
        }
        await this.refresh(entry, false, revision);
      }
      const next = offset + selected.length;
      return { sessions: selected.map((entry) => structuredClone(entry.summary)),
        nextCursor: next < entries.length ? `${next}_${this.opaque(`page:${next}`)}` : null, available: true };
    });
  }

  async select(id: string): Promise<SessionSummary | null> {
    return this.serial(async () => {
      if (this.closed) return null;
      await this.discover();
      if (!this.available) return null;
      const entry = this.entries.get(id);
      return entry ? structuredClone((await this.refresh(entry, true)).summary) : null;
    });
  }

  async run(sessionId: string, runId: string): Promise<RunDetail | null> {
    return this.serial(async () => {
      if (this.closed) return null;
      await this.discover();
      if (!this.available) return null;
      const entry = this.entries.get(sessionId);
      if (!entry) return null;
      const state = await this.refresh(entry, true);
      const attempts = state.reportRuns ?? state.attempts;
      const selected = [...attempts.values()].find((attempt) => attempt.run.id === runId);
      if (!selected) return null;
      const detail: RunDetail = { run: structuredClone(selected.run), windows: selected.lease ? [structuredClone(selected.lease)] : [], warnings: [] };
      try {
        let activity: unknown;
        if (selected.activityPath) activity = await this.json(selected.activityPath, SIDECAR_LIMIT, "sidecar");
        else if (state.reportRuns) {
          const report = await this.json(`${entry.stem}.json`, REPORT_LIMIT, "report", state.reportSignature);
          if (isRecord(report) && Array.isArray(report.runs)) {
            const raw = report.runs.find((value) => attemptKey(value) === `${selected.run.round}:${selected.run.graph}:${selected.run.device}`);
            if (isRecord(raw)) activity = raw.activity;
          }
        }
        if (activity === undefined) warning(detail, "evidence-unavailable");
        else detail.windows.push(...activityWindows(activity, detail.warnings));
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        warning(detail, /^unsupported-(?:sidecar|report)-size:\d+$/.test(message) ? message : message === "invalid-sidecar" ? message : "evidence-unavailable");
      }
      return detail;
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.queue.then(async () => {
      this.entries.clear(); this.states.clear();
      await this.root?.close();
    }).catch(() => undefined);
  }
}
