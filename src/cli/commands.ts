import type { CommandSpec, FlagSpec } from "./spec.js";

export const TOOL = "mlx-graph-axi";
export const DESCRIPTION = "Inspect graph data, benchmark GCN, profile MLX workloads and explore recorded computations";
export const BENCH_WORKLOAD = "warm full-batch GCN forward";
export const DEFAULT_STEPS = 30;
export const MAX_STEPS = 100;
export const MAX_WAIT_SECONDS = 600;

const outputFlags: FlagSpec[] = [
  { name: "json", type: "boolean", description: "emit JSON instead of TOON" },
  { name: "full", type: "boolean", description: "show complete diagnostics" },
];
const python: FlagSpec = { name: "python", type: "string", description: "Python interpreter path (overrides MLX_GRAPH_AXI_PYTHON)" };
const fixture: FlagSpec = { name: "fixture", type: "boolean", description: "use the bundled four-node graph instead of a path" };
const graphArg = [{ name: "graph.json", required: false, description: "local graph file; choose this or --fixture" }];

export const homeSpec: CommandSpec = {
  name: "", summary: DESCRIPTION,
  flags: [...outputFlags, python, { name: "version", type: "boolean", description: "print the tool version" }],
  examples: [TOOL, `${TOOL} inspect --fixture`, `${TOOL} doctor --help`],
};
export const doctorSpec: CommandSpec = {
  name: "doctor", summary: "Check interpreter, package versions, CPU and Metal availability",
  flags: [...outputFlags, python],
  examples: [`${TOOL} doctor`, `${TOOL} doctor --python .venv/bin/python --json`],
};
export const inspectSpec: CommandSpec = {
  name: "inspect", summary: "Validate a graph offline and explain benchmark eligibility",
  args: graphArg, flags: [...outputFlags, fixture],
  examples: [`${TOOL} inspect --fixture`, `${TOOL} inspect graph.json --json`],
};
export const benchSpec: CommandSpec = {
  name: "bench", summary: "Time synchronized float32 GCN forward passes on one device",
  args: graphArg,
  flags: [...outputFlags, python, fixture,
    { name: "device", type: "string", default: "gpu", values: ["cpu", "gpu"], description: "do not substitute another device" },
    { name: "steps", type: "string", default: String(DEFAULT_STEPS), description: `timed passes (1–${MAX_STEPS}), after five warm-ups` },
    { name: "coordinate", type: "boolean", description: "bracket the run with a gpu-axi lease (gpu) or admission check (cpu) and report its contention label; needs gpu-axi" },
    { name: "wait", type: "string", description: `seconds to wait for the gpu-axi lease (0–${MAX_WAIT_SECONDS}, default 0); needs --coordinate --device gpu` },
  ],
  examples: [
    `${TOOL} bench --fixture --device gpu --steps 5`,
    `${TOOL} bench graph.json --device cpu --json`,
    `${TOOL} bench graph.json --device gpu --coordinate --wait 60 --json`,
  ],
};
export const panelSpec: CommandSpec = {
  name: "panel", summary: "Open a read-only local browser panel with live system telemetry and gate sessions",
  flags: [...outputFlags, python,
    { name: "no-open", type: "boolean", description: "print the local capability URL without opening a browser" },
    { name: "port", type: "string", default: "0", description: "loopback port: 0 for automatic, or 1024–65535" },
    { name: "session-dir", type: "string", description: "evidence directory (default .corpus/gate under the current directory)" },
    { name: "show-capture", type: "boolean", description: "read one v1 capture from explicit --session-dir at startup without MLX" },
    { name: "shared-gpu", type: "boolean", description: "use trusted package-local gpu-axi status in the panel runtime instead of a separate Node process" },
    { name: "vm", type: "boolean", description: "observe an already-running Colima guest without modifying it" },
  ],
  examples: [`${TOOL} panel`, `${TOOL} panel --no-open --json`, `${TOOL} panel --vm --session-dir .corpus/gate`],
};
export const workloadsSpec: CommandSpec = {
  name: "workloads", summary: "List built-in workloads and supported operations without probing hardware",
  flags: outputFlags,
  examples: [`${TOOL} workloads`, `${TOOL} workloads --json`],
};
export const traceSpec: CommandSpec = {
  name: "trace", summary: "Capture one untimed MLX forward before evaluation",
  args: [
    { name: "workload", required: true, description: "gcn or attention" },
    { name: "graph.json", required: false, description: "GCN only; supply a graph or use --fixture" },
  ],
  flags: [...outputFlags, python,
    { name: "fixture", type: "boolean", description: "bundled GCN graph or fixed causal attention inputs" },
    { name: "device", type: "string", values: ["cpu", "gpu"], description: "required device; attention needs gpu" },
    { name: "out", type: "string", description: "required new directory under an existing parent; never overwritten" },
  ],
  examples: [
    `${TOOL} trace gcn --fixture --device cpu --out baseline`,
    `${TOOL} trace gcn graph.json --device gpu --out candidate --json`,
    `${TOOL} trace attention --fixture --device gpu --out attention-run`,
  ],
};
export const profileSpec: CommandSpec = {
  name: "profile", summary: "Measure warmed forward phases and a separate MLX allocator peak",
  args: traceSpec.args,
  flags: [...outputFlags, python,
    { name: "fixture", type: "boolean", description: "bundled GCN graph or fixed causal attention inputs" },
    { name: "device", type: "string", values: ["cpu", "gpu"], description: "required device; attention needs gpu" },
  ],
  examples: [
    `${TOOL} profile gcn --fixture --device cpu --json`,
    `${TOOL} profile gcn graph.json --device gpu`,
    `${TOOL} profile attention --fixture --device gpu`,
  ],
};
export const diffSpec: CommandSpec = {
  name: "diff", summary: "Compare visible topology of two local v1 captures without running MLX",
  args: [
    { name: "before", required: true, description: "baseline directory containing graph.dot and capture.json" },
    { name: "after", required: true, description: "candidate directory with matching capture scope" },
  ],
  flags: [...outputFlags, python,
    { name: "limit", type: "string", default: "20", description: "detail rows per category (0–100); counts are complete" },
  ],
  examples: [`${TOOL} diff baseline candidate`, `${TOOL} diff baseline candidate --limit 0 --json`],
};
export const commandSpecs = [doctorSpec, inspectSpec, benchSpec, panelSpec, workloadsSpec, traceSpec, diffSpec, profileSpec];
