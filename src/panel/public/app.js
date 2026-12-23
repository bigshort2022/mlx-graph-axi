import { HISTORY_MS, History, sourceAge, sourceStatus, series, downsample, pathFor, rankProcesses } from "./charts.js";
import { consumeToken, connectStream } from "./stream.js";
import { filterRuns, pinSet, selection } from "./admin.js";
import { showProfile } from "./profile.js";
import { showGraph } from "./topology.js";

const $ = (id) => document.getElementById(id);
const node = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
};
const formatters = [];
function number(value, digits = 1) {
  if (!Number.isFinite(value)) return "unknown";
  formatters[digits] ??= new Intl.NumberFormat(undefined, { maximumFractionDigits: digits });
  return formatters[digits].format(value);
}
const duration = (value) => value == null ? "unknown" : `${number(value / 1000)} s`;
const token = consumeToken(window.location, window.history);
const history = new History();
const sources = new Map();
let snapshot = null, snapshotAt = 0, connection = "connecting", paused = false;
let stopped = false, stopStream = () => {}, renderPending = false;
let nextCursor = null, pageCursor = null, sessionId = null, selected = null, runId = null;
let sessions = [], sessionAvailable = true, pageRequest = null;
let detail = null, detailMessage = "Select a run to load its activity evidence.", detailVersion = 0;
let sortKey = "cpuPct", descending = true, streamSnapshots = 0, runPage = 0;
const lifetime = new AbortController();
const pins = pinSet();
let selectionAvailable = false, selectionRequest = null;
const selectionUnavailable = "Selected session evidence is unavailable.";
const loading = new Set();

function message(text) { $("message").textContent = text; $("message").hidden = !text; }
class HttpError extends Error {
  constructor(status) { super("request-unavailable"); this.status = status; }
}
async function request(path, options = {}) {
  const response = await fetch(path, { ...options, signal: options.signal ?? lifetime.signal, headers: { Authorization: `Bearer ${token}` }, cache: "no-store", credentials: "omit", redirect: "error" });
  if (response.status === 401 || response.status === 403) {
    connection = "unauthorized";
    stopStream();
    renderHeader();
    throw new Error("unauthorized");
  }
  if (!response.ok) throw new HttpError(response.status);
  return response;
}
async function json(path, options) { return (await request(path, options)).json(); }
function sourceMeta(source, receivedAt, now = performance.now()) {
  return `${source.id}: ${sourceStatus(source, receivedAt, now, connection === "connected")}; age ${duration(sourceAge(source, receivedAt, now))}; interval ${duration(source.intervalMs)}; coverage ${source.coverage}; collection ${number(source.collectionMs)} ms; missed ticks ${source.missedTicks}; omitted ${source.truncated}${source.reason ? `; ${source.reason}` : ""}`;
}
function detailsList(entries) {
  const list = node("dl");
  for (const [key, value] of entries) list.append(node("dt", key), node("dd", value == null ? "unknown" : String(value)));
  return list;
}
function metricEntries(source, measured) {
  return [...Object.entries(source.metrics).map(([key, value]) => [key, `${number(measured ? value : null)} ${source.units[key] ?? "unit unspecified"}`]), ...Object.entries(source.attributes)];
}
function emptyRow(body, count, text) {
  const row = node("tr"), cell = node("td", text);
  cell.colSpan = count;
  row.append(cell); body.append(row);
}
function processCells(row) {
  const tr = node("tr");
  if (row.observer) tr.className = "observer-row";
  const identity = node("td", `${row.name ?? "Unknown identity"} (${row.pid})${row.observer ? " — observer" : ""}`);
  identity.append(node("small", row.commandLine ?? `Command ${row.commandStatus}`));
  tr.append(identity, node("td", number(row.cpuPct)), node("td", number(row.readBytesPerSec)), node("td", number(row.writeBytesPerSec)), node("td", duration(row.intervalMs)));
  return tr;
}
function containerCells(row) {
  const tr = node("tr");
  const identity = node("td", row.name ?? "Unknown container");
  identity.append(node("small", row.id));
  tr.append(identity, node("td", number(row.cpuPct)), node("td", number(row.readBytesPerSec)), node("td", number(row.writeBytesPerSec)), node("td", number(row.memoryBytes, 0)));
  return tr;
}

