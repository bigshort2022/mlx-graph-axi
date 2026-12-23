import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundSource, GpuCollector, HostCollector, NativeCollector, projectGpu, projectNative } from "../src/panel/collectors.js";
import { TelemetryHub } from "../src/panel/hub.js";
import { unavailableSource, type SourceState } from "../src/panel/protocol.js";

// Native module namespaces are immutable; preserve the actual OS implementation
// behind a configurable module boundary for deterministic counter snapshots.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return { ...actual };
});

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
const nativeReply = (extra = {}) => ({ version: 1, ok: true, id: "processes", status: "measured", metrics: {}, attributes: {}, processes: [], ...extra });
const row = { pid: 1, startId: "123", name: "python3.12", commandLine: "python train.py --token '<redacted>'", commandStatus: "captured", cpuPct: 320, intervalMs: 2000, readBytesPerSec: 10, writeBytesPerSec: 0, observer: false };

it("projects only safe known native fields, preserves multicore rates and bounds inventory bytes", () => {
  const projected = projectNative(nativeReply({ stderr: "SECRET_SENTINEL", attributes: { path: "/private/SECRET_SENTINEL", readable: 201 },
    processes: Array.from({ length: 201 }, (_, i) => ({ ...row, pid: i + 1, commandLine: "x".repeat(4096), argv: ["SECRET_SENTINEL"] })) }), "processes");
  expect(projected.processes![0]!.cpuPct).toBe(320);
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(240 * 1024);
  expect(projected.truncated).toBe(201 - projected.processes!.length);
  expect(JSON.stringify(projected)).not.toContain("SECRET_SENTINEL");
  expect(projectNative(nativeReply({ processes: [{ ...row, commandLine: "/private/SECRET_SENTINEL" }] }), "processes").processes![0]!.commandLine).toBeNull();
});

it("accounts exactly for truncation count digit growth at the payload boundary", () => {
  const source = unavailableSource("processes", 2000, "test");
  source.truncated = 9;
  source.processes = Array.from({ length: 80 }, (_, index) => ({ ...row, pid: index + 1, commandLine: "" }));
  const limit = 239 * 1024;
  let remaining = limit - Buffer.byteLength(JSON.stringify(source));
  for (const processRow of source.processes) {
    const length = Math.min(4096, remaining);
    processRow.commandLine = "x".repeat(length);
    remaining -= length;
  }
  expect(remaining).toBe(0);
  source.processes.push({ ...row, pid: 81 });
  const bounded = boundSource(source);
  expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(limit);
  expect(bounded.truncated).toBe(11);
  expect(bounded.processes).toHaveLength(79);
});

it("uses observed GPU status fields without inventing unsupported metrics or forwarding errors", () => {
  const source = projectGpu({ readiness: "contended", attribution: "verified", reasons: ["OTHER_GPU_TIME", "/private/SECRET_SENTINEL"], windowMs: 309,
    deviceActivePct: 100, meanMHz: 1532, gpuUsers: [{ pid: 85893, process: "python3.12", port: null, gpuPct: 91.5 }], gpuUsersTotal: 2, error: "SECRET_SENTINEL" });
  expect(source.metrics).toEqual({ deviceActivePct: 100, meanMHz: 1532 });
  expect(source.intervalMs).toBe(309);
  expect(source.gpuUsers).toEqual([{ pid: 85893, name: "python3.12", gpuPct: 91.5 }]);
  expect(JSON.stringify(source)).not.toContain("SECRET_SENTINEL");
  expect(projectGpu({}).metrics).toEqual({ deviceActivePct: null, meanMHz: null });
  expect(projectGpu({}).status).toBe("unavailable");
});

