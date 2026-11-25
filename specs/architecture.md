# Architecture

`mlx-graph-axi` is an independently installable CLI and agent skill for local graph data and Graph Neural Networks (GNNs). It does not inspect MLX computation graphs, train models, compare frameworks, fetch datasets, or modify user data.

- Node ≥20 / TypeScript owns the command surface, validation, input provenance, and structured output. Help and inspect do not need Python; inspect works on any supported Node platform.
- Python 3.12 on macOS arm64 owns MLX operations. The reference versions are locked in `uv.lock`. Workers run as direct subprocesses, exchange versioned JSON on stdin/stdout, and write diagnostics only to stderr. They stop within a 30-second deadline; only the CLI's own worker can be terminated.
- Resolve Python from `--python`, `MLX_GRAPH_AXI_PYTHON`, then the package or current project `.venv`. Explicit invalid selections fail without fallback. No programmatic dependency installation, PATH mutation, or device substitution.
- The committed skill is generated from CLI metadata plus routing guidance. The package ships the CLI, fixture, worker, and skill; it requires no sibling checkout.

## Principles

**Measure only the named workload.** A synchronized GCN forward pass is not a training benchmark, a memory-fit guarantee, or a speedup vs another framework.

**Preserve inputs over making them eligible.** Inspection describes the topology supplied; benchmarking rejects unsupported topology without rewriting it.
