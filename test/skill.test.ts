import { expect, it } from "vitest";
import { renderSkill } from "../src/skill/content.js";

it("routes shared-GPU benchmarks through --coordinate and reports the label", () => {
  const skill = renderSkill();
  expect(skill).toContain("--coordinate");
  expect(skill).toContain("gpuLease.label");
  expect(skill).toContain("--wait 60");
});
