import { test, expect, type Page, type Route } from "@playwright/test";
import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import type { PanelSnapshot, PanelEvent, SourceState, SessionSummary, RunDetail } from "../src/panel/protocol.js";

const token = "a".repeat(64);
const streams = new Set<ServerResponse>();
let origin = "", sequence = 0, snapshot: PanelSnapshot, session: SessionSummary;
let requests: { path: string; authorized: boolean }[] = [];
let savedProfile: unknown = null;
const source = (id: SourceState["id"], metrics: Record<string, number | null>): SourceState => ({ id, status: "measured", reason: null, observedAt: new Date().toISOString(), ageMs: 0, intervalMs: 1000, collectionMs: 2, cadenceMs: id === "host" ? 1000 : 2000, missedTicks: 0, coverage: "readable native counters", metrics, units: Object.fromEntries(Object.keys(metrics).map((key) => [key, key.endsWith("Bytes") ? "bytes" : "%"])), attributes: {}, observerPids: [21], truncated: 0 });
function fixture() {
  savedProfile = null;
  const host = source("host", { cpuBusyPct: 25, cores: 8, totalBytes: 16 * 2 ** 30, freeBytes: 10 * 2 ** 30, nonFreeBytes: 6 * 2 ** 30 });
  const processes = source("processes", { observerCpuPct: 1 });
  processes.processes = [
    { pid: 40, startId: "a", name: "training worker", commandLine: "python train.py", commandStatus: "sanitized", cpuPct: 250, readBytesPerSec: 4000, writeBytesPerSec: 20, intervalMs: 2000, observer: false },
    { pid: 21, startId: "b", name: "panel observer", commandLine: null, commandStatus: "redacted", cpuPct: 1, readBytesPerSec: null, writeBytesPerSec: null, intervalMs: 2000, observer: true },
  ];
  const gpu = source("gpu", { deviceActivePct: 12, meanMHz: 800 });
  gpu.units.meanMHz = "MHz"; gpu.attributes.attribution = "partial";
  gpu.gpuUsers = [{ pid: 40, name: "training worker", gpuPct: 12 }];
  const vm = source("vm", { cpuBusyPct: 10, observerCpuPct: 0.5 });
  vm.attributes.clockDomain = "guest-monotonic";
  vm.containers = [{ id: "container-a", name: "guest worker", cpuPct: 20, readBytesPerSec: 10, writeBytesPerSec: 30, memoryBytes: 512000 }];
  session = { id: "session-a", name: "Repeatability fixture", started: new Date().toISOString(), lastEventAt: new Date().toISOString(), state: "incomplete", verdict: null, expectedAttempts: 2, attemptsObserved: 1, resultsObserved: 1, warnings: ["report-unavailable"], truncated: 0,
    runs: [{ id: "run-a", graph: "small-graph", device: "gpu", round: 1, status: "failed", label: "unknown", medianMs: null, p95Ms: null, hostCpuGhz: null, hostCpuIpc: null, error: "gpu-admission-declined" }] };
  snapshot = { version: 1, elapsedMs: 2000, observedAt: new Date().toISOString(), sources: [host, processes, gpu, vm], history: [
    { source: "host", observedAt: "older", elapsedMs: 1000, status: "measured", metrics: { cpuBusyPct: 10, nonFreeBytes: 5 * 2 ** 30 } },
    { source: "host", observedAt: host.observedAt!, elapsedMs: 2000, status: "measured", metrics: host.metrics },
  ], observerActive: true, selectedSession: null, truncated: 0 };
}
function frame(type: PanelEvent["type"], data: PanelEvent["data"]) {
  // Deliberate global sequence gaps represent events sent to other viewers.
  sequence += 3;
  return `data: ${JSON.stringify({ version: 1, seq: sequence, type, observedAt: new Date().toISOString(), data })}\n\n`;
}
function emit(type: PanelEvent["type"], data: PanelEvent["data"]) { const text = frame(type, data); for (const stream of streams) stream.write(text); }
function updateHost(cpuBusyPct: number, ageMs = 0) {
  const host = { ...snapshot.sources[0], observedAt: new Date().toISOString(), ageMs, metrics: { ...snapshot.sources[0].metrics, cpuBusyPct } };
  snapshot.sources[0] = host; emit("source", host);
}
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, "http://127.0.0.1");
  if (url.pathname.startsWith("/api/")) {
    const authorized = request.headers.authorization === `Bearer ${token}`;
    requests.push({ path: request.url!, authorized });
    if (!authorized) { response.writeHead(401); response.end(); return; }
    if (url.pathname === "/api/events") {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      streams.add(response); response.write(frame("snapshot", snapshot));
      response.on("close", () => streams.delete(response)); return;
    }
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/profile") {
      response.statusCode = savedProfile ? 200 : 404;
      response.end(JSON.stringify(savedProfile)); return;
    }
    if (url.pathname === "/api/topology") {
      response.end(JSON.stringify({ version: 1, mlx: "0.32.5", digest: "a".repeat(64), device: "cpu", workload: "gcn-v1",
        point: "post-forward-pre-eval", roots: [0, 2], nodes: [{ label: "output", deps: [["producer:0", 1]] },
          { label: "Concatenate", deps: Array.from({ length: 13 }, (_, i) => [`input:${i}`, 2]) }, { label: "features", deps: [] }] }));
      return;
    }
    if (url.pathname === "/api/snapshot") response.end(JSON.stringify({ ...snapshot, selectedSession: url.searchParams.has("sessionId") ? session : null }));
    else if (url.pathname === "/api/sessions") response.end(JSON.stringify({ sessions: [session], nextCursor: null, available: true }));
    else if (url.pathname.endsWith("/runs/run-a")) {
      const detail: RunDetail = { run: session.runs[0], warnings: session.runs[0].status === "completed" ? [] : ["missing-timed-window"], windows: session.runs[0].status === "pending" ? [] : [{ name: session.runs[0].status === "completed" ? "Timed-window observation" : "Pre-run observation", intervalMs: 2000, coverage: "host-only", metrics: { hostCpuBusyPct: 20 }, processes: snapshot.sources[1].processes!, truncated: 0 }] };
      response.end(JSON.stringify(detail));
    } else if (url.pathname === "/api/export") response.end(JSON.stringify({ ...snapshot, selectedSession: url.searchParams.has("sessionId") ? session : null }));
    else { response.statusCode = 404; response.end("{}"); }
    return;
  }
  const assets: Record<string, string> = { "/": "index.html", "/styles.css": "styles.css", "/app.js": "app.js", "/charts.js": "charts.js", "/stream.js": "stream.js" };
  for (const file of ["admin.js", "profile.js", "topology.js"]) assets[`/${file}`] = file;
  const asset = assets[url.pathname];
  if (!asset) { response.writeHead(404); response.end(); return; }
  response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'");
  response.setHeader("Content-Type", asset.endsWith("js") ? "text/javascript" : asset.endsWith("css") ? "text/css" : "text/html");
  response.end(await readFile(new URL(`../src/panel/public/${asset}`, import.meta.url)));
});

