import { createHash } from "node:crypto";
import type { Graph } from "../graph/input.js";

const attentionInput = createHash("sha256").update('{"fixture":"causal-32x64-v1"}').digest("hex");

export type ProfileRequest = { action: "profile" } & (
  | { workload: "attention"; device: "gpu" }
  | { workload: "gcn"; device: "cpu" | "gpu"; graph: Graph; sha256: string }
);

const memoryFields = [
  "baselineBytes", "peakBytes", "aboveBaselineBytes", "heldBytes", "releasedActiveBytes", "releasedCacheBytes",
] as const;

export type Profile = {
  version: 1;
  workload: "gcn" | "attention";
  device: "cpu" | "gpu";
  mlx: "0.32.5";
  revision: string;
  input: string;
  recordedAt: string;
  samples: { buildNs: number; evalWaitNs: number }[];
  memory: Record<typeof memoryFields[number], number> | null;
};

const profileFields = ["version", "workload", "device", "mlx", "revision", "input", "recordedAt", "samples", "memory"];
const sampleFields = ["buildNs", "evalWaitNs"];

function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function digest(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function timestamp(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return false;
  const date = new Date(value);
  // Date normalizes some nonexistent days into the following month.
  return Number.isFinite(date.getTime()) && date.toISOString() === value.replace("Z", ".000Z");
}

function validMemory(value: unknown): boolean {
  if (value === null) return true;
  if (!exact(value, memoryFields)) return false;
  const { baselineBytes, peakBytes, aboveBaselineBytes, heldBytes, releasedActiveBytes, releasedCacheBytes } = value;
  return count(baselineBytes) && count(peakBytes) && count(aboveBaselineBytes) && count(heldBytes) &&
    count(releasedActiveBytes) && count(releasedCacheBytes) && peakBytes >= heldBytes &&
    peakBytes - baselineBytes === aboveBaselineBytes;
}

export function isProfile(value: unknown): value is Profile {
  if (!exact(value, profileFields) || value.version !== 1 || value.mlx !== "0.32.5" ||
    !digest(value.revision) || !digest(value.input) || !timestamp(value.recordedAt) ||
    (value.device !== "cpu" && value.device !== "gpu") ||
    !(value.workload === "gcn" ||
      (value.workload === "attention" && value.device === "gpu" && value.input === attentionInput))) return false;

  const { samples } = value;
  if (!Array.isArray(samples) || samples.length !== 5 || Object.keys(samples).length !== 5) return false;
  for (const row of samples) {
    if (!exact(row, sampleFields) || !count(row.buildNs) || !count(row.evalWaitNs)) return false;
  }
  return validMemory(value.memory);
}
