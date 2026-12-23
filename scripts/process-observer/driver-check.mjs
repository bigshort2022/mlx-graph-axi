import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { aggregate, open } from './driver.mjs';

const workerURL = new URL('../../.corpus/ts-observer/worker.js', import.meta.url);
const driver = fileURLToPath(new URL('./driver.mjs', import.meta.url));
const limit = 239 * 1024;

function run(engine, input, python = process.env.PYTHON) {
  return spawnSync(process.execPath, [driver, engine, python], {
    input, encoding: 'utf8', maxBuffer: 1024, timeout: 12_000,
  });
}

function assertBaseline(value) {
  assert.equal(value.status, 'measured');
  assert.equal(value.intervalMs, null);
  assert(value.processes.length > 0);
  assert(value.processes.every(row => row.cpuPct === null && row.intervalMs === null &&
    row.readBytesPerSec === null && row.writeBytesPerSec === null));
}

for (const engine of ['python', 'typescript']) {
  test(`${engine} distinguishes a capped display from a partial enumeration`, () => {
    const pids = engine === 'python' ? [process.pid + 1, process.pid] : [process.pid];
    const sample = { collectionMs: 1, processes: Array(200), truncated: 27, observerPids: pids,
      attributes: { readable: 227, scanTruncated: 0 } };
    assert.equal(aggregate(engine, sample, 2).readable, 227);
    sample.attributes.scanTruncated = 1;
    assert.throws(() => aggregate(engine, sample, 2), /invalid evidence/);
  });

  test(`${engine} warmup, fresh rates and reset`, { timeout: 15_000 }, async () => {
    const client = open(engine, process.env.PYTHON);
    try {
      assertBaseline(await client.sample());
      const sample = await client.sample();
      assert.equal(sample.status, 'measured');
      assert(sample.intervalMs > 0);
      assert(sample.processes.some(row => row.cpuPct !== null && row.intervalMs > 0));
      assert.equal(sample.processes.length + sample.truncated, sample.attributes.readable);
      assert(sample.processes.length <= 200);
      assert(Buffer.byteLength(JSON.stringify(sample)) <= limit);
      await client.reset();
      assertBaseline(await client.sample());
    } finally {
      await client.close();
    }
  });

  test(`${engine} CLI emits only controller fields and exits on EOF`, () => {
    const result = run(engine, 'go\n');
    assert.equal(result.status, 0);
    assert(!result.stderr);
    assert(result.stdout.endsWith('\n'));
    let frame;
    try { frame = JSON.parse(result.stdout); } catch { assert.fail('invalid controller frame'); }
    assert.deepEqual(Object.keys(frame).sort(), ['ms', 'pids', 'readable', 'rows', 'scan']);
    assert(Number.isFinite(frame.ms) && frame.ms > 0);
    assert(Number.isFinite(frame.scan) && frame.scan >= 0);
    assert(frame.rows > 0 && frame.rows <= 200 && frame.rows <= frame.readable);
    assert(new Set(frame.pids).size === (engine === 'python' ? 2 : 1));
    assert(frame.pids.includes(result.pid));
  });
}

test('CLI rejects malformed input and startup failure without diagnostics or evidence', () => {
  for (const [engine, input] of [['typescript', 'invalid\n'], ['typescript', 'go'],
    ['unknown', 'go\n'], ['python', 'go\n']]) {
    const result = run(engine, input, '/dev/null/no-interpreter');
    assert.equal(result.status, 1);
    assert(!result.stdout && !result.stderr);
  }
});

test('a child exiting before the Python handshake cannot supply a sample or restart', async () => {
  // Node exits on the interpreter flags before it can run the monitor.
  const client = open('python', process.execPath);
  try {
    await assert.rejects(client.sample(), /observer unavailable/);
    await assert.rejects(client.sample(), /observer not ready/);
  } finally {
    await client.close();
  }
});

test('worker rejects a malformed operation once and discards queued requests', { timeout: 5000 }, async () => {
  const worker = new Worker(workerURL);
  try {
    const exit = once(worker, 'exit');
    const replies = [];
    worker.on('message', reply => replies.push(reply));
    worker.postMessage({ op: 'invalid' });
    worker.postMessage('reset');
    assert.equal((await exit)[0], 0);
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0], { version: 1, ok: false });
  } finally {
    await worker.terminate();
  }
});

test('worker rejects overlap and close cancels the pending request', async () => {
  const client = open('typescript');
  const active = assert.rejects(client.reset(), /observer unavailable/);
  const overlap = assert.rejects(client.reset(), /observer not ready/);
  await Promise.all([active, overlap, client.close(), client.close()]);
  await assert.rejects(client.sample(), /observer not ready/);
});

test('timeout permanently closes the worker without returning evidence', async t => {
  const client = open('typescript');
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const failure = assert.rejects(client.reset(), /observer unavailable/);
    t.mock.timers.tick(8000);
    await failure;
    await assert.rejects(client.reset(), /observer not ready/);
  } finally {
    await client.close();
  }
});

test('worker bounds bytes before cloning, accounting for a growing truncation count', async () => {
  const { boundReply } = await import(workerURL);
  const rows = Array.from({ length: 80 }, () => ({ commandLine: '' }));
  const reply = { processes: rows, truncated: 9 };
  let remaining = limit - Buffer.byteLength(JSON.stringify(reply));
  for (const row of rows) {
    row.commandLine = 'x'.repeat(Math.min(4096, remaining));
    remaining -= row.commandLine.length;
  }
  assert.equal(remaining, 0);
  rows.push({ commandLine: 'last' });
  boundReply(reply);
  assert(Buffer.byteLength(JSON.stringify(reply)) <= limit);
  assert.equal(reply.truncated, 11);
  assert.equal(reply.processes.length, 79);
});
