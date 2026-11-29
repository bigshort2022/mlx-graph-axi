---
status: done
depends: [local-graph-workflow]
specs:
  - specs/commands.md
  - specs/architecture.md
upstream-specs:
  - gpu-axi:docs/superpowers/specs/2026-11-25-gpu-axi-design.md
---

# Plan: gpu-axi coordination for `bench --coordinate`

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `mlx-graph-axi bench --coordinate` brackets the GCN timing with a `gpu-axi` lease (GPU) or admission check (CPU) and reports the contention label and lease summary beside the timings.

**Architecture:** The Node CLI validates flags, resolves the `gpu-axi` executable (`MLX_GRAPH_AXI_GPU_AXI`, then `PATH`) and passes it in the worker request. The Python worker, which submits the GPU work, runs `gpu-axi lease claim --pid <its own PID>` before input preparation and warm-ups and `gpu-axi lease release` after the timed passes, using a new stdlib-only module `src/worker/coordination.py`. The worker returns `gpuLease` / `gpuAdmission` in its result, or a coded failure that the CLI prints with gpu-axi's `code`.

**Tech Stack:** TypeScript on Node ≥20, Vitest, Python 3.12 worker (stdlib `subprocess`/`json` for coordination), `gpu-axi` CLI (`--json` output), POSIX shell fakes for tests.

---

## Scope

In scope (gpu-axi design §13.2, amended into `specs/commands.md` "GPU coordination" and `specs/architecture.md`):

- `bench --coordinate` (default off) and `bench --wait <0–600>` (GPU only, default 0).
- GPU: the worker claims with its own PID, inherits automatic calibration, releases before it exits, and reports `gpuLease`.
- CPU: the worker runs `gpu-axi admit` and reports `gpuAdmission`; it claims no lease.
- Stable error `code` on coordination failures; `GPU_AXI_UNAVAILABLE` when `gpu-axi` is missing; never an uncoordinated fallback.
- `MLX_GRAPH_AXI_GPU_AXI` env override; tests use fake `gpu-axi` executables through it.
- Skill routing and README.

Out of scope:

- `--allow-contended` or `--no-auto-calibrate` passthrough (see Follow-ups at closeout if a user needs a deliberate contended measurement).
- Making `--coordinate` the default (gpu-axi §13.2 item 1: off in v1).
- Any change to `gpu-axi`, `ram-axi`, or `mlx-lm-go`. Any write to the `gpu-axi` registry other than through its CLI.
- Coordinating `doctor` or the home view: they submit only a tiny availability probe, and the gpu-axi design calls for leases only for benchmark jobs.

## Implements

### Own specs

- `specs/commands.md` — "GPU coordination: `bench --coordinate`": locating `gpu-axi`, GPU claim/release, `--wait`, declined/failed coordination codes and suggestions, CPU admission, JSON and TOON output, labels as conditions; error `code` field in the general output paragraph.
- `specs/architecture.md` — extended worker deadline; `gpu-axi` as the worker's direct child with the worker PID as holder; no termination of `gpu-axi`; "Report the conditions of a measurement" principle.

### Upstream specs

- `gpu-axi:docs/superpowers/specs/2026-11-25-gpu-axi-design.md` — §6.5.1 (automatic calibration inherited through `lease claim`), §8.1–8.3 (claim, liveness reaping, release while the holder is alive), §9.4 (lease summary fields), §10.2–10.3 (flags, exit codes), §13.2 (consumer contract).

## Design decisions

1. **Who claims.** The Python worker claims with `os.getpid()`. The Node CLI only resolves the `gpu-axi` path and builds the purpose string. Reason: gpu-axi §8.3 requires the holder to be the process that submits the GPU work and to release while alive, because macOS drops a process's GPU counters at exit. A Node-side claim would label the worker's GPU time as "other".
2. **`--wait` default.** 0 seconds (range 0–600), passed unchanged to `lease claim --wait`, valid only with `--coordinate --device gpu`. Reason: matches gpu-axi's own default, keeps the CLI deadline short by default, and the decline error suggests `--wait 60`.
3. **Declined claim.** Fails the bench with exit 1 and no timings; `code` is gpu-axi's code unchanged. For waitable codes (`GPU_CONTENDED`, `GPU_UNKNOWN`, `LEASE_ACTIVE`, `WAIT_TIMEOUT`) the suggestion is the same bench command with `--coordinate --wait 60`; else gpu-axi's suggestion (for example `ram-axi status`). Never runs uncoordinated (gpu-axi §13.2 item 6).
4. **Crash still releases.** Python exceptions after a granted claim release in an `except` block, then re-raise. A hard death (CLI deadline `SIGKILL`, segfault) is covered by gpu-axi: every registry transaction checks holder identity and ends a dead holder's lease as `holder-exited` with label `unknown` / `HOLDER_EXITED` (gpu-axi §8.2; confirmed in `gpu-axi/src/leases/lifecycle.ts` `effectiveState`/`reapAll`, which also ends a *waiting* ticket whose holder died). No signal handlers, no Node-side cleanup.
5. **Label placement.** JSON: top-level `gpuLease` (GPU) or `gpuAdmission` (CPU) after the timing fields, absent without `--coordinate`. TOON: directly after `timing[1]`. Errors: `code` between `error` and `suggestion`. `contended`/`unknown` exit 0 with timings; help then starts with `gpu-axi status` and the rerun command.

Supporting choices: lease `--max-seconds 30` (the uncoordinated worker deadline bounds the leased run); purpose `mlx-graph-axi bench gpu sha256:<12 hex> steps:<N>` (no paths, no secrets); worker protocol version 1 → 2 so a stale worker cannot silently ignore `coordinate`; CLI deadline 30 s + 20 s coordination budget + wait; gpu-axi stderr captured (wait progress at 250 ms for up to 600 s would overflow the 64 KiB worker stderr limit).

Plan dry run (2026-11-28): the code in Tasks 1–5 and 7 was applied to a scratch copy of `b49dd04`. `tsc --noEmit` was clean, `npm test` passed 85 tests with 5 skipped (MLX-gated), and `skill:gen`/`skill:check` passed. Tasks 4 (Python side) and 6 still need the `test:mlx` hardware gate.

## Approach

### File structure

| File | Change | Responsibility |
|---|---|---|
| `src/output/errors.ts` | Modify | Optional stable `code` on `AxiError`; `errorData` emits it. |
| `src/worker/gpu-axi.ts` | Create | Resolve the `gpu-axi` executable from `MLX_GRAPH_AXI_GPU_AXI` or `PATH`. |
| `src/worker/coordination.py` | Create | Stdlib-only claim / release / admit calls, run inside a lease, coded errors. |
| `src/worker/graph.py` | Modify | Protocol v2, `coordinate` request validation, claim around preparation+warm-ups+timing, coded failure reply. |
| `src/worker/run.ts` | Modify | Protocol v2, `Coordinate` request, result validation, coded failures, extended deadline. |
| `src/cli/commands.ts` | Modify | `--coordinate`, `--wait`, example, `MAX_WAIT_SECONDS`. |
| `src/commands/bench.ts` | Modify | Flag validation, resolution, purpose, retry suggestion, help when not clean. |
| `src/output/coordination.ts` | Create | TOON lines for `gpuLease` / `gpuAdmission`; label accessor. |
| `src/skill/content.ts`, `skills/mlx-graph-axi/SKILL.md`, `README.md` | Modify | Routing and install guidance. |
| `package.json` | Modify | Build copies `coordination.py` into `dist/worker`. |
| `test/coordination-fixtures.ts` | Create | Fake `gpu-axi` writer and canned gpu-axi / worker payloads. |
| `test/coordination_driver.py`, `test/coordination.test.ts` | Create | Drive `coordination.py` against fakes from a real Python process. |
| `test/errors.test.ts`, `test/gpu-axi.test.ts`, `test/skill.test.ts` | Create | Unit tests. |
| `test/worker.test.ts`, `test/cli.test.ts`, `test/bench-real.test.ts` | Modify | Protocol, CLI and hardware coverage. |

