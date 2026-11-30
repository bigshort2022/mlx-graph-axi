---
status: done
depends: [gpu-band-clock-only]
specs:
  - specs/process-activity.md
  - specs/corpus.md
  - specs/commands.md
---

# Plan: Timed-pass process activity

## Scope

Capture process CPU/I/O activity bracketing timed passes, rerun the existing gate, and analyze concurrency without changing its rules. Define, but do not deploy, a slowdown forecasting policy.

## Implements

- `specs/process-activity.md` — opt-in sidecar capture, coverage and timing uncertainty, pre-timing features.
- `specs/corpus.md` — process evidence retained alongside every gate run.
- `specs/commands.md` — explicit diagnostic sidecar opt-in; host clock/IPC are evidence, not causal attribution.

## Approach

1. Add native libproc boundary snapshots with PID/start identity, per-read timestamps, CPU/I/O/page-in deltas and explicit coverage gaps.
2. Integrate only when the gate requests a sidecar; preserve ordinary CLI JSON/TOON and the per-pass timing operation.
3. Verify counter arithmetic and PID churn deterministically, then exercise capture through the actual CLI with a controlled CPU competitor and measure observer cost.
4. Run the full 500-run gate with the display asleep, retaining detailed activity and full GPU conditions.
5. Analyze preceding versus overlapping activity and record a chronological, leakage-free forecasting plan.

## Validation

- [x] Counter arithmetic, PID reuse, missing reads, and inactive recovery have deterministic checks.
- [x] Actual CLI capture identifies a controlled CPU competitor and records timing margins/observer cost; ordinary output remains unchanged.
- [x] Full gate retains activity for all completed runs and reports unchanged-rule verdicts.
- [x] Evidence and forecasting plan distinguish association from causation and reject outcome leakage.

## Risks / unknowns

- Snapshot overhead may be material relative to sub-millisecond passes; retain scan costs and margins and compare instrumented/uninstrumented timings.
- CPU counters do not identify per-process GPU time or memory-bandwidth contention directly.
- Process churn and permissions leave explicit attribution gaps.

## Notes

- Verification: 32 selected Vitest tests passed, including the Python arithmetic checks and five native MLX hardware cases.
- Live smoke: a controlled single-threaded CPU competitor was identified in all eight instrumented runs. Scans cost about 3.5 ms; about 288 processes were unreadable. Alternating fixture runs gave CPU median 0.0597 ms without capture versus 0.0757 ms with capture; GPU 0.1865 versus 0.2014 ms. Small-sample observer comparison, not a causal estimate or a corpus-wide calibration.
- Short-window CPU rates for that single-threaded competitor ranged above 100% in some reads. Preserve the readings with their intervals; macOS accounting batches and boundary margins limit instantaneous interpretation.
- Full instrumented gate: `.corpus/gate/repeatability-2026-11-30T05-44-16.597Z.json`, 546.75 s, 500 completed runs, 15,000 timestamped passes, no failed processes. All runs retain activity. CPU passes 40/50 (178 judged, 72 out of band); GPU passes 34/50 (214 judged, 36 out of band). 16 runs are not clean: 4 CPU, 12 GPU. The 20% spread bound, host-CPU bands, and three-run minimum are unchanged.
- CPU failures: 4 graphs have non-clean admission, 6 have too few in-band runs, none exceed the in-band spread bound. GPU failures: 11 graphs have non-clean leases, 2 have too few in-band runs, 9 exceed the spread bound (categories overlap). Worst judged spread: CPU 19.0%, GPU 88.9%.
- Activity coverage: median about 693 readable of 985 listed processes. No truncated enumerations. Across all 500 during-windows: one invalid counter delta, 651 newly readable/appeared PID observations, 675 disappeared/unreadable PID observations. These are observation counts, not unique process counts. Median scan cost was CPU 3.54 ms, GPU 3.61 ms; median total per-process boundary margin about 3.7 ms, versus timed loops of 21.3 ms CPU and 15.0 ms GPU.
- Descriptive slowdown definition for analysis only: median >1.20 times the same report's graph/device minimum. This flags 25 CPU and 29 GPU runs; none of those CPU runs and 12 of those GPU runs were in band. It is not a forecasting label because its denominator uses future runs.
- External readable CPU demand (one core = 100%, worker excluded) had median 8.66 cores in ordinary CPU runs versus 11.15 in slow CPU runs; GPU 8.60 versus 11.15. Within-graph correlations between log latency and overlapping CPU demand were 0.55 CPU / 0.47 GPU; correlations with pre-timing demand were only 0.06 / 0.12. These are exploratory associations, not independent-sample significance tests.
- Largest concurrent contributor: `python3.12` PID 60477, active in all 500 measured windows. Its overlapping demand had median 3.20 cores in ordinary CPU runs versus 6.55 in slow CPU runs; GPU 3.21 versus 5.39. Within-graph correlations with log latency were 0.65 / 0.44 during timing, but -0.07 / -0.22 beforehand. Presence alone does not explain a slowdown. The virtualization process PID 67403 and Python PIDs 47180/82299 also contributed load, but their demand did not show the same median increase.
- Example: Elliptic t18 CPU round 2 was 2.99× its same-graph minimum, with host 2.74 GHz / 3.27 IPC and PID 60477 at about 7.26 cores over its bracketing 32 ms counter interval. This is evidence of overlapping heavy compute, not proof of sole causation.
- The pre-timing windows differ: median about 9.6 ms on CPU versus 476 ms on GPU (including claim latency). Current baseline rates therefore do not form a standardized forecasting feature. Observer disturbance, batched accounting, protected processes, and the longer GPU lease remain limitations.
- Full descriptive analysis: `.corpus/gate/activity-analysis-repeatability-2026-11-30T05-44-16.597Z.json`. No predictor or scheduling rule was trained/deployed.

## Follow-ups

Tracked as: `plans/slowdown-forecasting.md` for model evaluation, not an armed scheduling policy.
