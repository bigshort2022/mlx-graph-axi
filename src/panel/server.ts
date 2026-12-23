import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { AxiError, UsageError } from "../output/errors.js";
import { authorized, createCapability, localRequest, SECURITY_HEADERS } from "./auth.js";
import { readTopology } from "../worker/run.js";
import { TelemetryHub } from "./hub.js";
import { SessionStore } from "./sessions.js";
import { MAX_FRAME_BYTES, MAX_RESPONSE_BYTES, type PanelEvent, type PanelSnapshot } from "./protocol.js";
import { ArtifactBusyError, ArtifactRequests } from "./requests.js";

export interface PanelOptions {
  port: number;
  sessionDirectory: string;
  explicitSessionDirectory: boolean;
  showCapture?: boolean;
  sharedGpu?: boolean;
  python?: string;
  vm?: boolean;
}
export interface PanelHandle {
  url: string;
  sessionDirectoryAvailable: boolean;
  sources: string[];
  close(): Promise<void>;
}
const assets: Record<string, readonly [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/charts.js": ["charts.js", "text/javascript; charset=utf-8"],
  "/stream.js": ["stream.js", "text/javascript; charset=utf-8"],
  "/profile.js": ["profile.js", "text/javascript; charset=utf-8"],
  "/topology.js": ["topology.js", "text/javascript; charset=utf-8"],
  "/admin.js": ["admin.js", "text/javascript; charset=utf-8"],
};
function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) {
    response.writeHead(413, { "Content-Type": "application/json" });
    response.end('{"error":"Response exceeds the supported size"}');
    return;
  }
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(body);
}

/** Trim only bounded history, never pretend a truncated snapshot was complete. */
function boundedSnapshot(snapshot: PanelSnapshot, bytes: number): PanelSnapshot {
  let output = snapshot;
  while (Buffer.byteLength(JSON.stringify(output)) > bytes && output.history.length) {
    const remove = Math.max(1, Math.ceil(output.history.length / 2));
    output = { ...output, history: output.history.slice(remove), truncated: output.truncated + remove };
  }
  if (Buffer.byteLength(JSON.stringify(output)) > bytes) {
    output = { ...output, sources: output.sources.map(source => ({ ...source, processes: [], containers: [],
      truncated: source.truncated + (source.processes?.length ?? 0) + (source.containers?.length ?? 0) })) };
  }
  if (Buffer.byteLength(JSON.stringify(output)) > bytes && output.selectedSession) {
    output = { ...output, selectedSession: { ...output.selectedSession, runs: [],
      truncated: output.selectedSession.truncated + output.selectedSession.runs.length } };
  }
  return output;
}