### Task 1: Stable error codes

**Files:**
- Modify: `src/output/errors.ts:6-29`
- Test: `test/errors.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/errors.test.ts
import { describe, expect, it } from "vitest";
import { AxiError, errorData } from "../src/output/errors.js";

describe("error data", () => {
  it("places a stable code between error and suggestion", () => {
    const data = errorData(new AxiError("lease declined", "retry", "GPU_CONTENDED"), false);
    expect(Object.keys(data)).toEqual(["error", "code", "suggestion"]);
    expect(data).toMatchObject({ code: "GPU_CONTENDED" });
  });

  it("omits code when the error has none", () => {
    expect(Object.keys(errorData(new AxiError("boom", "retry"), false))).toEqual(["error", "suggestion"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/errors.test.ts`
Expected: FAIL — `expected [ 'error', 'suggestion' ] to deeply equal [ 'error', 'code', 'suggestion' ]`.

- [ ] **Step 3: Write minimal implementation**

Replace `src/output/errors.ts` lines 6-29 with:

```ts
export class AxiError extends Error {
  exitCode = 1;
  suggestion?: string;
  /** Stable machine-readable code (for example gpu-axi's GPU_CONTENDED). */
  code?: string;

  constructor(message: string, suggestion?: string, code?: string) {
    super(message);
    this.suggestion = suggestion;
    this.code = code;
  }
}

export class UsageError extends AxiError {
  constructor(message: string, suggestion?: string) {
    super(message, suggestion);
    this.exitCode = 2;
  }
}

export function errorData(err: AxiError, full: boolean) {
  const detail = truncate(err.message, full ? Infinity : 800);
  return {
    error: detail.truncated ? `${detail.text} … (${detail.totalChars} chars total; use --full)` : detail.text,
    ...(err.code === undefined ? {} : { code: err.code }),
    suggestion: err.suggestion ?? "see --help for accepted inputs and usage",
  };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/errors.test.ts test/cli.test.ts`
Expected: PASS (all tests; `cli.test.ts` proves existing error output is unchanged).

- [ ] **Step 5: Commit**

```bash
git add src/output/errors.ts test/errors.test.ts
git commit -m "feat(errors): add an optional stable error code"
```

### Task 2: Resolve the gpu-axi executable

**Files:**
- Create: `src/worker/gpu-axi.ts`
- Test: `test/gpu-axi.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/gpu-axi.test.ts
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GPU_AXI_ENV, resolveGpuAxi } from "../src/worker/gpu-axi.js";

const dirs: string[] = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mlx graph gpu-axi "));
  dirs.push(dir);
  return dir;
}

function file(dir: string, name: string, mode: number) {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, mode);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("gpu-axi resolution", () => {
  it("uses the env override without consulting PATH", async () => {
    const fake = file(tempDir(), "fake gpu-axi", 0o700);
    const onPath = tempDir();
    file(onPath, "gpu-axi", 0o700);
    await expect(resolveGpuAxi({ [GPU_AXI_ENV]: fake, PATH: onPath })).resolves.toBe(fake);
  });

  it.each([
    ["missing", (dir: string) => join(dir, "absent")],
    ["not executable", (dir: string) => file(dir, "gpu-axi", 0o600)],
    ["a directory", (dir: string) => dir],
    ["empty", () => ""],
  ])("rejects an override that is %s without falling back to PATH", async (_, pick) => {
    const onPath = tempDir();
    file(onPath, "gpu-axi", 0o700);
    await expect(resolveGpuAxi({ [GPU_AXI_ENV]: pick(tempDir()), PATH: onPath }))
      .rejects.toMatchObject({ code: "GPU_AXI_UNAVAILABLE", exitCode: 1 });
  });

  it("finds the first executable gpu-axi on PATH", async () => {
    const skipped = tempDir();
    file(skipped, "gpu-axi", 0o600);
    const hit = tempDir();
    const expected = file(hit, "gpu-axi", 0o700);
    await expect(resolveGpuAxi({ PATH: [skipped, hit].join(":") })).resolves.toBe(expected);
  });

  it("reports a missing gpu-axi with the stable code and the override name", async () => {
    await expect(resolveGpuAxi({ PATH: tempDir() })).rejects.toMatchObject({
      code: "GPU_AXI_UNAVAILABLE",
      suggestion: expect.stringContaining(GPU_AXI_ENV),
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/gpu-axi.test.ts`
Expected: FAIL — `Failed to load url ../src/worker/gpu-axi.js` (module does not exist).

- [ ] **Step 3: Write minimal implementation**

```ts
// src/worker/gpu-axi.ts
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import { AxiError } from "../output/errors.js";

/** Replaces the gpu-axi path. Tests point it at a fake executable (specs/commands.md). */
export const GPU_AXI_ENV = "MLX_GRAPH_AXI_GPU_AXI";
const UNAVAILABLE = "GPU_AXI_UNAVAILABLE";
const install = `Put gpu-axi on PATH or set ${GPU_AXI_ENV} to its executable; bench --coordinate never runs uncoordinated.`;

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The env override (no PATH fallback when it is invalid), else the first executable gpu-axi on PATH. */
export async function resolveGpuAxi(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const configured = env[GPU_AXI_ENV];
  if (configured !== undefined) {
    const path = resolve(configured);
    if (configured !== "" && await isExecutableFile(path)) return path;
    throw new AxiError(`${GPU_AXI_ENV} is not an executable file: ${JSON.stringify(configured)}`, install, UNAVAILABLE);
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const path = resolve(dir, "gpu-axi");
    if (await isExecutableFile(path)) return path;
  }
  throw new AxiError("gpu-axi is not on PATH", install, UNAVAILABLE);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/gpu-axi.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/worker/gpu-axi.ts test/gpu-axi.test.ts
git commit -m "feat(worker): resolve gpu-axi from MLX_GRAPH_AXI_GPU_AXI or PATH"
```

### Task 3: Worker-side coordination module

**Files:**
- Create: `src/worker/coordination.py`
- Create: `test/coordination-fixtures.ts`, `test/coordination_driver.py`
- Modify: `package.json` (`scripts.build`)
- Test: `test/coordination.test.ts`

- [ ] **Step 1: Write the fixtures, driver and failing test**

```ts
// test/coordination-fixtures.ts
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
```