it("shares a single pending GPU window and projects a fresh one after pause", async () => {
  let count = 0;
  const released: number[] = [];
  const reader = new GpuCollector(async () => {
    const pid = 100 + count;
    return { pid, close: async () => { released.push(pid); },
      read: async () => ({ windowMs: 301, readiness: "clean", deviceActivePct: ++count,
        gpuUsers: [{ pid: 12, process: "mlx", gpuPct: 1 }], diagnostic: "SECRET_SENTINEL" }) };
  });
  const [first, other] = await Promise.all([reader.sample(), reader.sample()]);
  expect(first).toBe(other);
  expect(first.observerPids).toEqual([process.pid, 100]);
  expect(first.attributes.readiness).toBe("clean");
  expect(first.gpuUsers).toEqual([{ pid: 12, name: "mlx", gpuPct: 1 }]);
  expect(JSON.stringify(first)).not.toContain("SECRET_SENTINEL");
  await reader.pause();
  expect(released).toEqual([100]);
  expect((await reader.sample()).metrics.deviceActivePct).toBe(2);
  await reader.close();
  expect(released).toEqual([100, 101]);
  expect((await reader.sample()).status).toBe("unavailable");
});

it.each([60_000, -60_000])("discards a window crossing a wall/uptime change of %i ms and reopens once", async jump => {
  vi.useFakeTimers();
  const closed: number[] = [];
  let opened = 0;
  const reader = new GpuCollector(async () => {
    const pid = ++opened;
    return { pid, close: async () => { closed.push(pid); }, read: async () => {
      if (pid === 1) vi.setSystemTime(Date.now() + jump);
      return { deviceActivePct: 45 };
    } };
  });
  expect(await reader.sample()).toMatchObject({ status: "unavailable", reason: "gpu_discontinuity" });
  expect(closed).toEqual([1]);
  expect((await reader.sample()).observerPids).toEqual([process.pid, 2]);
  vi.setSystemTime(Date.now() + jump);
  expect((await reader.sample()).observerPids).toEqual([process.pid, 3]);
  expect(closed).toEqual([1, 2]);
  await reader.close();
});

it("recovers from a reader error across sleep, but latches a failure on the fresh reader", async () => {
  vi.useFakeTimers();
  let opened = 0;
  const closed: number[] = [];
  const collector = new GpuCollector(async () => {
    const pid = ++opened;
    return { pid, close: async () => { closed.push(pid); }, read: async () => {
      if (pid === 1) vi.setSystemTime(Date.now() + 30_000);
      throw Error("device unavailable");
    } };
  });
  expect((await collector.sample()).reason).toBe("gpu_discontinuity");
  expect((await collector.sample()).reason).toBe("gpu_unavailable");
  expect((await collector.sample()).reason).toBe("gpu_unavailable");
  await collector.close();
  expect(closed).toEqual([1, 2]);
});

it.each(["close", "timeout"])("cancels a stuck shared GPU window on %s and ignores late replies", async mode => {
  vi.useFakeTimers();
  let signal!: AbortSignal;
  let deliver!: (value: unknown) => void;
  const reader = new GpuCollector(async () => ({ pid: 122, close: async () => {},
    read: s => new Promise(resolve => { signal = s; deliver = resolve; }) }));
  const pending = reader.sample();
  await Promise.resolve();
  if (mode === "close") await reader.close();
  else await vi.advanceTimersByTimeAsync(5000);
  expect(signal.aborted).toBe(true);
  deliver({ deviceActivePct: 95 });
  expect((await pending).status).toBe("unavailable");
  expect((await reader.sample()).status).toBe("unavailable");
  await reader.close();
});

it("keeps a shared GPU window alive across a suspension, then discards it and starts fresh", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deliveries: Array<(value: unknown) => void> = [];
  let opened = 0;
  const reader = new GpuCollector(async () => ({ pid: 120 + ++opened, close: async () => {},
    read: () => new Promise(resolve => { deliveries.push(resolve); }) }));
  const pending = reader.sample();
  await vi.advanceTimersByTimeAsync(0);
  suspend(30_000);
  await vi.advanceTimersByTimeAsync(5000);
  deliveries[0]!({ deviceActivePct: 95 });
  expect((await pending).reason).toBe("gpu_discontinuity");
  const next = reader.sample();
  await vi.advanceTimersByTimeAsync(0);
  deliveries[1]!({ deviceActivePct: 40 });
  expect(await next).toMatchObject({ status: "measured", metrics: { deviceActivePct: 40 }, observerPids: [process.pid, 122] });
  await reader.close();
});

