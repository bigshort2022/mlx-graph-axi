import assert from 'node:assert/strict';
import test from 'node:test';
import { Observer } from '../../.corpus/ts-observer/observer.js';

const base = 2n ** 60n;
const row = (pid, { start = base, time = base, cpu = base, read = base, write = base, pages = base } = {}) =>
  [BigInt(pid), start, time, cpu, read, write, pages];
const frame = rows => ({
  data: BigUint64Array.from(rows.flat()), listed: rows.length + 1, unreadable: 1, scanTruncated: 0,
});
const metadata = () => ({ name: 'python', argv: ['python', '/synthetic/a.py'], status: 'captured' });
const unavailable = () => ({ name: null, argv: null, status: 'unavailable' });
const rates = r => [r.cpuPct, r.intervalMs, r.readBytesPerSec, r.writeBytesPerSec];
const unknown = [null, null, null, null];

test('subtracts exact counters per process; equal CPU ranks by PID, idle before unknown', () => {
  const observer = new Observer();
  const first = observer.sample(frame([row(9), row(3), row(7)]), metadata);
  assert.equal(first.intervalMs, null);
  for (const r of first.processes) assert.deepEqual(rates(r), unknown);
  const result = observer.sample(frame([
    row(9, { time: base + 7n, cpu: base + 21n, read: base + 7n, write: base + 14n }),
    row(7, { time: base + 3n }),
    row(1),
    row(3, { time: base + 2n, cpu: base + 6n }),
  ]), metadata);
  assert.deepEqual(result.processes.map(r => r.pid), [3, 9, 7, 1]);
  assert.deepEqual(rates(result.processes[1]), [300, 7e-6, 1e9, 2e9]);
  assert.deepEqual(rates(result.processes[2]), [0, 3e-6, 0, 0]);
  assert.deepEqual(rates(result.processes[3]), unknown);
  assert.equal(JSON.parse(JSON.stringify(result)).processes[0].startId, String(base));
});

test('a new start identity never inherits rates or metadata, even one tick apart', () => {
  const observer = new Observer();
  observer.sample(frame([row(2)]), metadata);
  const replacement = row(2, { start: base + 1n, time: base + 1n, cpu: base + 5n });
  const [r] = observer.sample(frame([replacement]), (pid, start) => {
    assert.equal(pid, 2);
    assert.equal(start, base + 1n);
    return unavailable();
  }).processes;
  assert.deepEqual(rates(r), unknown);
  assert.equal(r.startId, String(base + 1n));
  assert.deepEqual([r.name, r.commandLine, r.commandStatus], [null, null, 'unavailable']);
});

test('nonpositive time or any counter rollover invalidates the entire interval, then rebases', () => {
  for (const change of [{ time: base }, { time: base - 1n }, { cpu: 0n }, { read: 0n }, { write: 0n }, { pages: 0n }]) {
    const observer = new Observer();
    observer.sample(frame([row(5)]), unavailable);
    const reset = { time: base + 1n, ...change };
    const [bad] = observer.sample(frame([row(5, reset)]), unavailable).processes;
    assert.deepEqual(rates(bad), unknown);
    const [next] = observer.sample(frame([row(5, { ...reset, time: reset.time + 1n })]), unavailable).processes;
    assert.deepEqual(rates(next), [0, 1e-6, 0, 0]);
  }
});

test('promotes hidden counters, bounds metadata work and counts offscreen observer CPU', () => {
  const observer = new Observer();
  const ids = Array.from({ length: 204 }, (_, i) => process.pid + 1 + i);
  const promoted = ids.at(-1);
  const lookups = new Set();
  const lookup = pid => {
    lookups.add(pid);
    return metadata();
  };
  const first = observer.sample(frame([row(process.pid), ...ids.map(pid => row(pid))]), lookup);
  assert.equal(first.metrics.observerCpuPct, null);
  assert.ok(first.processes[0].observer);
  assert.ok(first.observerPids.length === 1 && first.observerPids[0] === process.pid);
  assert.equal(lookups.size, 200);
  assert.ok(!lookups.has(promoted));
  lookups.clear();
  const result = observer.sample({ ...frame([
    row(process.pid, { time: base + 100n, cpu: base + 1n }),
    ...ids.map(pid => row(pid, { time: base + 100n, cpu: base + (pid === promoted ? 900n : 10n), read: base + 2n })),
  ]), scanTruncated: 1 }, lookup);
  assert.equal(result.metrics.observerCpuPct, 1);
  assert.ok(result.processes.every(r => !r.observer));
  assert.equal(result.processes.length, 200);
  assert.equal(result.truncated, 5);
  assert.deepEqual(result.attributes, { listed: 206, readable: 205, unreadable: 1, scanTruncated: 1 });
  assert.ok(result.processes[0].pid === promoted && result.processes.at(-1).pid === ids[198]);
  assert.deepEqual(rates(result.processes[0]), [900, 0.0001, 2e7, 0]);
  assert.equal(result.processes[0].commandLine, 'python a.py');
  assert.equal(result.processes[0].commandStatus, 'captured');
  assert.ok(lookups.size === 1 && lookups.has(promoted));
});