```python
# test/coordination_driver.py
"""Drives src/worker/coordination.py for test/coordination.test.ts and prints one JSON object."""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "worker"))
import coordination  # noqa: E402


def main():
    gpu_axi, mode = sys.argv[1], sys.argv[2]
    ran = []

    def run():
        ran.append("run")
        if mode == "raise":
            raise RuntimeError("benchmark failed")
        return {"medianMs": 1.0}

    try:
        if mode == "admit":
            result = coordination.admission(gpu_axi)
        else:
            timing, lease = coordination.leased(
                gpu_axi, os.getpid(), "mlx-graph-axi bench gpu sha256:0123456789ab steps:3", 7, run)
            result = {"timing": timing, "gpuLease": lease}
        out = {"ok": True, "result": result}
    except coordination.CoordinationError as error:
        out = {"ok": False, "code": error.code, "error": str(error), "suggestion": error.suggestion}
    except RuntimeError as error:
        out = {"ok": False, "error": str(error)}
    print(json.dumps({"pid": os.getpid(), "ran": ran, **out}))


if __name__ == "__main__":
    main()
```

```ts
// test/coordination.test.ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- test/coordination.test.ts`
Expected: FAIL — driver stderr `ModuleNotFoundError: No module named 'coordination'`, and the `dist/worker/coordination.py` check fails.

- [ ] **Step 3: Write minimal implementation**

```python
# src/worker/coordination.py
"""gpu-axi coordination for bench --coordinate (specs/commands.md).

The worker process calls these functions, so its own PID is the lease holder.
Standard library only: it must import without MLX.
"""
import json
import re
import subprocess

LABELS = ("clean", "contended", "unknown")
LEASE_MAX_SECONDS = 30
_CODE = re.compile(r"[A-Z][A-Z0-9_]*")


class CoordinationError(Exception):
    def __init__(self, code, message, suggestion):
        super().__init__(message)
        self.code = code
        self.suggestion = suggestion


def _top_other(reply):
    rows = reply.get("topOther")
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
        return ""
    top = rows[0]
    port = f" port {top['port']}" if top.get("port") is not None else ""
    return f"; top other GPU user: {top.get('process')} pid {top.get('pid')}{port}"


def call(gpu_axi, args):
    """Run gpu-axi as this process's direct child with --json and return its JSON object."""
    command = " ".join(args[:2])
    try:
        done = subprocess.run([gpu_axi, *args, "--json"], stdin=subprocess.DEVNULL, capture_output=True, check=False)
    except OSError as error:
        raise CoordinationError(
            "GPU_AXI_UNAVAILABLE", f"cannot run gpu-axi {command}: {error}",
            "Put gpu-axi on PATH or set MLX_GRAPH_AXI_GPU_AXI to its executable.") from error
    try:
        reply = json.loads(done.stdout.decode("utf-8"))
    except ValueError:
        reply = None
    if not isinstance(reply, dict):
        stderr = done.stderr.decode("utf-8", "replace").strip()[-400:]
        raise CoordinationError(
            "GPU_AXI_INVALID_RESPONSE",
            f"gpu-axi {command} exited {done.returncode} without one JSON object" + (f": {stderr}" if stderr else ""),
            f"{gpu_axi} {command} --help")
    if done.returncode != 0:
        code = reply.get("code")
        error = reply.get("error")
        suggestion = reply.get("suggestion")
        raise CoordinationError(
            code if isinstance(code, str) and _CODE.fullmatch(code) else "GPU_AXI_FAILED",
            f"gpu-axi {command}: {error if isinstance(error, str) else f'exited {done.returncode}'}{_top_other(reply)}",
            suggestion if isinstance(suggestion, str) and suggestion else "gpu-axi status")
    return reply


def _labelled(reply, command):
    if not isinstance(reply.get("lease"), str) or reply.get("label") not in LABELS:
        raise CoordinationError(
            "GPU_AXI_INVALID_RESPONSE", f"gpu-axi {command} returned no lease ID or label", "gpu-axi lease list")
    return reply


def claim(gpu_axi, pid, purpose, wait):
    return _labelled(call(gpu_axi, [
        "lease", "claim", "--pid", str(pid), "--purpose", purpose,
        "--max-seconds", str(LEASE_MAX_SECONDS), "--wait", str(wait),
    ]), "lease claim")


def release(gpu_axi, lease_id):
    return _labelled(call(gpu_axi, ["lease", "release", lease_id]), "lease release")


def lease_summary(granted, released):
    return {
        "id": granted["lease"],
        "label": released["label"],
        "reasons": released.get("reasons", []),
        "durationMs": released.get("durationMs"),
        "ownGpuMs": released.get("ownGpuMs"),
        "otherGpuMs": released.get("otherGpuMs"),
        "otherGpuPct": released.get("otherGpuPct"),
        "deviceActivePct": released.get("deviceActivePct"),
        "meanMHz": released.get("meanMHz"),
        "topOther": released.get("topOther", []),
        "exitedPids": released.get("exitedPids", []),
        "endReason": released.get("endReason"),
        "admission": {
            "label": granted["label"],
            "reasons": granted.get("reasons", []),
            "otherGpuPct": granted.get("otherGpuPct"),
        },
        "calibration": granted.get("calibration"),
    }


def leased(gpu_axi, pid, purpose, wait, run):
    """Claim for pid, call run() inside the lease, release, and return (run() result, lease summary)."""
    granted = claim(gpu_axi, pid, purpose, wait)
    try:
        result = run()
    except BaseException:
        try:
            release(gpu_axi, granted["lease"])
        except CoordinationError:
            pass  # Report the benchmark error; gpu-axi reaps the lease when this process exits.
        raise
    return result, lease_summary(granted, release(gpu_axi, granted["lease"]))


def admission(gpu_axi):
    reply = call(gpu_axi, ["admit"])
    if not isinstance(reply.get("admitted"), bool) or reply.get("label") not in LABELS:
        raise CoordinationError(
            "GPU_AXI_INVALID_RESPONSE", "gpu-axi admit returned no admitted flag or label", "gpu-axi admit --help")
    return {key: reply.get(key) for key in ("admitted", "label", "reasons", "otherGpuPct", "topOther", "ram", "attribution")}
```

In `package.json`, replace the `build` script with:

```json
"build": "node -e \"require('node:fs').rmSync('dist', {recursive:true, force:true})\" && tsc && node -e \"for (const f of ['graph.py', 'coordination.py']) require('node:fs').copyFileSync('src/worker/' + f, 'dist/worker/' + f)\"",
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- test/coordination.test.ts`
Expected: PASS (10 tests).

- [ ] **Step 5: Commit**

```bash
git add src/worker/coordination.py test/coordination-fixtures.ts test/coordination_driver.py test/coordination.test.ts package.json
git commit -m "feat(worker): claim, release and admit through gpu-axi from the worker process"
```

### Task 4: Worker protocol v2

**Files:**
- Modify: `src/worker/run.ts` (whole file shown below)
- Modify: `src/worker/graph.py:1-13,86-110,137,140-151`
- Test: `test/worker.test.ts`

- [ ] **Step 1: Write the failing test**

