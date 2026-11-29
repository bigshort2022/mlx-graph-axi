# Architecture

`mlx-graph-axi` is an independently installable CLI and agent skill for local graph data and Graph Neural Networks (GNNs). It does not inspect MLX computation graphs, train models, compare frameworks, fetch datasets, or modify user data.

- Node ≥20 / TypeScript owns the command surface, validation, input provenance, and structured output. Help and inspect do not need Python; inspect works on any supported Node platform.
- Python 3.12 on macOS arm64 owns MLX operations. The reference versions are locked in `uv.lock`. Workers run as direct subprocesses, exchange versioned JSON on stdin/stdout, and write diagnostics only to stderr. They stop within a 30-second deadline; only the CLI's own worker can be terminated. With `bench --coordinate` the deadline grows by a fixed 20-second coordination budget plus the requested `--wait`.
- `gpu-axi` is an optional external executable, used only by `bench --coordinate`. The CLI resolves its path (`MLX_GRAPH_AXI_GPU_AXI`, then `PATH`) and passes it in the worker request. The worker, the process that submits the GPU work, runs `gpu-axi` as its own direct child with its own PID as the lease holder, captures that child's stdout and stderr, and never terminates it; `gpu-axi` bounds its own run. When the deadline ends the worker, `gpu-axi` ends the orphaned lease or waiting ticket as `holder-exited` at its next registry transaction. `mlx-graph-axi` never writes the `gpu-axi` registry or state directly.
- Resolve Python from `--python`, `MLX_GRAPH_AXI_PYTHON`, then the package or current project `.venv`. Explicit invalid selections fail without fallback. No programmatic dependency installation, PATH mutation, or device substitution.
- The committed skill is generated from CLI metadata plus routing guidance. The package ships the CLI, fixture, worker, and skill; it requires no sibling checkout.
- Development tooling under `scripts/` (skill generation and the [pilot corpus](corpus.md) build and gates) is not shipped in the package. Only that tooling downloads data, into the git-ignored `.corpus/` directory; the CLI never does.

## Principles

**Measure only the named workload.** A synchronized GCN forward pass is not a training benchmark, a memory-fit guarantee, or a speedup vs another framework.

**Preserve inputs over making them eligible.** Inspection describes the topology supplied; benchmarking rejects unsupported topology without rewriting it.

**Report the conditions of a measurement.** A coordinated result carries its contention label beside the timings; a `contended` or `unknown` label is reported, never hidden, relabelled, or turned into a pass/fail verdict.
