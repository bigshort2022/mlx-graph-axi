# mlx-graph-axi

Discover local MLX workloads, inspect graph data, benchmark [mlx-graphs](https://github.com/mlx-graphs/mlx-graphs) GCN forwards, trace lazy computations and compare saved captures. A graph dataset is input to a GCN; a computation graph describes dependencies of an output.

Requires Node 20 or newer. Discovery and graph inspection are portable. Offline diff uses standard-library Python 3. Native benchmarks and captures require Apple Silicon, macOS and Python 3.12. The CLI does not download data, train models or execute arbitrary workload scripts.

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

## Trace and compare MLX computations

```sh
mlx-graph-axi workloads --json
mlx-graph-axi trace gcn --fixture --device cpu --out baseline
mlx-graph-axi trace gcn --fixture --device cpu --out candidate
mlx-graph-axi diff baseline candidate --json
mlx-graph-axi trace attention --fixture --device gpu --out attention-run
```

Use a fresh directory under an existing parent for each capture. `trace gcn` accepts your eligible graph path instead of `--fixture` and supports CPU or GPU. `trace attention` uses a fixed synthetic causal forward on Metal, not a model or throughput benchmark. It requires MLX 0.32.5 but not `mlx-graphs`. `doctor` checks the full GCN environment.

Each trace exports `graph.dot` before output evaluation and publishes `capture.json` last. No capture runs inside a benchmark. A partial directory is not a valid capture; choose a new destination after correcting a failure.

`diff` never runs the captured workload. Use `--python python3` to select a standard-library interpreter without a virtual environment. Compare [revision bundles](specs/workloads.md) with the same MLX version (0.32.4 or 0.32.5), workload, inputs, device, capture point, anchors and output metadata. `--limit 0` returns counts without details. Exit 0 includes both `changed` and `unchanged`; incompatible evidence exits 1. Only visible dependencies are compared, not numerical values, kernel execution or latency.

## Profile a forward

```sh
mlx-graph-axi profile gcn --fixture --device cpu
mlx-graph-axi profile attention --fixture --device gpu --json
```

Profiling uses a fresh worker, not a benchmark lease. Five warm-ups precede five samples. `buildNs` measures the host forward call; `evalWaitNs` includes evaluation, dispatch and synchronization. Neither measures individual kernels. GCN also accepts an eligible graph file and `--device gpu`. Attention uses the synthetic causal fixture on Metal only.

A separate pass resets the MLX allocator peak after input preparation and synchronization. Compare peak with baseline, output held, then active and cached bytes after output release. Missing counters give `memory: null`, not zero. These are worker allocator bytes, not process RSS, device capacity or host pressure.

For a new recording, run the two operations separately. Use a fresh directory name; `trace` creates it. This example saves a profile only on success and never overwrites an existing profile.

```sh
(
  set -eC
  umask 077
  mlx-graph-axi trace attention --fixture --device gpu --out observations
  mlx-graph-axi profile attention --fixture --device gpu --json > observations/.profile-pending
  ln observations/.profile-pending observations/profile.json
  unlink observations/.profile-pending
  mlx-graph-axi panel --session-dir observations --show-capture
)
```

For a profile alone, run `mlx-graph-axi panel --session-dir observations` and choose **Load saved profile**. To explore an existing `capture.json` and `graph.dot` in that directory, add `--show-capture` and choose **Inspect capture**. The panel reads the capture once at startup. Select a named output, follow dependency slots, and use **Back one node** to return. Shared dependencies keep the same number within that view. Node numbers do not indicate execution order, identity across runs or a link to the profile.

## Live session panel

```sh
mlx-graph-axi panel                        # open a read-only local browser view
mlx-graph-axi panel --no-open --json       # print its private URL instead
mlx-graph-axi panel --vm --session-dir .corpus/gate
```

The panel shows live CPU, non-free memory, GPU activity, sanitized process identities, and persisted repeatability-session results. Optional Colima observation reads an already-running guest; it never starts or changes services. No benchmark, process or container controls are available.

Keep the printed capability URL private. The server binds only to `127.0.0.1`; the browser holds the capability in memory and removes it from the address bar. Reopen the printed URL after a full reload. Ctrl-C stops the foreground panel. Closing the tab pauses sampling after ten seconds but does not stop the server.

Node CPU/memory data remains available without Python. Native process observation uses the existing Python selection. By default GPU observation uses a separate `gpu-axi` on PATH or `MLX_GRAPH_AXI_GPU_AXI`. Missing sensors, stale readings, incomplete sessions and observation gaps remain explicit. "Non-free memory" is not application memory or a pressure assessment. Monitoring and browser rendering may affect benchmark timings.

**Observer health** keeps reporting freshness, cost and missed ticks during display pause. In a selected gate session, filter by graph, device or status before pagination. Pin up to 20 runs in this tab. **Export pinned JSON** downloads only the latest received summaries for all pins, even the filtered-out ones. Reselecting a session or reloading clears pins; removed runs drop out on refresh. **Export JSON** still downloads the separate telemetry snapshot.

With a compatible `gpu-axi`, the panel reuses one read-only GPU reader across tabs. It still measures a fresh 300 ms window every two seconds, without checking listening ports. Older versions keep working one invocation at a time. The reader exits ten seconds after the last viewer disconnects and starts again on demand. Closing a tab does not stop the server.

To save the memory of a second Node process, use `mlx-graph-axi panel --shared-gpu` only with a trusted build of `gpu-axi` installed directly under the CLI's own `node_modules/gpu-axi/`, including `dist/status.js`, `data/` and the native helper. This runs the status module inside the server, with less process isolation. It does not use PATH, install packages, accept `MLX_GRAPH_AXI_GPU_AXI` or `GPU_AXI_HELPER` overrides, or fall back to another reader if the module is missing. Omit the flag for the isolated reader.

Shared mode requires a matching `openPanelReader` build. One native reader serves all tabs while viewed and exits after the last viewer’s ten-second grace period. A detected sleep or clock jump invalidates the old subscription; a reading interrupted by it is unavailable, not zero. The next scheduled observation uses fresh counters.

The panel retains ten minutes of aggregate history in memory and exports sanitized JSON on request. See the [panel contract](specs/session-panel.md) for sampling, access controls and limits.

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
.venv/bin/python -I -B test/profile_window_test.py -v   # ordering, release and missing counters
npm run test:mlx                 # real CPU + Metal; requires the locked environment
npm run skill:check              # fails if the checked-in skill is stale
npm run test:package             # packs, installs offline in a temporary directory, tests outside the checkout
npm run test:panel:browser       # browser flows; requires Playwright Chromium
npx -y axi-axi@0.1.0 validate "node bin/mlx-graph-axi.js" --dir .
```

CI checks the portable CLI on Node 20 and 26, verifies the generated skill, and smoke-tests the installed tarball. It does not stand in for the release hardware gate: run `test:mlx` on an Apple Silicon Mac with working Metal before shipping. The hardware tests use a four-node fixture and synthetic attention, not the full pilot corpus.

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
