# Architecture

`mlx-graph-axi` is the independently installable CLI and agent skill for local MLX workloads. A **data graph** is input to a GNN; a **computation graph** describes the dependencies of selected MLX outputs. One command surface serves both without treating tensors as graph datasets. The [workload contract](workloads.md) defines which operations each workload supports. It is not a general Python launcher, trainer, framework comparison tool or dataset downloader.

- Node ≥20 / TypeScript owns the command surface, validation, input provenance, and structured output. Help and inspect do not need Python; inspect works on any supported Node platform.
- Python 3.12 on macOS arm64 owns MLX operations. The reference versions are locked in `uv.lock`. Workers run as direct subprocesses, exchange versioned JSON on stdin/stdout, and write diagnostics only to stderr. They stop within a 30-second deadline; only the CLI's own worker can be terminated. With `bench --coordinate` the deadline grows by a fixed 20-second coordination budget plus the requested `--wait`.
- `gpu-axi` is an optional external executable. `bench --coordinate` resolves its path (`MLX_GRAPH_AXI_GPU_AXI`, then `PATH`) and passes it in the worker request. The worker, the process that submits the GPU work, runs `gpu-axi` as its own direct child with its own PID as the lease holder, captures that child's stdout and stderr, and never terminates it; `gpu-axi` bounds its own run. When the deadline ends the worker, `gpu-axi` ends the orphaned lease or waiting ticket as `holder-exited` at its next registry transaction. The optional panel only reads status. `mlx-graph-axi` never writes the `gpu-axi` registry or state directly.
- Resolve Python from `--python`, `MLX_GRAPH_AXI_PYTHON`, then the package or current project `.venv`. Explicit invalid selections fail without fallback. No programmatic dependency installation, PATH mutation, or device substitution.
- The committed skill is generated from CLI metadata plus routing guidance. The package ships the CLI, fixture, worker, and skill; it requires no sibling checkout.
- Workloads own input validation, preparation, device behavior and the named computation. Commands own inspection, benchmarking, profiling and tracing. Profiling runs separately from benchmark and capture; the CLI and historical profile reader share one evidence validator. Only explicit capture writes a new bundle. Comparison and panel projection read artifacts without loading a workload or changing source inputs.
- Development tooling under `scripts/` (skill generation and the [pilot corpus](corpus.md) build and gates) is not shipped in the package. Only that tooling downloads data, into the git-ignored `.corpus/` directory; the CLI never does.
- `panel` is the explicit long-lived exception to the one-shot command lifecycle. It serves packaged browser assets on IPv4 loopback with per-process capability authentication and shared bounded sampling. The panel reads `gpu-axi status` (never leases or calibration), uses a separate stdlib Python observer without MLX, and reads existing gate artifacts without modifying them. Missing optional sensors degrade independently. It never opens automatically from `bench`, and its observer load can affect measurements. See [Session administration panel](session-panel.md).

## Principles

**Measure only the named workload.** A synchronized GCN forward pass is not a training benchmark, a memory-fit guarantee, or a speedup vs another framework.

**Separate capture from measurement.** Reuse the computation, not the timed invocation. Tracing may change evaluation and allocation behavior. It never runs inside benchmark setup, warm-ups, timed samples, or the GPU lease.

**Expose capabilities, not promises.** A workload can support trace without bench. Adding one workload must not make unrelated commands load its packages, accept its input format or silently route to another workload.

**Preserve inputs over making them eligible.** Inspection describes the topology supplied; benchmarking rejects unsupported topology without rewriting it.

**Report the conditions of a measurement.** A coordinated result carries its contention label beside the timings; a `contended` or `unknown` label is reported, never hidden, relabelled, or turned into a pass/fail verdict.
