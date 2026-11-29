// Pure recipe functions for the pilot corpus (specs/corpus.md). No I/O.

/** Fields of `inspect` that the manifest pins for every buildable graph. */
export const INSPECT_FIELDS = [
  "nodes", "edges", "features", "isolatedNodes", "selfLoops", "duplicateEdges", "benchmarkEligible", "benchmarkReasons",
];

/**
 * Shortest decimal (fewest significant digits) that converts to exactly the
 * same float32 as `value`. The worker computes in float32, so this text is
 * equivalent input for every corpus measurement.
 */
export function float32Text(value) {
  const target = Math.fround(value);
  if (!Number.isFinite(target)) throw new RangeError(`${value} does not stay finite as float32`);
  if (Object.is(target, -0)) return "-0";
  for (let digits = 1; digits <= 9; digits++) {
    const text = String(Number(target.toPrecision(digits)));
    if (Math.fround(Number(text)) === target) return text;
  }
  // Nine significant digits always identify a float32.
  throw new Error(`no float32-identical text for ${value}`);
}

/** Union of every edge and its reverse, without duplicates or self-loops, sorted by source then destination. */
export function symmetrize(sources, destinations) {
  const pairs = [];
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    const destination = destinations[i];
    if (source !== destination) pairs.push([source, destination], [destination, source]);
  }
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [[], []];
  for (const [source, destination] of pairs) {
    const last = out[0].length - 1;
    if (last >= 0 && out[0][last] === source && out[1][last] === destination) continue;
    out[0].push(source);
    out[1].push(destination);
  }
  return out;
}

