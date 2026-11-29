---
status: done
depends: [host-cpu-conditions]
specs:
  - specs/corpus.md
---

# Plan: Judge repeatability on runs with undisturbed host CPU

## Scope

The repeatability gate judges the 20% spread only on runs whose `hostCpu.ghz` and `hostCpu.ipc` are each within 10% of the graph's best for that device, requires at least 3 such runs, and keeps failing every run that is not `clean`. Rerun the gate. Out of scope: changing `bench`, the 20% bound, or the GPU preflight.

## Implements

- `specs/corpus.md` — Repeatability: host CPU band.

## Approach

1. Test-first in `test/corpus.test.ts`: out-of-band slow runs do not fail the spread; fewer than 3 in-band runs fail; a non-`clean` out-of-band run still fails; an unmeasured `hostCpu` is out of band.
2. `repeatabilityVerdicts` computes the band per graph and device and reports `judged` and `outOfBand`; the gate prints them.
3. Replay the new verdict on the previous gate report for a preview, then rerun the gate on a quiet GPU.

## Validation

- [x] Verdict tests fail first, then pass; `npm test` passes.
- [x] Gate rerun recorded, with the number of runs judged and out of band.

## Risks / unknowns

- **Best-run anchor.** The band is relative to the best run of the same five, so a uniformly disturbed set of runs looks in band. The 3-run minimum and the per-run report limit, but do not remove, that risk.

## Notes

- Tests: 5 new verdict tests failed first (no band yet), then passed; 115 passed and 6 skipped.
- Replay on the previous gate (load average about 11, report `…20-39-08.681Z.json`): CPU went from 7 to 25 of 50, GPU from 11 to 5 of 50. Most remaining failures had fewer than 3 in-band runs (CPU 22, GPU 41).
- **Gate rerun (2026-11-29 13:11 local, display asleep; report `.corpus/gate/repeatability-2026-11-29T21-11-54.824Z.json`).** The load average was 13.4 / 15.5 / 16.6 at the start, the highest so far. 500 runs, 0 failed, 2 not `clean`. **CPU passed 49 of 50 graphs**: 229 runs judged and 21 out of band, with in-band spread 9.1% at the median and 15.0% at worst. The single failure was one `contended` run (t35). **GPU passed 27 of 50**: 133 runs judged and 117 out of band. 22 graphs failed for fewer than 3 in-band runs, 1 for spread (t42: 55.0% across 3 judged runs), and 1 for a run that was not `clean` (t23, which also lacked in-band runs). In-band GPU spread was 3.0% at the median.
- **On GPU, the IPC criterion rejects runs that were not slow.** 116 of 117 GPU runs were out of band because of IPC, but their median slowdown was only 1.07× (1.01× in band), and only 3 were over 1.2×. GPU-path host IPC varies about 1.25× within a graph without changing speed. On CPU the band works as intended: 20 of 21 runs were out because of IPC, their median slowdown was 1.16× against 1.04× in band, and the IPC range within a graph was about 1.10.

## Follow-ups

- Decision, needs the user: the GPU host-CPU criterion. Options: judge GPU runs on clock only; widen the GPU IPC band (for example to 25%, the observed within-graph IPC range); or use the predicted slowdown (clock × IPC) with a device-specific weight. The CPU rule passes 49 of 50 and needs no change.
