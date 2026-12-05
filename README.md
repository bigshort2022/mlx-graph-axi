# mlx-graph-axi

Inspect local graph data and measure a warm, full-batch GCN forward pass with [mlx-graphs](https://github.com/mlx-graphs/mlx-graphs). This is not MLX computation-graph tracing, a training benchmark, or a PyG comparison.

Requires Node 20 or newer. Graph inspection is portable; native benchmarks require Apple Silicon, a compatible macOS version, `uv`, and Python 3.12.

## Install locally

From this repository, with Node 20 or newer:

```sh
npm ci
npm run build
npm run skill:check
npm pack
npm install --prefix "$PWD/.local-cli" ./mlx-graph-axi-0.1.0.tgz
export PATH="$PWD/.local-cli/node_modules/.bin:$PATH"
mlx-graph-axi inspect --fixture
```

`npm pack` rebuilds the CLI and rejects a stale generated skill automatically. After changing CLI metadata or skill routing, run `npm run build && npm run skill:gen` before packing.

Inspection and help work without Python. To enable native execution on macOS arm64, run `uv sync --locked --python 3.12` in this checkout (or in the unpacked npm package). This creates a project-local `.venv`. Select that interpreter if the CLI is launched elsewhere:

```sh
export MLX_GRAPH_AXI_PYTHON="$PWD/.venv/bin/python"
mlx-graph-axi doctor --json
mlx-graph-axi bench --fixture --device gpu --steps 5 --json
mlx-graph-axi bench --fixture --device cpu --steps 5 --json
```

To label a GPU timing with the contention of the run on a shared Mac, put `gpu-axi` on `PATH` (it needs Node 22.13 or newer and `ram-axi`), or set `MLX_GRAPH_AXI_GPU_AXI` to its executable, and add `--coordinate` (contract: [GPU coordination](specs/commands.md#gpu-coordination-bench---coordinate)):

```sh
mlx-graph-axi bench --fixture --device gpu --steps 5 --coordinate --wait 60 --json
```

The result gains `gpuLease` (`label`: `clean`, `contended`, or `unknown`, plus the lease summary). A declined lease exits 1 with gpu-axi's `code`; the benchmark never runs uncoordinated.

Use `inspect graph.json --json` before benchmarking your own file. See [Graph input v1](specs/graph-input.md) for the input format and [command contract](specs/commands.md) for the timing boundaries and provenance. `--json` emits a single object in place of TOON. CPU uses gather/scatter; GPU uses the upstream fused auto configuration. Treat these as distinct workload configurations.

## Install the skill

Expose the installed CLI on `PATH`. In a Claude Code project, copy the generated skill into the project-local skills directory:

```sh
mkdir -p .claude/skills/mlx-graph-axi
cp skills/mlx-graph-axi/SKILL.md .claude/skills/mlx-graph-axi/SKILL.md
```

Use `/mlx-graph-axi` or ask about a local GNN graph. Other Agent Skills hosts can use the same `SKILL.md` in their project skill directory. This setup does not install a SessionStart hook.

## Verify changes

```sh
npm test
npm run test:mlx                 # real CPU + Metal; requires the locked environment
npm run skill:check              # fails if the checked-in skill is stale
npm run test:package             # packs, installs offline in a temporary directory, tests outside the checkout
npx -y axi-axi@0.1.0 validate "node bin/mlx-graph-axi.js" --dir .
```

CI checks the portable CLI on Node 20 and 26, verifies the generated skill, and smoke-tests the installed tarball. It does not stand in for the release hardware gate: run `test:mlx` on an Apple Silicon Mac with working Metal before shipping. The hardware test uses a four-node fixture, not the full pilot corpus.

CLI metadata lives in `src/cli/commands.ts`; skill routing in `src/skill/content.ts`. After editing either, build and run `npm run skill:gen`. The benchmark uses upstream `GCNConv` with normalization and self-loops; no cross-framework speedup is implied.

## Pilot corpus

`corpus/manifest.json` pins 100 real graphs (MUTAG, 128 PROTEINS graphs, and the Elliptic Bitcoin time steps) by source and output hash ([spec](specs/corpus.md)). These development commands download into the git-ignored `.corpus/` directory and are not shipped:

```sh
npm run corpus:build                # ~153 MB of downloads; exits 1 on any hash or inspect mismatch
npm run corpus:gate:correctness     # worker GCN vs a float64 reference, CPU and GPU, every eligible graph
npm run corpus:gate:repeatability   # 5 coordinated bench runs per graph and device; needs a quiet GPU
npm run corpus:gate:repeatability -- --vm  # also capture guest processes/container counters in running Colima
```

The repeatability gate needs `gpu-axi` and starts only when `gpu-axi admit` reports `clean`. On a Mac with an active display, WindowServer alone can exceed that limit.

Each repeatability report includes [per-process CPU/I/O activity](specs/process-activity.md) bracketing the timed passes, a pre-timing baseline, pass timestamps, GPU attribution, and observation gaps. A process inventory retains executable/script/module identities and option names, with argument values and inline code redacted; initially captured identities survive process exit. Capture runs outside individual timers but can still perturb execution; reports include counter-scan and command-collection costs. Protected processes and processes that exit before metadata collection remain unknown. The [forecasting plan](plans/slowdown-forecasting.md) defines pre-run-only predictors and chronological evaluation; no predictive scheduler is deployed.

`--vm` uses one persistent guest observer per benchmark, outside pass timers, and records guest processes, Docker cgroup CPU/I/O, system CPU, observer overhead and transport bounds. It requires an already-running Colima guest with Python 3 and cgroup v2; it does not install software or alter services. Linux CPU ticks may be coarser than the timed loop, and host virtualization/file-sharing overhead can remain unexplained by guest activity.

## License

[MIT](LICENSE). Downloaded pilot datasets retain their upstream terms; they are not included in this repository or the npm package.
