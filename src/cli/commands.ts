import type { CommandSpec, FlagSpec } from "./spec.js";

export const TOOL = "mlx-graph-axi";
export const DESCRIPTION = "Inspect local graph data and benchmark an MLX GCN forward pass";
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
export const commandSpecs = [doctorSpec, inspectSpec, benchSpec];
