---
status: in-progress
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
- [ ] Full gate retains activity for all completed runs and reports unchanged-rule verdicts.
- [ ] Evidence and forecasting plan distinguish association from causation and reject outcome leakage.

## Risks / unknowns

- Snapshot overhead may be material relative to sub-millisecond passes; retain scan costs and margins and compare instrumented/uninstrumented timings.
- CPU counters do not identify per-process GPU time or memory-bandwidth contention directly.
- Process churn and permissions leave explicit attribution gaps.

## Notes

- Verification: 32 selected Vitest tests passed, including the Python arithmetic checks and five native MLX hardware cases.
- Live smoke: a controlled single-threaded CPU competitor was identified in all eight instrumented runs. Scans cost about 3.5 ms; about 288 processes were unreadable. Alternating fixture runs gave CPU median 0.0597 ms without capture versus 0.0757 ms with capture; GPU 0.1865 versus 0.2014 ms. Small-sample observer comparison, not a causal estimate or a corpus-wide calibration.
- Short-window CPU rates for that single-threaded competitor ranged above 100% in some reads. Preserve the readings with their intervals; macOS accounting batches and boundary margins limit instantaneous interpretation.

## Follow-ups

Tracked as: `plans/slowdown-forecasting.md` for model evaluation, not an armed scheduling policy.
