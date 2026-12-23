import { describe, expect, it } from "vitest";
// @ts-expect-error native browser JavaScript
import { filterRuns, pinSet, selection } from "../src/panel/public/admin.js";

const failed = {
  id: "r1", graph: "Tiny", device: "gpu", round: 1, status: "failed", label: "unknown",
  medianMs: null, p95Ms: null, hostCpuGhz: null, hostCpuIpc: null,
  commandLine: "/private/key", error: "private failure",
};
const completed = {
  ...failed, id: "r2", device: "cpu", round: 2, status: "completed", label: "clean",
  medianMs: 2, p95Ms: 3, hostCpuGhz: 4, hostCpuIpc: 1, error: null,
};
const session = {
  id: "s1", name: "private session", warnings: ["private warning"], state: "incomplete",
  verdict: null, lastEventAt: null, truncated: 3, runs: [failed, completed],
};

describe("panel run filters and selection", () => {
  it("combines partial graph search with exact device and status without changing the rows", () => {
    const other = { ...completed, id: "r3", graph: "Large" };
    const runs = Object.freeze([failed, completed, other]);
    expect(filterRuns(runs, " TIN ", "cpu", "completed")).toEqual([completed]);
    expect(filterRuns(runs, "", "cpu", "failed")).toEqual([]);
    expect(filterRuns(runs, "", "gpu", "")).toEqual([failed]);
    expect(filterRuns(runs, "", "", "completed")).toEqual([completed, other]);
    expect(filterRuns(runs, "  ", "", "")).toBe(runs);
  });

  it("keeps the first twenty pins until a slot is freed", () => {
    const pins = pinSet();
    const runs = Array.from({ length: 21 }, (_, i) => ({ id: String(i) }));
    pins.sync({ id: "a", runs });
    for (const run of runs) pins.toggle(run.id);
    expect(pins.size).toBe(20);
    expect(pins.has("20")).toBe(false);
    pins.toggle("0");
    pins.toggle("20");
    expect(pins.has("0")).toBe(false);
    expect(pins.has("20")).toBe(true);
    pins.clear();
    expect(pins.size).toBe(0);
    expect(pins.owner).toBe("a");
  });

  it("prunes missing runs and clears pins when a session changes or disappears", () => {
    const pins = pinSet();
    pins.sync(session);
    pins.toggle("r1");
    pins.toggle("r2");
    const reduced = { ...session, runs: [completed] };
    expect(selection(reduced, pins)).toBeNull();
    pins.sync(reduced);
    expect(pins.size).toBe(1);
    expect(pins.has("r2")).toBe(true);
    const other = { ...session, id: "s2" };
    expect(selection(other, pins)).toBeNull();
    pins.sync(other);
    expect(pins.size).toBe(0);
    expect(selection(other, pins)).toBeNull();
    pins.toggle("r2");
    pins.sync(null);
    expect(pins.size).toBe(0);
    expect(pins.owner).toBeNull();
    expect(selection(null, pins)).toBeNull();
  });

  it("exports only allowlisted fields in observed order, including hidden pins and nulls", () => {
    const pins = pinSet();
    pins.sync(session);
    pins.toggle("r2");
    pins.toggle("r1");
    expect(filterRuns(session.runs, "", "cpu", "")).toEqual([completed]);
    expect(selection(session, pins)).toStrictEqual({
      version: 1, sessionId: "s1", state: "incomplete", verdict: null, lastEventAt: null, omitted: 3,
      runs: [
        { id: "r1", graph: "Tiny", device: "gpu", round: 1, status: "failed", label: "unknown", medianMs: null, p95Ms: null },
        { id: "r2", graph: "Tiny", device: "cpu", round: 2, status: "completed", label: "clean", medianMs: 2, p95Ms: 3 },
      ],
    });
  });

  it("resolves only pinned IDs against the latest summary, not the values at pin time", () => {
    const pins = pinSet();
    pins.sync(session);
    pins.toggle("r2");
    const refreshed = {
      ...session, state: "complete", verdict: "fail", lastEventAt: "2026-12-19T12:00:00Z",
      runs: [failed, { ...completed, medianMs: 5, p95Ms: 6 }],
    };
    expect(selection(refreshed, pins)).toMatchObject({
      state: "complete", verdict: "fail", lastEventAt: refreshed.lastEventAt,
      runs: [{ id: "r2", medianMs: 5, p95Ms: 6 }],
    });
  });
});
