export function filterRuns(runs, graph, device, status) {
  const query = graph.trim().toLowerCase();
  if (!query && !device && !status) return runs;
  return runs.filter(run => (!device || run.device === device)
    && (!status || run.status === status)
    && (!query || run.graph.toLowerCase().includes(query)));
}

export function pinSet() {
  let owner = null;
  const ids = new Set();
  return {
    get owner() { return owner; },
    get size() { return ids.size; },
    has(id) { return ids.has(id); },
    clear() { ids.clear(); },
    toggle(id) {
      if (!ids.delete(id) && ids.size < 20) ids.add(id);
    },
    sync(session) {
      const next = session?.id ?? null;
      if (owner !== next) {
        owner = next;
        ids.clear();
      }
      if (!session || !ids.size) return;
      // Track at most twenty candidates, not the entire session history.
      const missing = new Set(ids);
      for (const run of session.runs) {
        missing.delete(run.id);
        if (!missing.size) return;
      }
      for (const id of missing) ids.delete(id);
    },
  };
}

export function selection(session, pins) {
  if (!session || pins.owner !== session.id || !pins.size) return null;
  const runs = [];
  for (const run of session.runs) {
    if (!pins.has(run.id)) continue;
    runs.push({
      id: run.id, graph: run.graph, device: run.device, round: run.round,
      status: run.status, label: run.label, medianMs: run.medianMs, p95Ms: run.p95Ms,
    });
  }
  if (runs.length !== pins.size) return null;
  return {
    version: 1, sessionId: session.id, state: session.state, verdict: session.verdict,
    lastEventAt: session.lastEventAt, omitted: session.truncated, runs,
  };
}
