import { sanitize } from './commands.js';

type Scan = {
  data: BigUint64Array;
  listed: number;
  unreadable: number;
  scanTruncated: number;
};

type Metadata = {
  name: string | null;
  argv: string[] | null;
  status: 'captured' | 'unavailable' | 'pid-reused' | 'exited';
};

export type Bridge = {
  scan(): Scan;
  metadata(pid: number, start: bigint): Metadata;
};

type SafeMetadata = {
  name: string | null;
  commandLine: string | null;
  commandStatus: Metadata['status'];
};

type Cached = {
  key: string;
  value: SafeMetadata;
  older: Cached | undefined;
  newer: Cached | undefined;
};

type Ranked = {
  pid: number; offset: number; prior: number; seen: number;
  intervalNs: number | null; cpuPct: number | null;
};
type Snapshot = { data: BigUint64Array; at: number };

// Native records start with PID. Keep offsets into one buffer rather than one typed-array view per PID.
const START = 1, TIME = 2, CPU = 3, READ = 4, WRITE = 5, PAGEINS = 6, STRIDE = 7;
const DISPLAY_LIMIT = 200;
const CACHE_LIMIT = 1024;

function rank(row: Ranked, data: BigUint64Array, previous: Snapshot | undefined): void {
  const { offset, prior } = row;
  if (previous && prior >= 0) {
    const old = previous.data;
    if (data[offset + START] === old[prior + START] && data[offset + TIME]! > old[prior + TIME]! &&
        data[offset + CPU]! >= old[prior + CPU]! && data[offset + READ]! >= old[prior + READ]! &&
        data[offset + WRITE]! >= old[prior + WRITE]! && data[offset + PAGEINS]! >= old[prior + PAGEINS]!) {
      // Subtract while still unsigned 64-bit values: absolute counters can exceed Number precision.
      const intervalNs = Number(data[offset + TIME]! - old[prior + TIME]!);
      const cpuPct = Number(data[offset + CPU]! - old[prior + CPU]!) * 100 / intervalNs;
      row.intervalNs = intervalNs;
      row.cpuPct = cpuPct;
      return;
    }
  }
  row.intervalNs = null;
  row.cpuPct = null;
}

export class Observer {
  private previous: Snapshot | undefined;
  private readonly byPid = new Map<number, Ranked>();
  private readonly ranked: Ranked[] = [];
  private generation = 0;
  private readonly cache = new Map<string, Cached>();
  private oldest: Cached | undefined;
  private newest: Cached | undefined;

  reset(): void {
    this.previous = undefined;
    this.byPid.clear();
    this.ranked.length = 0;
  }

  private metadata(key: string, pid: number, start: bigint, lookup: Bridge['metadata']): SafeMetadata {
    // Refresh recency without deleting and reinserting every displayed identity:
    // those Map tombstones otherwise force repeated backing-store allocations.
    let entry = this.cache.get(key);
    if (entry) {
      if (entry === this.newest) return entry.value;
      if (entry.older) entry.older.newer = entry.newer;
      else this.oldest = entry.newer;
      entry.newer!.older = entry.older;
    } else {
      const { name, argv, status } = lookup(pid, start);
      const value = { name, commandLine: argv ? sanitize(argv) : null, commandStatus: status };
      if (this.cache.size === CACHE_LIMIT) {
        this.cache.delete(this.oldest!.key);
        this.oldest = this.oldest!.newer!;
        this.oldest.older = undefined;
      }
      entry = { key, value, older: undefined, newer: undefined };
      this.cache.set(key, entry);
    }
    entry.older = this.newest;
    entry.newer = undefined;
    if (this.newest) this.newest.newer = entry;
    else this.oldest = entry;
    this.newest = entry;
    return entry.value;
  }

  sample(scan: Scan, metadata: Bridge['metadata']) {
    const at = performance.now();
    const { data, listed, unreadable, scanTruncated } = scan;
    if (data.length % STRIDE !== 0) throw new Error('invalid counter stride');

    const { previous, byPid, ranked } = this;
    const generation = ++this.generation;
    // Keep the PID index across scans. A duplicate PID replaces the current
    // offset but must still be compared with the last scan, not this one.
    for (let offset = 0; offset < data.length; offset += STRIDE) {
      const pid = Number(data[offset]!);
      let row = byPid.get(pid);
      if (!row) {
        row = { pid, offset, prior: -1, seen: generation, intervalNs: null, cpuPct: null };
        byPid.set(pid, row);
      } else {
        if (row.seen !== generation) row.prior = row.offset;
        row.seen = generation;
        row.offset = offset;
      }
      rank(row, data, previous);
    }

    // Prune gaps before ranking. Hidden rows still contribute observer CPU and next-scan baselines.
    let count = 0;
    for (const row of byPid.values()) {
      if (row.seen !== generation) byPid.delete(row.pid);
      else ranked[count++] = row;
    }
    ranked.length = count;
    ranked.sort((a, b) => (b.cpuPct ?? -1) - (a.cpuPct ?? -1) || a.pid - b.pid);
    if (ranked.length > DISPLAY_LIMIT) ranked.length = DISPLAY_LIMIT;
    const processes = ranked.map(({ pid, offset, prior, intervalNs, cpuPct }) => {
      const start = data[offset + START]!;
      const startId = String(start);
      const safe = this.metadata(`${pid}:${startId}`, pid, start, metadata);
      let readBytesPerSec: number | null = null;
      let writeBytesPerSec: number | null = null;
      if (previous && intervalNs !== null) {
        readBytesPerSec = Number(data[offset + READ]! - previous.data[prior + READ]!) * 1e9 / intervalNs;
        writeBytesPerSec = Number(data[offset + WRITE]! - previous.data[prior + WRITE]!) * 1e9 / intervalNs;
      }
      return {
        pid, startId, ...safe, cpuPct, intervalMs: intervalNs === null ? null : intervalNs / 1e6,
        readBytesPerSec, writeBytesPerSec, observer: pid === process.pid,
      };
    });

    this.previous = { data, at };
    return {
      version: 1, ok: true, id: 'processes', status: 'measured', observerPids: [process.pid],
      intervalMs: previous ? at - previous.at : null,
      metrics: { observerCpuPct: byPid.get(process.pid)?.cpuPct ?? null },
      attributes: { listed, readable: byPid.size, unreadable, scanTruncated },
      processes, truncated: byPid.size - processes.length,
    };
  }
}