test('gaps discard old counters; resume starts with unknown observer and row rates', () => {
  const observer = new Observer();
  const sample = t => observer.sample(frame([row(process.pid, { time: base + t })]), unavailable);
  sample(0n);
  assert.equal(sample(1n).metrics.observerCpuPct, 0);
  const missing = observer.sample(frame([]), unavailable);
  assert.equal(missing.metrics.observerCpuPct, null);
  assert.deepEqual(missing.processes, []);
  assert.deepEqual(rates(sample(2n).processes[0]), unknown);
  assert.equal(sample(3n).metrics.observerCpuPct, 0);
  observer.reset();
  const resumed = sample(4n);
  assert.equal(resumed.intervalMs, null);
  assert.equal(resumed.metrics.observerCpuPct, null);
  assert.deepEqual(rates(resumed.processes[0]), unknown);
});

test('metadata cache evicts cold identities but refreshes frequently visible ones', () => {
  const observer = new Observer();
  observer.sample(frame([row(1), row(2)]), metadata);
  for (let i = 0; i < 6; i++) {
    const batch = Array.from({ length: 190 }, (_, j) => row(3 + 190 * i + j));
    observer.sample(frame([row(1), ...batch]), unavailable);
  }
  const result = observer.sample(frame([row(1), row(2)]), unavailable);
  assert.deepEqual(result.processes.map(r => r.commandStatus), ['captured', 'unavailable']);
});

test('reordered and repeated PIDs use the last record against the preceding scan', () => {
  const observer = new Observer();
  const sample = rows => observer.sample(frame(rows), unavailable);
  sample([row(5), row(6)]);
  const next = sample([
    row(6, { time: base + 4n }),
    row(5, { time: base + 2n, cpu: base + 10n }),
    row(5, { time: base + 4n, cpu: base + 2n, read: base + 8n }),
  ]);
  assert.deepEqual(next.processes.map(r => r.pid), [5, 6]);
  assert.deepEqual(rates(next.processes[0]), [50, 4e-6, 2e9, 0]);
  const following = sample([row(5, { time: base + 5n, cpu: base + 2n, read: base + 9n })]);
  assert.deepEqual(rates(following.processes[0]), [0, 1e-6, 1e9, 0]);
  assert.deepEqual(rates(sample([row(6, { time: base + 6n })]).processes[0]), unknown);
});

test('refreshing oldest, middle and newest cache entries preserves eviction order', () => {
  const observer = new Observer();
  for (let pid = 1; pid <= 1024; pid += 128) {
    observer.sample(frame(Array.from({ length: 128 }, (_, i) => row(pid + i))), metadata);
  }
  for (const pid of [1024, 1, 3, 3, 1025, 1026]) observer.sample(frame([row(pid)]), unavailable);
  const result = observer.sample(frame([1, 2, 3, 4, 1024].map(pid => row(pid))), unavailable);
  assert.deepEqual(result.processes.map(r => r.commandStatus),
    ['captured', 'unavailable', 'captured', 'unavailable', 'captured']);
});

test('rejects a partial native record without losing the last complete scan', () => {
  const observer = new Observer();
  observer.sample(frame([row(6)]), metadata);
  assert.throws(() => observer.sample(frame([[6n, base]]), metadata), /stride/);
  const [r] = observer.sample(frame([row(6, { time: base + 2n, cpu: base + 1n })]), metadata).processes;
  assert.equal(r.cpuPct, 50);
});