In `test/worker.test.ts`:
- line 4-6: import `readFileSync` from `node:fs`, `workerDeadlineMs` from `../src/worker/run.js`, and `LEASE_SUMMARY, RUNTIME` from `./coordination-fixtures.js`.
- line 39: change the "wrong protocol version" payload to `'{"version":1,"ok":true,"result":{}}'`.
- lines 40, 41, 59: change `"version":1` to `"version":2`.
- append:

```ts
const timing = { runtime: RUNTIME, usedDevice: "gpu", aggregation: "fused-auto", medianMs: 0.24, p95Ms: 0.31, samples: 1, seed: 7 };
const coordinate = { gpuAxi: "/fake/gpu-axi", wait: 0, purpose: "mlx-graph-axi bench gpu sha256:0123456789ab steps:1" };
const benchRequest = { action: "bench" as const, graph, device: "gpu" as const, steps: 1 };

function replying(body: object, requestLog?: string) {
  return interpreter(`${requestLog ? `cat > '${requestLog}'` : "cat >/dev/null"}\nprintf '%s\\n' '${JSON.stringify(body)}'`);
}

it("extends the deadline only for coordinated benchmarks", () => {
  expect(workerDeadlineMs({ action: "probe" })).toBe(30_000);
  expect(workerDeadlineMs(benchRequest)).toBe(30_000);
  expect(workerDeadlineMs({ ...benchRequest, coordinate: { ...coordinate, wait: 60 } })).toBe(110_000);
});

describe.skipIf(process.platform === "win32")("coordinated worker protocol", () => {
  it("sends the coordination request and accepts a lease summary", async () => {
    const requestLog = join(tempDir(), "request.json");
    const path = replying({ version: 2, ok: true, result: { ...timing, gpuLease: LEASE_SUMMARY } }, requestLog);
    await expect(runWorker(path, { ...benchRequest, coordinate })).resolves.toMatchObject({ gpuLease: { label: "clean" } });
    expect(JSON.parse(readFileSync(requestLog, "utf8"))).toMatchObject({ version: 2, action: "bench", coordinate });
  });

  it.each([
    ["a coordinated result without gpuLease", { ...timing }, true],
    ["an uncoordinated result with gpuLease", { ...timing, gpuLease: LEASE_SUMMARY }, false],
    ["a lease with an unknown label", { ...timing, gpuLease: { ...LEASE_SUMMARY, label: "quiet" } }, true],
  ])("rejects %s", async (_, result, coordinated) => {
    const path = replying({ version: 2, ok: true, result });
    await expect(runWorker(path, { ...benchRequest, ...(coordinated ? { coordinate } : {}) }))
      .rejects.toThrow(/unexpected result fields/);
  });

  it("keeps gpu-axi's code and suggestion from a coded failure", async () => {
    const path = replying({ version: 2, ok: false, error: "gpu-axi lease claim: lease declined", code: "GPU_CONTENDED", suggestion: "gpu-axi status" });
    await expect(runWorker(path, { ...benchRequest, coordinate })).rejects.toMatchObject({
      message: "gpu-axi lease claim: lease declined", code: "GPU_CONTENDED", suggestion: "gpu-axi status", exitCode: 1,
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/worker.test.ts`
Expected: FAIL — `workerDeadlineMs is not a function`, the coordinated-protocol cases, and the version-2 transport cases (the CLI still speaks version 1).

- [ ] **Step 3: Write minimal implementation**

Replace `src/worker/run.ts` with:

```ts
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

export type Benchmark = {
  runtime: Runtime;
  usedDevice: Device;
  aggregation: "gather-scatter" | "fused-auto";
  medianMs: number;
  p95Ms: number;
  samples: number;
  seed: number;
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

function isBenchmark(value: unknown, request: BenchRequest): value is Benchmark {
  return record(value) && isRuntime(value.runtime) && value.usedDevice === request.device &&
    value.aggregation === (request.device === "cpu" ? "gather-scatter" : "fused-auto") &&
    value.runtime[request.device] && duration(value.medianMs) && duration(value.p95Ms) &&
    value.samples === request.steps && value.seed === 7 && hasCoordination(value, request);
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
```

In `src/worker/graph.py` (line numbers are from `b49dd04`; apply the edits bottom-up so they stay valid):

Replace lines 1-13 (imports and constants) with:

```python
import json
import os
import platform
import statistics
import sys
import time
from contextlib import contextmanager, redirect_stdout
from importlib.metadata import version as package_version

import coordination


VERSION = 2
SEED = 7
WARMUPS = 5
MAX_REQUEST_BYTES = 64 * 1024 * 1024
```

Replace `benchmark` (lines 86-110) with:

```python
def measure(mx, graph, device, steps):
    with gcn_device(device) as aggregation:
        layer, edges, features = prepare_gcn(graph)
        for _ in range(WARMUPS):
            mx.eval(forward_gcn(layer, edges, features))

        elapsed_ns = []
        for _ in range(steps):
            start_ns = time.perf_counter_ns()
            mx.eval(forward_gcn(layer, edges, features))
            elapsed_ns.append(time.perf_counter_ns() - start_ns)
    return aggregation, elapsed_ns


def benchmark(mx, graph, device, steps, runtime, coordinate):
    if not runtime[device]:
        raise RuntimeError(f"{'GPU (Metal)' if device == 'gpu' else 'CPU'} unavailable; no device fallback")
    extra = {}
    if coordinate is None:
        aggregation, elapsed_ns = measure(mx, graph, device, steps)
    elif device == "gpu":
        # This process submits the GPU work, so it is the lease holder (gpu-axi design 8.3, 13.2).
        (aggregation, elapsed_ns), lease = coordination.leased(
            coordinate["gpuAxi"], os.getpid(), coordinate["purpose"], coordinate["wait"],
            lambda: measure(mx, graph, device, steps))
        extra["gpuLease"] = lease
    else:
        extra["gpuAdmission"] = coordination.admission(coordinate["gpuAxi"])
        aggregation, elapsed_ns = measure(mx, graph, device, steps)

    elapsed_ns.sort()
    p95_index = (95 * steps + 99) // 100 - 1
    return {
        "runtime": runtime,
        "usedDevice": device,
        "aggregation": aggregation,
        "medianMs": statistics.median(elapsed_ns) / 1_000_000,
        "p95Ms": elapsed_ns[p95_index] / 1_000_000,
        "samples": steps,
        "seed": SEED,
        **extra,
    }


def coordination_request(value, device):
    if value is None:
        return None
    if (not isinstance(value, dict) or not isinstance(value.get("gpuAxi"), str) or not value["gpuAxi"]
            or not isinstance(value.get("purpose"), str) or not 1 <= len(value["purpose"]) <= 500
            or type(value.get("wait")) is not int or not 0 <= value["wait"] <= 600
            or (device == "cpu" and value["wait"] != 0)):
        raise ValueError("coordinate requires gpuAxi, purpose (1–500 characters), and wait (0–600; 0 for cpu)")
    return value
```

Replace the last line of `execute` (line 137) with:

```python
    return benchmark(mx, graph, device, steps, runtime, coordination_request(request.get("coordinate"), device))
```