test.beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture address");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  for (const stream of streams) stream.end();
  server.closeAllConnections();
  const closed = once(server, "close");
  server.close();
  await closed;
});
test.beforeEach(() => { for (const stream of streams) stream.end(); streams.clear(); fixture(); requests = []; });
async function open(page: Page) { await page.goto(`${origin}/#token=${token}`); await expect(page.locator("#connection")).toHaveText("Connected"); }

test("capability stays memory-only; live values, display pause and churn are real UI state", async ({ page }) => {
  await open(page);
  expect(new URL(page.url()).hash).toBe("");
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  await expect(page.locator(".reading").first()).toHaveText("25 % busy");
  updateHost(73);
  await expect(page.locator(".reading").first()).toHaveText("73 % busy");
  await page.getByRole("button", { name: "Pause display" }).click();
  updateHost(32);
  await expect(page.locator(".reading").first()).toHaveText("73 % busy");
  await page.getByRole("button", { name: "Resume display" }).click();
  await expect(page.locator(".reading").first()).toHaveText("32 % busy");
  await page.getByLabel("Filter sanitized identity").fill("training");
  await expect(page.locator("#process-rows tr")).toHaveCount(1);
  await expect(page.locator("#process-rows")).toContainText("250");
  const changed = { ...snapshot.sources[1], observedAt: new Date().toISOString(), processes: [{ ...snapshot.sources[1].processes![0], pid: 41, name: "<img src=x onerror=alert(1)>", cpuPct: null }] };
  emit("source", changed);
  await page.getByLabel("Filter sanitized identity").fill("");
  await expect(page.locator("#process-rows")).toContainText("<img src=x onerror=alert(1)>");
  await expect(page.locator("#process-rows img")).toHaveCount(0);
  expect(requests.every((request) => request.authorized && !request.path.includes(token))).toBe(true);
  await page.reload();
  await expect(page.locator("#message")).toContainText("Reopen the CLI URL");
});

