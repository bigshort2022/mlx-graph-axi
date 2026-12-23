import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { isProfile } from "../src/worker/profile.js";

const row = { buildNs: 1000, evalWaitNs: 2000 };
const sample = {
  version: 1,
  workload: "gcn",
  device: "cpu",
  mlx: "0.32.5",
  revision: "a".repeat(64),
  input: "b".repeat(64),
  recordedAt: "2026-12-19T01:02:03Z",
  samples: Array(5).fill(row),
  memory: {
    baselineBytes: 100,
    peakBytes: 160,
    aboveBaselineBytes: 60,
    heldBytes: 140,
    releasedActiveBytes: 104,
    releasedCacheBytes: 32,
  },
};

it("accepts supported profiles with measured counters or explicit absence", () => {
  expect(isProfile(sample)).toBe(true);
  expect(isProfile({ ...sample, device: "gpu", memory: null })).toBe(true);
  const input = createHash("sha256").update('{"fixture":"causal-32x64-v1"}').digest("hex");
  expect(isProfile({ ...sample, workload: "attention", device: "gpu", input })).toBe(true);
  expect(isProfile({ ...sample, workload: "attention", device: "gpu" })).toBe(false);
});

it("rejects unsupported identities, invalid UTC dates and unprojected metadata", () => {
  expect(isProfile(null)).toBe(false);
  for (const change of [
    { version: 2 }, { mlx: "0.32.4" }, { workload: "attention" }, { workload: "other" }, { device: "auto" },
    { revision: "A".repeat(64) }, { input: "b".repeat(63) }, { input: "/private/input" },
    { recordedAt: "not a time" }, { recordedAt: "2026-02-29T01:02:03Z" }, { recordedAt: "2026-12-19T01:02:03.000Z" },
    { help: "private" }, { path: "/private" }, { memory: undefined },
  ]) expect(isProfile({ ...sample, ...change }), JSON.stringify(change)).toBe(false);
});

it("requires five complete rows of nonnegative safe integer timings and nothing else", () => {
  for (const samples of [null, [], Array(5), Array(4).fill(row), Array(6).fill(row)]) {
    expect(isProfile({ ...sample, samples })).toBe(false);
  }
  for (const last of [
    null, { buildNs: 1 }, { ...row, buildNs: Number.MAX_SAFE_INTEGER + 1 }, { ...row, evalWaitNs: -1 },
    { ...row, buildNs: 0.1 }, { ...row, raw: "private" },
  ]) expect(isProfile({ ...sample, samples: [row, row, row, row, last] })).toBe(false);
});

it("rejects partial, unsafe or inconsistent allocator counters", () => {
  expect(isProfile({ ...sample, memory: {} })).toBe(false);
  for (const change of [
    { peakBytes: 159 }, { heldBytes: 170 }, { baselineBytes: 170, aboveBaselineBytes: -10 },
    { releasedActiveBytes: "104" }, { releasedCacheBytes: NaN }, { releasedCacheBytes: 2 ** 53 },
    { raw: "private" },
  ]) expect(isProfile({ ...sample, memory: { ...sample.memory, ...change } }), JSON.stringify(change)).toBe(false);
});
