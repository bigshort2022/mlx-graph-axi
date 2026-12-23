import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("checks persistent panel observer identity, reset, bounds and sanitization", () => {
  const result = spawnSync("python3", ["-B", fileURLToPath(new URL("./panel_monitor_test.py", import.meta.url))], { encoding: "utf8", timeout: 10_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