const chartDefinitions = [
  { id: "host", metric: "cpuBusyPct", title: "Host CPU", unit: "% busy", ceiling: () => 100 },
  { id: "host", metric: "nonFreeBytes", title: "Non-free memory", unit: "GiB", ceiling: (source) => source.metrics.totalBytes / 2 ** 30, scale: 2 ** 30 },
  { id: "gpu", metric: "deviceActivePct", title: "GPU activity", unit: "% active", ceiling: () => 100 },
];
const charts = chartDefinitions.map((definition) => {
  const figure = node("article", undefined, "instrument");
  const title = node("h3", definition.title), badge = node("span", "unknown", "badge");
  title.append(badge);
  const reading = node("p", "unknown", "reading");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 400 120"); svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("aria-hidden", "true");
  const grid = document.createElementNS(svg.namespaceURI, "path");
  grid.setAttribute("d", "M0,0H400 M0,60H400 M0,120H400"); grid.setAttribute("class", "chart-grid");
  const path = document.createElementNS(svg.namespaceURI, "path"); path.setAttribute("class", "trace");
  svg.append(grid, path);
  const axis = node("div", undefined, "chart-axis"), ceiling = node("span"), end = node("span", "now");
  axis.append(node("span", "−10 min"), ceiling, end);
  const description = node("p", "Awaiting observation", "chart-description");
  figure.append(title, reading, svg, axis, description); $("charts").append(figure);
  return { ...definition, figure, badge, reading, svg, path, description, ceilingNode: ceiling, end };
});

const runNavigation = node("div", undefined, "actions");
const runsPrevious = node("button", "Previous runs"), runsNext = node("button", "Next runs"), runRange = node("p", "", "meta");
runNavigation.hidden = true;
runNavigation.append(runsPrevious, runsNext, runRange);
$("run-detail").before(runNavigation);
runsPrevious.addEventListener("click", () => { runPage--; renderSessions(); });
runsNext.addEventListener("click", () => { runPage++; renderSessions(); });

function syncControls() {
  const frozen = paused || connection !== "connected";
  $("load-profile").disabled = frozen || loading.has("profile");
  $("inspect-capture").disabled = frozen || loading.has("topology");
  $("dependency-view").disabled = frozen;
  const disabled = frozen || !selectionAvailable;
  if ($("run-admin").disabled !== disabled) {
    $("run-admin").disabled = disabled;
    for (const button of $("run-rows").querySelectorAll("[data-pin]")) {
      button.disabled = disabled || (!pins.has(button.dataset.pin) && pins.size >= 20);
    }
  }
  $("clear-pins").disabled = !pins.size;
  const save = $("export-pins");
  // Native disabling blurs the button on every refresh. Keep keyboard focus
  // while busy; the click handler also checks the in-flight request.
  if (selectionRequest && document.activeElement === save) save.setAttribute("aria-disabled", "true");
  else {
    save.removeAttribute("aria-disabled");
    save.disabled = !pins.size || !!selectionRequest;
  }
}

// Observer freshness continues to age even when charts and session rows are frozen.
function renderHealth(now) {
  const list = $("observer-health");
  let index = 0;
  for (const { source, receivedAt } of sources.values()) {
    const status = sourceStatus(source, receivedAt, now, connection === "connected");
    const row = list.children[index++] ?? list.appendChild(node("li"));
    const text = `${source.id}: ${status} · age ${duration(sourceAge(source, receivedAt, now))} · ${number(source.collectionMs)} ms collection · ${source.missedTicks} missed · ${source.truncated} omitted`;
    if (row.textContent !== text) row.textContent = text;
    if (row.dataset.status !== status) row.dataset.status = status;
  }
  while (list.children.length > index) list.lastElementChild.remove();
}

