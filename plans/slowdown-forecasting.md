---
status: planned
depends: [process-activity]
specs:
  - specs/process-activity.md
---

# Plan: Predict and forecast shared-host slowdowns

## Scope

Develop and evaluate a read-only forecast of benchmark slowdown on this Mac. Predict the next benchmark's median and probability of exceeding its frozen quiet baseline by 20%. Evaluate immediately-before-start predictions first; evaluate 1 s and 10 s forecast horizons only after collecting timestamped continuous context. Do not promise advance warning for a workload that starts without an observable precursor. No automatic deferral, process termination, retries, run exclusions, or gate-policy changes in this plan.

## Implements

- `specs/process-activity.md` — pre-timing-only inputs, explicit coverage and measurement uncertainty, association distinguished from causation.

## Approach

### 1. Establish trustworthy labels and observation cost

- Freeze a quiet per-graph/device median baseline, runtime version, hardware, display/power state, and instrumentation mode before collecting evaluation data. Publish all baseline runs. Do not use the best of a later five-run group as a forecast target: that leaks future information and depends on group composition.
- Label each run by `median / frozen baseline`; slowdown means ratio > 1.20. Retain contended, out-of-band, failed, and missing-data runs. Model completion failures separately rather than giving them invented latency labels.
- Quantify observer bias with randomized paired instrumented/uninstrumented corpus runs, not only the tiny fixture. Investigate moving collection off the benchmark process if it materially changes median or tail latency. Freeze the acceptable observer cost before evaluation.
- Retain scan margins, counter-update granularity, protected-process coverage, and exited processes. Current boundary deltas are overlapping-window evidence, not an exact accounting of the timed interval. Use stable 100 ms, 1 s, and 10 s context windows for pre-run features instead of trusting CPU rates over a few milliseconds.

### 2. Collect enough independent operating episodes

- Collect quiet episodes and naturally busy episodes across multiple days, with timestamps and the immutable corpus. Rotate graph/device ordering across sessions so graph identity is not a proxy for time or workload phase. Freeze ordering seeds.
- Features available at prediction time: external per-process CPU rates and changes, total readable CPU demand, top-process concentration, number of active processes, disk-I/O/page-in rates, process starts, telemetry age/coverage, recent benchmark residuals, and GPU admission/activity history available before timing. Record graph dimensions and device separately.
- Evaluate pre-run Colima system/process and container cgroup CPU/I/O separately for the CI runner and alerts service, using the guest capture from `plans/vm-process-activity.md`. Retain observer cost, 10 ms process-tick resolution, RPC bounds, churn and missing counters. Guest timed-window activity is explanatory only, never a predictor for that same run; host virtualization CPU must not be naively subtracted from guest rates measured over different intervals.
- Extend context to current CPU frequency/performance-core residency, scheduler demand, memory pressure, GPU clock/activity, and power/thermal state only through trustworthy timestamped sensors. Do not interpret lifetime swap usage or a long load average as instantaneous pressure. Keep missing readings explicit.
- Add GPU attribution aligned to the timed region before assigning GPU offenders. A completed 300 ms lease includes the idle hold and is an outcome, not a same-run predictor.
- Keep process executable names for diagnosis; avoid command arguments/secrets. Prefer resource rates/workload classes over raw PID, which changes across launches. Track unattributed demand rather than pretending protected processes are idle.

### 3. Separate causal mechanisms

- On a controlled machine, randomize bounded episodes of one CPU compute competitor, a memory-bandwidth competitor, and a GPU compute competitor, plus a quiet control. Test each separately before combinations. Never kill unrelated user jobs.
- Measure next-run latency, individual pass tails, clock/IPC, and process evidence. After removing each owned competitor, verify the host and timings recover without rebooting; otherwise distinguish thermal carry-over from a latched sensor.
- Test whether preceding activity persists into the run. During-run correlation alone cannot establish predictability. Account for snapshot/cache disturbance, power/thermal drift, graph size, and device path as alternative explanations.

### 4. Evaluate boring forecasting baselines first

