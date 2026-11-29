# mlx-graph-axi

Inspect local graph data and measure a warm, full-batch GCN forward pass with [mlx-graphs](https://github.com/mlx-graphs/mlx-graphs). This is not MLX computation-graph tracing, a training benchmark, or a PyG comparison.

## Install locally

From this repository, with Node 20 or newer:

```sh
npm ci
npm run build
npm run skill:gen
npm pack
npm install --prefix "$PWD/.local-cli" ./mlx-graph-axi-0.1.0.tgz
export PATH="$PWD/.local-cli/node_modules/.bin:$PATH"
mlx-graph-axi inspect --fixture
```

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
npx -y axi-axi validate "node bin/mlx-graph-axi.js" --dir .
```

The portable CI job does not stand in for the release hardware gate: run `test:mlx` on a Mac with working Metal before shipping.

CLI metadata lives in `src/cli/commands.ts`; skill routing in `src/skill/content.ts`. After editing either, build and run `npm run skill:gen`. The benchmark uses upstream `GCNConv` with normalization and self-loops; no cross-framework speedup is implied.
