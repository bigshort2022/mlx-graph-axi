import { BENCH_WORKLOAD, commandSpecs, TOOL } from "../cli/commands.js";
import { emitList } from "../output/toon.js";

const trigger = "Use when setting up mlx-graphs, preflighting local graph data for a GNN, or measuring a GCN workload on Apple Silicon (Metal or CPU).";

export function renderSkill(): string {
  const commands = emitList("commands", commandSpecs.map(spec => ({
    command: spec.name, summary: spec.summary,
  })), ["command", "summary"]);
  return `---
name: ${TOOL}
description: ${trigger}
---

# ${TOOL}

Use the installed CLI. If it is missing, follow the repository's install instructions in an authorized environment; do not install or modify a shared environment merely to answer a question.

\`\`\`
${commands}
\`\`\`

For an offline smoke check with no Python, run \`${TOOL} inspect --fixture\`.

1. Run \`${TOOL} doctor --json\` to establish the actual interpreter and CPU/Metal availability. Use an existing explicit \`--python /path/to/python\` when appropriate. If Metal or the runtime is missing, explain the diagnostic; a CPU run cannot answer a GPU request.
2. Run \`${TOOL} inspect graph.json --json\` before timing the target. Validate zero-based \`edge_index: [sources, destinations]\` and keep one feature row per node, including isolates. The benchmark accepts reciprocal, unweighted edges without duplicates or input self-loops, and requires at least one edge. Isolates are allowed; the layer adds self-loops. Do not silently rewrite a graph to make it eligible.
3. Run \`${TOOL} bench graph.json --device gpu --json\` only after inspection and device checks pass. Reuse the same \`--python\` as doctor, or configure \`MLX_GRAPH_AXI_PYTHON\` for both. Use \`--fixture --steps 5\` instead of a path for a four-node smoke test; it does not measure the user's graph. Run \`bench --help\` for controls.
4. When other processes may use the GPU (an inference server, another benchmark), add \`--coordinate\`; it needs \`gpu-axi\` on PATH (or \`MLX_GRAPH_AXI_GPU_AXI\`). Report \`gpuLease.label\` (CPU: \`gpuAdmission.label\`) with the timings and compare only \`clean\` results; \`contended\` or \`unknown\` timings are valid only under those conditions. A declined lease exits 1 with gpu-axi's \`code\`: retry with \`--wait 60\` or check \`gpu-axi status\`; do not drop \`--coordinate\` to get a number.
5. Report the graph SHA-256, actual device and aggregation mode, workload, samples, median/p95, \`hostCpu\` (effective clock \`ghz\` and \`ipc\` over the timed passes), and runtime provenance from the result. A lower \`ghz\` or \`ipc\` than other runs of the same graph and device on the same Mac means other processes were competing for the CPU; \`gpu-axi\` labels do not show that. CPU uses gather/scatter; GPU uses upstream fused auto mode. The result is **${BENCH_WORKLOAD}** latency, not training time, a memory-fit check, or a speedup over PyG. Comparative claims require a matched separately measured baseline.

This skill is not for MLX tensor computation graphs: for DOT export, use \`mlx.core.export_to_dot\` on the unevaluated output. Use \`mlx-lm-axi\` for LLM quantization and capacity questions.
`;
}