it("keeps shared GPU failures local without retrying or exposing diagnostics", async () => {
  let attempts = 0;
  const reader = new GpuCollector(async () => { attempts++; throw Error("SECRET_SENTINEL"); });
  expect((await reader.sample()).status).toBe("unavailable");
  expect(JSON.stringify(await reader.sample())).not.toContain("SECRET_SENTINEL");
  expect(attempts).toBe(1);
  await reader.close();
});

it("keeps guest clock metadata and truncates containers without exposing cgroup paths", () => {
  const source = projectNative({ version: 1, ok: true, id: "vm", status: "measured", metrics: { cpuBusyPct: 32 },
    attributes: { clockTicks: 100, guestObserverPid: 3, bootId: "SECRET_SENTINEL" },
    containers: Array.from({ length: 101 }, () => ({ id: "a".repeat(64), name: "worker", cpuPct: 240, memoryBytes: 100, cgroup: "/SECRET_SENTINEL" })) }, "vm");
  expect(source.containers).toHaveLength(100);
  expect(source.truncated).toBe(1);
  expect(source.attributes.clockDomain).toBe("guest-monotonic");
  expect(JSON.stringify(source)).not.toContain("SECRET_SENTINEL");
});

async function interpreter(reply: string, delayMs = 0): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "panel-monitor-")); directories.push(directory);
  const file = join(directory, "observer");
  await writeFile(file, `#!/usr/bin/env node\nprocess.stdout.write('{"version":1,"ready":true}\\n');\nprocess.stdin.on('data', () => setTimeout(() => process.stdout.write(${JSON.stringify(reply)}), ${delayMs}));\n`);
  await chmod(file, 0o700);
  return file;
}

it.each([["malformed", "not json SECRET_SENTINEL\n"], ["oversized", "x".repeat(256 * 1024 + 1) + "\n"]])("rejects %s native replies without exposing raw output", async (_label, reply) => {
  const collector = new NativeCollector({ python: await interpreter(reply) });
  try {
    const source = await collector.sample("processes");
    expect(source.status).toBe("unavailable");
    expect(JSON.stringify(source)).not.toContain("SECRET_SENTINEL");
    expect((await collector.sample("processes")).status).toBe("unavailable");
  } finally { await collector.close(); }
});

// A host suspension reaches a pending deadline as a late callback: the monotonic clock jumps past it.
function suspend(ms: number): void {
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + ms);
}

it.each([[30_000, "measured"], [0, "unavailable"]])("after a %i ms suspension, a native request in flight is %s", async (gap, status) => {
  const collector = new NativeCollector({ python: await interpreter(JSON.stringify(nativeReply()) + "\n", 300) });
  try {
    expect((await collector.sample("processes")).status).toBe("measured");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const next = collector.sample("processes");
    while (!collector.busy) await new Promise(resolve => setImmediate(resolve));
    if (gap) suspend(gap);
    await vi.advanceTimersByTimeAsync(8000);
    expect((await next).status).toBe(status);
    expect((await collector.sample("processes")).status).toBe(status);
  } finally { await collector.close(); }
});

it("degrades missing Python without exposing its path", async () => {
  const collector = new NativeCollector({ python: "/not-present/SECRET_SENTINEL" });
  try { expect(await collector.sample("processes")).toMatchObject({ status: "unavailable", reason: "monitor_unavailable" }); }
  finally { await collector.close(); }
});

it("degrades missing gpu-axi and never retries a failed observer", async () => {
  vi.stubEnv("PATH", "/not-present");
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", undefined);
  const collector = new GpuCollector();
  try {
    expect((await collector.sample()).status).toBe("unavailable");
    expect((await collector.sample()).reason).toBe("gpu_unavailable");
  } finally { await collector.close(); }
});

