import { describe, expect, it, vi } from "vitest";
// Browser modules deliberately have no build step.
// @ts-expect-error native browser JavaScript
import { series, downsample, pathFor, sourceAge, sourceStatus, History, rankProcesses } from "../src/panel/public/charts.js";
// @ts-expect-error native browser JavaScript
import { SSEParser, consumeToken, retryDelay, eventValue, connectStream } from "../src/panel/public/stream.js";

const sample = (elapsedMs: number, value: number | null, status = "measured") => ({ source: "host", observedAt: `t${elapsedMs}`, elapsedMs, metrics: { cpuBusyPct: value }, status });

describe("panel chart projections", () => {
  it("uses monotonic elapsed positions despite wall-clock reversal and splits missing intervals", () => {
    const points = series([sample(1000, 20), sample(2000, null), sample(3000, 80), sample(9000, 10)], "host", "cpuBusyPct", 1000);
    expect(points.map((p: { x: number }) => p.x)).toEqual([1000, 2000, 3000, 6000, 9000]);
    const path = pathFor(points, 0, 10000, 100, 100, 100);
    expect(path.match(/M/g)).toHaveLength(3);
    expect(path).not.toContain("NaN");
  });
  it("preserves extrema and gap boundaries when reducing dense readings", () => {
    const points = Array.from({ length: 1000 }, (_, i) => ({ x: i, y: i === 119 ? 99 : i === 299 ? null : 20 }));
    const reduced = downsample(points, 40);
    expect(reduced.some((p: { y: number }) => p.y === 99)).toBe(true);
    expect(reduced.some((p: { y: number | null }) => p.y === null)).toBe(true);
    expect(reduced.length).toBeLessThan(70);
    expect(reduced[0].x).toBe(0);
    expect(reduced.at(-1).x).toBe(999);
  });
  it("ages sources independently of heartbeats and never turns null age into fresh data", () => {
    const source = { status: "measured", ageMs: 1000, cadenceMs: 1000 };
    expect(sourceAge(source, 200, 2400)).toBe(3200);
    expect(sourceStatus(source, 200, 2400, true)).toBe("stale");
    expect(sourceStatus(source, 200, 200, false)).toBe("disconnected");
    expect(sourceStatus({ ...source, ageMs: null }, 200, 200, true)).toBe("stale");
  });
  it("deduplicates source observations, bounds ten-minute retention and marks resets", () => {
    const history = new History();
    history.reset([sample(1000, 20)], 100, 1000, false);
    const source = { id: "host", status: "measured", observedAt: "new", metrics: { cpuBusyPct: 30 } };
    history.append(source, 1100);
    history.append(source, 2100);
    expect(history.samples).toHaveLength(2);
    history.reset([sample(1000, 20), sample(2000, 30)], 3000, 2000, true);
    expect(history.samples.at(-1).status).toBe("stale");
    history.append({ ...source, observedAt: "later" }, 604000);
    expect(history.samples).toHaveLength(1);
  });
  it("anchors old retained samples to the snapshot clock, not the newest sample or wall clock", () => {
    const history = new History();
    history.reset([{ ...sample(300000, 20), observedAt: "2099-01-01T00:00:00Z" }], 100, 600000, true);
    expect(history.elapsed(200)).toBe(600100);
    const points = series(history.samples, "host", "cpuBusyPct", 1000);
    expect(pathFor(points, 0, 600000, 100, 400, 120)).toMatch(/^M200\.00,/);
    expect(history.samples.at(-1)).toMatchObject({ elapsedMs: 600000, status: "stale" });
    history.append({ id: "host", observedAt: "2000-01-01T00:00:00Z", status: "measured", metrics: { cpuBusyPct: 30 } }, 300);
    expect(history.samples.at(-1).elapsedMs).toBe(600200);
    history.reset([sample(1000, 20)], 400, 602000, false);
    expect(history.samples).toEqual([]);
  });
  it("keeps multicore process rates and sorts unknown values last in either direction", () => {
    const rows = [{ name: "worker", pid: 4, cpuPct: 250, observer: false }, { name: "unknown", pid: 2, cpuPct: null, observer: false }, { name: "panel", pid: 3, cpuPct: 1, observer: true }];
    expect(rankProcesses(rows, "", "cpuPct", true, false).map((r: { pid: number }) => r.pid)).toEqual([4, 2]);
    expect(rankProcesses(rows, "", "cpuPct", false, true).map((r: { pid: number }) => r.pid)).toEqual([3, 4, 2]);
    expect(rankProcesses(rows, "WORK", "cpuPct", true, true)[0].cpuPct).toBe(250);
  });
});

describe("panel authenticated stream", () => {
  it("accepts global sequence skips, deduplicates events and aborts on teardown", async () => {
    const seen: number[] = [];
    const bytes = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    let signal: AbortSignal | undefined;
    const request = async (_path: string, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return new Response(body);
    };
    const stop = connectStream(request, (event: { seq: number }) => seen.push(event.seq), () => {});
    const send = (seq: number, type: string) => controller.enqueue(bytes.encode(`data: ${JSON.stringify({ version: 1, seq, type, observedAt: "now", data: null })}\n\n`));
    send(1, "snapshot");
    send(5, "heartbeat");
    send(5, "heartbeat");
    send(9, "heartbeat");
    try {
      await vi.waitFor(() => expect(seen).toEqual([1, 5, 9]));
    } finally { stop(); }
    expect(signal?.aborted).toBe(true);
  });
  it("parses split CRLF, multiline fields and multiple frames without replay", () => {
    const frames: string[] = [];
    const parser = new SSEParser((data: string) => frames.push(data));
    parser.push(": comment\r\ndata: {\"version\":1,\r");
    parser.push("\ndata: \"type\":\"heartbeat\"}\r\n\r");
    parser.push("\ndata: second\n\n");
    expect(frames).toEqual(['{"version":1,\n"type":"heartbeat"}', "second"]);
    parser.push("data: unfinished");
    expect(frames).toHaveLength(2);
  });
  it("rejects oversize frames including multibyte text", () => {
    const parser = new SSEParser(() => {}, 30);
    expect(() => parser.push("data: " + "界".repeat(10))).toThrow("frame-limit");
  });
  it("consumes capabilities only from the fragment and removes it even when malformed", () => {
    const replaced: string[] = [];
    const location = { hash: `#token=${"a".repeat(64)}`, pathname: "/", search: "" };
    const history = { replaceState: (_a: unknown, _b: unknown, value: string) => replaced.push(value) };
    expect(consumeToken(location, history)).toBe("a".repeat(64));
    expect(replaced).toEqual(["/"]);
    expect(consumeToken({ ...location, hash: "#token=bad" }, history)).toBeNull();
  });
  it("bounds reconnect delays and rejects incompatible envelopes", () => {
    expect(retryDelay(0)).toBe(500);
    expect(retryDelay(100)).toBe(10000);
    expect(eventValue('{"version":2,"type":"snapshot","seq":1}')).toBeNull();
    expect(eventValue('{"version":1,"type":"heartbeat","seq":1,"observedAt":"now","data":null}')?.type).toBe("heartbeat");
    expect(eventValue("bad")).toBeNull();
  });
});
