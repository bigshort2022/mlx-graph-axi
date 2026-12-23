import { CADENCE, GpuCollector, HostCollector, NativeCollector, openSharedGpu } from "./collectors.js";
import { HISTORY_MS, unavailableSource, type SourceId, type SourceState, type TelemetrySample } from "./protocol.js";

type Listener = (source: SourceState) => void;
const IDS: SourceId[] = ["host", "processes", "gpu", "vm"];

/** One collector set, regardless of viewer count. Histories use the monotonic clock. */
export class TelemetryHub {
  private readonly host = new HostCollector();
  private readonly gpu: GpuCollector;
  private readonly native: NativeCollector;
  private readonly listeners = new Set<Listener>();
  private readonly sources = new Map<SourceId, SourceState>();
  private readonly observed = new Map<SourceId, number>();
  private readonly due = new Map<SourceId, number>();
  private readonly inFlight = new Set<SourceId>();
  private readonly jobs = new Set<Promise<void>>();
  private history: TelemetrySample[] = [];
  private readonly epoch = performance.now();
  private timer?: NodeJS.Timeout;
  private grace?: NodeJS.Timeout;
  private active = false;
  private closed = false;
  private generation = 0;
  private nativeBusy = false;
  private closing?: Promise<void>;

  constructor(private options: { python?: string; vm?: boolean; sharedGpu?: boolean } = {}) {
    this.gpu = new GpuCollector(options.sharedGpu ? openSharedGpu : undefined);
    this.native = new NativeCollector(options);
    for (const id of IDS) this.sources.set(id, { ...unavailableSource(id, CADENCE[id], id === "vm" && !options.vm ? "not_requested" : "no_subscribers"),
      status: id === "vm" && !options.vm ? "unavailable" : "paused" });
  }