- Compare per-graph quiet baseline, last-observed slowdown (persistence), and a trailing EWMA. Then fit a small regularized model for latency ratio and/or logistic model for `>20%` slowdown, only if there are enough independent slowdown episodes. Fit preprocessing and calibration on training data only.
- Split chronologically by whole day/workload episode. Never randomly split adjacent runs, per-pass samples, or the same busy burst between train and test. Use walk-forward validation, then a final untouched later-session holdout. Report CPU and GPU separately and group uncertainty by episode, not by 30 correlated passes.
- For latency: median absolute percentage error, 90th-percentile absolute error, and interval coverage/width. For slowdown risk: precision/recall, PR-AUC, Brier score, calibration, false alarms per hour, and the base event rate. Report sample counts and interval estimates. No performance claim from this exploratory gate alone.
- Compare feature ablations: graph/history only; plus pre-run CPU processes; plus GPU context; plus memory/power context. Require improvement on held-out episodes, not just training correlation or a pooled cross-graph correlation.

### 5. Shadow operation before any scheduling policy

- Emit read-only `{predictedRatio, interval, slowdownProbability, horizon, observedAt, coverage}` before the run and compare against its later outcome. Stale/failed sensors produce an explicit unknown or wider uncertainty, never an invented healthy or overloaded state.
- Freeze decision thresholds and minimum evidence before a prospective shadow session. A falsifiable prediction: pre-run features improve held-out forecasting over persistence while maintaining stated interval coverage; if not, do not deploy a forecaster.
- Track false alarms, missed bursts, recovery after workload exit, coverage drift, and persistent warnings. A warning that never clears is a sensor/policy defect to investigate, not a reason to keep delaying work.
- Any future automatic admission/delay policy requires a separate approved spec: bound delay, measure saved runtime versus waiting cost, prevent starvation, and keep the existing repeatability gate independent.

## Validation

- [ ] Quiet baselines and randomized observer-bias results are frozen before prospective evaluation.
- [ ] Pre-run context is timestamped; a feature audit rejects same-run timing, hostCpu, and completed-lease leakage.
- [ ] Controlled CPU, memory, and GPU episodes distinguish mechanisms and demonstrate recovery after owned load stops.
- [ ] Chronological held-out evaluation reports counts, uncertainty, calibration, and performance against persistence/EWMA separately by device and horizon.
- [ ] A prospective shadow session verifies the frozen prediction and failure/recovery behavior; unsupported horizons remain explicitly unvalidated.

## Risks / unknowns

- Shared-host bursts can be unpredictable; a calibrated unknown is preferable to a confident false forecast.
- Protected processes and sub-window process exits leave systematic blind spots.
- Five runs per graph and one gate session are insufficient for a general model; graph/device normalization and independent episodes are essential.
- Instrumentation may itself slow execution, especially on the smallest graphs.

## Notes

The initial boundary-capture smoke comparison detected its controlled competitor in all eight instrumented runs, but scans cost about 3.5 ms and short-window CPU accounting sometimes exceeded one core for a single-threaded process. These observations motivate explicit observer-cost and longer-window validation; they do not validate a forecasting model.

The full instrumented gate completed 500 runs on 2026-11-30 (`repeatability-2026-11-30T05-44-16.597Z.json`). Within-graph correlation of log latency with overlapping external CPU demand was 0.55 CPU / 0.47 GPU, versus only 0.06 / 0.12 for preceding demand. Python PID 60477 was the largest contributor: about 3.2 cores during ordinary CPU runs versus 6.6 during slow CPU runs, but present in every run. Thus contemporaneous contention is supported more strongly than advance warning. Prioritize standardized longer pre-run windows and workload transitions; do not deploy an absolute CPU-load threshold from this session. Detailed evidence and limitations are in `plans/process-activity.md`.

The completed VM-instrumented gate (`repeatability-2026-12-02T09-34-26.337Z.json`) had mostly idle guest containers and no positive CPU latency association with host/guest VM demand. All 250 GPU claims were declined for `RAM_PRESSURE`; these are admission failures, not slow GPU labels or timing samples. Earlier interrupted captures showed active CI workers, so workload phase changes matter. Treat memory-admission availability separately from latency forecasting, and quantify the guest observer's own contribution before using guest rates as predictors.

## Follow-ups

None. Any automatic scheduling policy is outside this plan and requires its own design after shadow evaluation.
