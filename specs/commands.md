# Commands

No arguments report live runtime availability without running a benchmark. `doctor` diagnoses the selected native interpreter and reports actual CPU/Metal availability and package versions. Missing Metal can still be a valid CPU-only environment; a requested GPU must not fall back. Missing required runtime yields an actionable error on `doctor`, not a failed home view. Outside macOS arm64, home reports unsupported and native commands fail, while inspect/help still work.

`inspect <path>|--fixture` reports identity, graph counts, and eligibility or reasons. `bench <path>|--fixture` requires eligibility and runs one device (`--device cpu|gpu`, default `gpu`), five warm-ups, then `--steps` (1–100, default 30) forward calls. Model: upstream `GCNConv(F, 16, bias=False, add_self_loops=True)`, float32, seed 7, normalized, immutable edge array reused. Prepare inputs/weights outside timing, evaluate each forward to completion, and use monotonic wall time. Report median and nearest-rank p95 in ms, samples, requested/used device, seed, graph digest/dimensions, Python/MLX/graph/cluster versions, hardware, and OS. Report no timings if it fails. No claims beyond warm full-batch GCN forward.

Native aggregation is selected before timing: CPU uses upstream gather/scatter and GPU requires upstream fused auto mode. The result reports the selected aggregation. These configurations are not a device-only comparison.

**Host CPU conditions.** Every `bench` result reports `hostCpu: {ghz, ipc}`, measured on the worker process (all its threads) over the timed passes only, with or without `--coordinate`. `ghz` is CPU cycles per CPU-second (the effective clock), and `ipc` is instructions per cycle; both come from the operating system's per-process counters (`proc_pid_rusage`). A value that cannot be measured is `null`, never 0. These are conditions, not a verdict: compared with the same graph and device on the same Mac, a lower `ghz` or `ipc` can be consistent with interference from other processes, but does not establish its cause or identify an offender. Power/thermal state and the host's execution/waiting mix are alternative explanations. Measured on this Mac, CPU outlier runs 1.3–1.5× slower showed the clock falling from 3.74 to about 3.0 GHz and IPC from 6.4 to about 5.4, on performance cores, with little waiting to run. TOON prints `hostCpu[1]{ghz,ipc}` after the coordination lines and before `graph[1]`.

Default stdout is TOON with bounded diagnostics and parameterized next steps; `--json` emits one JSON object. Each command has `--help` with flags/defaults/examples. Exits: 0 success, 1 input or runtime error, 2 usage. Errors report `error` and `suggestion`; an error that has a stable code (all `bench --coordinate` failures) adds `code` between them. Syntax errors are resolved before I/O or dependency checks. Use `--full` to disable diagnostic truncation. No interactive prompts or implicit writes.

The development gate explicitly requests a [process-activity sidecar](process-activity.md) using `MLX_GRAPH_AXI_ACTIVITY_PATH`. This is opt-in diagnostic instrumentation; it does not change the normal public output.

## Workload discovery and tracing

The [workload contract](workloads.md) defines the new commands, artifacts, limits and comparison rules. Workload discovery is independent of local runtime availability. Existing `inspect` and `bench` keep their graph-path syntax, defaults and output. A filename such as `attention` remains a filename.

- `workloads [--json]` lists built-in workload IDs, accepted inputs, operations and devices without probing the host.
- `trace gcn <path>|--fixture --device cpu|gpu --out <new-directory>` captures one untimed GCN forward.
- `trace attention --fixture --device gpu --out <new-directory>` captures one synthetic causal attention forward.
- `diff <before-directory> <after-directory> [--limit 0..100]` compares local revision bundles; default 20 details per category. Both changed and unchanged comparisons succeed. Missing, unsupported or incompatible evidence fails.

`trace` and `diff` accept `--python` using the existing selection rules. All three accept `--json`, `--full` and `--help`. Help, home and discovery never initiate capture. In addition to the existing exit rules, unsupported workload/operation combinations are usage errors; a supported but unavailable device is a runtime error. No automatic retry, fallback or overwrite.

