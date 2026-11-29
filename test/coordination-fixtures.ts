import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeReply = { status?: number; stdout: string; stderr?: string };

/** gpu-axi `lease claim --json` success (gpu-axi src/commands/lease.ts). */
export const GRANTED = {
  lease: "3f1c2a9e-0000-4000-8000-000000000001", state: "active", label: "clean", reasons: [],
  otherGpuPct: 0.2, topOther: [], calibration: { result: "passed", code: null },
};
const TOP_OTHER = [{ pid: 53214, process: "mlx-lm-go", port: 8082, gpuPct: 0.4, gpuMs: 3.2 }];
/** gpu-axi `lease release <id> --json` success. */
export const RELEASED = {
  lease: GRANTED.lease, state: "ended", endReason: "released", label: "clean", reasons: [], durationMs: 812.5,
  ownGpuMs: 12.1, otherGpuMs: 3.2, otherGpuPct: 0.4, topOther: TOP_OTHER, meanMHz: 1578, deviceActivePct: 5.1, exitedPids: [],
};
/** gpu-axi `admit --json`. */
export const ADMITTED = {
  admitted: true, label: "clean", ram: "normal", attribution: "verified", reasons: [], otherGpuPct: 0.3, topOther: [],
};
/** gpu-axi declined-claim error object (exit 1). */
export const DECLINED = {
  error: "lease declined: the GPU window is contended", code: "GPU_CONTENDED", label: "contended", otherGpuPct: 61.4,
  topOther: [{ pid: 53214, process: "mlx-lm-go", port: 8082, gpuPct: 61.4, gpuMs: 184.2 }],
  suggestion: 'gpu-axi lease claim --pid 1 --purpose "<purpose>" --max-seconds 30 --wait 60',
};
/** The worker's gpuLease built from GRANTED + RELEASED. */
export const LEASE_SUMMARY = {
  id: GRANTED.lease, label: "clean", reasons: [], durationMs: 812.5, ownGpuMs: 12.1, otherGpuMs: 3.2, otherGpuPct: 0.4,
  deviceActivePct: 5.1, meanMHz: 1578, topOther: TOP_OTHER, exitedPids: [], endReason: "released",
  admission: { label: "clean", reasons: [], otherGpuPct: 0.2 }, calibration: { result: "passed", code: null },
};
export const RUNTIME = {
  pythonPath: "/fake/python", pythonVersion: "3.12.8", mlxVersion: "0.32.5", graphVersion: "0.6.1", clusterVersion: "0.1.4",
  cpu: true, gpu: true, hardware: "Apple M4 Pro", os: "macOS 26.4.1",
};
/** A worker's host CPU conditions over the timed passes (specs/commands.md). */
export const HOST_CPU = { ghz: 3.74, ipc: 6.37 };

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const ok = (body: object): FakeReply => ({ stdout: JSON.stringify(body) });

/**
 * Writes an executable fake gpu-axi into dir. Each call appends "<PPID> <argv>" to calls.log.
 * A claim whose --pid is not the calling process (PPID) exits 3, so a successful claim proves
 * the caller claimed with its own PID.
 */
export function fakeGpuAxi(dir: string, replies: { claim?: FakeReply; release?: FakeReply; admit?: FakeReply } = {}) {
  const path = join(dir, "fake gpu-axi");
  const log = join(dir, "calls.log");
  const { claim = ok(GRANTED), release = ok(RELEASED), admit = ok(ADMITTED) } = replies;
  const reply = (r: FakeReply) =>
    `printf '%s\\n' ${quote(r.stdout)}; ${r.stderr ? `printf '%s\\n' ${quote(r.stderr)} >&2; ` : ""}exit ${r.status ?? 0}`;
  writeFileSync(path, `#!/bin/sh
printf '%s %s\\n' "$PPID" "$*" >> ${quote(log)}
case "$1 $2" in
  "lease claim")
    if [ "$3" != "--pid" ] || [ "$4" != "$PPID" ]; then echo 'claim --pid is not the calling process' >&2; exit 3; fi
    ${reply(claim)} ;;
  "lease release") ${reply(release)} ;;
  "admit --json") ${reply(admit)} ;;
esac
echo "unexpected gpu-axi call: $*" >&2
exit 4
`);
  chmodSync(path, 0o700);
  return { path, log };
}
