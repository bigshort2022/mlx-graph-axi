---
status: done
depends: [gate-host-cpu-band]
specs:
  - specs/corpus.md
---

# Plan: Judge GPU runs on host clock only

## Scope

The repeatability gate's host CPU band uses clock and IPC for CPU runs, and clock only for GPU runs. Rerun the gate. Out of scope: the 10% band, the 3-run minimum, and the 20% bound.

## Implements

- `specs/corpus.md` — Repeatability: device-specific host CPU band.

## Approach

1. Test-first: a GPU run with low IPC but a normal clock is in band; a CPU run with low IPC stays out of band.
2. `withHostCpuBand` checks IPC only for CPU runs.
3. Replay on the previous gate report, then rerun the gate on a quiet GPU.

## Validation

- [x] Tests fail first, then pass; `npm test` passes.
- [x] Gate rerun recorded.

## Risks / unknowns

- **GPU interference through IPC alone.** A co-runner that lowers only the host's IPC on a GPU run is no longer excluded. Under the 10% IPC rule, such runs were rarely slow (median 1.07×).

## Notes

- Tests: the clock-only GPU test failed first; the CPU-IPC and GPU-clock tests already passed; 117 passed and 6 skipped. Replay on the 13:11 gate: GPU went from 27 to 46 of 50 (248 judged, 2 out of band); CPU stayed at 49 of 50.
- **Gate rerun (2026-11-29 13:29 local, display asleep, load average 10.8 / 11.3 / 12.6; report `.corpus/gate/repeatability-2026-11-29T21-29-03.153Z.json`).** 500 runs, 0 failed, 9 not `clean`. **CPU passed 46 of 50 graphs**: 210 runs judged and 40 out of band, with in-band spread 9.5% at the median and 16.6% at worst. The failures were 2 graphs with a run that was not `clean` and 2 with fewer than 3 in-band runs. **GPU passed 39 of 50**: 244 runs judged and 6 out of band, with in-band spread 8.5% at the median and 68.1% at worst. The failures were 7 graphs with a run that was not `clean` and 4 with spread above 20% (t27 25.4%, t28 48.0%, t31 68.1%, t44 47.5%).
- **The 4 GPU spread failures are single slow runs that clock-only lets through.** t27 and t28: clock 3.64 and 3.62 GHz (94% of best), but IPC 0.97 and 0.88 against 1.16–1.59 in the other runs. The IPC drop flagged these, and clock-only no longer looks at it. t31: clock 3.61 GHz (94%), IPC normal, 0.7% other GPU. t44: clock and IPC normal, 1.7% other GPU, below `gpu-axi`'s limit, so labelled `clean`. Across all 8 slow GPU runs (over 1.2×), the lowest clock was 83% of the graph's best and IPC was a median 60%.

## Follow-ups

- Decision, needs the user: GPU runs still fail on single slow runs. Neither criterion separates them alone: IPC flagged t27 and t28 but also 113 runs that were not slow in the previous gate, and t44 had normal host CPU with sub-limit other GPU use. Options: a predicted-slowdown criterion (clock × IPC weighted for GPU), a tighter GPU clock band (for example 5%, which would exclude t27, t28, and t31), or accept that a 5-run GPU gate on this shared Mac fails on occasional single outliers.
