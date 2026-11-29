---
status: done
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

- [x] New tests fail first, then pass; `npm test`, `npm run test:mlx`, and `npm run skill:check` pass.
- [x] The gate rerun is recorded, including whether slow runs show lower `ghz` or `ipc` than their siblings.
- [ ] New tests fail first, then pass; `npm test`, `npm run test:mlx`, and `npm run skill:check` pass.
- [ ] The gate rerun is recorded, including whether slow runs show lower `ghz` or `ipc` than their siblings.

## Risks / unknowns

- **Counter layout.** `rusage_info_v6` offsets are fixed by the macOS SDK. A wrong offset would give an implausible clock; the real-MLX test bounds both values.
- **Whole-process counters.** They include MLX's helper threads and Metal completion threads, so on GPU they describe the host side of the pass, not GPU work.

- Tests: the new worker, CLI, and real-MLX tests failed first because `hostCpu` was missing, then passed. 111 passed and 6 skipped; test:mlx 5 passed; skill regenerated and checked; AXI validator 12 pass, 0 fail. Fixture runs reported plausible values: CPU 3.81 GHz with IPC 2.47; GPU 3.69 GHz with IPC 1.61.
- **Gate rerun (2026-11-29 12:39 local, display asleep; report `.corpus/gate/repeatability-2026-11-29T20-39-08.681Z.json`).** The preflight was `clean` twice with no `pilot.py`, but the load average was 11.13 at the start. 500 runs, 0 failed; 30 not `clean`. **CPU passed 7 of 50 graphs and GPU 11 of 50**, against 39 and 42 in the previous gate. Spread: CPU 47.3% at the median, 292.2% at worst; GPU 34.7% and 192.7%.
- **`hostCpu` accounts for the slow runs.** Within each graph and device, a slow run is over 1.2× that graph's fastest median. CPU: 72 of 250 runs were slow. Their clock was 91% and their IPC 76% of the graph's best (3.44 GHz and 4.98, against 3.80 and 6.41 in fast runs). The clock×IPC drop predicts a 1.43× median slowdown against 1.39× observed, explains at least 70% of the slowdown in 55 of 72 runs, and correlates at r = 0.90 on a log scale (slope 1.21). GPU: 63 of 250 runs were slow, with clock at 89% and IPC at 64% (3.41 GHz and 0.82, against 3.82 and 1.22). The correlation is r = 0.84 with slope 0.58. That fits roughly half of each GPU pass running on the host, but for GPU it is correlation only: a slower GPU can also change the host's instruction mix.
- Conclusion: on this shared Mac, the gate's pass rate follows CPU load from other jobs, which the GPU-only preflight does not check. The 20% bound is achievable only while the CPU is quiet.

(Populated at closeout.)

- Decision, needs the user: gate policy under CPU interference. Options: add a CPU-quiet preflight, for example a load-average or `hostCpu` baseline check before and during the gate; or judge repeatability only on runs whose `hostCpu` is within a set fraction of the graph's best, reporting the others; or run the gate only on a dedicated, quiet machine.

(Populated at closeout.)
