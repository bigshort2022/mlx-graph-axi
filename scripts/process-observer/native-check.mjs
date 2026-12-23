import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';

const api = createRequire(import.meta.url)('../../.corpus/ts-observer/darwin.node');

// Assert predicates, never objects: test diagnostics must not dump real counters or argv.
function readRow(pid) {
  const { data, listed, unreadable, scanTruncated } = api.scan();
  assert.ok(data instanceof BigUint64Array && data.length > 0 && data.length % 7 === 0);
  assert.ok(Number.isInteger(listed) && Number.isInteger(unreadable) && unreadable >= 0);
  assert.ok(listed >= data.length / 7 + unreadable);
  assert.ok(scanTruncated === 0 || scanTruncated === 1);
  for (let i = 0; i < data.length; i += 7) {
    if (data[i] === BigInt(pid)) return data.subarray(i, i + 7);
  }
  assert.fail('fixture process missing from scan');
}

test('live counters retain identity and advance on the uptime clock', () => {
  const first = readRow(process.pid);
  const second = readRow(process.pid);
  assert.ok(first[1] > 0n && first[1] === second[1]);
  assert.ok(first[2] > 0n && second[2] > first[2]);
  assert.ok(first[3] > 0n && second[3] >= first[3]);
  for (let i = 4; i < 7; i++) assert.ok(second[i] >= first[i]);

  const own = api.metadata(process.pid, first[1]);
  assert.ok(own.status === 'captured' && Array.isArray(own.argv) && own.argv.length > 0);
  assert.ok(own.argv.every(arg => typeof arg === 'string' && !arg.includes('PRIVATE_ENV_FIXTURE')));
  assert.ok(typeof own.name === 'string' && /^[A-Za-z0-9_.+@-]{1,128}$/.test(own.name));

  const wrong = api.metadata(process.pid, first[1] + 1n);
  assert.ok(wrong.status === 'pid-reused' && wrong.name === null && wrong.argv === null);
});

test('identity inputs cannot be rounded or wrapped to a live process', () => {
  const start = readRow(process.pid)[1];
  for (const pid of [0, -1, NaN, Infinity, process.pid + 0.25, process.pid + 2 ** 32]) {
    assert.throws(() => api.metadata(pid, start));
  }
  for (const id of [0, -1n, start + (1n << 64n)]) {
    assert.throws(() => api.metadata(process.pid, id));
  }
});

async function checkChild(argv0, args) {
  const tail = ['-e', 'process.stdin.resume()', '--', ...args];
  const child = spawn(process.execPath, tail, {
    argv0,
    env: { PRIVATE_ENV_FIXTURE: 'PRIVATE_ENV_FIXTURE' },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  let start;
  try {
    start = readRow(child.pid)[1];
    const result = api.metadata(child.pid, start);
    const argc = 1 + tail.length;
    if (argc > 4096) {
      assert.ok(result.status === 'unavailable' && result.argv === null);
    } else {
      assert.ok(result.status === 'captured' && Array.isArray(result.argv));
      assert.ok(result.argv.length === Math.min(argc, 129));
      assert.ok(result.argv[0] === argv0);
      for (let i = 1; i < result.argv.length; i++) assert.ok(result.argv[i] === tail[i - 1]);
    }
  } finally {
    child.stdin.end();
    await closed;
  }
  const gone = api.metadata(child.pid, start);
  assert.ok((gone.status === 'exited' || gone.status === 'pid-reused') &&
    gone.name === null && gone.argv === null);
}

test('empty arguments, including argv[0], never shift the environment into argv', async () => {
  await checkChild('', ['first', '', 'last', '']);
  await checkChild('fixture', ['', 'second', '']);
});

test('retain a truncation witness but reject excessive declared argument counts', async () => {
  await checkChild('fixture', Array.from({ length: 135 }, (_, index) => String(index)));
  await checkChild('fixture', Array(4093).fill('x'));
});
