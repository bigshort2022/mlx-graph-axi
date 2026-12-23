import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { startPanel, type PanelHandle } from "../src/panel/server.js";

const handles: PanelHandle[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map(handle => handle.close()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function launch({ showCapture = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "panel-server-")); dirs.push(dir);
  const handle = await startPanel({ port: 0, sessionDirectory: dir, explicitSessionDirectory: true,
    python: "/missing-python", showCapture });
  handles.push(handle);
  const url = new URL(handle.url);
  const headers = { Authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}` };
  return { handle, base: url.origin, headers, dir };
}

const profile = {
  version: 1, workload: "attention", device: "gpu", mlx: "0.32.5",
  revision: "c".repeat(64), recordedAt: "2026-12-19T01:02:03Z",
  input: createHash("sha256").update('{"fixture":"causal-32x64-v1"}').digest("hex"),
  samples: Array.from({ length: 5 }, () => ({ buildNs: 1, evalWaitNs: 2 })), memory: null,
};

describe("panel HTTP security", () => {
  it("requires capability on every data endpoint and forbids foreign origins", async () => {
    const { base, headers } = await launch();
    for (const path of ["/api/snapshot", "/api/events", "/api/sessions", "/api/export", "/api/profile", "/api/topology"]) {
      expect((await fetch(base + path)).status).toBe(401);
      expect((await fetch(base + path, { headers: { Authorization: "Bearer invalid" } })).status).toBe(401);
      expect((await fetch(base + path, { headers: { ...headers, Origin: "https://attacker.invalid" } })).status).toBe(403);
    }
    const response = await fetch(base + "/api/snapshot", { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(await response.json()).toMatchObject({ version: 1, selectedSession: null, history: [] });
  });
  it("reads only a bounded fixed profile and never returns wrapper data", async () => {
    const { base, headers, dir } = await launch();
    const file = join(dir, "profile.json");
    const get = () => fetch(base + "/api/profile", { headers });
    const missing = await get();
    expect(missing.status).toBe(404);
    const unavailable = await missing.text();
    expect(unavailable).not.toContain(dir);
    expect(unavailable).not.toContain(headers.Authorization.slice(7));

    const saved = JSON.stringify({ profile, help: ["private-wrapper"] }).padEnd(32 * 1024);
    await writeFile(file, saved);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(profile);
    expect((await fetch(base + "/api/profile?path=x", { headers })).status).toBe(400);
    expect((await fetch(base + "/api/profile", { headers, method: "POST" })).status).toBe(405);
    for (const route of ["/api/snapshot", "/api/export"]) {
      const state = await fetch(base + route, { headers });
      expect(state.status).toBe(200);
      const body = await state.text();
      expect(body).not.toContain(profile.revision);
      expect(body).not.toContain("private-wrapper");
    }

    const expectUnavailable = async () => {
      const result = await get();
      expect(result.status).toBe(404);
      expect(await result.text()).toBe(unavailable);
    };
    const invalidUtf8 = Buffer.from(saved);
    invalidUtf8[invalidUtf8.indexOf("private-wrapper")] = 0xff;
    for (const invalid of [
      '{"private-malformed":', invalidUtf8, JSON.stringify(profile),
      JSON.stringify({ profile: { ...profile, input: "b".repeat(64) } }),
      JSON.stringify({ profile: { ...profile, raw: "private-field" } }), saved + " ",
    ]) {
      await writeFile(file, invalid);
      await expectUnavailable();
    }
    await unlink(file);
    await writeFile(file + ".other", saved);
    await symlink(file + ".other", file);
    await expectUnavailable();
    await unlink(file);
    await mkdir(file);
    await expectUnavailable();
  });
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("hides permission-denied profiles", async () => {
    const { base, headers, dir } = await launch();
    const file = join(dir, "profile.json");
    await writeFile(file, JSON.stringify({ profile }));
    await chmod(file, 0);
    const response = await fetch(base + "/api/profile", { headers });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toMatch(/EACCES|permission denied|profile\.json/i);
  });
  it("does not discover captures or start workers from a GET", async () => {
    const { base, headers } = await launch();
    expect((await fetch(base + "/api/topology", { headers })).status).toBe(404);
    expect((await fetch(base + "/api/topology?directory=x", { headers })).status).toBe(400);
    expect((await fetch(base + "/api/topology", { headers, method: "POST" })).status).toBe(405);
  });
  it("keeps telemetry available without exposing diagnostics when the capture reader is unavailable", async () => {
    const { base, headers, dir } = await launch({ showCapture: true });
    const response = await fetch(base + "/api/topology", { headers });
    expect(response.status).toBe(422);
    const body = await response.text();
    expect(body).not.toContain(dir);
    expect(body).not.toContain("/missing-python");
    expect(body).not.toContain(headers.Authorization.slice(7));
    expect((await fetch(base + "/api/snapshot", { headers })).status).toBe(200);
  });
  it("rejects rebound hosts, unsupported methods and file-like routes", async () => {
    const { base, headers } = await launch();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(base + "/api/snapshot", { headers: { ...headers, Host: "attacker.invalid" } }, res => {
        res.resume(); resolve(res.statusCode);
      }); req.on("error", reject); req.end();
    });
    expect(status).toBe(403);
    expect((await fetch(base + "/api/snapshot", { method: "POST", headers })).status).toBe(405);
    for (const path of ["/api/sessions/..%2F..%2Fetc/runs/password", "/worker/graph.py", "/api/export?path=/etc/passwd"]) {
      expect((await fetch(base + path, { headers })).status).toBeGreaterThanOrEqual(400);
    }
  });
  it("serves only packaged assets with restrictive policy and no capability", async () => {
    const { base, handle } = await launch();
    const response = await fetch(base + "/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await response.text()).not.toContain(new URL(handle.url).hash.slice(7));
    expect((await fetch(base + "/api/sessions/not-real/runs/not-real", { headers: { Authorization: `Bearer ${new URLSearchParams(new URL(handle.url).hash.slice(1)).get("token")}` } })).status).toBe(404);
  });
  it("exports a bounded projection without capability or filesystem root", async () => {
    const { base, headers, handle } = await launch();
    const response = await fetch(base + "/api/export", { headers });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(new URL(handle.url).hash.slice(7));
    expect(text).not.toContain(dirs[0]);
    expect(JSON.parse(text)).toMatchObject({ version: 1, selectedSession: null });
  });
});