async function gpuExecutable(script = `console.log(JSON.stringify({deviceActivePct:7,meanMHz:555}));`): Promise<{ directory: string; executable: string }> {
  const directory = await mkdtemp(join(tmpdir(), "panel-gpu-")); directories.push(directory);
  const executable = join(directory, "gpu-axi");
  await writeFile(executable, `#!${process.execPath}\nif (JSON.stringify(process.argv.slice(2)) !== '["status","--json"]') process.exit(23);\n${script}\n`);
  await chmod(executable, 0o700);
  return { directory, executable };
}

const statusPipe = `
if (process.env.GPU_AXI_STATUS_POLL !== "1") process.exit(2);
let pollId = 0;
function send() {
  const line = JSON.stringify({pollVersion:1, pollId:++pollId, windowMs:300, deviceActivePct:pollId, meanMHz:520});
  process.stdout.write(line.slice(0, 5));
  setImmediate(() => process.stdout.write(line.slice(5) + "\\n"));
}
send();
process.stdin.on("data", data => data.toString() === "?" ? send() : process.exit(3));
`;

it("shares fresh GPU windows, releases the reader at pause and resumes with a new reader", async () => {
  const { executable } = await gpuExecutable(statusPipe);
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", executable);
  const collector = new GpuCollector();
  try {
    const [first, concurrent] = await Promise.all([collector.sample(), collector.sample()]);
    expect(first).toMatchObject({ status: "measured", intervalMs: 300, metrics: { deviceActivePct: 1 } });
    expect(concurrent).toEqual(first);
    const second = await collector.sample();
    expect(second.metrics.deviceActivePct).toBe(2);
    expect(second.observerPids).toEqual(first.observerPids);
    await collector.pause();
    expect(() => process.kill(first.observerPids[1]!, 0)).toThrow(/ESRCH/);
    const resumed = await collector.sample();
    expect(resumed.metrics.deviceActivePct).toBe(1);
    expect(resumed.observerPids).not.toEqual(first.observerPids);
  } finally { await collector.close(); }
});

it.each(["replay", "version", "oversized", "malformed", "exit", "extra"])("retires a failed GPU pipe on %s", async kind => {
  const { executable } = await gpuExecutable(`
    const line = JSON.stringify({ pollVersion:1, pollId:1, deviceActivePct:10 });
    console.log(line);
    process.stdin.on("data", () => {
      const kind = ${JSON.stringify(kind)};
      if (kind === "exit") process.exit(0);
      if (kind === "oversized") process.stdout.write("x".repeat(1024 * 1024 + 1));
      if (kind === "malformed") console.log("SECRET_SENTINEL");
      if (kind === "version") console.log(JSON.stringify({pollVersion:2,pollId:2,deviceActivePct:1}));
      if (kind === "extra") process.stdout.write('{"pollVersion":1,"pollId":2,"deviceActivePct":10}\\n{}\\n');
      if (kind === "replay") console.log(line);
    });
  `);
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", executable);
  const collector = new GpuCollector();
  try {
    expect((await collector.sample()).status).toBe("measured");
    const bad = await collector.sample();
    expect(bad.status).toBe("unavailable");
    expect(JSON.stringify(bad)).not.toContain("SECRET_SENTINEL");
    await collector.pause();
    expect((await collector.sample()).status).toBe("unavailable");
  } finally { await collector.close(); }
});

it("times out a stalled GPU reply and releases its process without another poll", async () => {
  const { executable } = await gpuExecutable(`
    console.log('{"pollVersion":1,"pollId":1,"deviceActivePct":20}');
    process.stdin.resume();
  `);
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", executable);
  const collector = new GpuCollector();
  try {
    const first = await collector.sample();
    expect(first.status).toBe("measured");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = collector.sample();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).status).toBe("unavailable");
    vi.useRealTimers();
    await collector.close();
    expect(() => process.kill(first.observerPids[1]!, 0)).toThrow(/ESRCH/);
  } finally { vi.useRealTimers(); await collector.close(); }
});

