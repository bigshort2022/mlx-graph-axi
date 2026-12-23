export const HISTORY_MS = 600000;
const finite = (value) => typeof value === "number" && Number.isFinite(value);

export function sourceAge(source, receivedAt, now) {
  return finite(source.ageMs) ? Math.max(0, source.ageMs + now - receivedAt) : null;
}

export function sourceStatus(source, receivedAt, now, connected) {
  if (!connected) return "disconnected";
  if (source.status !== "measured") return source.status;
  const age = sourceAge(source, receivedAt, now);
  return age === null || age >= source.cadenceMs * 3 ? "stale" : "measured";
}

// History retains aggregate readings only, never process/container inventories.
export class History {
  samples = [];
  anchor = 0;
  receivedAt = 0;
  last = new Map();
  reset(samples, now, elapsedMs, discontinuity = false) {
    this.samples = [];
    this.last.clear();
    for (const sample of samples) {
      if (!finite(sample.elapsedMs)) continue;
      const key = `${sample.observedAt}:${sample.status}`;
      if (this.last.get(sample.source) === key) continue;
      this.samples.push(sample);
      this.last.set(sample.source, key);
    }
    this.samples.sort((a, b) => a.elapsedMs - b.elapsedMs);
    this.anchor = elapsedMs;
    this.receivedAt = now;
    if (discontinuity) {
      for (const source of this.last.keys()) this.samples.push({ source, elapsedMs: this.anchor, observedAt: "", metrics: {}, status: "stale" });
    }
    this.trim(this.anchor);
  }
  elapsed(now) { return this.anchor + Math.max(0, now - this.receivedAt); }
  append(source, now) {
    const key = `${source.observedAt}:${source.status}`;
    if (this.last.get(source.id) === key) return;
    this.last.set(source.id, key);
    const elapsedMs = this.elapsed(now);
    this.samples.push({ source: source.id, observedAt: source.observedAt, elapsedMs, status: source.status, metrics: source.metrics });
    this.trim(elapsedMs);
  }
  trim(now) {
    let first = 0;
    while (first < this.samples.length && this.samples[first].elapsedMs < now - HISTORY_MS) first++;
    if (first) this.samples.splice(0, first);
    if (this.samples.length > 4800) this.samples.splice(0, this.samples.length - 4800);
  }
}

export function series(samples, source, metric, cadenceMs) {
  const result = [];
  let previous = null;
  for (const sample of samples) {
    if (sample.source !== source) continue;
    if (previous !== null && sample.elapsedMs - previous > cadenceMs * 3) {
      result.push({ x: previous + cadenceMs * 3, y: null });
    }
    const value = sample.metrics[metric];
    result.push({ x: sample.elapsedMs, y: sample.status === "measured" && finite(value) ? value : null });
    previous = sample.elapsedMs;
  }
  return result;
}

// Reduce each uninterrupted segment separately: no bucket can bridge a gap.
// First/last and bucket extrema survive; the retained input is already bounded.
export function downsample(points, budget) {
  if (points.length <= budget) return points;
  const result = [];
  const bucketSize = Math.max(1, Math.ceil(points.length / Math.max(1, budget / 4)));
  let segment = [];
  function flush() {
    for (let start = 0; start < segment.length; start += bucketSize) {
      const end = Math.min(segment.length, start + bucketSize);
      let min = start, max = start;
      for (let i = start + 1; i < end; i++) {
        if (segment[i].y < segment[min].y) min = i;
        if (segment[i].y > segment[max].y) max = i;
      }
      for (const index of [...new Set([start, min, max, end - 1])].sort((a, b) => a - b)) result.push(segment[index]);
    }
    segment = [];
  }
  for (const point of points) {
    if (point.y === null) { flush(); result.push(point); }
    else segment.push(point);
  }
  flush();
  return result;
}

export function pathFor(points, start, end, ceiling, width, height) {
  let path = "", drawing = false;
  for (const point of points) {
    if (point.y === null || point.x < start || point.x > end) { drawing = false; continue; }
    const x = (point.x - start) / Math.max(1, end - start) * width;
    const y = height - Math.max(0, Math.min(ceiling, point.y)) / Math.max(1, ceiling) * height;
    path += `${drawing ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`;
    // A zero-length line gives an isolated observation a visible round cap.
    if (!drawing) path += `L${x.toFixed(2)},${y.toFixed(2)}`;
    drawing = true;
  }
  return path;
}

export function rankProcesses(rows, filter, key, descending, observers) {
  const query = filter.trim().toLocaleLowerCase();
  return rows.filter((row) => (observers || !row.observer) && `${row.name ?? ""} ${row.commandLine ?? ""} ${row.pid}`.toLocaleLowerCase().includes(query))
    .sort((a, b) => {
      const left = a[key], right = b[key];
      if (left == null) return right == null ? a.pid - b.pid : 1;
      if (right == null) return -1;
      const order = typeof left === "string" ? left.localeCompare(right) : left - right;
      return (descending ? -order : order) || a.pid - b.pid;
    }).slice(0, 200);
}
