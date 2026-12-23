import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startPanel, type PanelHandle } from "../src/panel/server.js";

let handle: PanelHandle | undefined;
let dir: string | undefined;
const controllers: AbortController[] = [];
afterEach(async () => {
  controllers.splice(0).forEach(controller => controller.abort());
  await handle?.close(); handle = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
it("limits authenticated streams, sends snapshot/host updates, and expires the server on close", async () => {
  vi.stubEnv("MLX_GRAPH_AXI_GPU_AXI", "/missing-gpu-axi");
  dir = await mkdtemp(join(tmpdir(), "panel-life-"));
  handle = await startPanel({ port: 0, sessionDirectory: dir, explicitSessionDirectory: true, python: "/missing-python" });
  const url = new URL(handle.url);
  const headers = { Authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}` };
  const responses: Response[] = [];
  for (let i = 0; i < 4; i++) {
    const controller = new AbortController(); controllers.push(controller);
    const response = await fetch(url.origin + "/api/events", { headers, signal: controller.signal });
    expect(response.status).toBe(200); responses.push(response);
  }
  expect((await fetch(url.origin + "/api/events", { headers })).status).toBe(429);
  const reader = responses[0]!.body!.getReader();
  let text = "";
  while (!text.includes('"id":"host"') || !text.includes("event: snapshot")) {
    const next = await reader.read();
    expect(next.done).toBe(false);
    text += new TextDecoder().decode(next.value);
  }
  expect(text).not.toContain(new URLSearchParams(url.hash.slice(1)).get("token"));
  const snapshot = await (await fetch(url.origin + "/api/snapshot", { headers })).json();
  expect(snapshot.observerActive).toBe(true);
  expect(snapshot.sources.find((source: { id: string }) => source.id === "host").metrics.totalBytes).toBeGreaterThan(0);
  controllers.forEach(controller => controller.abort());
  await handle.close(); await handle.close();
  await expect(fetch(url.origin + "/api/snapshot", { headers })).rejects.toThrow();
});
