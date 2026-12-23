---
status: done
depends: [local-graph-workflow]
specs:
  - specs/architecture.md
  - specs/commands.md
  - specs/workloads.md
  - specs/graph-input.md
upstream-specs:
  - axi-toolkit:docs/specifications/mlx-graph-tracing-axi.md
---

# Plan: One CLI for local MLX workloads

## Scope

Extend the standalone `mlx-graph-axi` package with workload discovery, untimed GCN and synthetic attention captures, and read-only revision comparison. Ship a single command surface, not a second executable or a plugin runner. Retain existing graph, benchmark, coordination, gate and panel behavior. The owner approved implementation and local CPU/Metal fixture tests. No dependency installation, global skill change, publication or push is authorized.

No arbitrary Python entrypoints, model downloads, production transformer benchmarks, profiling commands, combined performance verdicts or panel changes. Each additional operation or workload requires its own acceptance evidence. Do not change frozen plans or the toolkit's version checks.

## Implements

- [Architecture](../specs/architecture.md): one independently packaged CLI, distinct data and computation graphs, capture outside measurements.
- [Commands](../specs/commands.md): additive `workloads`, `trace` and `diff` commands with existing AXI help, error and output conventions.
- [Workloads](../specs/workloads.md): two built-in workload types, native capture, v1 provenance and bounded topology comparison.
- [Graph input](../specs/graph-input.md): reuse GCN eligibility and raw graph identity without applying those rules to attention.
- Upstream: the toolkit revision bundle contract and independent expected outcomes, not a runtime dependency on its checkout.

## Approach

1. **Prove the exporter before exposing commands.** In `test/trace-real.test.ts` and a native test helper `test/trace_oracle.py`, use the existing Python 3.12 environment with MLX 0.32.5. Capture the four-node GCN on CPU and Metal and the fixed attention forward on Metal. Check actual declarations, named arrays, ordered edges, materialized boundaries and size against the v1 reader contract. Evaluate only after export for the numerical checks. Use the dense reference in `test/gcn_oracle.py` and a separate scalar prefix-softmax reference for attention. Stop on unsupported export semantics; do not relabel captures or change pins to get a pass.
2. **Establish the offline comparison seam.** In `test/diff.test.ts` specify known v1 pairs and hand-expected changes before implementing the packaged reader in `src/worker/graph_diff.py`. Confirm permission and licensing before transferring any toolkit source or fixtures; otherwise implement against the public behavior with locally authored fixtures. Cover both versions independently. Use a bounded standard-library subprocess without native runtime probes or imports. Keep the 2 MiB DOT off the worker protocol. Bound the result channel for six categories of 100 long paths; the existing 64 KiB benchmark pipe is not a valid worst-case diff limit. Preserve existing benchmark limits.
3. **Share the GCN computation, not its measurement loop.** Write `test/trace.test.ts` and extend `test/worker.test.ts` for success and refusal paths. Add a distinct typed trace action in `src/worker/run.ts` and a packaged capture worker in `src/worker/trace.py`. Reuse `gcn_device`, `prepare_gcn` and `forward_gcn` in `src/worker/graph.py` without calling `measure`. Keep graph imports and graph-specific probes out of attention and diff. Validate worker responses against the requested workload, runtime, device and artifact identity. Write only to a fresh private destination with a completed sidecar as the final step. Exercise interrupted writes and occupied destinations.
4. **Expose only verified operations.** Test `test/cli.test.ts`, `test/trace.test.ts` and `test/diff.test.ts` through the bin. Add workload metadata in `src/cli/workloads.ts`, command specs in `src/cli/commands.ts`, handlers in `src/commands/workloads.ts`, `src/commands/trace.ts` and `src/commands/diff.ts`, and register them in `src/index.ts`. Use existing parser, graph loader, interpreter selection, TOON/JSON helpers and structured failures. Validate syntax and capability before I/O. Do not reinterpret existing graph path arguments.
5. **Verify independent installation.** Update `scripts/copy-assets.mjs`, `scripts/test-package.mjs`, `src/skill/content.ts`, package description and `README.md`. Generate the repository skill with `npm run skill:gen`; never edit an installed skill. Distinguish graph data, computation traces and performance questions in routing. Verify clean-prefix help, discovery and a known offline diff from outside the checkout, with no sibling imports. Keep the existing packaged panel smoke check.

## Validation

Verified in the CLI checkout with the locked local environments. Skips do not count as native evidence.