test("process rows reflect visibility, age and filter changes without another scan", async ({ page }) => {
  await page.clock.install();
  await open(page);
  const rows = page.locator("#process-rows");
  await expect(rows).toContainText("250");
  await page.locator("#show-observers").check();
  await expect(rows).toContainText("panel observer");
  await page.getByRole("button", { name: "Pause display" }).click();
  await page.getByLabel("Filter sanitized identity").fill("training");
  await page.clock.fastForward(7000);
  await expect(rows).toContainText("250");
  await page.getByRole("button", { name: "Resume display" }).click();
  await expect(rows).not.toContainText("panel observer");
  await expect(rows).toContainText("training worker");
  await expect(rows).not.toContainText("250");
  emit("source", { ...snapshot.sources[1], observedAt: new Date().toISOString() });
  await expect(rows).toContainText("250");
});

test("staleness advances without source events; missing dependencies never become zero", async ({ page }) => {
  await page.clock.install();
  await open(page);
  updateHost(60, 2900);
  emit("source", { ...snapshot.sources.find((item) => item.id === "gpu")!, ageMs: 5900 });
  await expect(page.locator(".reading").first()).toHaveText("60 % busy");
  await page.clock.fastForward(1000);
  await expect(page.locator(".badge").first()).toContainText("stale");
  await expect(page.locator(".reading").first()).toHaveText("unknown % busy");
  await expect(page.getByText(/Clock unknown MHz/)).toBeVisible();
  for (const id of ["gpu", "processes", "vm"] as const) {
    const unavailable = { ...snapshot.sources.find((item) => item.id === id)!, status: "unavailable" as const, reason: `${id}-dependency-unavailable`, metrics: {}, processes: [], containers: [] };
    emit("source", unavailable);
  }
  await expect(page.locator(".reading").nth(2)).toHaveText("unknown % active");
  await expect(page.locator("#guest-status")).toContainText("vm-dependency-unavailable");
  await expect(page.locator("#process-coverage")).toContainText("processes-dependency-unavailable");
});

test("incomplete journals, admission failure, selected sidecar and sanitized export remain historical", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /Repeatability fixture/ }).click();
  await expect(page.locator("#session-summary")).toContainText("incomplete; execution state unknown");
  await expect(page.locator("#run-rows")).toContainText("gpu-admission-declined");
  await expect(page.locator("#run-rows td").nth(2)).toHaveText("unknown");
  await page.getByRole("button", { name: "small-graph / gpu / round 1" }).click();
  await expect(page.locator("#run-detail")).toContainText("Pre-run observation");
  await expect(page.locator("#run-detail")).toContainText("Wall-clock proximity is not exact causal alignment");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export JSON" }).click();
  const file = await (await download).path();
  const exported = JSON.parse(await readFile(file!, "utf8"));
  expect(exported.selectedSession.id).toBe("session-a");
  expect(JSON.stringify(exported)).not.toContain(token);
});

