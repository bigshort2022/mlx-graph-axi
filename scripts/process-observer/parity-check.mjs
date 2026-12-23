import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Observer } from '../../.corpus/ts-observer/observer.js';

// Feed identical synthetic snapshots to both rankers, not two live snapshots
// hundreds of microseconds apart. No process arguments leave a real host.
const reference = String.raw`
import json, sys
from unittest.mock import patch
sys.path.insert(0, 'dist/worker')
from monitor import ProcessMonitor
class Input:
    def snapshot(self):
        return self.frame
    def metadata(self, pid, start):
        return dict(process='python', commandLine="python train.py --key '<redacted>'", commandStatus='captured')
sampler = Input()
monitor = ProcessMonitor(sampler)
with patch('monitor.os.getpid', return_value=int(sys.argv[1])), patch('monitor.os.getppid', return_value=500000):
    for index, spec in enumerate(json.load(sys.stdin)):
        if spec['reset']:
            monitor.reset()
        data = {}
        for row in spec['rows']:
            pid, start, at, cpu, read, write, pages = map(int, row)
            data[pid] = dict(startId=str(start), atNs=at, cpuNs=cpu, readBytes=read, writeBytes=write, pageins=pages)
        sampler.frame = dict(listed=len(data)+2, unreadablePids=[510000,520000], truncated=spec['partial'],
                             endNs=index*2_000_000_000, processes=data)
        result = monitor.sample()
        print(json.dumps([result['attributes'],result['metrics'],result['truncated'],result['processes']]))
`;

test('Python and TypeScript agree across rank boundaries, PID churn, gaps and counter resets', () => {
  const counts = [0, 1, 199, 200, 201, 712, 1150, 1180, 960, 250, 101, 646];
  const frames = Array.from({ length: 36 }, (_, t) => {
    const rows = [];
    for (let pid = counts[t % counts.length]; pid > 0; --pid) {
      if (pid % 29 === 0 && t % 2) continue;
      const identity = pid === 1 ? process.pid : pid === process.pid ? 1 : pid;
      const start = 2n ** 58n + BigInt(pid + (pid % 7 === 0 ? t % 2 : 0));
      const at = (pid % 43 === 0 ? 0 : t) * 2e9 + pid * 100;
      const cpu = t * (pid % 23) * 500_000_000;
      const read = 2n ** 60n + BigInt(pid * t);
      const write = pid % 17 === 0 ? 100 - t : t * pid;
      rows.push([identity, start, at, cpu, read, write, pid % 11 ? t : 100 - t].map(String));
    }
    return { rows, reset: t % 13 === 0, partial: t % 5 === 0 };
  });
  const result = spawnSync(process.env.PYTHON, ['-I', '-B', '-c', reference, String(process.pid)], {
    input: JSON.stringify(frames), encoding: 'utf8', maxBuffer: 8 * 1024 ** 2, timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const expected = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(expected.length, frames.length);
  const observer = new Observer();
  for (const [i, frame] of frames.entries()) {
    if (frame.reset) observer.reset();
    const scan = { data: BigUint64Array.from(frame.rows.flat(), BigInt), listed: frame.rows.length + 2,
      unreadable: 2, scanTruncated: Number(frame.partial) };
    const value = observer.sample(scan, () => ({ name: 'python', status: 'captured',
      argv: ['python', '/private/train.py', '--key', 'HIDDEN'] }));
    const [coverage, metrics, truncated, processes] = expected[i];
    assert.deepEqual(value.metrics, metrics);
    assert.deepEqual(value.attributes, coverage);
    assert.equal(value.truncated, truncated);
    assert.equal(value.processes.length, processes.length);
    for (const [j, actual] of value.processes.entries()) {
      assert.deepEqual(actual, processes[j], `frame ${i}, rank ${j}`);
    }
  }
});
