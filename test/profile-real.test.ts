import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startPanel } from "../src/panel/server.js";
import { isProfile } from "../src/worker/profile.js";

const bin = fileURLToPath(new URL("../bin/mlx-graph-axi.js", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/four-node.json", import.meta.url));
const python = process.env.MLX_GRAPH_AXI_PYTHON ?? fileURLToPath(new URL("../.venv/bin/python", import.meta.url));

describe.runIf(process.env.MLX_GRAPH_AXI_REAL === "1")("native MLX profile", () => {
  it.each([["gcn", "cpu"], ["gcn", "gpu"], ["attention", "gpu"]])("serves %s/%s timings and allocator evidence", async (workload, device) => {
    const dir = await mkdtemp(join(tmpdir(), "mlx-profile-"));
    try {
      const input = device === "cpu" ? fixture : "--fixture";
      const cli = spawnSync(process.execPath, [bin, "profile", workload, input, "--device", device, "--python", python, "--json"],
        { cwd: dir, encoding: "utf8", timeout: 35_000 });
      expect(cli.status, cli.stderr || cli.stdout).toBe(0);
      const { profile } = JSON.parse(cli.stdout);
      expect(isProfile(profile)).toBe(true);
      expect(profile).toMatchObject({ device, workload, mlx: "0.32.5" });
      const identity = workload === "gcn" ? await readFile(fixture) : '{"fixture":"causal-32x64-v1"}';
      expect(profile.input).toBe(createHash("sha256").update(identity).digest("hex"));
      const sources = workload === "gcn" ? ["graph.py", "profiling.py", "trace.py"] : ["profiling.py", "trace.py"];
      const hashes: Record<string, string> = {};
      for (const name of sources) {
        const bytes = await readFile(new URL(`../dist/worker/${name}`, import.meta.url));
        hashes[name] = createHash("sha256").update(bytes).digest("hex");
      }
      expect(profile.revision).toBe(createHash("sha256").update(JSON.stringify(hashes)).digest("hex"));
      expect(profile.samples).toHaveLength(5);
      for (const sample of profile.samples) {
        expect(sample.buildNs).toBeGreaterThan(0);
        expect(sample.evalWaitNs).toBeGreaterThan(0);
      }
      // A platform without working counters cannot certify the native memory feature.
      expect(profile.memory).not.toBeNull();
      const { baselineBytes, peakBytes, aboveBaselineBytes, heldBytes } = profile.memory;
      expect(baselineBytes).toBeGreaterThan(0);
      expect(peakBytes).toBeGreaterThanOrEqual(heldBytes);
      expect(peakBytes - baselineBytes).toBe(aboveBaselineBytes);
      await writeFile(join(dir, "profile.json"), cli.stdout, { flag: "wx", mode: 0o600 });
      const panel = await startPanel({ port: 0, sessionDirectory: dir, explicitSessionDirectory: true, python: "/missing-python" });
      try {
        const url = new URL(panel.url);
        const headers = { Authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}` };
        const response = await fetch(`${url.origin}/api/profile`, { headers });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(profile);
        console.log(`${workload}/${device}: baseline ${baselineBytes} B, peak ${peakBytes} B, above baseline ${aboveBaselineBytes} B`);
      } finally { await panel.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
