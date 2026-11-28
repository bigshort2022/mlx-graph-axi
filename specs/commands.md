# Commands

No arguments report live runtime availability without running a benchmark. `doctor` diagnoses the selected native interpreter and reports actual CPU/Metal availability and package versions. Missing Metal can still be a valid CPU-only environment; a requested GPU must not fall back. Missing required runtime yields an actionable error on `doctor`, not a failed home view. Outside macOS arm64, home reports unsupported and native commands fail, while inspect/help still work.

`inspect <path>|--fixture` reports identity, graph counts, and eligibility or reasons. `bench <path>|--fixture` requires eligibility and runs one device (`--device cpu|gpu`, default `gpu`), five warm-ups, then `--steps` (1–100, default 30) forward calls. Model: upstream `GCNConv(F, 16, bias=False, add_self_loops=True)`, float32, seed 7, normalized, immutable edge array reused. Prepare inputs/weights outside timing, evaluate each forward to completion, and use monotonic wall time. Report median and nearest-rank p95 in ms, samples, requested/used device, seed, graph digest/dimensions, Python/MLX/graph/cluster versions, hardware, and OS. Report no timings if it fails. No claims beyond warm full-batch GCN forward.

Native aggregation is selected before timing: CPU uses upstream gather/scatter and GPU requires upstream fused auto mode. The result reports the selected aggregation. These configurations are not a device-only comparison.

Default stdout is TOON with bounded diagnostics and parameterized next steps; `--json` emits one JSON object. Each command has `--help` with flags/defaults/examples. Exits: 0 success, 1 input or runtime error, 2 usage. Errors report `error` and `suggestion`; an error that has a stable code (all `bench --coordinate` failures) adds `code` between them. Syntax errors are resolved before I/O or dependency checks. Use `--full` to disable diagnostic truncation. No interactive prompts or implicit writes.

## GPU coordination: `bench --coordinate`

This implements the consumer contract in the `gpu-axi` design, section 13.2. `--coordinate` (boolean, default off) brackets the run with `gpu-axi` on the same Mac. Without it, `bench` neither looks for nor runs `gpu-axi`, and its output is unchanged.

**Locating `gpu-axi`.** Use `MLX_GRAPH_AXI_GPU_AXI` when set: it must name an executable file, and an invalid value fails without a `PATH` fallback. Tests set it to a fake executable. Else use the first executable `gpu-axi` on `PATH`. Never use `npx` or install anything. Resolution runs after graph eligibility and before Python selection. A missing `gpu-axi` exits 1 with code `GPU_AXI_UNAVAILABLE`, an install suggestion, and no timings; `--coordinate` never runs the benchmark uncoordinated.

**GPU (`--device gpu`).** The Python worker submits the GPU work, so it claims with its own PID, after its runtime probe and before input preparation and warm-ups:
`gpu-axi lease claim --pid <worker PID> --purpose "mlx-graph-axi bench gpu sha256:<first 12 hex> steps:<N>" --max-seconds 30 --wait <S> --json`.
It never passes `--allow-contended` or `--no-auto-calibrate`, so it inherits automatic calibration: the first claim on an unverified host calibrates once (about 2.5 s, before the lease, outside timing). After the timed passes, before computing statistics or exiting, the worker runs `gpu-axi lease release <id> --json`. Claim and release are outside the timed region. If the benchmark raises after a granted claim, the worker still releases, then reports the benchmark error. If the worker dies before releasing (crash or the CLI deadline), `gpu-axi` ends the lease as `holder-exited` with label `unknown` at its next registry transaction (`gpu-axi` design, section 8.2); `bench` adds no cleanup of its own.

**`--wait <seconds>`** (integer 0–600, default 0) is passed to the claim. It requires `--coordinate --device gpu`; anything else is a usage error. Default 0 fails fast like `gpu-axi`, and the error suggests a waiting retry.

**Declined or failed coordination.** A declined claim fails the bench: exit 1, no timings, `code` copied unchanged from `gpu-axi` (for example `GPU_CONTENDED`, `GPU_UNKNOWN`, `LEASE_ACTIVE`, `WAIT_TIMEOUT`, `RAM_PRESSURE`, `RAM_UNKNOWN`), and `gpu-axi`'s error text, plus the top other GPU user when `gpu-axi` names one. For codes that waiting can clear (`GPU_CONTENDED`, `GPU_UNKNOWN`, `LEASE_ACTIVE`, `WAIT_TIMEOUT`), the suggestion is the same bench command with `--coordinate --wait 60`; else it is `gpu-axi`'s own suggestion. A failed release or `admit` also exits 1 with `gpu-axi`'s code and no timings. A `gpu-axi` exit without one JSON object on stdout is `GPU_AXI_INVALID_RESPONSE`; a nonzero exit whose JSON has no `code` is `GPU_AXI_FAILED`. `gpu-axi`'s stderr (calibration and wait progress) is captured, never forwarded, and appears only in error text.

**CPU (`--device cpu`).** The worker runs `gpu-axi admit --json` before input preparation and warm-ups and claims no lease. Admission never blocks the CPU run: `admitted: false` still runs and is reported. Its label describes only the sampled window before the warm-ups.

**Output.** JSON adds `gpuLease` (GPU) or `gpuAdmission` (CPU) beside the timing fields; neither key exists without `--coordinate`.

- `gpuLease` is the lease-window summary from the release: `id`, `label` (`clean`, `contended`, or `unknown`), `reasons` (codes), `durationMs`, `ownGpuMs`, `otherGpuMs`, `otherGpuPct`, `deviceActivePct`, `meanMHz`, `topOther` (rows `{pid, process, port, gpuPct, gpuMs}`), `exitedPids`, and `endReason`. It also has `admission` (`{label, reasons, otherGpuPct}` from the claim) and `calibration` (`{result, code}` from the claim, or `null` when the claim did not report one). Unmeasured values stay `null`, never 0.
- `gpuAdmission` is from `admit`: `admitted`, `label`, `reasons`, `otherGpuPct`, `topOther`, `ram`, and `attribution`.

TOON prints them directly after `timing[1]`. GPU: `gpuLease[1]{label,otherGpuPct,ownGpuMs,durationMs,id}`, `gpuLeaseReasons[N]`, `gpuLeaseTopOther[N]{pid,process,port,gpuMs}`, then `gpuLeaseAdmission: <label>` and `gpuLeaseCalibration: <result|null>`. CPU: `gpuAdmission[1]{label,admitted,otherGpuPct,ram,attribution}`, `gpuAdmissionReasons[N]`, `gpuAdmissionTopOther[N]{pid,process,port,gpuMs}`.

**Labels are conditions, not verdicts.** `contended` or `unknown` exits 0 with timings and the label. When the label is not `clean`, the help starts with `gpu-axi status`, then the same bench command with `--coordinate` (GPU adds `--wait 60`). Compare only `clean` results. `clean` means no measured other GPU time above `gpu-axi`'s limit; it does not mean no other GPU work.
