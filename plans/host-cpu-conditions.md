---
status: in-progress
depends: [lease-window-and-outliers]
specs:
  - specs/commands.md
  - specs/corpus.md
---

# Plan: Report host CPU clock and IPC, then rerun the gate

## Scope

`bench` reports `hostCpu: {ghz, ipc}` for the timed passes (`specs/commands.md`, "Host CPU conditions"). The repeatability gate records them per run, and is rerun with the 20% bound unchanged. Out of scope: using `hostCpu` in the gate's verdict, and a CPU-load preflight.

## Implements

- `specs/commands.md` — host CPU conditions in JSON and TOON.

## Approach

1. Failing tests first: the CLI shows `hostCpu` in JSON and TOON; worker result validation requires `hostCpu` and accepts `null` values; a real-MLX check that both devices report a plausible clock and IPC.
2. Worker: read `proc_pid_rusage` (flavor 6) cycles, instructions, and user and system CPU time before and after the timed loop; convert CPU time with `mach_timebase_info`.
3. CLI: validate and print `hostCpu`. Skill: report it. Gate: record `hostCpuGhz` and `hostCpuIpc` per run.
4. Rerun the gate on a quiet Mac; relate slow runs to `ghz` and `ipc`.

## Validation

- [ ] New tests fail first, then pass; `npm test`, `npm run test:mlx`, and `npm run skill:check` pass.
- [ ] The gate rerun is recorded, including whether slow runs show lower `ghz` or `ipc` than their siblings.

## Risks / unknowns

- **Counter layout.** `rusage_info_v6` offsets are fixed by the macOS SDK. A wrong offset would give an implausible clock; the real-MLX test bounds both values.
- **Whole-process counters.** They include MLX's helper threads and Metal completion threads, so on GPU they describe the host side of the pass, not GPU work.

## Notes

(Populated at closeout.)

## Follow-ups

(Populated at closeout.)
