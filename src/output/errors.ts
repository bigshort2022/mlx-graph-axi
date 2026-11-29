// Structured errors rendered as TOON on stdout (AXI principle 6).
// Exit codes: 0 success/no-op, 1 error, 2 usage error.

import { truncate } from "./truncate.js";

export class AxiError extends Error {
  exitCode = 1;
  suggestion?: string;
  /** Stable machine-readable code (for example gpu-axi's GPU_CONTENDED). */
  code?: string;

  constructor(message: string, suggestion?: string, code?: string) {
    super(message);
    this.suggestion = suggestion;
    this.code = code;
  }
}

export class UsageError extends AxiError {
  constructor(message: string, suggestion?: string) {
    super(message, suggestion);
    this.exitCode = 2;
  }
}

export function errorData(err: AxiError, full: boolean) {
  const detail = truncate(err.message, full ? Infinity : 800);
  return {
    error: detail.truncated ? `${detail.text} … (${detail.totalChars} chars total; use --full)` : detail.text,
    ...(err.code === undefined ? {} : { code: err.code }),
    suggestion: err.suggestion ?? "see --help for accepted inputs and usage",
  };
}
