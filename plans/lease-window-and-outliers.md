---
status: done
depends: [claim-after-warmups]
specs:
  - specs/commands.md
  - specs/corpus.md
---

# Plan: Minimum lease window, slow outlier runs, and gate rerun

## Scope

Hold the `bench --coordinate --device gpu` lease for at least 300 ms. Find the cause of the slow outlier runs that remain on `clean` runs, at the lowest GPU clock and with no other GPU user. Rerun the repeatability gate with the 20% bound unchanged. Out of scope: changing the bound, and changes to `gpu-axi`.

## Implements

- `specs/commands.md`: minimum lease window.
- `specs/corpus.md`: the repeatability gate, rerun.

## Approach

1. Test-first: a `coordination.leased` run that returns at once holds the lease at least 300 ms. A raising run releases at once.
2. Hold the lease in `coordination.leased` until 300 ms after the claim returns.
3. Outliers: measure per-process OS counters (`proc_pid_rusage` v6: performance-core share, time spent waiting while runnable, effective clock, IPC) over many fresh processes until slow runs are caught; fix the cause it shows.
4. Rerun the gate with the display asleep, after `gpu-axi admit` is `clean`.

## Validation

- [x] The window test fails before the change and passes after it.
- [x] `npm test`, `npm run test:mlx`, and `npm run skill:check` pass.
- [x] The outlier cause is identified with counter evidence, or the investigation is recorded with what was ruled out.
- [x] Full repeatability gate rerun, with the result recorded here.

## Risks / unknowns

- **Rare outliers.** About 13 slow runs in the 500 of the last gate (about 3%), so a probe needs hundreds of processes.
- **Uncontrolled CPU load.** Other jobs on this Mac held a load average near 11 during the last gates; `gpu-axi` does not label CPU contention.

## Notes

- Window test: the hold was about 0.00001 s before the change, so the test failed; it passed after it. The error-path test passed both before and after, as intended. Suites: 108 passed and 6 skipped; test:mlx 5 passed; the skill check passed.
- Core placement ruled out. 10 interleaved processes per condition: default and QoS user-interactive matched (CPU t06 0.57–0.68 ms; GPU t18 0.23–0.28 ms). Forcing efficiency cores (`taskpolicy -b`) gave CPU 2.3–5.1 ms and GPU 0.32–0.65 ms. In 400 probes with `proc_pid_rusage` v6 counters, outliers had a performance-core share of 0.77–1.0.
- **CPU outliers: interference from jobs sharing the CPU cluster.** 6 of 200 t06 runs were 1.3–1.5× slower. They stayed on performance cores and barely waited to run (0.9–5.4% runnable but not running, against 1.1% typical). Their effective clock fell from 3.74 to 2.9–3.3 GHz and their IPC from 6.37 to 5.0–5.7. 1.25 × 1.18 ≈ 1.47 matches the slowdown. Meanwhile other jobs held a load average near 11: three Python jobs at 33–51% CPU each and a VM at 20%. `gpu-axi` does not measure CPU interference, so CPU labels cannot show it.
- **GPU outliers: another process's GPU work.** 40 of 200 MUTAG runs were about 3× slower (0.60–0.65 ms against 0.20 ms). Their own CPU use fell from about 45% to 20–29%, so they were waiting on the GPU. All of them fell in one burst, 10:33:00–10:34:02Z. That is the user's `mac-lora-pilot` round3 `base-teacher` generation step (run dir created 02:32:39 local; outputs written 02:34:02 local). The probe held no lease, so nothing labelled them. The rerun gate's slow `clean` GPU runs fell mostly while the pilot was idle, under 63–94 ms windows that could not attribute reliably. The 300 ms window rerun tests whether they now carry contention labels.
- **Gate rerun with the 300 ms window (2026-11-29 03:10 local, display asleep; report `.corpus/gate/repeatability-2026-11-29T11-10-21.747Z.json`).** The start waited about 33 min for `gpu-axi admit` to be `clean` twice with no `pilot.py` running; the pilot's last activity was 03:09. 500 runs, 0 failed. **GPU: 42 of 50 graphs pass** (0 of 50 before), and 247 of 250 runs were `clean` (25 of 250 before). Spread was 7.9% at the median and 38.0% at worst. **CPU: 39 of 50 pass**, with 245 of 250 `clean` and spread 11.0% at the median, 54.4% at worst. The 20% bound was unchanged.
- **Remaining failures.** 3 GPU and 5 CPU runs were not `clean`, each at 0.5–3.6% other GPU time; these fail 5 GPU and 4 CPU graphs. The other GPU failures each come from one slow run, 1.2–1.4× the graph's fastest. That run was `clean`, with 0–0.5% other GPU, at 338 MHz, and 3–6% device active, like its siblings. Slow runs spread across rounds (7, 4, 6, 3, 5), so there was no burst. GPU contention and the GPU clock do not explain them. The GPU path spends about 45% of each pass on the host CPU, so the CPU interference identified above is the leading explanation. It is not proven, because the gate does not record CPU counters.

## Follow-ups

- Decision, needs the user: the gate's CPU repeatability, and the remaining GPU single-run outliers, can only pass on a CPU-quiet Mac. Options: label CPU interference in `bench` (for example the effective clock and IPC over the timed loop, as a measurement condition); that would also test the GPU-outlier explanation. Or add a CPU-load preflight to the gate, or accept these spread failures as a property of this shared Mac.