test("two tabs stay connected across global sequence jumps and reconnect snapshots reset the trace", async ({ page, context }) => {
  await open(page);
  const second = await context.newPage(); await open(second);
  updateHost(88);
  await expect(page.locator(".reading").first()).toHaveText("88 % busy");
  await expect(second.locator(".reading").first()).toHaveText("88 % busy");
  await expect(page.locator("#connection")).toHaveText("Connected");
  emit("reset", null);
  await expect.poll(() => requests.filter((request) => request.path === "/api/events").length).toBeGreaterThanOrEqual(4);
  await expect(page.locator("#connection")).toHaveText("Connected");
  updateHost(42);
  await expect(page.locator(".reading").first()).toHaveText("42 % busy");
  await second.close();
});

for (const width of [390, 1280]) test(`keyboard, text equivalents and reduced-motion layout at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 }); await open(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to instruments" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#overview")).toBeFocused();
  await expect(page.locator(".chart-description").first()).toContainText("interval 1 s");
  await page.getByText("Sources & observer contribution", { exact: true }).click();
  await expect(page.locator("#sources")).toContainText("GPU users reported by status");
  await expect(page.locator("#sources")).toContainText("host observer PIDs 21");
  await expect(page.locator("#container-rows")).toContainText("guest worker");
  await page.screenshot({ path: testInfo.outputPath(`panel-${width}.png`), fullPage: true });
});

for (const width of [390, 1280]) {
  test(`historical profile at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 }); await open(page);
    expect(requests.some(x => x.path === "/api/profile")).toBe(false);
    const load = page.getByRole("button", { name: "Load saved profile" });
    await load.click();
    const output = page.locator("#profile-data");
    await expect(output).toContainText("unavailable");
    savedProfile = { version: 1, workload: "attention", device: "gpu", mlx: "0.32.5", revision: "a".repeat(64),
      input: createHash("sha256").update('{"fixture":"causal-32x64-v1"}').digest("hex"), recordedAt: "2026-12-19T01:02:03Z",
      samples: Array.from({ length: 5 }, (_, i) => ({ buildNs: 1000 + i * 100, evalWaitNs: i === 1 ? 8000 : 4000 - i * 150 })),
      memory: { baselineBytes: 100, peakBytes: 160, aboveBaselineBytes: 60, heldBytes: 150, releasedActiveBytes: 108, releasedCacheBytes: 9 } };
    await load.click();
    await expect(output).toContainText("Above baseline: 60 B");
    await expect(output.locator("li")).toHaveCount(5);
    await expect(output.locator("li").first()).toContainText("1.000 µs build + 4.000 µs evaluation/wait");
    expect(await output.locator("li").first().locator("meter").evaluateAll((bars: HTMLMeterElement[]) =>
      bars.map(bar => [bar.value, bar.max]))).toEqual([[1000, 8000], [4000, 8000]]);
    await page.getByRole("button", { name: "Pause display" }).click(); await expect(load).toBeDisabled();
    await page.getByRole("button", { name: "Resume display" }).click();
    await page.locator("#profile-section").screenshot({ path: info.outputPath(`profile-${width}.png`) });
    savedProfile = { ...(savedProfile as object), memory: null }; await load.click();
    await expect(output).toContainText("Allocator counters unavailable");
    await expect(output).not.toContainText("60 B");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test(`capture dependencies at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 }); await open(page);
    const graph = page.locator("#dependency-view");
    const load = page.getByRole("button", { name: "Inspect capture" });
    await load.click();
    await graph.getByRole("button", { name: "producer:0 → Concatenate #1" }).press("Enter");
    await expect(graph.locator("svg path")).toHaveCount(12);
    await expect(graph.locator("li button")).toHaveCount(12);
    await expect(graph.getByRole("button", { name: "input:0 → features #2" })).toBeVisible();
    await expect(graph.getByRole("button", { name: "input:1 → features #2" })).toBeVisible();
    await graph.screenshot({ path: info.outputPath(`dependencies-${width}.png`) });
    await graph.getByRole("button", { name: "Next inputs" }).click();
    await graph.getByRole("button", { name: "input:12 → features #2" }).click();
    await expect(graph).toContainText("No visible upstream dependencies");
    await graph.getByRole("button", { name: "Back one node" }).click();
    await expect(graph).toContainText("input:12");
    await expect(graph.getByRole("heading", { name: "Concatenate #1" })).toBeFocused();
    const roots = graph.getByRole("combobox", { name: "Selected output" });
    await roots.focus(); await roots.selectOption("2");
    await expect(roots).toBeFocused();
    await expect(graph.getByRole("heading", { name: "features #2" })).toBeVisible();
    await expect(graph.getByRole("button", { name: "Back one node" })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.route("**/api/topology", route => route.fulfill({ status: 422, body: "{}" }));
    await load.click(); await expect(graph).toContainText("Capture unavailable");
    await expect(graph.locator("svg")).toHaveCount(0);
  });

  test(`run administration at ${width}`, async ({ page }, info) => {
    session.runs = Array.from({ length: 102 }, (_, i) => ({ ...session.runs[0], id: `run-${i}`, round: i + 1,
      graph: i === 101 ? "other" : "small-graph", device: i === 101 ? "cpu" : "gpu" }));
    await page.setViewportSize({ width, height: 900 }); await open(page);
    await page.getByRole("button", { name: /Repeatability fixture/ }).click();
    const pins = page.locator("#pin-count");
    const first = page.getByRole("button", { name: "Pin round 1 small-graph gpu", exact: true });
    await first.press("Enter"); await expect(first).toBeFocused();
    await page.getByRole("button", { name: "Next runs", exact: true }).click();
    await page.getByLabel("Filter graph").fill("OTHER"); await page.getByLabel("Run device").selectOption("cpu");
    await expect(page.locator("#run-rows tr")).toHaveCount(1);
    await expect(page.locator("#run-rows")).toContainText("round 102");
    await expect(pins).toContainText("1 pinned");
    await expect(first).toHaveCount(0);
    await page.locator("#run-admin").screenshot({ path: info.outputPath(`admin-${width}.png`) });
    await page.getByLabel("Run status").selectOption("completed");
    await expect(page.locator("#run-rows")).toContainText("No matching runs");
    await page.getByRole("button", { name: "Reset filters" }).click();
    await expect(first).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#run-rows tr")).toHaveCount(100);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    session.runs = session.runs.slice(1); emit("sessions", { sessions: [session], nextCursor: null, available: true });
    await expect(pins).toContainText("0 pinned");
  });
}

test("observer triage ages independently of frozen charts", async ({ page }) => {
  await page.clock.install(); await open(page);
  const health = page.locator("#observer-health");
  await expect(health).toContainText("host: measured");
  await expect(page.locator(".reading").first()).toHaveText("25 % busy");
  await page.getByRole("button", { name: "Pause display" }).click();
  emit("source", { ...snapshot.sources[0], ageMs: 2990, missedTicks: 4, collectionMs: 7 });
  await expect(health).toContainText("4 missed");
  await page.clock.fastForward(1200);
  await expect(health).toContainText("host: stale");
  await expect(health).toContainText("7 ms collection");
  await expect(page.locator(".reading").first()).toHaveText("25 % busy");
  await page.clock.fastForward(17000);
  await expect(health).toContainText("disconnected");
});

test("pinned export is tab-local, follows refreshes and excludes hidden unpinned evidence", async ({ page, context }) => {
  session.runs.push({ ...session.runs[0], id: "run-b", round: 2, graph: "private-other" });
  await open(page);
  await page.getByRole("button", { name: /Repeatability fixture/ }).click();
  const save = page.getByRole("button", { name: "Export pinned JSON" });
  await expect(save).toBeDisabled();
  await page.getByRole("button", { name: "Pin round 1 small-graph gpu" }).click();
  await page.getByLabel("Filter graph").fill("private-other");
  const second = await context.newPage(); await open(second);
  await second.getByRole("button", { name: /Repeatability fixture/ }).click();
  await expect(second.locator("#pin-count")).toContainText("0 pinned"); await second.close();
  session.name = "Refreshed fixture";
  session.runs[0] = { ...session.runs[0], status: "completed", medianMs: 12, p95Ms: 15, error: null };
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect(page.locator("#selected-title")).toHaveText(session.name);
  await expect(page.locator("#run-rows")).not.toContainText("small-graph");
  await page.getByRole("button", { name: "Pause display" }).click(); await expect(save).toBeDisabled();
  await page.getByRole("button", { name: "Resume display" }).click();
  const download = page.waitForEvent("download"); await save.click();
  const file = await download; expect(file.suggestedFilename()).toBe("mlx-pinned-runs.json");
  const text = await readFile((await file.path())!, "utf8");
  expect(JSON.parse(text)).toEqual({ version: 1, sessionId: "session-a", state: "incomplete", verdict: null,
    lastEventAt: session.lastEventAt, omitted: 0, runs: [{ id: "run-a", graph: "small-graph", device: "gpu", round: 1,
      status: "completed", label: "unknown", medianMs: 12, p95Ms: 15 }] });
  expect(text).not.toContain(token); expect(requests.some(r => r.path.startsWith("/api/export"))).toBe(false);
  await page.getByRole("button", { name: "Clear pins" }).click(); await expect(save).toBeDisabled();
});

async function deferSelection(page: Page) {
  const pending: Route[] = [];
  await page.route(/\/api\/snapshot\?sessionId=session-a$/, route => { pending.push(route); });
  return pending;
}

test("superseded session refreshes coalesce without publishing stale rows or dropping focus", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /Repeatability fixture/ }).click();
  const pin = page.getByRole("button", { name: "Pin round 1 small-graph gpu" });
  await pin.press("Enter");
  const save = page.getByRole("button", { name: "Export pinned JSON" });
  await expect(save).toBeEnabled();
  const pending = await deferSelection(page);
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect.poll(() => pending.length).toBe(1);
  await expect(save).toBeDisabled();
  await expect(page.getByLabel("Filter graph")).toBeEnabled();
  await expect(pin).toBeFocused();
  for (const name of ["Intermediate", "Current"]) {
    session.name = name;
    emit("sessions", { sessions: [session], nextCursor: null, available: true });
  }
  await expect(page.locator("#session-list")).toContainText("Current");
  expect(pending).toHaveLength(1);
  await pending[0].fulfill({ json: { ...snapshot, selectedSession: { ...session, name: "Stale", runs: [] } } });
  await expect.poll(() => pending.length).toBe(2);
  await expect(page.locator("#selected-title")).toHaveText("Repeatability fixture");
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await expect(save).toBeDisabled();
  await pending[1].continue();
  await expect(page.locator("#selected-title")).toHaveText("Current");
  await expect(pin).toBeFocused();
  await expect(save).toBeEnabled();
  expect(pending).toHaveLength(2);
  await save.focus();
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect.poll(() => pending.length).toBe(3);
  await expect(save).toBeDisabled();
  await expect(save).toBeFocused();
  await pending[2].continue();
  await expect(save).toBeEnabled();
  await expect(save).toBeFocused();
});

test("reconnect refreshes selected evidence before allowing pinned exports", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /Repeatability fixture/ }).click();
  await page.getByRole("button", { name: "Pin round 1 small-graph gpu" }).click();
  await page.getByRole("button", { name: "small-graph / gpu / round 1" }).click();
  await expect(page.locator("#run-detail")).toContainText("Pre-run observation");
  const save = page.getByRole("button", { name: "Export pinned JSON" });
  const pending = await deferSelection(page);
  session.name = "Updated while disconnected";
  session.runs[0] = { ...session.runs[0], status: "completed", medianMs: 24, p95Ms: 28, error: null };
  emit("reset", null);
  await expect.poll(() => requests.filter(r => r.path === "/api/events").length).toBe(2);
  await expect(page.locator("#connection")).toHaveText("Connected");
  await expect(save).toBeDisabled();
  await expect.poll(() => pending.length).toBe(1);
  await pending[0].continue();
  await expect(page.locator("#selected-title")).toHaveText(session.name);
  await expect(page.locator("#run-detail")).toContainText("Timed-window observation");
  await expect(save).toBeEnabled();
  emit("heartbeat", null);
  updateHost(63);
  await expect(page.locator(".reading").first()).toHaveText("63 % busy");
  expect(pending).toHaveLength(1);
  await expect(save).toBeEnabled();
});

test("a busy session retains pins, but a missing session clears selection, pins and detail", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /Repeatability fixture/ }).click();
  await page.getByRole("button", { name: "Pin round 1 small-graph gpu" }).click();
  await page.getByRole("button", { name: "small-graph / gpu / round 1" }).click();
  await expect(page.locator("#run-detail")).toContainText("Pre-run observation");
  const save = page.getByRole("button", { name: "Export pinned JSON" });
  const pending = await deferSelection(page);
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect.poll(() => pending.length).toBe(1);
  await pending[0].fulfill({ status: 503, json: { error: "Artifact reader busy; retry shortly" } });
  await expect(page.locator("#message")).toContainText("Selected session evidence is unavailable");
  await expect(page.locator("#pin-count")).toContainText("1 pinned");
  await expect(save).toBeDisabled();
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect.poll(() => pending.length).toBe(2);
  await pending[1].continue();
  await expect(save).toBeEnabled();
  await expect(page.locator("#message")).toBeHidden();
  emit("sessions", { sessions: [], nextCursor: null, available: true });
  await expect.poll(() => pending.length).toBe(3);
  await pending[2].fulfill({ status: 404, json: { error: "Session not found" } });
  await expect(page.locator("#selected-title")).toHaveText("No session selected");
  await expect(page.locator("#run-rows tr")).toHaveCount(0);
  await expect(page.locator("#pin-count")).toContainText("0 pinned");
  await expect(page.locator("#run-detail")).not.toContainText("Pre-run observation");
  await expect(save).toBeDisabled();
  session.name = "Replacement session";
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect(page.locator("#session-list")).toContainText(session.name);
  await expect(page.locator("#session-list button")).toHaveAttribute("aria-current", "false");
  expect(pending).toHaveLength(3);
});

test("silent streams disconnect independently and reconnect without duplicate subscribers", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await page.clock.fastForward(17000);
  await expect(page.locator("#connection")).toHaveText("Disconnected · reconnecting");
  await expect(page.locator(".reading").first()).toHaveText("unknown % busy");
  await page.clock.runFor(600);
  await expect(page.locator("#connection")).toHaveText("Connected");
  expect(streams.size).toBe(1);
});

test("large run histories paginate and observer visibility remains a display filter", async ({ page }) => {
  session.runs = Array.from({ length: 145 }, (_, index) => ({ ...session.runs[0], id: `run-${index}`, round: index + 1 }));
  await open(page);
  await page.getByLabel("Include observer processes").uncheck();
  await expect(page.locator("#process-rows")).not.toContainText("panel observer");
  await page.getByLabel("Include observer processes").check();
  await expect(page.locator("#process-rows")).toContainText("panel observer");
  await page.getByRole("button", { name: "Identity", exact: true }).click();
  await expect(page.locator("#process-rows tr").first()).toContainText("panel observer");
  await page.getByRole("button", { name: /Repeatability fixture/ }).click();
  await expect(page.locator("#run-rows tr")).toHaveCount(100);
  const next = page.getByRole("button", { name: "Next runs", exact: true });
  const previous = page.getByRole("button", { name: "Previous runs", exact: true });
  await page.getByRole("button", { name: "Pause display" }).click();
  await expect(next).toBeDisabled();
  await page.getByRole("button", { name: "Resume display" }).click();
  await next.click();
  await expect(page.locator("#run-rows tr")).toHaveCount(45);
  await expect(page.locator("#run-rows tr").first()).toContainText("round 101");
  await page.getByRole("button", { name: "Pause display" }).click();
  await expect(previous).toBeDisabled();
  const refreshed = page.waitForResponse(/\/api\/snapshot\?sessionId=session-a$/);
  session.runs.pop();
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await refreshed;
  await expect(page.locator("#run-rows tr")).toHaveCount(45);
  await page.getByRole("button", { name: "Resume display" }).click();
  await expect(page.locator("#run-rows tr")).toHaveCount(44);
  await previous.click();
  await expect(page.locator("#run-rows tr").first()).toContainText("round 1");
});

test("paused history remains minutes behind the snapshot position", async ({ page }) => {
  snapshot.elapsedMs = 302000;
  snapshot.observerActive = false;
  snapshot.sources[0].status = "paused";
  snapshot.observedAt = "2000-01-01T00:00:00Z";
  await open(page);
  await expect(page.locator(".badge").first()).toContainText("paused");
  const rightmost = await page.locator(".trace").first().evaluate((path) => {
    const box = (path as SVGGraphicsElement).getBBox();
    return box.x + box.width;
  });
  expect(rightmost).toBeGreaterThan(190);
  expect(rightmost).toBeLessThan(210);
});

test("guest live metrics expire while clock-domain metadata remains visible", async ({ page }) => {
  await page.clock.install();
  await open(page);
  emit("source", { ...snapshot.sources[3], ageMs: 5900 });
  await expect(page.locator("#guest-metrics dd").first()).toHaveText("10 %");
  await page.clock.fastForward(1000);
  await expect(page.locator("#guest-status")).toContainText("stale");
  await expect(page.locator("#guest-metrics dd").first()).toHaveText("unknown %");
  await expect(page.locator("#guest-metrics dd").nth(1)).toHaveText("unknown %");
  await expect(page.locator("#guest-metrics")).toContainText("guest-monotonic");
  await page.clock.fastForward(16000);
  await expect(page.locator("#connection")).toHaveText("Disconnected · reconnecting");
  await expect(page.locator("#guest-metrics dd").first()).toHaveText("unknown %");
});

test("selected sidecar refreshes on run transition and clears when the run disappears", async ({ page }) => {
  session.runs[0] = { ...session.runs[0], status: "pending", error: null };
  await open(page);
  await page.getByRole("button", { name: /Repeatability fixture/ }).click();
  const status = page.getByLabel("Run status");
  await status.selectOption("pending");
  const run = page.getByRole("button", { name: "small-graph / gpu / round 1" });
  await run.press("Enter");
  await expect(run).toBeFocused();
  await expect(page.locator("#run-detail")).toContainText("No activity windows are available");
  session.runs[0] = { ...session.runs[0], status: "completed", medianMs: 12, p95Ms: 15 };
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect(page.locator("#run-detail")).toContainText("Timed-window observation");
  await expect(page.locator("#run-rows")).toContainText("No matching runs");
  await expect(status).toBeFocused();
  expect(requests.filter((request) => request.path.includes("/runs/")).map((request) => request.path)).toEqual([
    "/api/sessions/session-a/runs/run-a", "/api/sessions/session-a/runs/run-a",
  ]);
  session.name = "Unchanged selected run";
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect(page.locator("#selected-title")).toHaveText("Unchanged selected run");
  expect(requests.filter((request) => request.path.includes("/runs/"))).toHaveLength(2);
  session.runs = [];
  emit("sessions", { sessions: [session], nextCursor: null, available: true });
  await expect(page.locator("#run-detail")).toContainText("Selected run is no longer present");
  await expect(page.locator("#run-detail")).not.toContainText("Timed-window observation");
});
