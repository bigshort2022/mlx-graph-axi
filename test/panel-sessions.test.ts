import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, open, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "../src/panel/sessions.js";

const started = "2026-12-04T12:00:00.000Z";
const gate = { event: "gate-start", started, rounds: 2, graphs: ["tiny"], devices: ["cpu", "gpu"] };
const attempt = { round: 1, graph: "tiny", device: "gpu" };
const result = { ...attempt, medianMs: 3, p95Ms: 4, hostCpuGhz: 3.2, hostCpuIpc: 2, label: "clean" };
const line = (value: unknown) => JSON.stringify(value) + "\n";
const start = (value = attempt) => ({ event: "run-start", at: started, ...value });
const finish = (value: unknown = result) => ({ event: "run-result", at: started, run: value });
const report = (runs: unknown[] = [result]) => ({ started, instrumented: true, steps: 30, runs,
  verdicts: [{ graph: "tiny", device: "gpu", pass: true }] });
let directory: string;
let stores: SessionStore[];
async function store() { const value = await SessionStore.open(directory, true); stores.push(value); return value; }
async function journal(contents: string, name = "one") {
  const path = join(directory, `repeatability-${name}.jsonl`);
  await writeFile(path, contents);
  return path;
}
async function only(value: SessionStore) { return (await value.list()).sessions[0]; }
function tick(ms = 1001) { vi.setSystemTime(Date.now() + ms); }

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "panel-sessions-"));
  stores = [];
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(async () => {
  for (const value of stores) value.close();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

describe("SessionStore", () => {
  it("distinguishes an absent default from an inaccessible explicit directory", async () => {
    const absent = await SessionStore.open(join(directory, "absent"), false);
    stores.push(absent);
    expect(absent.available).toBe(false);
    expect(await absent.list()).toEqual({ available: false, sessions: [], nextCursor: null });
    await expect(SessionStore.open(join(directory, "absent"), true)).rejects.toThrow("session-directory-unavailable");
  });

  it("keeps interrupted progress incomplete, deduplicates attempts and strips error secrets", async () => {
    await journal(line(gate) + line(start()) + line(start()) + line(finish({ ...attempt,
      error: "RAM_PRESSURE: /private/SECRET_SENTINEL token=SECRET_SENTINEL", medianMs: 0 })) + line(finish({ ...attempt,
      error: "RAM_PRESSURE: /private/SECRET_SENTINEL token=SECRET_SENTINEL", medianMs: 0 })));
    const value = await store();
    const session = await only(value);
    expect(session).toMatchObject({ state: "incomplete", verdict: null, expectedAttempts: 4,
      attemptsObserved: 1, resultsObserved: 1, started, lastEventAt: started });
    expect(session.runs).toEqual([]);
    expect(session.truncated).toBe(1);
    const selected = await value.select(session.id);
    expect(selected?.runs[0]).toMatchObject({ status: "failed", medianMs: null, p95Ms: null, error: "admission-rejected" });
    expect(JSON.stringify(selected)).not.toContain("SECRET_SENTINEL");
    expect(JSON.stringify(selected)).not.toContain(directory);
    expect(await value.select("../../etc/passwd")).toBeNull();
    expect(await value.run(session.id, "../one")).toBeNull();
  });

  it("waits for complete UTF-8 and JSON records and tails appended bytes", async () => {
    const path = await journal(line(gate));
    const value = await store();
    const session = await only(value);
    const bytes = Buffer.from(line(finish({ ...result, ignored: "π" })));
    const split = bytes.indexOf(Buffer.from("π")) + 1;
    await appendFile(path, bytes.subarray(0, split));
    tick();
    expect((await value.select(session.id))?.resultsObserved).toBe(0);
    await appendFile(path, bytes.subarray(split, bytes.length - 1));
    tick();
    expect((await value.select(session.id))?.resultsObserved).toBe(0);
    await appendFile(path, "\n");
    tick();
    const selected = await value.select(session.id);
    expect(selected?.resultsObserved).toBe(1);
    expect(selected?.warnings).toContain("result-without-start");
    expect(selected?.warnings).not.toContain("malformed-record");
    tick();
    expect((await value.select(session.id))?.resultsObserved).toBe(1);
  });

  it("warns about malformed complete records and conflicting results without double counting", async () => {
    await journal(line(gate) + "{bad SECRET_SENTINEL}\n" + line(finish()) + line(finish({ ...result, medianMs: 9 })) + line(start()));
    const value = await store();
    const selected = await value.select((await only(value)).id);
    expect(selected).toMatchObject({ attemptsObserved: 1, resultsObserved: 1, state: "incomplete" });
    expect(selected?.warnings).toEqual(expect.arrayContaining(["malformed-record", "conflicting-result", "result-without-start"]));
    expect(selected?.runs[0].medianMs).toBe(3);
    expect(JSON.stringify(selected)).not.toContain("SECRET_SENTINEL");
  });

  it("resets replaced, truncated and rewritten journals with an evidence discontinuity", async () => {
    const path = await journal(line(gate) + line(start()) + line(finish()));
    const value = await store();
    const id = (await only(value)).id;
    const replacement = join(directory, "replacement");
    await writeFile(replacement, line(gate) + line(start({ ...attempt, round: 2 })));
    await rename(replacement, path);
    tick();
    let selected = await value.select(id);
    expect(selected?.resultsObserved).toBe(0);
    expect(selected?.runs[0].round).toBe(2);
    expect(selected?.warnings).toContain("evidence-discontinuity");
    await writeFile(path, line(gate));
    tick();
    selected = await value.select(id);
    expect(selected?.attemptsObserved).toBe(0);
    await writeFile(path, line(gate) + line(start()) + line(finish({ ...result, medianMs: 8 })));
    tick();
    expect((await value.select(id))?.runs[0].medianMs).toBe(8);
    await writeFile(path, line(gate) + line(start()) + line(finish({ ...result, medianMs: 7 })));
    tick();
    expect((await value.select(id))?.runs[0].medianMs).toBe(7);
  });

  it("uses valid final reports, not observed result counts, as verdict authority", async () => {
    await journal(line(gate) + line(start()) + line(finish()));
    const value = await store();
    const id = (await only(value)).id;
    expect((await value.select(id))?.state).toBe("incomplete");
    await writeFile(join(directory, "repeatability-one.json"), JSON.stringify(report()));
    tick();
    expect(await value.select(id)).toMatchObject({ state: "complete", verdict: "pass", resultsObserved: 1 });
    await writeFile(join(directory, "repeatability-one.json"), JSON.stringify({ ...report(), verdicts: [{ pass: true }] }));
    tick();
    expect(await value.select(id)).toMatchObject({ state: "incomplete", verdict: null });
  });

  it("rejects malformed final reports and does not mistake arbitrary JSON for sessions", async () => {
    await writeFile(join(directory, "random.json"), JSON.stringify(report()));
    await writeFile(join(directory, "repeatability-one.json"), JSON.stringify({ ...report(), runs: [{ ...attempt }] }));
    const value = await store();
    const page = await value.list();
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]).toMatchObject({ state: "incomplete", verdict: null });
    expect(page.sessions[0].warnings).toContain("invalid-report");
  });

  it("bounds records, recovers after an oversized line and bounds indexed runs", async () => {
    const records = Array.from({ length: 1005 }, (_, index) => line(start({ ...attempt, round: index + 1 }))).join("");
    await journal(line(gate) + "x".repeat(1024 * 1024 + 1) + "\n" + records);
    const value = await store();
    const selected = await value.select((await only(value)).id);
    expect(selected?.warnings).toContain("unsupported-record-size");
    expect(selected?.runs).toHaveLength(1000);
    expect(selected?.truncated).toBeGreaterThanOrEqual(5);
    expect(selected?.warnings).toContain("run-limit-counts-partial");
  });

  it("paginates with opaque cursors and does not rediscover within five seconds", async () => {
    await Promise.all(Array.from({ length: 103 }, (_, index) => journal(line(gate), String(index).padStart(3, "0"))));
    const value = await store();
    const page = await value.list();
    expect(page.sessions).toHaveLength(100);
    expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const second = await value.list(page.nextCursor!);
    expect(second.sessions).toHaveLength(3);
    expect(new Set([...page.sessions, ...second.sessions].map((session) => session.id)).size).toBe(103);
    await journal(line(gate), "new");
    expect((await value.list(page.nextCursor!)).sessions).toHaveLength(3);
    tick(5001);
    expect((await value.list(page.nextCursor!)).sessions).toHaveLength(4);
    expect((await value.list("../SECRET_SENTINEL")).sessions).toEqual([]);
  });

  it("reports oversized sidecars and reports explicitly without parsing partial evidence", async () => {
    const sidecar = join(directory, "large.json");
    const handle = await open(sidecar, "w");
    await handle.truncate(32 * 1024 * 1024 + 1); await handle.close();
    await journal(line(gate) + line(finish({ ...result, activityPath: sidecar })));
    const value = await store();
    const selected = (await value.select((await only(value)).id))!;
    const detail = await value.run(selected.id, selected.runs[0].id);
    expect(detail?.warnings).toContain("unsupported-sidecar-size:33554433");
    const reportHandle = await open(join(directory, "repeatability-one.json"), "w");
    await reportHandle.truncate(64 * 1024 * 1024 + 1); await reportHandle.close();
    tick();
    const next = await value.select(selected.id);
    expect(next).toMatchObject({ state: "incomplete", verdict: null });
    expect(next?.warnings).toContain("unsupported-report-size:67108865");
  });

  it("rejects symlink files, symlink parent directories and traversal sidecar paths", async () => {
    const outside = await mkdtemp(join(tmpdir(), "panel-outside-"));
    try {
      await writeFile(join(outside, "evidence.json"), JSON.stringify({ version: 1, before: {}, during: {} }));
      await symlink(join(outside, "evidence.json"), join(directory, "repeatability-escape.json"));
      await symlink(outside, join(directory, "linked"));
      const paths = [join(outside, "evidence.json"), "../evidence.json", "linked/evidence.json"];
      await journal(line(gate) + paths.map((activityPath, index) => line(finish({ ...result, round: index + 1, activityPath }))).join(""));
      const value = await store();
      expect((await value.list()).sessions).toHaveLength(1);
      const selected = (await value.select((await only(value)).id))!;
      for (const run of selected.runs) {
        const detail = await value.run(selected.id, run.id);
        expect(detail?.windows).toEqual([]);
        expect(detail?.warnings).toContain("evidence-unavailable");
      }
      const path = join(directory, "repeatability-one.jsonl");
      await rm(path); await symlink(join(outside, "evidence.json"), path);
      tick();
      expect((await value.select(selected.id))?.warnings).toContain("journal-unavailable");
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it("loads only selected evidence and sanitizes process metadata and distinct measurement windows", async () => {
    const activityPath = join(directory, "activity", "selected.json");
    await mkdir(join(directory, "activity"));
    const process = { pid: 12, startId: "123", process: "node", commandStatus: "captured",
      commandLine: "node worker.mjs --token '<redacted>'", cpuPct: 250, intervalMs: 100,
      readBytes: 20, writeBytes: 40 };
    await writeFile(activityPath, JSON.stringify({ version: 1, timedDurationMs: 99,
      before: { processes: [{ ...process, commandLine: "node --token SECRET_SENTINEL" }] },
      during: { processes: [process, { ...process, pid: 13, process: "/private/SECRET_SENTINEL", commandStatus: "SECRET_SENTINEL", intervalMs: 0 }] },
      error: "SECRET_SENTINEL", vm: { status: "unavailable", error: "SECRET_SENTINEL" } }));
    await journal(line(gate) + line(finish({ ...result, activityPath,
      condition: { durationMs: 300, meanMHz: 1200, otherGpuPct: 4, reasons: ["SECRET_SENTINEL"] } })));
    const value = await store();
    const selected = (await value.select((await only(value)).id))!;
    expect(JSON.stringify(selected)).not.toContain("worker.mjs");
    const detail = (await value.run(selected.id, selected.runs[0].id))!;
    expect(detail.windows.map((window) => window.name)).toEqual(["gpu-lease", "host-before", "host-timed"]);
    const timed = detail.windows.find((window) => window.name === "host-timed")!;
    expect(timed.processes[0]).toMatchObject({ cpuPct: 250, readBytesPerSec: 200, writeBytesPerSec: 400,
      commandLine: "node worker.mjs --token '<redacted>'" });
    expect(timed.processes[1]).toMatchObject({ name: null, cpuPct: null, readBytesPerSec: null, commandStatus: "unavailable" });
    expect(detail.windows.find((window) => window.name === "host-before")?.processes[0].commandLine).toBeNull();
    expect(JSON.stringify(detail)).not.toContain("SECRET_SENTINEL");
    expect(JSON.stringify(detail)).not.toContain(directory);
    await rm(activityPath);
    expect((await value.run(selected.id, selected.runs[0].id))?.warnings).toContain("evidence-unavailable");
  });

  it("reads report-embedded historical activity on demand when no sidecar path exists", async () => {
    await writeFile(join(directory, "repeatability-one.json"), JSON.stringify(report([{ ...result,
      activity: { version: 1, timedDurationMs: 10, before: { processes: [] }, during: { processes: [] } } }])));
    const value = await store();
    const selected = (await value.select((await only(value)).id))!;
    expect(selected.state).toBe("complete");
    expect((await value.run(selected.id, selected.runs[0].id))?.windows.map((window) => window.name)).toEqual(["host-before", "host-timed"]);
    value.close();
    expect(await value.select(selected.id)).toBeNull();
  });
  it("keeps guest clocks, transport bounds, coverage and container metrics separate", async () => {
    const activityPath = join(directory, "guest.json");
    const interval = { status: "measured", sampleIntervalMs: 100, sampleIntervalMsBounds: [90, 110],
      system: { busyPct: 25, cpuCount: 4 }, coverage: { reusedPids: [8], gaps: ["SECRET_SENTINEL"] },
      processes: [{ pid: 12, startId: "42", process: "python3", commandStatus: "captured",
        commandLine: "python3 -m worker '--key=<redacted>'", cpuPct: 120, sampleIntervalMs: 100, readBytes: 10 }],
      cgroups: [{ containerId: "abcdef012345", containerName: "workload", sampleIntervalMs: 100,
        cpuPct: 150, readBytesPerSecond: 200, writeBytesPerSecond: 300, memoryBytes: 400 }] };
    await writeFile(activityPath, JSON.stringify({ version: 1, before: {}, during: {}, vm: {
      status: "measured", tickResolutionMs: 10, before: interval, during: interval,
      frames: { before: { hostSendOffsetMs: -2, hostReceiveOffsetMs: 1, roundTripMs: 3, guestScanMs: 1 },
        after: { hostSendOffsetMs: 98, hostReceiveOffsetMs: 102, roundTripMs: 4, guestScanMs: 2 } } } }));
    await journal(line(gate) + line(finish({ ...result, activityPath })));
    const value = await store();
    const selected = (await value.select((await only(value)).id))!;
    const detail = (await value.run(selected.id, selected.runs[0].id))!;
    const guest = detail.windows.find((window) => window.name === "guest-timed")!;
    expect(guest).toMatchObject({ intervalMs: 100, metrics: { tickResolutionMs: 10,
      intervalLowerMs: 90, intervalUpperMs: 110, reusedPidsCount: 1, gapsCount: 1,
      "before.hostSendOffsetMs": -2, "after.hostReceiveOffsetMs": 102 } });
    expect(guest.processes[0]).toMatchObject({ cpuPct: 120, readBytesPerSec: 100,
      commandLine: "python3 -m worker '--key=<redacted>'" });
    expect(guest.containers?.[0]).toMatchObject({ cpuPct: 150, memoryBytes: 400 });
    expect(JSON.stringify(detail)).not.toContain("SECRET_SENTINEL");
  });

  it("does not follow a selected sidecar replaced by a symlink or non-regular file", async () => {
    const path = join(directory, "sidecar.json");
    const external = join(directory, "other.json");
    await writeFile(path, JSON.stringify({ version: 1, before: {}, during: {} }));
    await writeFile(external, JSON.stringify({ version: 1, before: {}, during: {} }));
    await journal(line(gate) + line(finish({ ...result, activityPath: path })));
    const value = await store();
    const selected = (await value.select((await only(value)).id))!;
    expect((await value.run(selected.id, selected.runs[0].id))?.windows).toHaveLength(2);
    await rm(path); await symlink(external, path);
    expect((await value.run(selected.id, selected.runs[0].id))?.warnings).toContain("evidence-unavailable");
    await rm(path); await mkdir(path);
    expect((await value.run(selected.id, selected.runs[0].id))?.warnings).toContain("evidence-unavailable");
  });

  it("accepts reports beyond the sidecar cap while enforcing a separate report limit", async () => {
    const path = join(directory, "repeatability-one.json");
    const handle = await open(path, "w");
    try {
      await handle.write('{"ignored":"');
      const block = Buffer.alloc(1024 * 1024, 120);
      for (let index = 0; index < 33; index++) await handle.write(block);
      await handle.write('",' + JSON.stringify(report()).slice(1));
    } finally { await handle.close(); }
    const value = await store();
    expect(await only(value)).toMatchObject({ state: "complete", verdict: "pass", resultsObserved: 1 });
  });
  it("preserves complete report totals beyond the visible run cap and rejects duplicates beyond it", async () => {
    const path = join(directory, "repeatability-one.json");
    const runs = Array.from({ length: 1005 }, (_, index) => ({ ...result, round: index + 1 }));
    await writeFile(path, JSON.stringify(report(runs)));
    const value = await store();
    const selected = (await value.select((await only(value)).id))!;
    expect(selected).toMatchObject({ attemptsObserved: 1005, resultsObserved: 1005, truncated: 5, state: "complete" });
    expect(selected.runs).toHaveLength(1000);
    expect((await only(value)).truncated).toBe(1005);
    await writeFile(path, JSON.stringify(report([...runs, runs[1004]])));
    tick();
    expect(await value.select(selected.id)).toMatchObject({ state: "incomplete", verdict: null });
  });

  it("does not pair a cached result with replacement report evidence", async () => {
    const path = join(directory, "repeatability-one.json");
    await writeFile(path, JSON.stringify(report([{ ...result,
      activity: { version: 1, timedDurationMs: 10, before: {}, during: {} } }])));
    const value = await store();
    const selected = (await value.select((await only(value)).id))!;
    const replacement = join(directory, "new-report");
    await writeFile(replacement, JSON.stringify(report([{ ...result, medianMs: 20,
      activity: { version: 1, timedDurationMs: 200, before: {}, during: {} } }])));
    await rename(replacement, path);
    const detail = (await value.run(selected.id, selected.runs[0].id))!;
    expect(detail.windows).toEqual([]);
    expect(detail.warnings).toContain("evidence-unavailable");
    tick();
    expect((await value.select(selected.id))?.runs[0].medianMs).toBe(20);
  });
  it("continues selected byte offsets while paginating other sessions", async () => {
    const padding = line({ ...gate, ignored: "x".repeat(900_000) });
    const path = await journal(padding.repeat(5) + line(start()) + line(finish()), "000");
    await Promise.all(Array.from({ length: 12 }, (_, index) => journal(line(gate), `other-${index}`)));
    const value = await store();
    const id = (await value.list()).sessions[0].id;
    await value.select(id);
    tick();
    expect((await value.select(id))?.resultsObserved).toBe(1);
    tick(5001);
    await value.list();
    await appendFile(path, line(finish({ ...result, round: 2 })));
    tick();
    expect((await value.select(id))?.resultsObserved).toBe(2);
  });
  it("discovers a default session directory created after the panel starts", async () => {
    const root = join(directory, ".corpus", "gate");
    const value = await SessionStore.open(root, false);
    stores.push(value);
    expect(await value.list()).toEqual({ available: false, sessions: [], nextCursor: null });
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "repeatability-created.json"), JSON.stringify(report()));
    expect((await value.list()).available).toBe(false);
    tick(5001);
    const page = await value.list();
    expect(value.available).toBe(true);
    expect(page.available).toBe(true);
    expect(page.sessions[0]).toMatchObject({ state: "complete", verdict: "pass" });
    expect((await value.select(page.sessions[0].id))?.runs[0]).toMatchObject({ medianMs: 3 });
  });

  it("retains unchanged summaries beyond the state cache without reading report contents again", async () => {
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      writeFile(join(directory, `repeatability-${index}.json`), JSON.stringify(report()))));
    await journal(line(gate), "journal");
    const value = await store();
    const first = await value.list();
    expect(first.sessions.filter((session) => session.state === "complete")).toHaveLength(12);
    const probe = await open(join(directory, "repeatability-0.json"), "r");
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    // A content-read failure must not destroy summaries whose confined stat identity is unchanged.
    const fault = vi.spyOn(prototype, "read").mockRejectedValue(new Error("simulated content-read failure"));
    try {
      tick(5001);
      const second = await value.list();
      expect(second.sessions).toEqual(first.sessions);
      tick(5001);
      expect((await value.list()).sessions).toEqual(first.sessions);
    } finally { fault.mockRestore(); }
    await writeFile(join(directory, "repeatability-0.json"), JSON.stringify({ ...report(),
      verdicts: [{ graph: "tiny", device: "gpu", pass: false }] }));
    await appendFile(join(directory, "repeatability-journal.jsonl"), line(start()) + line(finish()));
    tick(5001);
    const updated = await value.list();
    expect(updated.sessions.filter((session) => session.verdict === "fail")).toHaveLength(1);
    expect(updated.sessions.find((session) => session.state === "incomplete")).toMatchObject({ resultsObserved: 1 });
  });

  it("does not adopt a replacement root after lazily opening the configured directory", async () => {
    const root = join(directory, "later");
    const value = await SessionStore.open(root, false);
    stores.push(value);
    await mkdir(root);
    await writeFile(join(root, "repeatability-one.json"), JSON.stringify(report()));
    tick(5001);
    const id = (await value.list()).sessions[0].id;
    expect((await value.select(id))?.state).toBe("complete");
    await rename(root, join(directory, "original-root"));
    await mkdir(root);
    await writeFile(join(root, "repeatability-one.json"), JSON.stringify(report([{ ...result, medianMs: 999 }])));
    tick(5001);
    expect(await value.select(id)).toMatchObject({ state: "incomplete", verdict: null, runs: [] });
  });
});