## Forward profiling

`profile gcn <path>|--fixture --device cpu|gpu` and `profile attention --fixture --device gpu` accept `--python`, `--json`, `--full` and `--help`. See [diagnostic profile v1](workloads.md#diagnostic-profile-v1). Five uncoordinated host build and evaluation/wait samples follow warm-up. MLX allocator observations use a separate untimed pass. Profiles never write files implicitly, start the panel, label GPU contention, or replace benchmark data.

## GPU coordination: `bench --coordinate`

This implements the consumer contract in the `gpu-axi` design, section 13.2. `--coordinate` (boolean, default off) brackets the run with `gpu-axi` on the same Mac. Without it, `bench` neither looks for nor runs `gpu-axi`, and its output is unchanged.

**Locating `gpu-axi`.** Use `MLX_GRAPH_AXI_GPU_AXI` when set: it must name an executable file, and an invalid value fails without a `PATH` fallback. Tests set it to a fake executable. Else use the first executable `gpu-axi` on `PATH`. Never use `npx` or install anything. Resolution runs after graph eligibility and before Python selection. A missing `gpu-axi` exits 1 with code `GPU_AXI_UNAVAILABLE`, an install suggestion, and no timings; `--coordinate` never runs the benchmark uncoordinated.

**GPU (`--device gpu`).** The Python worker submits the GPU work, so it claims with its own PID, after input preparation and the five warm-ups and immediately before the timed passes (`gpu-axi` design, section 13.2):
`gpu-axi lease claim --pid <worker PID> --purpose "mlx-graph-axi bench gpu sha256:<first 12 hex> steps:<N>" --max-seconds 30 --wait <S> --json`.
It never passes `--allow-contended` or `--no-auto-calibrate`, so it inherits automatic calibration: the first claim on an unverified host calibrates once (about 2.5 s, before the lease, outside timing). After the timed passes, before computing statistics or exiting, the worker runs `gpu-axi lease release <id> --json`. Claim and release are outside the timed region, so the lease window covers the timed passes and no setup. Reason: in a fresh process, the warm-ups' first kernel uses produce GPU activity that `gpu-axi` cannot attribute to the holder, so a lease covering them would label the holder's own setup as contention (`UNATTRIBUTED_GPU_TIME`). The warm-ups therefore run outside any lease. A declined claim still runs no timed pass and reports no timings; the warm-ups have already run by then. If the benchmark raises after a granted claim, the worker still releases, then reports the benchmark error. If the worker dies before releasing (crash or the CLI deadline), `gpu-axi` ends the lease as `holder-exited` with label `unknown` at its next registry transaction (`gpu-axi` design, section 8.2); `bench` adds no cleanup of its own.

**Minimum lease window.** After the timed passes, the worker keeps the lease until at least 300 ms after the claim was granted, then releases it. The wait is outside the timed region. Reason: `gpu-axi`'s per-process counters miss a few milliseconds of activity at the edges of every window, and in a window under about 100 ms that alone exceeds the `UNATTRIBUTED_GPU_TIME` limit. Measured with the display asleep: releasing right after 30 passes gave `contended` 9 of 9 (63–78 ms windows); holding to about 300 ms gave `clean` 9 of 9. 300 ms matches `gpu-axi`'s admission window. Other processes' GPU work during the hold counts against the run, which errs toward reporting contention. After a benchmark error, the worker releases at once.

**`--wait <seconds>`** (integer 0–600, default 0) is passed to the claim. It requires `--coordinate --device gpu`; anything else is a usage error. Default 0 fails fast like `gpu-axi`, and the error suggests a waiting retry.

**Declined or failed coordination.** A declined claim fails the bench: exit 1, no timings, `code` copied unchanged from `gpu-axi` (for example `GPU_CONTENDED`, `GPU_UNKNOWN`, `LEASE_ACTIVE`, `WAIT_TIMEOUT`, `RAM_PRESSURE`, `RAM_UNKNOWN`), and `gpu-axi`'s error text, plus the top other GPU user when `gpu-axi` names one. For codes that waiting can clear (`GPU_CONTENDED`, `GPU_UNKNOWN`, `LEASE_ACTIVE`, `WAIT_TIMEOUT`), the suggestion is the same bench command with `--coordinate --wait 60`; else it is `gpu-axi`'s own suggestion. A failed release or `admit` also exits 1 with `gpu-axi`'s code and no timings. A `gpu-axi` exit without one JSON object on stdout is `GPU_AXI_INVALID_RESPONSE`; a nonzero exit whose JSON has no `code` is `GPU_AXI_FAILED`. `gpu-axi`'s stderr (calibration and wait progress) is captured, never forwarded, and appears only in error text.

**CPU (`--device cpu`).** The worker runs `gpu-axi admit --json` before input preparation and warm-ups and claims no lease. Admission never blocks the CPU run: `admitted: false` still runs and is reported. Its label describes only the sampled window before the warm-ups.

**Output.** JSON adds `gpuLease` (GPU) or `gpuAdmission` (CPU) beside the timing fields; neither key exists without `--coordinate`.

- `gpuLease` is the lease-window summary from the release: `id`, `label` (`clean`, `contended`, or `unknown`), `reasons` (codes), `durationMs`, `ownGpuMs`, `otherGpuMs`, `otherGpuPct`, `deviceActivePct`, `meanMHz`, `topOther` (rows `{pid, process, port, gpuPct, gpuMs}`), `exitedPids`, and `endReason`. It also has `admission` (`{label, reasons, otherGpuPct}` from the claim) and `calibration` (`{result, code}` from the claim, or `null` when the claim did not report one). Unmeasured values stay `null`, never 0.
- `gpuAdmission` is from `admit`: `admitted`, `label`, `reasons`, `otherGpuPct`, `topOther`, `ram`, and `attribution`.

TOON prints them directly after `timing[1]`. GPU: `gpuLease[1]{label,otherGpuPct,ownGpuMs,durationMs,id}`, `gpuLeaseReasons[N]`, `gpuLeaseTopOther[N]{pid,process,port,gpuMs}`, then `gpuLeaseAdmission: <label>` and `gpuLeaseCalibration: <result|null>`. CPU: `gpuAdmission[1]{label,admitted,otherGpuPct,ram,attribution}`, `gpuAdmissionReasons[N]`, `gpuAdmissionTopOther[N]{pid,process,port,gpuMs}`.

**Labels are conditions, not verdicts.** `contended` or `unknown` exits 0 with timings and the label. When the label is not `clean`, the help starts with `gpu-axi status`, then the same bench command with `--coordinate` (GPU adds `--wait 60`). Compare only `clean` results. `clean` means no measured other GPU time above `gpu-axi`'s limit; it does not mean no other GPU work.

## Session panel: `panel`

`panel` opens a ready, read-only loopback browser view; `--no-open` prints its URL instead. `--port` is 0 (automatic) or 1024–65535. `--session-dir` selects existing gate and profile evidence; the default `.corpus/gate` may be absent. `--show-capture` requires an explicit `--session-dir` containing the v1 bundle itself, read once by standard-library Python at startup. `--python` uses normal interpreter selection for optional native process observation; `--vm` observes an already-running Colima guest. No system or benchmark controls are exposed.

`--json` prints one startup object (`url`, `pid`, `sources`, `sessionDirectoryAvailable`), then keeps the foreground server alive. The fragment capability in the URL is sensitive. Diagnostics go to stderr; Ctrl-C shuts down the server and its owned observers. Closing a browser tab does not exit the command. Browser launch failure leaves the URL usable.

CPU/memory sampling does not require Python. Missing native/GPU/guest sensors appear unavailable, not idle. Historical sessions without a final report have unknown execution state. Monitoring may affect benchmark timings and never overrides gate rules. Full limits, authentication and data semantics: [Session administration panel](session-panel.md).
