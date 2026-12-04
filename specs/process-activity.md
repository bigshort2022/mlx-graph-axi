# Timed-pass process activity

## Scope and principles

The repeatability gate records process activity for diagnosis without changing admission, host-CPU bands, the three-run minimum, or the 20% spread limit. Observed concurrency is association, not proof of causation. Counter deltas are rates over a measured interval, never lifetime totals interpreted as current load. Missing observations are unknown, not idle.

## Capture

The gate explicitly sets `MLX_GRAPH_AXI_ACTIVITY_PATH` to a per-run JSON sidecar path for `bench`. Without this environment variable there is no capture or file write and the public benchmark output stays unchanged. A requested capture failure fails the benchmark rather than silently losing evidence.

The worker snapshots accessible processes before preparation, immediately before the timed loop, and immediately after it. Each snapshot records monotonic scan bounds, per-process read timestamps, PID plus process-start identity, cumulative CPU time, disk read/write bytes, and page-ins. The first two snapshots provide a pre-timing baseline; the second and third bracket the timed passes. Neither enumeration nor process-name lookup runs inside individual pass timers. Snapshots can perturb caches and scheduling even outside timers; instrumented reports must be identified as such.

The sidecar records wall-clock anchor, worker PID, exact timed-loop bounds, individual pass offsets and durations, snapshot costs, and `before` and `during` process deltas. Each active row includes PID, process start identity, executable name, sanitized command line and its capture status, CPU milliseconds, CPU percent (100% is one logical core), disk bytes, page-ins, actual counter interval, and its offsets relative to the timed loop. Zero-activity matched processes are counted, not listed. A separate process inventory retains metadata for every observed readable process identity, including idle processes, and explicitly unavailable records for unreadable PIDs. Newly observed, disappeared, and unreadable PIDs and enumeration truncation are explicit. PID reuse never becomes a false delta or borrowed command line. Unsupported or invalid counters are reported as unavailable.

The `during` deltas cover slightly more than the timed loop: each process was read on either side of it. Expose those margins rather than claiming exact per-pass attribution. Very short runs, processes that exit between reads, protected processes, and GPU-only workloads cannot be completely attributed by these CPU snapshots. GPU lease `topOther`, reasons, and duration remain separate evidence over the longer lease window, including its post-timing idle hold; CPU admission is a pre-run observation only.

## Sanitized command lines

Capture identity-checked command metadata for the initial snapshot before preparation/warm-ups; cache it by PID and process-start identity so it survives exit before report writing. Newly observed identities are queried after timing/release, never inside pass timers or the bracketing counter scans. Record metadata-collection duration and observation offsets separately. Exited or inaccessible processes remain explicitly unavailable; never substitute another process's command after PID reuse.

Read native argument vectors directly, without shelling out to `ps`. Parse exactly the declared argument count, never the following environment block. Persist only the sanitized command, never raw arguments or the native buffer. The conservative representation keeps executable basenames, recognized Python module names or interpreter script basenames, and conventional option names. Redact all other positional/option values, URLs, credentials, inline Python/shell/Node code, and ambiguous short-option payloads. Limit argument count and retained string lengths. Strip directory paths from entry points. Unknown or malformed argument layouts produce `null` plus an unavailable status, not raw fallback output. This deliberately sacrifices model/data/prompt values and some ambiguous invocation forms to avoid recording secrets.

The process inventory and active rows expose `commandLine`, `commandStatus` (`captured`, `unavailable`, `exited`, or `pid-reused`), and a metadata observation offset. `captured` describes the sanitized representation, not an assertion that a script was recoverable. Metadata captured after timing is diagnostic only, never a pre-run forecasting feature.

## Colima guest activity

`corpus-gate.mjs repeatability --vm` additionally records activity inside the already-running Colima VM. It checks guest Python access before running the gate and never starts, stops, installs into, or reconfigures the VM or containers. Without `--vm`, no guest connection is opened. The gate explicitly requests guest capture through `MLX_GRAPH_AXI_VM_COLIMA=1` together with the ordinary activity sidecar; requesting guest capture without a sidecar is an error.

Each benchmark opens one persistent, read-only guest observer connection before preparation/warm-ups, uses it for the initial and two bracketing snapshots, then closes it on success or error. No SSH command, polling, or guest read occurs inside a per-pass timer. The report identifies the host connection PID and guest observer PID and exposes observer cost separately; observer CPU must not be blamed on a user workload.

Guest snapshots retain Linux process CPU ticks, minor/major faults, readable I/O counters, PID plus start-tick identity, sanitized commands using the same conservative rules, and cgroup/container membership. They also retain system CPU counters and observed Docker cgroup-v2 CPU usage, throttling, I/O and current memory. Container names come from a startup inventory; newly discovered containers remain identifiable by ID when a name is not available. Missing permissions, process/cgroup churn, counter resets and a changed guest boot ID remain explicit unknowns, never invented zero activity or deltas across different identities.

Host and guest monotonic clocks are independent. Record host request-send/reply-receive offsets for every guest snapshot and compute guest counter rates only using guest elapsed time. The two snapshots bracket the timed loop but include transport and host-scan margins; never claim exact per-pass attribution or subtract timestamps across clock domains. Preserve Linux's reported CPU tick resolution (currently 10 ms in this VM); very short loops may show zero process ticks despite real work. Container CPU accounting in microseconds and system CPU deltas complement, rather than override, that limit. Memory is current state; CPU/I/O/fault counters are differenced history.

The activity sidecar adds `vm` with guest identity, observed processes/containers, pre-timing and timed-window deltas, transport/scan timing and coverage gaps. A requested observer failure fails the run, not silently drops the VM evidence. Existing admission, host-CPU bands, minimum judged runs and the 20% spread bound are unchanged. Guest process/container demand cannot account for all host hypervisor or virtiofs CPU cost; a quiet guest does not prove that the host VM process was idle.

## Gate report

macOS may update process CPU accounting in batches. Over millisecond intervals, even a single-threaded process can show a delta rate above 100%; preserve it rather than clamp or treat it as instantaneous utilization. Interpret rates with the interval and coverage, and use longer pre-run windows before attempting forecasts.

Each completed run retains its activity sidecar path and captured data, its full GPU condition object, and its ordinary timing/host-CPU fields. Failed captures remain failed runs; no replacement, retries, threshold relaxation, or process-based exclusions are introduced.

Before each attempt the gate appends its identity to a timestamped JSON-lines journal, and after completion appends its timing/condition fields, error if any, and activity-sidecar path. The journal is written between benchmarks, outside timing, so an interrupted gate does not lose completed measurements or failure details. A final aggregate report and verdicts are written only after all attempts finish; a partial journal is not a completed gate.

## Forecasting boundary

Only information available before the timed loop may become a forecasting input. During-run CPU rates, measured host clock/IPC, the completed lease, and elapsed times are explanatory outcomes, not predictors for that same run. A single gate is exploratory evidence, not a validated predictor; see the slowdown-forecasting plan for chronological evaluation and controlled experiments.