function renderHeader() {
  $("connection").textContent = ({ connected: "Connected", connecting: "Connecting", disconnected: "Disconnected · reconnecting", unauthorized: "Access expired" })[connection];
  $("data-age").textContent = snapshot ? `Snapshot age ${duration(performance.now() - snapshotAt)}${paused ? "; display frozen" : ""}` : "Awaiting a snapshot";
  $("observer-active").textContent = snapshot ? `Observers ${snapshot.observerActive ? "active" : "paused"}; ${sessionId ? `session: ${selected?.name ?? "loading"}` : "no session selected"}` : "Observer state unknown";
  $("pause").disabled = !snapshot || connection === "unauthorized";
  $("export").disabled = !snapshot || connection === "unauthorized";
  syncControls();
  renderHealth(performance.now());
  if (connection === "unauthorized") message("Reopen the CLI URL to authorize this page. Capabilities are not stored; a full reload needs the original URL.");
}
function renderCharts(now, widths) {
  const end = history.elapsed(now);
  history.trim(end);
  for (const [index, chart] of charts.entries()) {
    const entry = sources.get(chart.id);
    if (!entry) continue;
    const { source, receivedAt } = entry;
    const status = sourceStatus(source, receivedAt, now, connection === "connected");
    chart.badge.textContent = `${chart.id} / ${status}`; chart.badge.dataset.status = status;
    const value = status === "measured" ? source.metrics[chart.metric] : null;
    chart.reading.textContent = `${number(value == null ? null : value / (chart.scale ?? 1))} ${chart.unit}`;
    const ceiling = chart.ceiling(source);
    const points = series(history.samples, chart.id, chart.metric, source.cadenceMs).map((point) => ({ x: point.x, y: point.y == null ? null : point.y / (chart.scale ?? 1) }));
    // No synthetic extension to 'now': the unmeasured tail is visibly empty.
    chart.path.setAttribute("d", pathFor(downsample(points, widths[index]), end - HISTORY_MS, end || 1, Number.isFinite(ceiling) && ceiling > 0 ? ceiling : 1, 400, 120));
    chart.ceilingNode.textContent = `0–${number(ceiling)} ${chart.unit}`;
    chart.end.textContent = paused ? "display paused" : "now";
    chart.description.textContent = `${sourceMeta(source, receivedAt, now)}. ${chart.metric === "nonFreeBytes" ? "Total minus free, not application RSS or memory pressure." : chart.id === "host" ? `${number(source.metrics.cores, 0)} logical cores; normalized 0–100%.` : `Clock ${number(status === "measured" ? source.metrics.meanMHz : null)} MHz; unsupported fields remain unknown.`}`;
  }
}
function renderSources(now) {
  const fragment = document.createDocumentFragment();
  for (const { source, receivedAt } of sources.values()) {
    const article = node("article", undefined, "source");
    const measured = sourceStatus(source, receivedAt, now, connection === "connected") === "measured";
    article.append(node("h3", source.id), node("p", sourceMeta(source, receivedAt, now)), node("p", `Observed ${source.observedAt ?? "unknown"}; nominal cadence ${duration(source.cadenceMs)}; host observer PIDs ${source.observerPids.join(", ") || "unknown"}`), detailsList(metricEntries(source, measured)));
    if (source.gpuUsers) {
      article.append(node("h3", "GPU users reported by status"));
      const users = node("ul");
      for (const user of source.gpuUsers.slice(0, 100)) users.append(node("li", `${user.name ?? "Unknown identity"} (${user.pid}): ${number(measured ? user.gpuPct : null)}% GPU`));
      article.append(node("p", "Status observations, not identity-tracked host process rates. Attribution may be unknown."), users);
      if (!source.gpuUsers.length) article.append(node("p", "No GPU users reported; unknown attribution is not proof of no GPU work."));
    }
    fragment.append(article);
  }
  $("sources").replaceChildren(fragment);
}
let displayedProcesses;
function renderProcesses(now) {
  const entry = sources.get("processes");
  const body = $("process-rows");
  if (!entry) {
    displayedProcesses = undefined;
    body.replaceChildren();
    emptyRow(body, 5, "No process observations yet.");
    return;
  }
  $("process-coverage").textContent = sourceMeta(entry.source, entry.receivedAt, now);
  const status = sourceStatus(entry.source, entry.receivedAt, now, connection === "connected");
  const filter = $("process-filter").value, observers = $("show-observers").checked;
  // Each incoming source is a new object. Age can cross the stale boundary between events.
  const last = displayedProcesses;
  if (last?.entry === entry && last.status === status && last.filter === filter && last.observers === observers
      && last.sortKey === sortKey && last.descending === descending) return;
  const rows = rankProcesses(entry.source.processes ?? [], filter, sortKey, descending, observers);
  const fragment = document.createDocumentFragment();
  for (const row of rows) fragment.append(processCells(status === "measured" ? row : { ...row, cpuPct: null, readBytesPerSec: null, writeBytesPerSec: null }));
  if (!rows.length) emptyRow(fragment, 5, "No process identities match, or process observations are unavailable.");
  body.replaceChildren(fragment);
  displayedProcesses = { entry, status, filter, observers, sortKey, descending };
}
function renderGuest(now) {
  const entry = sources.get("vm"), body = $("container-rows"); body.replaceChildren();
  if (!entry) { emptyRow(body, 5, "Guest observation was not requested."); return; }
  $("guest-status").textContent = sourceMeta(entry.source, entry.receivedAt, now);
  const status = sourceStatus(entry.source, entry.receivedAt, now, connection === "connected");
  $("guest-metrics").replaceChildren(detailsList(metricEntries(entry.source, status === "measured")));
  for (const row of (entry.source.containers ?? []).slice(0, 100)) body.append(containerCells(status === "measured" ? row : { ...row, cpuPct: null, readBytesPerSec: null, writeBytesPerSec: null, memoryBytes: null }));
  if (!body.children.length) emptyRow(body, 5, "No measured guest containers. Unavailable data is not zero.");
}
function sessionState(session) { return session.state === "complete" ? `complete; verdict ${session.verdict ?? "unknown"}` : "incomplete; execution state unknown"; }
function renderSessionList() {
  const focusedSession = document.activeElement?.dataset.session;
  $("session-availability").textContent = !sessionAvailable ? "Session directory unavailable" : sessions.length ? "Persisted gate sessions" : "No persisted gate sessions yet";
  const list = document.createDocumentFragment();
  for (const session of sessions) {
    const button = node("button", session.name); button.type = "button"; button.dataset.session = session.id;
    button.setAttribute("aria-current", String(session.id === sessionId));
    button.append(node("small", sessionState(session))); list.append(button);
  }
  $("session-list").replaceChildren(list);
  if (focusedSession) for (const button of $("session-list").querySelectorAll("button")) {
    if (button.dataset.session === focusedSession) button.focus({ preventScroll: true });
  }
  $("sessions-more").hidden = !nextCursor; $("sessions-first").hidden = !pageCursor;
}
function renderSessions() {
  renderSessionList();
  const focusedRun = document.activeElement?.dataset.run;
  const focusedPin = document.activeElement?.dataset.pin;
  let restoreFocus;
  $("selected-title").textContent = selected?.name ?? (sessionId ? "Selected session" : "No session selected");
  $("session-warnings").replaceChildren(...(selected?.warnings ?? []).map((warning) => node("li", warning)));
  const body = $("run-rows"); body.replaceChildren();
  const visible = filterRuns(selected?.runs ?? [], $("run-graph").value, $("run-device").value, $("run-status").value);
  const counts = `${visible.length} matching of ${selected?.runs.length ?? 0} loaded · ${pins.size} pinned (max 20, including hidden rows)`;
  if ($("pin-count").textContent !== counts) $("pin-count").textContent = counts;
  runNavigation.hidden = visible.length <= 100;
  syncControls();
  if (!selected) {
    $("session-summary").textContent = !sessionId ? "Only persisted repeatability gates appear here, not standalone benchmarks."
      : selectionRequest ? "Loading selected session evidence." : selectionUnavailable;
    return;
  }
  const age = selected.lastEventAt ? Date.now() - Date.parse(selected.lastEventAt) : null;
  $("session-summary").textContent = `${sessionState(selected)}. Attempts observed ${selected.attemptsObserved}; results observed ${selected.resultsObserved}; expected attempts ${number(selected.expectedAttempts, 0)}. Last event age ${duration(Number.isFinite(age) ? Math.max(0, age) : null)}. ${selected.truncated} omitted records.`;
  runPage = Math.max(0, Math.min(runPage, Math.ceil(visible.length / 100) - 1));
  runsPrevious.disabled = runPage === 0;
  runsNext.disabled = (runPage + 1) * 100 >= visible.length;
  const end = Math.min(visible.length, (runPage + 1) * 100);
  runRange.textContent = `Showing runs ${runPage * 100 + 1}–${end} of ${visible.length}`;
  for (let i = runPage * 100; i < end; i++) {
    const run = visible[i];
    const row = node("tr"), cell = node("td"), button = node("button", `${run.graph} / ${run.device} / round ${run.round}`);
    button.dataset.run = run.id; button.setAttribute("aria-pressed", String(run.id === runId)); cell.append(button);
    const pinned = pins.has(run.id);
    const pin = node("button", pinned ? "Pinned" : "Pin");
    pin.type = "button"; pin.dataset.pin = run.id;
    pin.setAttribute("aria-label", `Pin round ${run.round} ${run.graph} ${run.device}`);
    pin.setAttribute("aria-pressed", String(pinned));
    pin.disabled = $("run-admin").disabled || (!pinned && pins.size >= 20);
    if (run.id === focusedRun) restoreFocus = button;
    if (run.id === focusedPin && !pin.disabled) restoreFocus = pin;
    cell.append(pin);
    const outcome = node("td", `${run.status}; ${run.label ?? "label unknown"}`);
    if (run.error) outcome.append(node("small", run.error));
    row.append(cell, outcome, node("td", number(run.medianMs, 3)), node("td", number(run.p95Ms, 3)), node("td", `${number(run.hostCpuGhz, 3)} / ${number(run.hostCpuIpc, 3)}`)); body.append(row);
  }
  if (!selected.runs.length) emptyRow(body, 5, "No recorded run outcomes available.");
  else if (!visible.length) emptyRow(body, 5, "No matching runs. Reset filters to show every loaded row.");
  if (restoreFocus) restoreFocus.focus({ preventScroll: true });
  else if (focusedRun || focusedPin) $("run-status").focus();
}
function evidenceTable(rows, containers = false) {
  const wrapper = node("div", undefined, "table-scroll"); wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "region"); wrapper.setAttribute("aria-label", containers ? "Historical containers" : "Historical processes");
  const table = node("table"), head = node("thead"), tr = node("tr"), body = node("tbody");
  for (const name of ["Identity", "CPU %", "Read B/s", "Write B/s", containers ? "Memory bytes" : "Interval"]) { const th = node("th", name); th.scope = "col"; tr.append(th); }
  head.append(tr);
  for (const row of rows.slice(0, containers ? 100 : 200)) body.append(containers ? containerCells(row) : processCells(row));
  if (!rows.length) emptyRow(body, 5, "No identity observations in this evidence window.");
  table.append(head, body); wrapper.append(table); return wrapper;
}
function renderDetail() {
  const target = $("run-detail");
  if (!detail) { target.replaceChildren(node("p", detailMessage)); return; }
  const heading = node("h3", `${detail.run.graph} / ${detail.run.device}: historical activity evidence`);
  const warnings = node("ul", undefined, "warnings"); warnings.append(...detail.warnings.map((warning) => node("li", warning)));
  target.replaceChildren(heading, node("p", "Pre-run, timed-window and lease observations have different coverage. Wall-clock proximity is not exact causal alignment."), warnings);
  for (const window of detail.windows) {
    const section = node("section", undefined, "evidence-window");
    section.append(node("h3", window.name), node("p", `Interval ${duration(window.intervalMs)}; coverage ${window.coverage}; omitted ${window.truncated}`), detailsList(Object.entries(window.metrics).map(([key, value]) => [key, number(value)])), evidenceTable(window.processes));
    if (window.containers) section.append(evidenceTable(window.containers, true));
    target.append(section);
  }
  if (!detail.windows.length) target.append(node("p", "No activity windows are available for this run. Missing evidence does not imply idle hardware."));
}
function render() {
  renderPending = false;
  // Batch layout reads before updating the header and chart nodes.
  const widths = paused ? null : charts.map(chart => Math.max(60, chart.svg.clientWidth));
  renderHeader();
  if (paused) return;
  const now = performance.now();
  renderCharts(now, widths); renderSources(now); renderProcesses(now); renderGuest(now);
  $("truncation").textContent = snapshot ? `${snapshot.truncated} omitted snapshot records.` : "";
}
function scheduleRender() {
  if (!renderPending && !stopped) { renderPending = true; requestAnimationFrame(render); }
}
function applySnapshot(value, discontinuity, retainHistory = false) {
  snapshot = value; snapshotAt = performance.now();
  sources.clear();
  for (const source of value.sources) sources.set(source.id, { source, receivedAt: snapshotAt });
  if (retainHistory) {
    // Initial HTTP response carries full history; the first stream snapshot may be trimmed.
    const merged = new Map(history.samples.map((sample) => [`${sample.source}:${sample.elapsedMs}:${sample.status}`, sample]));
    for (const sample of value.history) merged.set(`${sample.source}:${sample.elapsedMs}:${sample.status}`, sample);
    history.reset([...merged.values()].sort((a, b) => a.elapsedMs - b.elapsedMs), snapshotAt, value.elapsedMs, false);
  } else history.reset(value.history, snapshotAt, value.elapsedMs, discontinuity);
  scheduleRender();
}
async function loadSessions(cursor = null) {
  const current = { cursor };
  pageRequest = current;
  try {
    const page = await json(`/api/sessions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (current !== pageRequest) return;
    sessions = page.sessions; nextCursor = page.nextCursor; pageCursor = cursor; sessionAvailable = page.available;
    if (!paused) renderSessionList();
  } catch {
    if (current === pageRequest && !stopped && connection !== "unauthorized") message("Session summaries are unavailable. Live observations remain separate.");
  } finally { if (current === pageRequest) pageRequest = null; }
}
function invalidateSelection() {
  selectionRequest?.controller.abort();
  selectionRequest = null;
  selectionAvailable = false;
  detailVersion++;
}
function selectSession(id) {
  invalidateSelection();
  sessionId = id; selected = null; runId = null; detail = null;
  pins.sync(null);
  detailMessage = id ? "Select a run to load its activity evidence." : "Selected session is no longer present.";
  if ($("message").textContent === selectionUnavailable) message("");
  if (id) void refreshSelection();
  if (!paused) { resetFilters(); renderSessions(); renderDetail(); }
  scheduleRender();
}
async function refreshSelection() {
  if (!sessionId || stopped || connection !== "connected") return;
  // Coalesce any burst into one trailing read. Never publish the superseded reply,
  // even if it would clear pins or report a missing session.
  if (selectionRequest) { selectionRequest.pending = true; return; }
  const current = { controller: new AbortController(), pending: false };
  selectionRequest = current;
  syncControls();
  let value, failure;
  try {
    value = await json(`/api/snapshot?sessionId=${encodeURIComponent(sessionId)}`, { signal: current.controller.signal });
  } catch (error) { failure = error; }
  if (selectionRequest !== current) return;
  selectionRequest = null;
  if (current.pending) { void refreshSelection(); return; }
  if (failure && !(failure instanceof HttpError && failure.status === 404)) {
    selectionAvailable = false;
    syncControls();
    if (!paused && !selected) $("session-summary").textContent = selectionUnavailable;
    if (connection !== "unauthorized") message(selectionUnavailable);
    return;
  }
  if (!value?.selectedSession) { selectSession(null); return; }
  if ($("message").textContent === selectionUnavailable) message("");
  const previousRun = runId && selected?.runs.find((run) => run.id === runId);
  selected = value.selectedSession;
  selectionAvailable = true;
  pins.sync(selected);
  const currentRun = runId && selected.runs.find((run) => run.id === runId);
  if (runId && !currentRun) {
    runId = null; detail = null; detailVersion++;
    detailMessage = "Selected run is no longer present in this session.";
    if (!paused) renderDetail();
  } else if (runId && JSON.stringify(previousRun) !== JSON.stringify(currentRun)) {
    void loadRun(runId);
    return;
  }
  if (!paused) renderSessions();
}
async function loadRun(id) {
  runId = id; detail = null; detailMessage = "Loading selected activity evidence…";
  if (!paused) { renderDetail(); renderSessions(); }
  const requestVersion = ++detailVersion;
  try {
    const value = await json(`/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(id)}`);
    if (requestVersion !== detailVersion) return;
    detail = value;
  } catch {
    if (requestVersion !== detailVersion) return;
    detailMessage = "Activity evidence is unavailable for this run.";
  }
  if (!paused) renderDetail();
}

$("process-filter").addEventListener("input", () => { if (!paused) renderProcesses(performance.now()); });
$("show-observers").addEventListener("change", () => { if (!paused) renderProcesses(performance.now()); });
for (const button of document.querySelectorAll("[data-sort]")) button.addEventListener("click", () => {
  descending = sortKey === button.dataset.sort ? !descending : button.dataset.sort !== "name";
  sortKey = button.dataset.sort;
  for (const other of document.querySelectorAll("[data-sort]")) other.parentElement.setAttribute("aria-sort", other === button ? descending ? "descending" : "ascending" : "none");
  if (!paused) renderProcesses(performance.now());
});
function evidenceLoader(button, target, resource, show, failure) {
  button.addEventListener("click", async () => {
    loading.add(resource); syncControls();
    target.textContent = "Reading saved evidence…";
    try {
      const data = await json(`/api/${resource}`);
      if (stopped) return;
      if (paused || connection !== "connected") target.textContent = "Load again after reconnecting and resuming.";
      else show(target, data, node, detailsList);
    } catch { target.textContent = failure; }
    finally { loading.delete(resource); syncControls(); }
  });
}
evidenceLoader($("load-profile"), $("profile-data"), "profile", showProfile, "Saved profile unavailable or invalid. Check profile.json in the session directory.");
evidenceLoader($("inspect-capture"), $("dependency-view"), "topology", showGraph, "Capture unavailable. Check --show-capture, the v1 bundle and Python.");

function resetFilters() {
  for (const id of ["run-graph", "run-device", "run-status"]) $(id).value = "";
  runPage = 0;
}
for (const id of ["run-graph", "run-device", "run-status"]) {
  $(id).addEventListener(id === "run-graph" ? "input" : "change", () => { runPage = 0; renderSessions(); });
}
$("reset-runs").addEventListener("click", () => { resetFilters(); renderSessions(); });
$("clear-pins").addEventListener("click", () => { pins.clear(); renderSessions(); });
$("pause").addEventListener("click", () => {
  paused = !paused;
  syncControls();
  $("pause").textContent = paused ? "Resume display" : "Pause display";
  $("pause").setAttribute("aria-pressed", String(paused));
  message(paused ? "Display paused. Shared collection continues; connection and source freshness are still monitored." : "");
  if (paused) runsPrevious.disabled = runsNext.disabled = true;
  else { renderSessions(); renderDetail(); }
  scheduleRender();
});
$("session-list").addEventListener("click", (event) => {
  if (paused || connection !== "connected") return;
  const button = event.target.closest("[data-session]"); if (!button) return;
  selectSession(button.dataset.session);
});
$("run-rows").addEventListener("click", (event) => {
  if (paused || connection !== "connected") return;
  const button = event.target.closest("button");
  if (button?.dataset.run) void loadRun(button.dataset.run);
  if (button?.dataset.pin && selectionAvailable) {
    pins.toggle(button.dataset.pin);
    renderSessions();
  }
});
$("sessions-more").addEventListener("click", () => { if (nextCursor) void loadSessions(nextCursor); });
$("sessions-first").addEventListener("click", () => void loadSessions());
function downloadJSON(blob, name) {
  const url = URL.createObjectURL(blob), anchor = node("a");
  anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$("export-pins").addEventListener("click", () => {
  if (selectionRequest) return;
  const data = selectionAvailable && !paused && connection === "connected" ? selection(selected, pins) : null;
  if (!data) { message("Refresh the selected session and pin current runs before exporting."); return; }
  downloadJSON(new Blob([JSON.stringify(data) + "\n"], { type: "application/json" }), "mlx-pinned-runs.json");
});
$("export").addEventListener("click", async () => {
  try {
    const response = await request(`/api/export${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`);
    downloadJSON(await response.blob(), "mlx-graph-panel.json");
  } catch { if (connection !== "unauthorized") message("Export unavailable. Reconnect before exporting current evidence."); }
});

const tick = setInterval(() => {
  scheduleRender();
  if (!paused && selected) {
    // Update only the age text through the regular session render when evidence arrives;
    // avoid replacing focused run buttons every second.
    const age = selected.lastEventAt ? Date.now() - Date.parse(selected.lastEventAt) : null;
    $("session-summary").textContent = `${sessionState(selected)}. Attempts observed ${selected.attemptsObserved}; results observed ${selected.resultsObserved}; expected attempts ${number(selected.expectedAttempts, 0)}. Last event age ${duration(Number.isFinite(age) ? Math.max(0, age) : null)}. ${selected.truncated} omitted records.`;
  }
}, 1000);
window.addEventListener("pagehide", () => { stopped = true; clearInterval(tick); stopStream(); invalidateSelection(); lifetime.abort(); }, { once: true });

async function start() {
  if (!token) { connection = "unauthorized"; renderHeader(); return; }
  await loadSessions();
  try { applySnapshot(await json("/api/snapshot"), false); }
  catch { if (connection === "unauthorized") return; message("Initial snapshot unavailable. Waiting for the authenticated stream."); }
  if (stopped) return;
  stopStream = connectStream(request, (event) => {
    if (event.type === "snapshot") {
      applySnapshot(event.data, streamSnapshots > 0, streamSnapshots === 0 && snapshot !== null);
      streamSnapshots++;
    } else if (event.type === "source") {
      const receivedAt = performance.now(), source = event.data;
      sources.set(source.id, { source, receivedAt }); history.append(source, receivedAt); scheduleRender();
    } else if (event.type === "sessions") {
      if (!pageCursor) {
        if (!pageRequest?.cursor) pageRequest = null;
        sessions = event.data.sessions; nextCursor = event.data.nextCursor; sessionAvailable = event.data.available;
        if (!paused) renderSessionList();
      }
      void refreshSelection();
    }
  }, (state) => {
    // The stream reports "connected" on every frame, not just on reconnect.
    if (state === connection) return;
    connection = state;
    if (state === "disconnected") {
      pageRequest = null;
      invalidateSelection();
      if (sessionId) {
        selected = null; detail = null;
        if (runId) detailMessage = "Waiting for selected activity evidence to refresh.";
        if (!paused) { renderSessions(); renderDetail(); }
      }
    } else if (state === "connected" && streamSnapshots > 0) {
      void loadSessions(pageCursor);
      void refreshSelection();
    }
    scheduleRender();
  });
}
void start();