In `main` (lines 140-151), add this handler directly before `except Exception as error:`:

```python
    except coordination.CoordinationError as error:
        response = {"version": VERSION, "ok": False, "error": str(error), "code": error.code, "suggestion": error.suggestion}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS (all suites; `bench-real` skipped without `MLX_GRAPH_AXI_REAL=1`).

Run on this Mac: `npm run test:mlx`
Expected: PASS — 2 tests (`cpu`, `gpu`); the uncoordinated real path and the dense oracle still work with protocol v2 and the `coordination` import.

- [ ] **Step 5: Commit**

```bash
git add src/worker/run.ts src/worker/graph.py test/worker.test.ts
git commit -m "feat(worker): carry gpu-axi coordination in worker protocol v2"
```

### Task 5: `bench --coordinate` and `--wait`

**Files:**
- Modify: `src/cli/commands.ts:5-7,32-40`
- Create: `src/output/coordination.ts`
- Modify: `src/commands/bench.ts` (whole file shown below)
- Test: `test/cli.test.ts`

- [ ] **Step 1: Write the failing test**

In `test/cli.test.ts`, replace the imports and `run` helper (lines 1-18) with:

```ts
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ADMITTED, fakeGpuAxi, LEASE_SUMMARY, RUNTIME } from "./coordination-fixtures.js";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/four-node.json", import.meta.url));
const noPython = "/never-an-installed-mlx-graph-axi-interpreter";
const native = process.platform === "darwin" && process.arch === "arm64";
const dirs: string[] = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mlx graph cli "));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runWith(env: NodeJS.ProcessEnv, ...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env: { ...process.env, MLX_GRAPH_AXI_PYTHON: noPython, ...env },
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  return { ...result, json: () => JSON.parse(result.stdout) };
}

function run(...args: string[]) {
  return runWith({}, ...args);
}
```

Append:

```ts
describe("coordinated bench contract", () => {
  it.each([
    ["bench", "/missing", "--wait", "10"],
    ["bench", "/missing", "--coordinate", "--device", "cpu", "--wait", "0"],
    ["bench", "/missing", "--coordinate", "--wait", "601"],
    ["bench", "/missing", "--coordinate", "--wait", "1.5"],
  ])("rejects --wait misuse before I/O: %s", (...command) => {
    const result = run(...command, "--json");
    expect(result.status).toBe(2);
    expect(result.json().error).toMatch(/^--wait (needs|must)/);
  });

  it("fails without gpu-axi and never runs uncoordinated", () => {
    const result = runWith({ MLX_GRAPH_AXI_GPU_AXI: "/never-gpu-axi" }, "bench", "--fixture", "--coordinate", "--json");
    expect(result.status).toBe(1);
    expect(result.json()).toEqual({
      error: expect.any(String), code: "GPU_AXI_UNAVAILABLE", suggestion: expect.stringContaining("MLX_GRAPH_AXI_GPU_AXI"),
    });
  });

  it("ignores gpu-axi without --coordinate", () => {
    const result = runWith({ MLX_GRAPH_AXI_GPU_AXI: "/never-gpu-axi" }, "bench", "--fixture", "--json");
    expect(result.status).toBe(1);
    expect(result.json()).not.toHaveProperty("code");
  });
});

