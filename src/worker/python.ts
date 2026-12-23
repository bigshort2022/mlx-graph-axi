import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Package interpreter first, then the invocation project's environment. */
export function pythonCandidates(): string[] {
  return [...new Set([fileURLToPath(new URL("../../.venv/bin/python", import.meta.url)), resolve(".venv/bin/python")])];
}
