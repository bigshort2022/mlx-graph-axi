import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("computes process activity without attributing PID reuse or missing counters to idle", () => {
  const driver = fileURLToPath(new URL("./process_activity_test.py", import.meta.url));
  const result = spawnSync("python3", ["-B", driver], { encoding: "utf8", timeout: 10_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
