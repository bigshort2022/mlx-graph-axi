import { describe, expect, it } from "vitest";
import { AxiError, errorData } from "../src/output/errors.js";

describe("error data", () => {
  it("places a stable code between error and suggestion", () => {
    const data = errorData(new AxiError("lease declined", "retry", "GPU_CONTENDED"), false);
    expect(Object.keys(data)).toEqual(["error", "code", "suggestion"]);
    expect(data).toMatchObject({ code: "GPU_CONTENDED" });
  });

  it("omits code when the error has none", () => {
    expect(Object.keys(errorData(new AxiError("boom", "retry"), false))).toEqual(["error", "suggestion"]);
  });
});
