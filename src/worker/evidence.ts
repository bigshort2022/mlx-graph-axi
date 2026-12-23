import type { Graph } from "../graph/input.js";

export type TraceRequest = { action: "trace"; out: string } & (
  | { workload: "attention"; device: "gpu" }
  | { workload: "gcn"; device: "cpu" | "gpu"; graph: Graph; sha256: string }
);
export type TraceResult = {
  capture: {
    schema_version: 1; revision: string; workload: string; device: string; mlx_version: string;
    capture_point: string; anchors: string[]; inputs_sha256: string; dot_sha256: string;
    selected_outputs: Record<string, { shape: number[]; dtype: string }>;
  };
  runtime: { pythonVersion: string; mlxVersion: string; graphVersion?: string; clusterVersion?: string };
  sha256?: string; weightSha256?: string; seed?: number; aggregation?: string;
};

export type DiffRequest = { action: "diff"; before: string; after: string; limit: number };
export const changeFields = {
  nodes_added: ["path", "node"], nodes_removed: ["path", "node"], nodes_changed: ["path", "before", "after"],
  edges_added: ["consumer", "slot", "target"], edges_removed: ["consumer", "slot", "target"],
  edges_rewired: ["consumer", "slot", "before", "after"],
};
type Category = keyof typeof changeFields;
export const categories = Object.keys(changeFields) as Category[];
export type DiffResult = {
  status: "changed" | "unchanged"; before: string; after: string; matching: string;
  selected_outputs: string[]; dot_sha256: { before: string; after: string };
  anonymous_leaf_counts: { before: number; after: number };
  counts: Record<Category, number>; changes: Record<Category, Record<string, string>[]>; truncated: boolean;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function digest(value: unknown): boolean {
  return text(value) && /^[a-f0-9]{64}$/.test(value);
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isTrace(value: unknown, request: TraceRequest): value is TraceResult {
  if (!object(value) || !object(value.capture) || !object(value.runtime)) return false;
  const { capture: meta, runtime } = value;
  if (Object.keys(meta).length !== 10 || meta.schema_version !== 1 || meta.workload !== `${request.workload}-v1` ||
    meta.device !== request.device || meta.mlx_version !== "0.32.5" || runtime.mlxVersion !== meta.mlx_version ||
    !text(runtime.pythonVersion) || !runtime.pythonVersion.startsWith("3.12.") || meta.capture_point !== "post-forward-pre-eval" ||
    ![meta.revision, meta.inputs_sha256, meta.dot_sha256].every(digest) ||
    !object(meta.selected_outputs) || Object.keys(meta.selected_outputs).length !== 1) return false;

  const gcn = request.workload === "gcn";
  const anchors = gcn ? ["output", "features", "edges", "weight"] : ["attention", "query", "key", "value", "causal_mask"];
  const expectedShape = gcn ? [request.graph.num_nodes, 16] : [1, 1, 32, 64];
  const output = meta.selected_outputs[gcn ? "output" : "attention"];
  if (!object(output) || Object.keys(output).length !== 2 || output.dtype !== "float32" ||
    !Array.isArray(output.shape) || output.shape.length !== expectedShape.length ||
    !output.shape.every((dimension, i) => dimension === expectedShape[i])) return false;
  const names = meta.anchors;
  if (!Array.isArray(names) || names.length !== anchors.length || !anchors.every(name => names.includes(name))) return false;
  if (!gcn) return Object.keys(value).length === 2 && Object.keys(runtime).length === 2;
  return Object.keys(value).length === 6 && Object.keys(runtime).length === 4 &&
    text(runtime.graphVersion) && text(runtime.clusterVersion) && value.sha256 === request.sha256 &&
    digest(value.weightSha256) && value.seed === 7 && value.aggregation === (request.device === "cpu" ? "gather-scatter" : "fused-auto");
}

export function isDiff(value: unknown, limit: number): value is DiffResult {
  if (!object(value) || !text(value.before) || !text(value.after) || !text(value.matching) ||
    !object(value.dot_sha256) || !digest(value.dot_sha256.before) || !digest(value.dot_sha256.after) ||
    !object(value.anonymous_leaf_counts) || !count(value.anonymous_leaf_counts.before) || !count(value.anonymous_leaf_counts.after) ||
    !Array.isArray(value.selected_outputs) || !value.selected_outputs.length || !value.selected_outputs.every(text) ||
    !object(value.counts) || !object(value.changes)) return false;
  let changed = false, truncated = false;
  for (const key of categories) {
    const n = value.counts[key], rows = value.changes[key];
    if (!count(n) || !Array.isArray(rows) || rows.length !== Math.min(n, limit) ||
      !rows.every(row => object(row) && changeFields[key].every(field => text(row[field])))) return false;
    changed ||= n > 0;
    truncated ||= n > limit;
  }
  return value.status === (changed ? "changed" : "unchanged") && value.truncated === truncated;
}