export async function startPanel(options: PanelOptions): Promise<PanelHandle> {
  if (options.sharedGpu && (process.env.MLX_GRAPH_AXI_GPU_AXI !== undefined || process.env.GPU_AXI_HELPER !== undefined)) {
    throw new UsageError("--shared-gpu cannot use an executable or helper override", "omit --shared-gpu to use the isolated reader");
  }
  const sessions = await SessionStore.open(options.sessionDirectory, options.explicitSessionDirectory);
  // A request can only inspect this snapshot, never start a worker or supply a path.
  const topology = options.showCapture && options.explicitSessionDirectory
    ? await sessions.rootIdentity()
      .then(identity => readTopology(options.python, options.sessionDirectory, identity))
      .catch(() => null)
    : undefined;
  const hub = new TelemetryHub({ python: options.python, vm: options.vm, sharedGpu: options.sharedGpu });
  const token = createCapability();
  const streams = new Map<ServerResponse, () => void>();
  let authority = "";
  let closed = false;
  let seq = 0;
  let refreshing = false;
  const artifacts = new ArtifactRequests();
  const snapshot = async (sessionId?: string, cancelled?: () => boolean): Promise<PanelSnapshot> => {
    const selectedSession = sessionId ? await artifacts.run(() => sessions.select(sessionId), cancelled) : null;
    return { version: 1, observedAt: new Date().toISOString(), ...hub.snapshot(), selectedSession, truncated: 0 };
  };
  const event = (type: PanelEvent["type"], data: PanelEvent["data"]): PanelEvent => ({
    version: 1, seq: ++seq, observedAt: new Date().toISOString(), type, data,
  });
  const send = (response: ServerResponse, envelope: PanelEvent) => {
    const body = `id: ${envelope.seq}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
    if (response.destroyed || Buffer.byteLength(body) > MAX_FRAME_BYTES
      || response.writableLength + Buffer.byteLength(body) > MAX_FRAME_BYTES) {
      response.destroy();
      return;
    }
    response.write(body);
  };
  const broadcast = (envelope: PanelEvent) => { for (const response of streams.keys()) send(response, envelope); };
  const server = createServer(async (request, response) => {
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(key, value);
    try {
      if (closed) { json(response, 503, { error: "Panel is closing" }); return; }
      if (!localRequest(request, authority)) { json(response, 403, { error: "Local origin required" }); return; }
      if (request.method !== "GET") { response.setHeader("Allow", "GET"); json(response, 405, { error: "Read-only endpoint" }); return; }
      const raw = request.url ?? "/";
      if (raw.length > 2048 || !raw.startsWith("/") || raw.startsWith("//") || /%2f|%5c|\\|(?:^|\/)\.\.(?:\/|\?|$)/i.test(raw)) {
        json(response, 400, { error: "Invalid route" }); return;
      }
      const url = new URL(raw, `http://${authority}`);
      const asset = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : undefined;
      if (asset && !url.search) {
        const body = await readFile(new URL(`./public/${asset[0]}`, import.meta.url));
        response.writeHead(200, { "Content-Type": asset[1]! }); response.end(body); return;
      }
      if (!url.pathname.startsWith("/api/")) { json(response, 404, { error: "Not found" }); return; }
      if (!authorized(request, token)) { json(response, 401, { error: "Open the capability URL printed by the CLI" }); return; }
      const allowed = url.pathname === "/api/sessions" ? ["cursor"]
        : ["/api/snapshot", "/api/export"].includes(url.pathname) ? ["sessionId"] : [];
      if ([...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) {
        json(response, 400, { error: "Invalid query" }); return;
      }
      const sessionId = url.searchParams.get("sessionId") ?? undefined;
      if (sessionId && !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) { json(response, 400, { error: "Invalid session" }); return; }
      if (url.pathname === "/api/snapshot" || url.pathname === "/api/export") {
        const state = await snapshot(sessionId, () => response.destroyed);
        if (sessionId && !state.selectedSession) { json(response, 404, { error: "Session not found" }); return; }
        if (url.pathname === "/api/export") response.setHeader("Content-Disposition", 'attachment; filename="session-panel.json"');
        json(response, 200, boundedSnapshot(state, MAX_RESPONSE_BYTES - 1024)); return;
      }
      if (url.pathname === "/api/topology") {
        if (topology === undefined) json(response, 404, { error: "No capture selected" });
        else if (topology === null) json(response, 422, { error: "Capture invalid or reader unavailable" });
        else json(response, 200, topology);
        return;
      }
      if (url.pathname === "/api/profile") {
        const profile = await artifacts.run(() => sessions.profile(), () => response.destroyed);
        json(response, profile ? 200 : 404, profile ?? { error: "No valid saved profile" }); return;
      }
      if (url.pathname === "/api/sessions") {
        const cursor = url.searchParams.get("cursor") ?? undefined;
        if (cursor && !/^[a-zA-Z0-9_-]{1,64}$/.test(cursor)) { json(response, 400, { error: "Invalid cursor" }); return; }
        json(response, 200, await artifacts.run(() => sessions.list(cursor), () => response.destroyed)); return;
      }
      const detail = /^\/api\/sessions\/([a-zA-Z0-9_-]{1,128})\/runs\/([a-zA-Z0-9_-]{1,128})$/.exec(url.pathname);
      if (detail) {
        const run = await artifacts.run(() => sessions.run(detail[1]!, detail[2]!), () => response.destroyed);
        json(response, run ? 200 : 404, run ?? { error: "Run not found" }); return;
      }
      if (url.pathname !== "/api/events") { json(response, 404, { error: "Not found" }); return; }
      if (streams.size >= 4) { json(response, 429, { error: "Four panel viewers already connected" }); return; }
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
      response.flushHeaders();
      // Reserve the slot before any await. One subscriber callback per tab, one shared hub.
      const unsubscribe = hub.subscribe(source => send(response, event("source", source)));
      streams.set(response, unsubscribe);
      response.once("close", () => { streams.get(response)?.(); streams.delete(response); });
      send(response, event("snapshot", boundedSnapshot(await snapshot(), MAX_FRAME_BYTES - 1024)));
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else if (error instanceof ArtifactBusyError) {
        response.setHeader("Retry-After", "1");
        json(response, 503, { error: "Artifact reader busy; retry shortly" });
      } else json(response, 500, { error: "Panel data is unavailable" });
    }
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.maxHeadersCount = 32;
  try {
    server.listen(options.port, "127.0.0.1");
    await once(server, "listening");
  } catch {
    sessions.close(); await hub.close();
    throw new AxiError("Cannot bind the local panel port", "use --port 0 or choose an unused port");
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback listener");
  authority = `127.0.0.1:${address.port}`;
  const heartbeat = setInterval(() => {
    if (!streams.size) return;
    broadcast(event("heartbeat", null));
    if (refreshing) return;
    refreshing = true;
    void artifacts.run(() => sessions.list(), () => !streams.size || closed).then(page => {
      // Lists are fetched separately when they exceed a live frame.
      let data = page;
      if (Buffer.byteLength(JSON.stringify(data)) > MAX_FRAME_BYTES - 1024) data = { ...page,
        sessions: page.sessions.map(session => ({ ...session, runs: [], truncated: session.truncated + session.runs.length })) };
      broadcast(event("sessions", data));
    }).catch(() => { broadcast(event("reset", null)); }).finally(() => { refreshing = false; });
  }, 5_000);
  let closing: Promise<void> | undefined;
  return {
    url: `http://${authority}/#token=${token}`, sessionDirectoryAvailable: sessions.available,
    sources: ["host", "processes", "gpu", ...(options.vm ? ["vm"] : [])],
    close() {
      if (closing) return closing;
      closed = true;
      artifacts.close();
      clearInterval(heartbeat);
      for (const [response, unsubscribe] of streams) { unsubscribe(); response.destroy(); }
      streams.clear();
      server.close(); server.closeAllConnections();
      sessions.close();
      closing = hub.close();
      return closing;
    },
  };
}
