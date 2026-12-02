import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each(["process_activity_test.py", "linux_activity_test.py", "vm_activity_test.py"])("checks process activity edge cases in %s", (file) => {
  const driver = fileURLToPath(new URL(`./${file}`, import.meta.url));
  const result = spawnSync("python3", ["-B", driver], { encoding: "utf8", timeout: 10_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
