import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AxiError } from "../src/output/errors.js";
import { benchmark, probeRuntime, runWorker } from "../src/worker/run.js";

const dirs: string[] = [];
const graph = { schema_version: 1 as const, num_nodes: 2, edge_index: [[0, 1], [1, 0]] as [number[], number[]], node_features: [[1], [2]] };
const native = process.platform === "darwin" && process.arch === "arm64";

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "mlx graph worker "));
  dirs.push(dir);
  return dir;
}

function interpreter(script: string) {
  const path = join(tempDir(), "python double");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o700);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("worker transport", () => {
  it("names a missing interpreter without falling back", async () => {
    const path = join(tempDir(), "missing python");
    const promise = runWorker(path, { action: "probe" });
    await expect(promise).rejects.toBeInstanceOf(AxiError);
    await expect(promise).rejects.toMatchObject({ suggestion: expect.stringContaining(path) });
  });

  it.each([
    ["invalid JSON", "not-json"],
    ["wrong protocol version", '{"version":2,"ok":true,"result":{}}'],
    ["bad result fields", '{"version":1,"ok":true,"result":{"cpu":true}}'],
    ["multiple payloads", '{"version":1,"ok":true,"result":{}} {}'],
  ])("rejects %s on stdout", async (_, payload) => {
    const path = interpreter(`cat >/dev/null\nprintf '%s\\n' '${payload}'`);
    await expect(runWorker(path, { action: "probe" })).rejects.toThrow(/invalid.*response/i);
  });

  it("bounds output from a worker that does not stop writing", async () => {
    const path = interpreter("exec yes noisy");
    await expect(runWorker(path, { action: "probe" })).rejects.toThrow(/output limit/i);
  });

  it("times out an unresponsive subprocess", async () => {
    const path = interpreter("exec sleep 60");
    await expect(runWorker(path, { action: "probe" }, 100)).rejects.toThrow(/timed out/i);
  });
});

it.skipIf(!native)("does not fall back from a GPU availability failure", async () => {
  const path = interpreter(`cat >/dev/null\nprintf '%s\\n' 'Metal initialization failed' >&2\nprintf '%s\\n' '{"version":1,"ok":false,"error":"GPU unavailable"}'\nexit 1`);
  await expect(benchmark(path, graph, "gpu", 1)).rejects.toMatchObject({
    message: expect.stringContaining("GPU unavailable"),
    suggestion: expect.stringContaining(path),
  });
});

it.skipIf(native)("reports unsupported architecture before selecting Python", async () => {
  await expect(probeRuntime("/no/python")).rejects.toThrow(/macOS arm64/i);
});