describe.skipIf(!native)("coordinated bench output", () => {
  function fakePython(dir: string, reply: object) {
    const path = join(dir, "python double");
    writeFileSync(path, `#!/bin/sh\ncat > '${join(dir, "request.json")}'\nprintf '%s\\n' '${JSON.stringify(reply)}'\n`);
    chmodSync(path, 0o700);
    return path;
  }
  const gpuResult = (extra: object) => ({
    version: 2, ok: true,
    result: { runtime: RUNTIME, usedDevice: "gpu", aggregation: "fused-auto", medianMs: 0.24, p95Ms: 0.31, samples: 3, seed: 7, ...extra },
  });
  const setup = (reply: object) => {
    const dir = tempDir();
    return { dir, env: { MLX_GRAPH_AXI_PYTHON: fakePython(dir, reply), MLX_GRAPH_AXI_GPU_AXI: fakeGpuAxi(dir).path } };
  };
  const retry = "mlx-graph-axi bench --fixture --device gpu --coordinate --wait 60";

  it("passes the resolved gpu-axi and reports the lease beside the timings", () => {
    const { dir, env } = setup(gpuResult({ gpuLease: LEASE_SUMMARY }));
    const out = runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate", "--wait", "5", "--json");
    expect(out.status).toBe(0);
    expect(out.json()).toMatchObject({ medianMs: 0.24, gpuLease: LEASE_SUMMARY });
    expect(out.json().help[0]).not.toBe("gpu-axi status");
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8")).coordinate).toEqual({
      gpuAxi: env.MLX_GRAPH_AXI_GPU_AXI, wait: 5,
      purpose: expect.stringMatching(/^mlx-graph-axi bench gpu sha256:[0-9a-f]{12} steps:3$/),
    });
    const toon = runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate").stdout;
    expect(toon).toMatch(/timing\[1\][^\n]*\n[^\n]*\ngpuLease\[1\]\{label,otherGpuPct,ownGpuMs,durationMs,id\}:\n {2}clean,0\.4,12\.1,812\.5,/);
    expect(toon).toContain("gpuLeaseReasons[0]:");
    expect(toon).toContain("gpuLeaseTopOther[1]{pid,process,port,gpuMs}:\n  53214,mlx-lm-go,8082,3.2");
    expect(toon).toContain("gpuLeaseAdmission: clean\ngpuLeaseCalibration: passed");
  });

  it("keeps timings and adds retry help when the lease is contended", () => {
    const { env } = setup(gpuResult({ gpuLease: { ...LEASE_SUMMARY, label: "contended", reasons: ["GPU_CONTENDED"] } }));
    const out = runWith(env, "bench", "--fixture", "--steps", "3", "--coordinate", "--json");
    expect(out.status).toBe(0);
    expect(out.json()).toMatchObject({ medianMs: 0.24, gpuLease: { label: "contended" } });
    expect(out.json().help.slice(0, 2)).toEqual(["gpu-axi status", retry]);
  });

  it("fails a declined claim with gpu-axi's code and a waiting retry", () => {
    const error = "gpu-axi lease claim: lease declined: the GPU window is contended; top other GPU user: mlx-lm-go pid 53214 port 8082";
    const { env } = setup({ version: 2, ok: false, error, code: "GPU_CONTENDED", suggestion: "gpu-axi status" });
    const out = runWith(env, "bench", "--fixture", "--coordinate", "--json");
    expect(out.status).toBe(1);
    expect(out.json()).toEqual({ error, code: "GPU_CONTENDED", suggestion: retry });
  });

  it("keeps gpu-axi's suggestion for codes that waiting cannot clear", () => {
    const { env } = setup({ version: 2, ok: false, error: "gpu-axi lease claim: lease declined: memory pressure", code: "RAM_PRESSURE", suggestion: "ram-axi status" });
    expect(runWith(env, "bench", "--fixture", "--coordinate", "--json").json()).toMatchObject({ code: "RAM_PRESSURE", suggestion: "ram-axi status" });
  });

  it("reports CPU admission beside the timings without a wait", () => {
    const { dir, env } = setup({
      version: 2, ok: true,
      result: { runtime: RUNTIME, usedDevice: "cpu", aggregation: "gather-scatter", medianMs: 0.5, p95Ms: 0.6, samples: 3, seed: 7, gpuAdmission: ADMITTED },
    });
    const out = runWith(env, "bench", "--fixture", "--device", "cpu", "--steps", "3", "--coordinate", "--json");
    expect(out.status).toBe(0);
    expect(out.json().gpuAdmission).toEqual(ADMITTED);
    expect(JSON.parse(readFileSync(join(dir, "request.json"), "utf8")).coordinate.wait).toBe(0);
    expect(runWith(env, "bench", "--fixture", "--device", "cpu", "--steps", "3", "--coordinate").stdout)
      .toContain("gpuAdmission[1]{label,admitted,otherGpuPct,ram,attribution}:\n  clean,true,0.3,normal,verified");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- test/cli.test.ts`
Expected: FAIL — the `--wait` misuse cases report `unknown flag --wait for 'bench'` (does not match `/^--wait (needs|must)/`), the missing-gpu-axi case exits 2 with `unknown flag --coordinate`, and on macOS arm64 the output cases fail the same way.

- [ ] **Step 3: Write minimal implementation**

In `src/cli/commands.ts`, after line 7 (`MAX_STEPS`) add:

```ts
export const MAX_WAIT_SECONDS = 600;
```

Replace `benchSpec` (lines 32-40) with:

```ts
export const benchSpec: CommandSpec = {
  name: "bench", summary: "Time synchronized float32 GCN forward passes on one device",
  args: graphArg,
  flags: [...outputFlags, python, fixture,
    { name: "device", type: "string", default: "gpu", values: ["cpu", "gpu"], description: "do not substitute another device" },
    { name: "steps", type: "string", default: String(DEFAULT_STEPS), description: `timed passes (1–${MAX_STEPS}), after five warm-ups` },
    { name: "coordinate", type: "boolean", description: "bracket the run with a gpu-axi lease (gpu) or admission check (cpu) and report its contention label; needs gpu-axi" },
    { name: "wait", type: "string", description: `seconds to wait for the gpu-axi lease (0–${MAX_WAIT_SECONDS}, default 0); needs --coordinate --device gpu` },
  ],
  examples: [
    `${TOOL} bench --fixture --device gpu --steps 5`,
    `${TOOL} bench graph.json --device cpu --json`,
    `${TOOL} bench graph.json --device gpu --coordinate --wait 60 --json`,
  ],
};
```

Create `src/output/coordination.ts`:

```ts
import type { Benchmark } from "../worker/run.js";
import { emitBlock, emitKV, emitList } from "./toon.js";

const OTHER_FIELDS = ["pid", "process", "port", "gpuMs"];

/** The contention label of a coordinated result, or undefined without --coordinate. */
export function measuredLabel(measured: Benchmark): string | undefined {
  return measured.gpuLease?.label ?? measured.gpuAdmission?.label;
}

/** TOON lines that follow timing[1] (specs/commands.md "Output"). */
export function coordinationToon(measured: Benchmark): string[] {
  const lease = measured.gpuLease;
  if (lease) {
    return [
      emitList("gpuLease", [lease], ["label", "otherGpuPct", "ownGpuMs", "durationMs", "id"]),
      emitBlock("gpuLeaseReasons", lease.reasons),
      emitList("gpuLeaseTopOther", lease.topOther, OTHER_FIELDS),
      emitKV([["gpuLeaseAdmission", lease.admission.label], ["gpuLeaseCalibration", lease.calibration?.result ?? null]]),
    ];
  }
  const admission = measured.gpuAdmission;
  if (admission) {
    return [
      emitList("gpuAdmission", [admission], ["label", "admitted", "otherGpuPct", "ram", "attribution"]),
      emitBlock("gpuAdmissionReasons", admission.reasons),
      emitList("gpuAdmissionTopOther", admission.topOther, OTHER_FIELDS),
    ];
  }
  return [];
}
```

Replace `src/commands/bench.ts` with:

```ts
import type { Parsed } from "../cli/args.js";
import { BENCH_WORKLOAD, benchSpec, MAX_STEPS, MAX_WAIT_SECONDS, TOOL } from "../cli/commands.js";
import type { CommandModule } from "../cli/router.js";
import { loadGraph } from "../graph/input.js";
import { coordinationToon, measuredLabel } from "../output/coordination.js";
import { AxiError, UsageError } from "../output/errors.js";
import { respond } from "../output/report.js";
import { emitKV, emitList } from "../output/toon.js";
import { resolveGpuAxi } from "../worker/gpu-axi.js";
import { benchmark, type Benchmark } from "../worker/run.js";
import { pythonOption, runtimeToon } from "./doctor.js";
import { graphOperand, graphSource } from "./inspect.js";

/** gpu-axi codes that a waiting claim can clear (specs/commands.md). */
const WAITABLE = new Set(["GPU_CONTENDED", "GPU_UNKNOWN", "LEASE_ACTIVE", "WAIT_TIMEOUT"]);

function waitOption(parsed: Parsed, device: "cpu" | "gpu"): number {
  const raw = parsed.flags.wait;
  if (raw === undefined) return 0;
  if (parsed.flags.coordinate !== true || device !== "gpu") {
    throw new UsageError("--wait needs --coordinate --device gpu", `${TOOL} bench --help`);
  }
  if (!/^(0|[1-9]\d*)$/.test(String(raw)) || Number(raw) > MAX_WAIT_SECONDS) {
    throw new UsageError(`--wait must be an integer from 0 to ${MAX_WAIT_SECONDS}`, `${TOOL} bench --help`);
  }
  return Number(raw);
}

export const benchCommand: CommandModule = {
  spec: benchSpec,
  async run(parsed) {
    const path = graphSource(parsed, benchSpec.name);
    const python = pythonOption(parsed);
    const rawSteps = String(parsed.flags.steps);
    const steps = Number(rawSteps);
    if (!/^[1-9]\d*$/.test(rawSteps) || steps > MAX_STEPS) {
      throw new UsageError(`--steps must be an integer from 1 to ${MAX_STEPS}`, `${TOOL} bench --help`);
    }
    const requestedDevice = parsed.flags.device === "cpu" ? "cpu" : "gpu";
    const wait = waitOption(parsed, requestedDevice);
    const { graph, sha256, nodes, edges, features, benchmarkReasons } = await loadGraph(path);
    if (benchmarkReasons.length > 0) {
      throw new AxiError(`graph is not benchmark eligible: ${benchmarkReasons.join("; ")}`, `${TOOL} inspect ${graphOperand(path)}`);
    }
    const operand = graphOperand(path);
    const rerun = `${TOOL} bench ${operand} --device ${requestedDevice} --coordinate${requestedDevice === "gpu" ? " --wait 60" : ""}`;
    const coordinate = parsed.flags.coordinate === true
      ? { gpuAxi: await resolveGpuAxi(), wait, purpose: `${TOOL} bench ${requestedDevice} sha256:${sha256.slice(0, 12)} steps:${steps}` }
      : undefined;
    let measured: Benchmark;
    try {
      measured = await benchmark(python, graph, requestedDevice, steps, coordinate);
    } catch (error) {
      if (error instanceof AxiError && error.code !== undefined && WAITABLE.has(error.code)) error.suggestion = rerun;
      throw error;
    }
    const timing = { usedDevice: measured.usedDevice, samples: measured.samples, medianMs: measured.medianMs, p95Ms: measured.p95Ms };
    const label = measuredLabel(measured);
    const help = [`${TOOL} inspect ${operand}`, `${TOOL} doctor --json`];
    respond(parsed, { workload: BENCH_WORKLOAD, requestedDevice, ...measured, sha256, nodes, edges, features },
      label === undefined || label === "clean" ? help : ["gpu-axi status", rerun, ...help], () => [
        emitKV([["workload", BENCH_WORKLOAD], ["requestedDevice", requestedDevice], ["aggregation", measured.aggregation], ["seed", measured.seed]]),
        emitList("timing", [timing], ["usedDevice", "samples", "medianMs", "p95Ms"]),
        ...coordinationToon(measured),
        emitList("graph", [{ nodes, edges, features, sha256 }], ["nodes", "edges", "features", "sha256"]),
        ...runtimeToon(measured.runtime),
      ]);
    return 0;
  },
};
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS (all suites; on Linux the `coordinated bench output` block is skipped).

- [ ] **Step 5: Commit**

```bash
git add src/cli/commands.ts src/output/coordination.ts src/commands/bench.ts test/cli.test.ts
git commit -m "feat(bench): add --coordinate and --wait with gpu-axi lease reporting"
```

### Task 6: Hardware test of the coordinated worker

**Files:**
- Modify: `test/bench-real.test.ts`

- [ ] **Step 1: Write the test**

Replace the imports (lines 1-3) with:

```ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fakeGpuAxi, GRANTED } from "./coordination-fixtures.js";
```

Inside the `describe` block, after the existing `it.each`, add:

```ts
  it.each(["cpu", "gpu"] as const)("coordinates %s through a fake gpu-axi from the worker process", (device) => {
    const dir = mkdtempSync(join(tmpdir(), "mlx graph coordinate "));
    try {
      const fake = fakeGpuAxi(dir);
      const result = spawnSync(process.execPath, [bin, "bench", "--fixture", "--device", device, "--steps", "3", "--coordinate", "--json"], {
        encoding: "utf8",
        timeout: 55_000,
        env: { ...process.env, MLX_GRAPH_AXI_GPU_AXI: fake.path },
      });
      expect(result.status, result.stdout || result.stderr).toBe(0);
      const report = JSON.parse(result.stdout);
      const calls = readFileSync(fake.log, "utf8").trim().split("\n");
      if (device === "gpu") {
        expect(report.gpuLease).toMatchObject({ id: GRANTED.lease, label: "clean" });
        expect(calls.map((line) => line.split(" ").slice(1, 3).join(" "))).toEqual(["lease claim", "lease release"]);
        // The fake exits 3 unless --pid is its parent, so the claim came from the worker with the worker's own PID.
        const [parent, , , , pid] = calls[0]!.split(" ");
        expect(pid).toBe(parent);
        expect(Number(pid)).not.toBe(result.pid);
      } else {
        expect(report.gpuAdmission).toMatchObject({ label: "clean", admitted: true });
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatch(/^\d+ admit --json$/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70_000);
```

- [ ] **Step 2: Run it on this Mac**

Run: `npm run test:mlx`
Expected: PASS — 4 tests. If a coordinated case fails, fix `src/worker/graph.py` from Task 4 (the claim must be inside `benchmark`, after the runtime probe, with `os.getpid()`), not the test.

- [ ] **Step 3: Commit**

```bash
git add test/bench-real.test.ts
git commit -m "test(bench): prove the worker claims and releases with its own PID on real MLX"
```

### Task 7: Skill and README

**Files:**
- Modify: `src/skill/content.ts:27-28`
- Modify: `skills/mlx-graph-axi/SKILL.md` (generated)
- Modify: `README.md` (after the native-execution code block)
- Test: `test/skill.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// test/skill.test.ts
import { expect, it } from "vitest";
import { renderSkill } from "../src/skill/content.js";

it("routes shared-GPU benchmarks through --coordinate and reports the label", () => {
  const skill = renderSkill();
  expect(skill).toContain("--coordinate");
  expect(skill).toContain("gpuLease.label");
  expect(skill).toContain("--wait 60");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/skill.test.ts`
Expected: FAIL — `expected '---\nname: mlx-graph-axi…' to contain '--coordinate'`.

- [ ] **Step 3: Write minimal implementation**

In `src/skill/content.ts`, insert after step 3 (line 27) and renumber the old step 4 to 5:

```ts
4. When other processes may use the GPU (an inference server, another benchmark), add \`--coordinate\`; it needs \`gpu-axi\` on PATH (or \`MLX_GRAPH_AXI_GPU_AXI\`). Report \`gpuLease.label\` (CPU: \`gpuAdmission.label\`) with the timings and compare only \`clean\` results; \`contended\` or \`unknown\` timings are valid only under those conditions. A declined lease exits 1 with gpu-axi's \`code\`: retry with \`--wait 60\` or check \`gpu-axi status\`; do not drop \`--coordinate\` to get a number.
```

Change the old step 4 line prefix from `4. Report` to `5. Report`.

In `README.md`, after the code block that ends with `mlx-graph-axi bench --fixture --device cpu --steps 5 --json`, add:

````markdown
To label a GPU timing with the contention of the run on a shared Mac, put `gpu-axi` on `PATH` (it needs Node 22.13 or newer and `ram-axi`), or set `MLX_GRAPH_AXI_GPU_AXI` to its executable, and add `--coordinate` (contract: [GPU coordination](specs/commands.md#gpu-coordination-bench---coordinate)):

```sh
mlx-graph-axi bench --fixture --device gpu --steps 5 --coordinate --wait 60 --json
```

The result gains `gpuLease` (`label`: `clean`, `contended`, or `unknown`, plus the lease summary). A declined lease exits 1 with gpu-axi's `code`; the benchmark never runs uncoordinated.
````

Regenerate the skill:

Run: `npm run build && npm run skill:gen`
Expected: `skill: wrote skills/mlx-graph-axi/SKILL.md (<N> chars)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test && npm run skill:check`
Expected: all suites PASS, then `skill: SKILL.md up to date`.

- [ ] **Step 5: Commit**

```bash
git add src/skill/content.ts skills/mlx-graph-axi/SKILL.md README.md test/skill.test.ts
git commit -m "docs(skill): route shared-GPU benchmarks through bench --coordinate"
```

### Task 8: Release gate and closeout

- [ ] **Step 1: Portable and AXI checks**

Run: `npm test && npm run skill:check && npx -y axi-axi validate "node bin/mlx-graph-axi.js" --dir .`
Expected: all suites PASS; `skill: SKILL.md up to date`; validator `0 failed`.

- [ ] **Step 2: Hardware gate**

Run: `npm run test:mlx`
Expected: PASS — 4 tests.

- [ ] **Step 3: Real gpu-axi smoke in an isolated gpu-axi state directory**

Run only when a GPU benchmark is acceptable on this Mac (it submits GCN work and can start gpu-axi's one-time calibration):

```sh
STATE="$(mktemp -d)/s"
GPU_AXI_STATE_DIR="$STATE" MLX_GRAPH_AXI_GPU_AXI="$(command -v gpu-axi)" \
  node bin/mlx-graph-axi.js bench --fixture --device gpu --steps 5 --coordinate --wait 60 --json; echo "exit $?"
GPU_AXI_STATE_DIR="$STATE" gpu-axi lease list --state ended --fields id,purpose,endReason --json
```

Expected: either `exit 0` with `gpuLease.label` in `clean|contended|unknown` and `gpuLease.endReason` `released`, or `exit 1` with a gpu-axi `code` (for example `WAIT_TIMEOUT`, `RAM_PRESSURE`) and no `medianMs`. The lease list shows the `mlx-graph-axi bench gpu sha256:… steps:5` lease with `endReason` `released` (plus a `gpu-axi calibration` lease when calibration ran). No lease stays `active`.

- [ ] **Step 4: Close the plan**

Flip `status: done`, tick verified Validation boxes, fill Notes and Follow-ups, and commit `chore(plans): mark gpu-axi-coordination done` (local repository; no PR number).

## Validation

- [ ] `npm test` passes on macOS arm64 and in Linux CI, including the error-code, resolver, coordination, worker-protocol, CLI and skill tests.
- [x] `bench --coordinate` with an unusable `MLX_GRAPH_AXI_GPU_AXI` or no `gpu-axi` on `PATH` exits 1 with `GPU_AXI_UNAVAILABLE`, no timings, and no Python spawn (passes on Linux CI, where Python is never selected).
- [x] Fake `gpu-axi` tests prove: the claim carries the caller's own PID (the fake rejects any other), no `--allow-contended` or `--no-auto-calibrate`, release after the run, release on a benchmark error, and no run after a declined claim, with gpu-axi's `code` kept.
- [x] Declined waitable codes suggest `… --coordinate --wait 60`; other codes keep gpu-axi's suggestion.
- [x] Without `--coordinate`, output has no `gpuLease`, `gpuAdmission` or `code`, and `bench` does not resolve `gpu-axi`.
- [x] `npm run test:mlx` passes on this Mac, including coordinated CPU and GPU runs through a fake `gpu-axi` called by the real worker.
- [x] Real `gpu-axi` smoke (Task 8 Step 3) ends with every bench lease `released`.
- [x] `npm run skill:check` passes; AXI validator reports 0 failures.

## Risks / unknowns

- **Unversioned gpu-axi JSON.** The gpu-axi design names the summary fields (§9.4) but not the claim/release JSON keys (the lease ID is `lease`, not `id`). The fakes pin today's keys from `gpu-axi/src/commands/lease.ts`. A rename fails loudly as `GPU_AXI_INVALID_RESPONSE`, never as an uncoordinated run.
- **gpu-axi needs Node ≥22.13.** `gpu-axi` runs through `#!/usr/bin/env node`; `mlx-graph-axi` supports Node ≥20. Under an older `node` on PATH, every coordinated run fails as `GPU_AXI_INVALID_RESPONSE` with the Node error in the text. Documented in README.
- **Deadline vs. a slow RAM gate.** The 20 s budget covers calibration (15 s helper watchdog) and a normal claim. If `ram-axi` hangs, the CLI kills its worker; gpu-axi then reaps the lease or ticket as `holder-exited`, and the orphaned `gpu-axi` child exits at its next poll because its holder is gone.
- **Lease covers more than the timed region.** The lease window includes input preparation and warm-ups. That is the holder's own GPU time (`ownGpuMs`), not contention, so it does not change the label.
- **`unknown` when calibration does not pass.** With unverified attribution every lease label is `unknown` (`UNITS_UNVERIFIED`). The skill tells agents that such timings are valid only under that condition; `gpu-axi calibrate` fixes it.
- **CPU label is pre-run only.** `admit` samples before the warm-ups; GPU work that starts during a CPU run is not measured.

## Notes

Executed 2026-11-28 in worktree `mlx-graph-axi-coordinate` on branch `feat/gpu-axi-coordination` from `main` @ 817049d (node feature width 128 → 1,024; it touched no file this plan edits, so every plan step applied as written).

Commands run and observed results:

- Setup: `.venv` was absent from the worktree, so `uv sync --locked --python 3.12` created it; `import mlx.core, mlx_graphs, mlx_cluster` then worked. Baseline `npm test`: 49 passed, 3 skipped.
- Each task's test was observed failing before its implementation, with the expected failure: Task 1 key-order assertion; Task 2 `Failed to load url ../src/worker/gpu-axi.js`; Task 3 `ModuleNotFoundError: No module named 'coordination'`; Task 4 7 failures (`workerDeadlineMs`, coordinated protocol, v2 GPU failure case); Task 5 10 failures (`unknown flag --wait` / `--coordinate`); Task 7 `to contain '--coordinate'`. Task 6 is a test-after hardware test (as the plan says) and passed first time.
- Final `npm test`: 86 passed, 5 skipped (the 5 are MLX-gated `bench-real` cases). The plan's dry run said 85/5 on `b49dd04`; the extra test is the `skill.test.ts` case added in Task 7, which the dry-run count apparently did not include.
- `npm run skill:check`: `skill: SKILL.md up to date`. `npx -y axi-axi validate "node bin/mlx-graph-axi.js" --dir .`: 12 pass, 0 fail, 0 warn, 4 advisory.
- `npm run test:mlx` (Apple M4 Pro, macOS 26.4.1): 4 passed (cpu/gpu dense oracle, cpu/gpu coordinated through the fake gpu-axi).
- Real gpu-axi smoke (Task 8 Step 3, isolated `GPU_AXI_STATE_DIR`): `exit 0`, `gpuLease.label` `clean`, `endReason` `released`, `calibration.result` `passed`, `otherGpuPct` 1.6 (WindowServer), median 0.5695 ms / p95 0.5765 ms over 5 steps. `lease list --state ended` showed the `mlx-graph-axi bench gpu sha256:72720360afe6 steps:5` lease and a `gpu-axi calibration` lease, both `released`; no active, waiting or overdue leases.

Deviations: none in code or tests; all code is the plan's verbatim. Process slips during execution: a first `gpu-axi` commit captured an empty `src/worker/gpu-axi.ts` (a broken extraction) and was amended before Task 3; one extraction step briefly wrote the Task 3 files into the main checkout, where they were removed again (and that checkout's gitignored `dist/` was rebuilt from its own sources by one `npm test` run). The main checkout's tracked files were not changed.

Unticked: the first Validation box, because Linux CI was not run (macOS arm64 only).

## Follow-ups

- Run CI on Linux for this branch before merge to tick the first Validation box.
- `--allow-contended` / `--no-auto-calibrate` passthrough if a deliberate contended measurement is needed (out of scope here).
- Decide whether `--coordinate` becomes the default once gpu-axi leaves v1 (gpu-axi §13.2 item 1).
