import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DECLINED, fakeGpuAxi, GRANTED, LEASE_SUMMARY } from "./coordination-fixtures.js";

const driver = fileURLToPath(new URL("./coordination_driver.py", import.meta.url));
const dirs: string[] = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mlx graph coordination "));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function drive(gpuAxi: string, mode: "lease" | "raise" | "admit") {
  const result = spawnSync("python3", ["-B", driver, gpuAxi, mode], { encoding: "utf8", timeout: 10_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

const calls = (log: string) => readFileSync(log, "utf8").trim().split("\n");
const verbs = (log: string) => calls(log).map((line) => line.split(" ").slice(1, 3).join(" "));

describe.skipIf(process.platform === "win32")("gpu-axi coordination in the worker process", () => {
  it("claims with its own PID, runs inside the lease, then releases", () => {
    const fake = fakeGpuAxi(tempDir());
    const out = drive(fake.path, "lease");
    expect(out).toMatchObject({ ok: true, ran: ["run"], result: { timing: { medianMs: 1 } } });
    expect(calls(fake.log)).toEqual([
      `${out.pid} lease claim --pid ${out.pid} --purpose mlx-graph-axi bench gpu sha256:0123456789ab steps:3 --max-seconds 30 --wait 7 --json`,
      `${out.pid} lease release ${GRANTED.lease} --json`,
    ]);
    expect(out.result.gpuLease).toEqual(LEASE_SUMMARY);
  });

  it("holds the lease at least 300 ms after the grant when the run returns at once", () => {
    const out = drive(fakeGpuAxi(tempDir()).path, "lease");
    expect(out.ok).toBe(true);
    expect(out.holdSeconds).toBeGreaterThanOrEqual(0.3);
  });

  it("releases at once after a benchmark error", () => {
    const out = drive(fakeGpuAxi(tempDir()).path, "raise");
    expect(out.holdSeconds).toBeLessThan(0.1);
  });

  it("releases before reporting a benchmark error", () => {
    const fake = fakeGpuAxi(tempDir());
    expect(drive(fake.path, "raise")).toMatchObject({ ok: false, error: "benchmark failed", ran: ["run"] });
    expect(verbs(fake.log)).toEqual(["lease claim", "lease release"]);
  });

  it("does not run when the claim is declined and keeps gpu-axi's code", () => {
    const fake = fakeGpuAxi(tempDir(), { claim: { status: 1, stdout: JSON.stringify(DECLINED), stderr: "calibrating" } });
    const out = drive(fake.path, "lease");
    expect(out).toMatchObject({ ok: false, code: "GPU_CONTENDED", ran: [], suggestion: DECLINED.suggestion });
    expect(out.error).toContain("lease declined: the GPU window is contended");
    expect(out.error).toContain("mlx-lm-go pid 53214 port 8082");
    expect(verbs(fake.log)).toEqual(["lease claim"]);
  });

  it.each([
    ["a non-JSON reply", { status: 1, stdout: "node: bad option", stderr: "SyntaxError" }, "GPU_AXI_INVALID_RESPONSE"],
    ["a failure without a code", { status: 1, stdout: JSON.stringify({ error: "boom" }) }, "GPU_AXI_FAILED"],
    ["a grant without a label", { stdout: JSON.stringify({ lease: GRANTED.lease, state: "active", note: "no-op" }) }, "GPU_AXI_INVALID_RESPONSE"],
  ])("maps %s to a stable code without running", (_, claim, code) => {
    expect(drive(fakeGpuAxi(tempDir(), { claim }).path, "lease")).toMatchObject({ ok: false, code, ran: [] });
  });

  it("reports a failed release after a successful run", () => {
    const release = { status: 1, stdout: JSON.stringify({ error: "registry busy", code: "REGISTRY_BUSY", suggestion: "gpu-axi lease list" }) };
    expect(drive(fakeGpuAxi(tempDir(), { release }).path, "lease")).toMatchObject({ ok: false, code: "REGISTRY_BUSY", ran: ["run"] });
  });

  it("reports a missing executable as unavailable", () => {
    expect(drive(join(tempDir(), "absent"), "lease")).toMatchObject({ ok: false, code: "GPU_AXI_UNAVAILABLE", ran: [] });
  });

  it("admits without claiming a lease", () => {
    const fake = fakeGpuAxi(tempDir());
    const out = drive(fake.path, "admit");
    expect(out.result).toEqual({
      admitted: true, label: "clean", reasons: [], otherGpuPct: 0.3, topOther: [], ram: "normal", attribution: "verified",
    });
    expect(calls(fake.log)).toEqual([`${out.pid} admit --json`]);
  });

  it("ships the module next to the worker", () => {
    expect(existsSync(fileURLToPath(new URL("../dist/worker/coordination.py", import.meta.url)))).toBe(true);
  });
});