it("accepts complete multi-line legacy output only after EOF", async () => {
  const { executable } = await gpuExecutable(`process.stdout.write(JSON.stringify({deviceActivePct:42}, null, 2));`);
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", executable);
  const collector = new GpuCollector();
  try { expect((await collector.sample()).metrics.deviceActivePct).toBe(42); }
  finally { await collector.close(); }
});

it("honors the exit status of legacy readers even after apparently valid output", async () => {
  const { executable } = await gpuExecutable(`console.log('{"deviceActivePct":42}'); process.exitCode=1;`);
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", executable);
  const collector = new GpuCollector();
  try { expect((await collector.sample()).status).toBe("unavailable"); }
  finally { await collector.close(); }
});

it("uses an executable GPU override without requiring gpu-axi on PATH", async () => {
  const { executable } = await gpuExecutable();
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", executable);
  vi.stubEnv("PATH", "/not-present");
  const collector = new GpuCollector();
  try {
    const first = await collector.sample();
    expect(first).toMatchObject({ status: "measured", metrics: { deviceActivePct: 7, meanMHz: 555 } });
    const next = await collector.sample();
    expect(next.status).toBe("measured");
    expect(next.observerPids).not.toEqual(first.observerPids);
  } finally { await collector.close(); }
});

it.each(["missing", "non-executable", "directory", "empty"])("rejects %s GPU overrides without falling back to a working PATH executable", async kind => {
  const { directory, executable } = await gpuExecutable();
  const invalid = join(directory, kind === "non-executable" ? "not-executable" : "SECRET_SENTINEL");
  if (kind === "non-executable") await writeFile(invalid, "not an executable");
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", kind === "directory" ? directory : kind === "empty" ? "" : invalid);
  vi.stubEnv("PATH", directory);
  const collector = new GpuCollector();
  try {
    const source = await collector.sample();
    expect(source.status).toBe("unavailable");
    expect(JSON.stringify(source)).not.toContain("SECRET_SENTINEL");
    vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", executable);
    expect((await collector.sample()).status).toBe("unavailable");
  } finally { await collector.close(); }
});

it("normalizes host CPU, reports literal memory, and gaps counter resets", () => {
  const cpu = (user: number, idle: number): os.CpuInfo => ({ model: "cpu", speed: 0, times: { user, idle, sys: 0, nice: 0, irq: 0 } });
  vi.spyOn(os, "cpus").mockReturnValueOnce([cpu(0, 0)]).mockReturnValueOnce([cpu(300, 100)]).mockReturnValueOnce([cpu(1, 1)]);
  vi.spyOn(os, "totalmem").mockReturnValue(1000);
  vi.spyOn(os, "freemem").mockReturnValue(250);
  const collector = new HostCollector();
  expect(collector.sample().metrics.cpuBusyPct).toBeNull();
  expect(collector.sample().metrics).toEqual({ cpuBusyPct: 75, cores: 1, totalBytes: 1000, freeBytes: 250, nonFreeBytes: 750 });
  expect(collector.sample().metrics.cpuBusyPct).toBeNull();
});

function measured(id: "host" | "processes" | "gpu" | "vm"): SourceState {
  return { ...unavailableSource(id, id === "host" ? 1000 : id === "vm" ? 5000 : 2000, ""), status: "measured", reason: null,
    observedAt: new Date().toISOString(), metrics: id === "host" ? { cpuBusyPct: 10 } : { observerCpuPct: 1 } };
}
function stubObservers(): void {
  vi.spyOn(HostCollector.prototype, "sample").mockImplementation(() => measured("host"));
  vi.spyOn(NativeCollector.prototype, "sample").mockImplementation(async id => measured(id));
  vi.spyOn(NativeCollector.prototype, "reset").mockResolvedValue();
  vi.spyOn(GpuCollector.prototype, "sample").mockImplementation(async () => measured("gpu"));
}

