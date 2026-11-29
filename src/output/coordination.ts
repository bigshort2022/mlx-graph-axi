import type { Benchmark } from "../worker/run.js";
import { emitBlock, emitKV, emitList } from "./toon.js";

const OTHER_FIELDS = ["pid", "process", "port", "gpuMs"];

/** The contention label of a coordinated result, or undefined without --coordinate. */
export function measuredLabel(measured: Benchmark): string | undefined {
  return measured.gpuLease?.label ?? measured.gpuAdmission?.label;
}

/** TOON lines that follow timing[1] (specs/commands.md "Output"). */
export function coordinationToon(measured: Benchmark): string[] {
  const lease = measured.gpuLease;
  if (lease) {
    return [
      emitList("gpuLease", [lease], ["label", "otherGpuPct", "ownGpuMs", "durationMs", "id"]),
      emitBlock("gpuLeaseReasons", lease.reasons),
      emitList("gpuLeaseTopOther", lease.topOther, OTHER_FIELDS),
      emitKV([["gpuLeaseAdmission", lease.admission.label], ["gpuLeaseCalibration", lease.calibration?.result ?? null]]),
    ];
  }
  const admission = measured.gpuAdmission;
  if (admission) {
    return [
      emitList("gpuAdmission", [admission], ["label", "admitted", "otherGpuPct", "ram", "attribution"]),
      emitBlock("gpuAdmissionReasons", admission.reasons),
      emitList("gpuAdmissionTopOther", admission.topOther, OTHER_FIELDS),
    ];
  }
  return [];
}
