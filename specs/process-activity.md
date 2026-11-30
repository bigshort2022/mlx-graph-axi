# Timed-pass process activity

## Scope and principles

The repeatability gate records process activity for diagnosis without changing admission, host-CPU bands, the three-run minimum, or the 20% spread limit. Observed concurrency is association, not proof of causation. Counter deltas are rates over a measured interval, never lifetime totals interpreted as current load. Missing observations are unknown, not idle.

## Capture

The gate explicitly sets `MLX_GRAPH_AXI_ACTIVITY_PATH` to a per-run JSON sidecar path for `bench`. Without this environment variable there is no capture or file write and the public benchmark output stays unchanged. A requested capture failure fails the benchmark rather than silently losing evidence.

The worker snapshots accessible processes before preparation, immediately before the timed loop, and immediately after it. Each snapshot records monotonic scan bounds, per-process read timestamps, PID plus process-start identity, cumulative CPU time, disk read/write bytes, and page-ins. The first two snapshots provide a pre-timing baseline; the second and third bracket the timed passes. Neither enumeration nor process-name lookup runs inside individual pass timers. Snapshots can perturb caches and scheduling even outside timers; instrumented reports must be identified as such.

The sidecar records wall-clock anchor, worker PID, exact timed-loop bounds, individual pass offsets and durations, snapshot costs, and `before` and `during` process deltas. Each active row includes PID, process start identity, executable name (not command arguments), CPU milliseconds, CPU percent (100% is one logical core), disk bytes, page-ins, actual counter interval, and its offsets relative to the timed loop. Zero-activity matched processes are counted, not listed. Newly observed, disappeared, and unreadable PIDs and enumeration truncation are explicit. PID reuse never becomes a false delta. Unsupported or invalid counters are reported as unavailable.

The `during` deltas cover slightly more than the timed loop: each process was read on either side of it. Expose those margins rather than claiming exact per-pass attribution. Very short runs, processes that exit between reads, protected processes, and GPU-only workloads cannot be completely attributed by these CPU snapshots. GPU lease `topOther`, reasons, and duration remain separate evidence over the longer lease window, including its post-timing idle hold; CPU admission is a pre-run observation only.

## Gate report

macOS may update process CPU accounting in batches. Over millisecond intervals, even a single-threaded process can show a delta rate above 100%; preserve it rather than clamp or treat it as instantaneous utilization. Interpret rates with the interval and coverage, and use longer pre-run windows before attempting forecasts.

Each completed run retains its activity sidecar path and captured data, its full GPU condition object, and its ordinary timing/host-CPU fields. Failed captures remain failed runs; no replacement, retries, threshold relaxation, or process-based exclusions are introduced.

## Forecasting boundary

Only information available before the timed loop may become a forecasting input. During-run CPU rates, measured host clock/IPC, the completed lease, and elapsed times are explanatory outcomes, not predictors for that same run. A single gate is exploratory evidence, not a validated predictor; see the slowdown-forecasting plan for chronological evaluation and controlled experiments.
