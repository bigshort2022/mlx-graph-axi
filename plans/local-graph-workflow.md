---
status: done
depends: []
specs:
  - specs/architecture.md
  - specs/graph-input.md
  - specs/commands.md
---

# Plan: Local graph workflow

## Scope

Standalone AXI CLI and installable skill for offline graph preflight and bounded Apple Silicon GCN timing. No training, dataset downloads, rendering, tracing, PyG comparison, or external integrations.

## Implements

- `specs/architecture.md`: Node plus isolated native worker, generated skill and file packaging.
- `specs/graph-input.md`: validate the local unweighted graph contract and explain benchmark eligibility.
- `specs/commands.md`: live diagnostics, offline inspection, and device-specific timing.

## Approach

1. Prove the exact Python package pair against an independent dense oracle, then lock dependencies.
2. Replace the AXI examples with meaningful CLI contract tests and offline graph ingestion.
3. Run the fixed upstream GCN in a bounded worker; test real Metal and CPU and exercise process failures.
4. Generate the skill from the command registry, evaluate its workflow, and smoke-test the packed install.

## Validation

- [x] Portable CLI contract tests pass without MLX.
- [x] Real CPU and Metal pass the dense fixture oracle and the synchronized timing scenario.
- [x] Generated skill is current and the install artifact works from a clean prefix.
- [x] Skill eval covers isolates, missing runtime, unsupported speedup, and out-of-scope DOT tracing.
- [x] AXI validator reports no applicable failures.

## Risks / unknowns

- MLX laziness can invalidate asynchronous timing; evaluate each output before reading the end timestamp.
- A reported local timing can be mistaken for general speedup; name the exact workload and report provenance.
- New upstream releases can change GCN behavior; lock a verified pair and gate hardware changes with the dense oracle.

## Notes

- Locked `mlx==0.32.5`, `mlx-graphs==0.6.1`, and `mlx-cluster==0.1.4`. Repeated CPU fused SpMM failed on reused topology in COO, CSR, and auto modes; explicit upstream gather/scatter completed 100 synchronized forwards. GPU uses fused auto mode. The CLI reports the selected mode on every result.
- `npm test`: 48 passed, 3 platform/native-gate skips. `npm run test:mlx`: real CPU and Metal passed the dense oracle; both fixture commands reported five timed samples.
- Clean-prefix npm install inspected the fixture with a deliberately invalid Python path. An offline locked runtime installed inside the packed package and ran a Metal benchmark from a separate working directory.
- `npm run skill:check` passed. A baseline response used PyTorch MPS for the isolates question; the skill response recommended checking the MLX runtime and target graph. The final responses preserved the interpreter choice, rejected the unmeasured speedup, and handled DOT export without the graph CLI. OMP discovered the installed skill in a clean project; Claude Code itself was not authenticated.
- AXI validator: 12 passed, 0 failed. Strict TOON decoder accepted inspection and root help. Truncation and `--full` expansion were checked; mutation, search, and selectable list-column advisories do not apply to these single-graph read-only commands.

Local repository; no remote or PR.

## Follow-ups

None.
