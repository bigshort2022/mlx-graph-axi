export const PANEL_VERSION = 1;
export const HISTORY_MS = 10 * 60_000;
export const MAX_FRAME_BYTES = 256 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export type SourceId = "host" | "processes" | "gpu" | "vm";
export type SourceStatus = "measured" | "stale" | "unavailable" | "paused";
export interface ProcessRow {
  pid: number;
  startId: string;
  name: string | null;
  commandLine: string | null;
  commandStatus: string;
  cpuPct: number | null;
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
  intervalMs: number | null;
  observer: boolean;
}
export interface ContainerRow {
  id: string;
  name: string | null;
  cpuPct: number | null;
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
  memoryBytes: number | null;
}
export interface SourceState {
  id: SourceId;
  status: SourceStatus;
  reason: string | null;
  observedAt: string | null;
  ageMs: number | null;
  intervalMs: number | null;
  collectionMs: number;
  cadenceMs: number;
  missedTicks: number;
  coverage: string;
  metrics: Record<string, number | null>;
  units: Record<string, string>;
  attributes: Record<string, string | number | null>;
  processes?: ProcessRow[];
  containers?: ContainerRow[];
  gpuUsers?: { pid: number; name: string | null; gpuPct: number | null }[];
  truncated: number;
  observerPids: number[];
}
export interface TelemetrySample {
  observedAt: string;
  elapsedMs: number;
  source: SourceId;
  status: SourceStatus;
  metrics: Record<string, number | null>;
}
export interface RunSummary {
  id: string;
  graph: string;
  device: "cpu" | "gpu";
  round: number;
  status: "pending" | "completed" | "failed";
  label: "clean" | "contended" | "unknown" | null;
  medianMs: number | null;
  p95Ms: number | null;
  hostCpuGhz: number | null;
  hostCpuIpc: number | null;
  error: string | null;
}
export interface SessionSummary {
  id: string;
  name: string;
  started: string | null;
  lastEventAt: string | null;
  state: "complete" | "incomplete";
  verdict: "pass" | "fail" | null;
  expectedAttempts: number | null;
  attemptsObserved: number;
  resultsObserved: number;
  warnings: string[];
  runs: RunSummary[];
  truncated: number;
}
export interface EvidenceWindow {
  name: string;
  intervalMs: number | null;
  coverage: string;
  processes: ProcessRow[];
  containers?: ContainerRow[];
  metrics: Record<string, number | null>;
  truncated: number;
}
export interface RunDetail {
  run: RunSummary;
  windows: EvidenceWindow[];
  warnings: string[];
}
export interface SessionPage {
  sessions: SessionSummary[];
  nextCursor: string | null;
  available: boolean;
}
export interface PanelSnapshot {
  version: 1;
  observedAt: string;
  elapsedMs: number;
  sources: SourceState[];
  history: TelemetrySample[];
  observerActive: boolean;
  selectedSession: SessionSummary | null;
  truncated: number;
}
export type PanelEventType = "snapshot" | "source" | "sessions" | "heartbeat" | "reset";
export interface PanelEvent {
  version: 1;
  seq: number;
  observedAt: string;
  type: PanelEventType;
  data: PanelSnapshot | SourceState | SessionPage | null;
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
/** Identifier, not arbitrary diagnostic text. Unknown text cannot leak into API projections. */
export function identifier(value: unknown, max = 128): string | null {
  return typeof value === "string" && value.length <= max && /^[\w. -]+$/.test(value) ? value : null;
}
export function unavailableSource(id: SourceId, cadenceMs: number, reason: string): SourceState {
  return { id, status: "unavailable", reason, observedAt: null, ageMs: null, intervalMs: null,
    collectionMs: 0, cadenceMs, missedTicks: 0, coverage: "No observations", metrics: {}, units: {},
    attributes: {}, truncated: 0, observerPids: [] };
}