describe("shared telemetry lifecycle", () => {
  it("keeps full-rate GPU and process observations on separate deadlines across resume", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    stubObservers();
    const hub = new TelemetryHub({ vm: true });
    const gpu: number[] = [], processes: number[] = [], vm: number[] = [];
    const observe = (s: SourceState) => {
      if (s.status !== "measured") return;
      if (s.id === "gpu") gpu.push(performance.now());
      if (s.id === "processes") processes.push(performance.now());
      if (s.id === "vm") vm.push(performance.now());
    };
    for (let pass = 0; pass < 2; pass++) {
      gpu.length = processes.length = vm.length = 0;
      const leave = hub.subscribe(observe);
      await vi.advanceTimersByTimeAsync(5999);
      expect(gpu).toHaveLength(3);
      expect(processes).toHaveLength(3);
      expect(vm).toHaveLength(2);
      expect(vm[1]! - vm[0]!).toBe(5000);
      expect(gpu[2]! - gpu[0]!).toBe(4000);
      expect(processes[2]! - processes[0]!).toBe(4000);
      for (const at of processes) expect(gpu.every(time => Math.abs(time - at) > 300)).toBe(true);
      leave();
      await vi.advanceTimersByTimeAsync(10001);
      expect(hub.snapshot().observerActive).toBe(false);
    }
    await hub.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares sampling across viewers, pauses after grace, and resumes with explicit gaps", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    stubObservers();
    const retire = vi.spyOn(GpuCollector.prototype, "pause");
    const hub = new TelemetryHub();
    const one = vi.fn(), two = vi.fn();
    const leaveOne = hub.subscribe(one), leaveTwo = hub.subscribe(two);
    await vi.advanceTimersByTimeAsync(2100);
    expect(HostCollector.prototype.sample).toHaveBeenCalledTimes(3);
    expect(one.mock.calls).toEqual(two.mock.calls);
    leaveOne(); await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.snapshot().observerActive).toBe(true);
    leaveTwo(); await vi.advanceTimersByTimeAsync(9999);
    expect(hub.snapshot().observerActive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(hub.snapshot().observerActive).toBe(false);
    expect(hub.snapshot().sources.find(s => s.id === "host")!.status).toBe("paused");
    expect(hub.snapshot().history.some(s => s.status === "paused" && s.metrics.cpuBusyPct === null)).toBe(true);
    const calls = one.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(one.mock.calls).toHaveLength(calls);
    const leave = hub.subscribe(one);
    await vi.advanceTimersByTimeAsync(1);
    expect(hub.snapshot().observerActive).toBe(true);
    expect(NativeCollector.prototype.reset).toHaveBeenCalledTimes(2);
    leave(); await hub.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("marks a late source stale, counts missed ticks, and never overlaps slow scans", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    stubObservers();
    let resolve!: (source: SourceState) => void;
    const delayed = new Promise<SourceState>(done => { resolve = done; });
    vi.mocked(NativeCollector.prototype.sample).mockResolvedValueOnce(measured("processes")).mockReturnValueOnce(delayed);
    const hub = new TelemetryHub(); hub.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(6500);
    const source = hub.snapshot().sources.find(s => s.id === "processes")!;
    expect(source.status).toBe("stale");
    expect(source.metrics.observerCpuPct).toBeNull();
    expect(source.missedTicks).toBeGreaterThan(0);
    expect(NativeCollector.prototype.sample).toHaveBeenCalledTimes(2);
    resolve(measured("processes")); await vi.advanceTimersByTimeAsync(1);
    expect(hub.snapshot().sources.find(s => s.id === "processes")!.status).toBe("measured");
    await hub.close();
  });

  it("retains ten monotonic minutes despite wall-clock jumps", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    stubObservers();
    const hub = new TelemetryHub(); hub.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(2000);
    vi.setSystemTime(new Date("1990-01-01"));
    await vi.advanceTimersByTimeAsync(601_000);
    const history = hub.snapshot().history;
    expect(history.at(-1)!.elapsedMs - history[0]!.elapsedMs).toBeLessThanOrEqual(600_000);
    expect(history[0]!.elapsedMs).toBeGreaterThanOrEqual(3000);
    await hub.close();
  });
});
