import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GPU_AXI_ENV, resolveGpuAxi } from "../src/worker/gpu-axi.js";

const dirs: string[] = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mlx graph gpu-axi "));
  dirs.push(dir);
  return dir;
}

function file(dir: string, name: string, mode: number) {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, mode);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("gpu-axi resolution", () => {
  it("uses the env override without consulting PATH", async () => {
    const fake = file(tempDir(), "fake gpu-axi", 0o700);
    const onPath = tempDir();
    file(onPath, "gpu-axi", 0o700);
    await expect(resolveGpuAxi({ [GPU_AXI_ENV]: fake, PATH: onPath })).resolves.toBe(fake);
  });

  it.each([
    ["missing", (dir: string) => join(dir, "absent")],
    ["not executable", (dir: string) => file(dir, "gpu-axi", 0o600)],
    ["a directory", (dir: string) => dir],
    ["empty", () => ""],
  ])("rejects an override that is %s without falling back to PATH", async (_, pick) => {
    const onPath = tempDir();
    file(onPath, "gpu-axi", 0o700);
    await expect(resolveGpuAxi({ [GPU_AXI_ENV]: pick(tempDir()), PATH: onPath }))
      .rejects.toMatchObject({ code: "GPU_AXI_UNAVAILABLE", exitCode: 1 });
  });

  it("finds the first executable gpu-axi on PATH", async () => {
    const skipped = tempDir();
    file(skipped, "gpu-axi", 0o600);
    const hit = tempDir();
    const expected = file(hit, "gpu-axi", 0o700);
    await expect(resolveGpuAxi({ PATH: [skipped, hit].join(":") })).resolves.toBe(expected);
  });

  it("reports a missing gpu-axi with the stable code and the override name", async () => {
    await expect(resolveGpuAxi({ PATH: tempDir() })).rejects.toMatchObject({
      code: "GPU_AXI_UNAVAILABLE",
      suggestion: expect.stringContaining(GPU_AXI_ENV),
    });
  });
});