  subscribe(listener: Listener): () => void {
    if (this.closed) return () => {};
    // Each call is a distinct subscription even when the callback is shared.
    const subscription: Listener = source => listener(source);
    this.listeners.add(subscription);
    if (this.grace) { clearTimeout(this.grace); this.grace = undefined; }
    if (!this.active) this.resume();
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false; this.listeners.delete(subscription);
      if (!this.listeners.size && !this.closed) this.grace = setTimeout(() => { this.grace = undefined; this.pause(); }, 10_000);
    };
  }

  private resume(): void {
    this.active = true;
    const generation = ++this.generation;
    const job = (async () => {
      // A paused in-flight observation is discarded; reset avoids rates spanning the gap.
      await Promise.all([...this.jobs]);
      if (!this.active || this.closed || generation !== this.generation) return;
      await this.native.reset();
      if (!this.active || this.closed || generation !== this.generation) return;
      this.host.reset();
      const start = performance.now();
      for (const id of IDS) {
        // The Python inventory scan used to compete with every GPU helper startup.
        // Keep both native sources on their own phase, after the 300 ms GPU window.
        this.due.set(id, start + (id === "processes" ? 500 : id === "vm" ? 750 : 0));
        if (id !== "vm" || this.options.vm) this.publish(unavailableSource(id, CADENCE[id], "warming_up"));
      }
      this.tick();
    })();
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job));
  }

  private pause(): void {
    if (this.listeners.size || !this.active) return;
    this.active = false; this.generation++;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    // Resume waits for the previous reader to exit, even if a viewer immediately reconnects.
    const release = this.gpu.pause();
    this.jobs.add(release);
    void release.finally(() => this.jobs.delete(release));
    for (const id of IDS) {
      if (id === "vm" && !this.options.vm) continue;
      this.publish({ ...this.sources.get(id)!, status: "paused", reason: "no_subscribers",
        metrics: Object.fromEntries(Object.keys(this.sources.get(id)!.metrics).map(key => [key, null])) });
    }
  }

  private trim(now: number): void {
    const cutoff = now - this.epoch - HISTORY_MS;
    let count = 0;
    while (count < this.history.length && this.history[count]!.elapsedMs < cutoff) count++;
    if (count) this.history.splice(0, count);
  }

  private publish(source: SourceState, success = false): void {
    const now = performance.now();
    if (success) this.observed.set(source.id, now);
    const observed = this.observed.get(source.id);
    source = { ...source, ageMs: observed === undefined ? null : Math.max(0, now - observed) };
    this.sources.set(source.id, source);
    this.trim(now);
    this.history.push({ observedAt: new Date().toISOString(), elapsedMs: now - this.epoch,
      source: source.id, status: source.status, metrics: source.metrics });
    for (const listener of this.listeners) {
      try { listener(source); } catch { /* A viewer must not interrupt shared sampling. */ }
    }
  }

  private tick(): void {
    if (!this.active || this.closed) return;
    const now = performance.now();
    this.trim(now);
    let next = Infinity;
    for (const id of IDS) {
      if (id === "vm" && !this.options.vm) continue;
      const previous = this.sources.get(id)!;
      const observed = this.observed.get(id);
      if (previous.status === "measured" && observed !== undefined && now - observed >= 3 * CADENCE[id]) {
        this.publish({ ...previous, status: "stale", reason: "observation_late",
          metrics: Object.fromEntries(Object.keys(previous.metrics).map(key => [key, null])) });
      }
      const due = this.due.get(id)!;
      if (now < due) {
        next = Math.min(next, due);
        continue;
      }
      const missed = Math.floor((now - due) / CADENCE[id]);
      const following = due + (missed + 1) * CADENCE[id];
      this.due.set(id, following);
      next = Math.min(next, following);
      const native = id === "processes" || id === "vm";
      if (this.inFlight.has(id) || (native && this.nativeBusy)) {
        const state = this.sources.get(id)!;
        this.sources.set(id, { ...state, missedTicks: state.missedTicks + missed + 1 });
        continue;
      }
      this.inFlight.add(id);
      if (native) this.nativeBusy = true;
      const generation = this.generation;
      const job = (async () => {
        let source: SourceState;
        try {
          source = id === "host" ? this.host.sample() : id === "gpu" ? await this.gpu.sample() : await this.native.sample(id);
          if (source.processes && this.gpu.observerPid) {
            const observer = source.processes.find(row => row.pid === this.gpu.observerPid);
            if (observer) observer.observer = true;
          }
        } catch { source = unavailableSource(id, CADENCE[id], "source_unavailable"); }
        if (this.active && !this.closed && generation === this.generation) {
          source.missedTicks = this.sources.get(id)!.missedTicks + missed;
          this.publish(source, source.status === "measured");
        }
      })().finally(() => { this.inFlight.delete(id); if (native) this.nativeBusy = false; });
      this.jobs.add(job);
      void job.finally(() => this.jobs.delete(job));
    }
    // Wake at the next absolute deadline, not at the next multiple of a polling interval.
    if (this.active && !this.closed) {
      this.timer = setTimeout(() => this.tick(), Math.max(1, Math.ceil(next - performance.now())));
    }
  }

  snapshot(): { elapsedMs: number; sources: SourceState[]; history: TelemetrySample[]; observerActive: boolean } {
    const now = performance.now();
    this.trim(now);
    return { elapsedMs: now - this.epoch, sources: [...this.sources.values()].map(source => {
      const observed = this.observed.get(source.id);
      return { ...source, ageMs: observed === undefined ? null : Math.max(0, now - observed) };
    }), history: this.history.slice(), observerActive: this.active };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true; this.active = false; this.generation++;
    this.listeners.clear();
    clearTimeout(this.timer);
    clearTimeout(this.grace);
    this.closing = (async () => {
      await Promise.all([this.native.close(), this.gpu.close()]);
      await Promise.all([...this.jobs]);
    })();
    return this.closing;
  }
}