- [x] `npm test -- test/cli.test.ts test/input.test.ts test/worker.test.ts test/trace.test.ts test/diff.test.ts test/coordination.test.ts test/skill.test.ts test/panel-cli.test.ts` verifies discovery without Python; existing command syntax including a graph file named `attention`; TOON/JSON and exits 0/1/2; no I/O for invalid combinations; CPU-only, missing interpreter and unavailable Metal handling; no graph dependencies for attention; no overwrite, symlink traversal, stale success or leaked tensor values on failure.
- [x] The diff tests cover 0.32.4 and 0.32.5 same-version pairs, mixed and unknown versions, tampering, mismatched inputs, outputs, anchors, device and capture point, generated-ID changes, excluded roots, sharing, repeated operands, rewiring, disconnected cycles, all six change categories and limits 0/20/100. No workload, network or write occurs on comparison.
- [x] `npm run test:mlx -- --reporter=verbose` builds the package and runs `MLX_GRAPH_AXI_REAL=1 vitest run test/trace-real.test.ts test/bench-real.test.ts --reporter=verbose`. This proves native captures and unchanged benchmark order on Apple Silicon. GCN `[4,16]` float32 matches the dense oracle at relative `1e-5`, absolute `1e-6` on both devices; attention `[1,1,32,64]` float32 matches the scalar reference within `1e-6` absolute. Two independent captures per configuration compare unchanged. A controlled rewiring changes the expected slot. Capture produces no benchmark samples; bench produces no trace files. Verify five warm-ups before GPU claim and release after timed calls.
- [x] `npm run skill:check` and `npm run test:package` pass with the new packaged workers and generated help. Installed discovery works with an invalid interpreter; installed diff works with standard-library Python alone. No toolkit checkout or global install required.

## Risks / unknowns

- The upstream reader explicitly rejects 0.32.5. Compatibility requires actual native exports, not a broader version predicate. If semantics differ, stop for a version-specific contract review.
- `runtime_info` currently requires graph package metadata. Reusing it unconditionally would make unrelated operations depend on GCN packages. Keep existing doctor output intact and scope probes to the operation.
- Some native operations may materialize intermediates. Test only observable dependencies; never invent missing edges or treat an exported keyword root as proof of reachability.
- Toolkit redistribution rights are not established by the CLI's MIT license. No vendoring by default. Keep any approved reuse self-contained and attributable.

## Notes

- Local verification on Apple M4 Pro, macOS arm64, Node 24.22.2, npm 11.19.1, Python 3.12.13, MLX 0.32.5 and mlx-graphs 0.6.1. Build, generated skill check and offline clean-prefix package check passed. Focused suite: 168 passed, one unsupported-architecture test skipped on this supported host. Native suite: 8 passed, zero skips. The coordination tests used a local test executable, not a real contention measurement.
- Native export preflight maximum absolute errors against independent references: GCN CPU `6.858331969006315e-8`, GCN Metal `5.960464477539063e-8`, attention Metal `1.3236340024036508e-7`. The integrated native suite separately checked the tolerances above, repeated captures and changed attention wiring. These are correctness checks, not latency or throughput claims.
- The reader is implemented independently. The verified 0.32.5 GCN export needs the additional `Scatter Sum` operation label. The 0.32.4 comparison tests use authored bundles, not a second installed runtime. The original toolkit reader and runtime pins were not changed.
- Local implementation only. No global skill change, release or push.

## Panel acceptance — 2026-12-19

Local implementation and checks used a private build of the working sources to preserve the serving panel. No global install, service restart, commit or publication. The three plans below describe the intended steps; verification was consolidated after integration, not run as individual red/green cycles.

- [x] [Runtime and peak memory](../docs/superpowers/plans/2026-12-19-runtime-and-peak-memory.md): `profile` for GCN CPU/Metal and synthetic attention Metal, saved profile view, exact fixture and source checks. `.venv/bin/python -I -B test/profile_window_test.py -v`: 6 passed. A real saved attention profile rendered all five samples, source and input identities, and allocator counters in Chromium through the authenticated panel.
- [x] [Computation graph](../docs/superpowers/plans/2026-12-19-panel-computation-graph.md): fixed startup capture with pinned directory identity, authenticated projection and keyboard navigation. Native tests checked roots and producers for all three configurations. Packaged panel retained the original projection after the bundle was changed.
- [x] [Read-only administration](../docs/superpowers/plans/2026-12-19-read-only-panel-admin.md): observer health, filters, pins, export, stale response rejection, reconnect, disappearance, pause and focus. `npm run test:panel:browser`: 22 passed after correcting a whitespace-normalized test that matched round 102 as round 1. Inspected profile, dependency and admin views at 390 and 1280 px.
- [x] `npm run build`, `npm run skill:gen`, `npm run skill:check` and offline `npm run test:package` passed. `npm test -- test/{profile,cli,input,worker,trace,diff,coordination,skill}.test.ts test/panel-{admin,server,sessions,requests,lifecycle,cli,ui,telemetry,open-browser,monitor}.test.ts`: 18 files, 266 passed, 1 unsupported-architecture case skipped on macOS arm64.
- [x] `npm run test:mlx -- --reporter=verbose -t cpu`: 4 passed. `MLX_GRAPH_AXI_REAL=1 ./node_modules/.bin/vitest run --no-file-parallelism test/trace-real.test.ts test/bench-real.test.ts test/profile-real.test.ts --reporter=verbose -t 'gpu|GPU'`: 8 passed. Both filters include CPU coordination, so all 11 distinct native tests ran. MLX 0.32.5, mlx-graphs 0.6.1, Python 3.12.13. Initial read-only GPU admission was contended, then clean before Metal tests and the saved profile. No live lease: correctness only, not comparative timing evidence.
- [x] Recorded MLX allocator baseline / peak / additional bytes: GCN CPU 304 / 1112 / 808; GCN Metal 632 / 1176 / 544; attention Metal 25600 / 33792 / 8192. These are warmed fixture observations, not system memory demand.

## Follow-ups

Additional workload operations and matched performance comparisons require separate scope decisions.