function lines(text) {
  return text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

function integer(cell, what) {
  const value = Number(cell);
  if (!Number.isInteger(value)) throw new Error(`${what}: not an integer: ${JSON.stringify(cell)}`);
  return value;
}

/**
 * TU dataset as one disjoint-union graph: nodes in graph_indicator order,
 * one-hot node labels over all of the dataset's labels, edges in file order.
 * `graphs` keeps graphs 1..graphs; null keeps every graph.
 */
export function tuUnion(texts, graphs) {
  const indicator = lines(texts.graph_indicator).map((cell) => integer(cell, "graph_indicator"));
  const labels = lines(texts.node_labels).map((cell) => integer(cell, "node_labels"));
  if (indicator.length !== labels.length) {
    throw new Error(`graph_indicator has ${indicator.length} rows but node_labels has ${labels.length}`);
  }
  const classes = [...new Set(labels)].sort((a, b) => a - b);
  const index = new Map();
  const rows = [];
  for (let node = 0; node < indicator.length; node++) {
    if (graphs !== null && indicator[node] > graphs) continue;
    index.set(node, rows.length);
    rows.push(classes.map((label) => (label === labels[node] ? "1" : "0")).join(","));
  }
  const sources = [];
  const destinations = [];
  for (const line of lines(texts.A)) {
    const [a, b] = line.split(",").map((cell) => integer(cell.trim(), "A") - 1);
    const source = index.get(a);
    const destination = index.get(b);
    if (source === undefined || destination === undefined) continue;
    sources.push(source);
    destinations.push(destination);
  }
  return { numNodes: rows.length, sources, destinations, rows };
}

/**
 * Splits the Elliptic transaction graph into one graph per time step.
 * Feature lines must all be added before edge lines.
 */
export function createEllipticCollector({ firstFeature = 2, lastFeature = 94 } = {}) {
  const where = new Map();
  const byStep = new Map();
  return {
    addFeatureLine(line) {
      const cells = line.trim().split(",");
      if (cells.length <= lastFeature) throw new Error(`feature row ${cells[0]} has ${cells.length} columns`);
      const step = integer(cells[1], `time step of ${cells[0]}`);
      let graph = byStep.get(step);
      if (!graph) byStep.set(step, (graph = { numNodes: 0, sources: [], destinations: [], rows: [] }));
      if (where.has(cells[0])) throw new Error(`transaction ${cells[0]} appears twice`);
      where.set(cells[0], [step, graph.numNodes]);
      graph.numNodes++;
      graph.rows.push(cells.slice(firstFeature, lastFeature + 1).map((cell) => float32Text(Number(cell))).join(","));
    },
    addEdgeLine(line) {
      const [a, b] = line.trim().split(",");
      if (a === "txId1") return;
      const from = where.get(a);
      const to = where.get(b);
      if (!from || !to) throw new Error(`edge ${a},${b} names an unknown transaction`);
      if (from[0] !== to[0]) throw new Error(`edge ${a},${b} crosses time step ${from[0]} and ${to[0]}`);
      const graph = byStep.get(from[0]);
      graph.sources.push(from[1]);
      graph.destinations.push(to[1]);
    },
    steps() {
      return [...byStep.entries()].sort((a, b) => a[0] - b[0]);
    },
  };
}

/** Compact single-line graph input v1, keys in specified order, no trailing newline. */
export function serializeGraph({ numNodes, sources, destinations, rows }) {
  return `{"schema_version":1,"num_nodes":${numNodes},"edge_index":[[${sources.join(",")}],[${destinations.join(",")}]],` +
    `"node_features":[${rows.map((row) => `[${row}]`).join(",")}]}`;
}

function show(value) {
  if (value === undefined) return "none";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Lists each difference between a manifest graph entry and a build result. */
export function compareGraph(expected, actual) {
  const mismatches = [];
  for (const key of ["sha256", "bytes"]) {
    if (expected[key] !== actual[key]) mismatches.push(`${key}: expected ${show(expected[key])}, got ${show(actual[key])}`);
  }
  if (expected.error !== undefined || actual.error !== undefined) {
    if (expected.error !== actual.error) mismatches.push(`error: expected ${show(expected.error)}, got ${show(actual.error)}`);
    return mismatches;
  }
  for (const key of INSPECT_FIELDS) {
    const want = expected.inspect?.[key];
    const got = actual.inspect?.[key];
    if (JSON.stringify(want) !== JSON.stringify(got)) mismatches.push(`inspect.${key}: expected ${show(want)}, got ${show(got)}`);
  }
  return mismatches;
}

/** Largest allowed (max − min) / min of a graph's in-band per-process medians (specs/corpus.md). */
export const MAX_SPREAD = 0.2;
/** A run is in band when its host clock (and, on CPU, its IPC) is at least this fraction of its group's best. */
export const HOST_CPU_BAND = 0.9;
/** In-band runs a graph needs before its spread is judged. */
export const MIN_JUDGED = 3;

function byGraphAndDevice(runs) {
  const groups = new Map();
  for (const run of runs) {
    const key = `${run.graph}\u0000${run.device}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  return [...groups.values()];
}

/**
 * Copies of runs with `inBand`: a completed run whose hostCpuGhz (and, for CPU runs, hostCpuIpc) is within
 * HOST_CPU_BAND of the best completed run of the same graph and device. Unmeasured values are out of band.
 * GPU runs ignore IPC: on the GPU path it varies ~1.25x between runs without changing speed (specs/corpus.md).
 */
export function withHostCpuBand(runs) {
  const marked = new Map();
  for (const group of byGraphAndDevice(runs)) {
    const completed = group.filter((run) => run.error === undefined);
    const bestGhz = Math.max(...completed.map((run) => run.hostCpuGhz ?? 0));
    const bestIpc = Math.max(...completed.map((run) => run.hostCpuIpc ?? 0));
    for (const run of group) {
      const clockInBand = run.hostCpuGhz != null && run.hostCpuGhz >= HOST_CPU_BAND * bestGhz;
      const ipcInBand = run.device === "gpu" || (run.hostCpuIpc != null && run.hostCpuIpc >= HOST_CPU_BAND * bestIpc);
      marked.set(run, run.error === undefined && clockInBand && ipcInBand);
    }
  }
  return runs.map((run) => ({ ...run, inBand: marked.get(run) }));
}

/**
 * Repeatability verdict per graph and device. Every run counts for its label: a run that is not clean
 * or a failed process fails the verdict and is never dropped. The spread is judged on in-band runs only.
 */
export function repeatabilityVerdicts(runs, expectedRuns) {
  return byGraphAndDevice(withHostCpuBand(runs)).map((group) => {
    const completed = group.filter((run) => run.error === undefined);
    const judged = completed.filter((run) => run.inBand);
    const labels = {};
    for (const run of completed) labels[run.label] = (labels[run.label] ?? 0) + 1;
    const medians = judged.map((run) => run.medianMs);
    const minMs = medians.length > 0 ? Math.min(...medians) : null;
    const maxMs = medians.length > 0 ? Math.max(...medians) : null;
    const spread = medians.length > 0 ? Math.round(((maxMs - minMs) / minMs) * 1e4) / 1e4 : null;
    const reasons = [];
    if (completed.length !== expectedRuns) reasons.push(`${completed.length} of ${expectedRuns} runs completed`);
    for (const run of group) if (run.error !== undefined) reasons.push(run.error);
    const notClean = completed.length - (labels.clean ?? 0);
    if (notClean > 0) reasons.push(`${notClean} run(s) not clean`);
    if (judged.length < MIN_JUDGED) {
      reasons.push(`${judged.length} of ${completed.length} runs within ${Math.round((1 - HOST_CPU_BAND) * 100)}% of the best host CPU; ${MIN_JUDGED} needed`);
    }
    if (spread !== null && spread > MAX_SPREAD) {
      reasons.push(`median spread ${(spread * 100).toFixed(1)}% exceeds ${MAX_SPREAD * 100}%`);
    }
    return {
      graph: group[0].graph, device: group[0].device, runs: completed.length, judged: judged.length,
      outOfBand: completed.length - judged.length, labels, minMs, maxMs, spread, pass: reasons.length === 0, reasons,
    };
  });
}
