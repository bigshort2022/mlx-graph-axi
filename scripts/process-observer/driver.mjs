import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { NativeCollector, projectNative } from '../../dist/panel/collectors.js';

const REQUEST_MS = 8000;

export function open(engine, python) {
  let collector, worker, pending, closing;

  function takePending() {
    const request = pending;
    pending = undefined;
    if (request) clearTimeout(request.timer);
    return request;
  }

  function close() {
    if (!closing) {
      takePending()?.reject(new Error('observer unavailable'));
      closing = worker ? worker.terminate() : collector.close();
    }
    return closing;
  }

  function finish(value) {
    if (!pending || (pending.op === 'sample' && value?.status !== 'measured')) {
      void close();
      return;
    }
    takePending().resolve(value);
  }

  if (engine === 'python') {
    // A synchronous spawn failure (e.g. ENOTDIR) strands the collector's
    // handshake promise. Reject invalid explicit paths before it starts.
    if (python?.includes('/') && !existsSync(python)) throw new Error('invalid interpreter');
    collector = new NativeCollector({ python });
  } else if (engine === 'typescript') {
    worker = new Worker(new URL('../../.corpus/ts-observer/worker.js', import.meta.url), {
      // Bound transient scan allocations without limiting retained inventory or the parent heap.
      resourceLimits: { maxYoungGenerationSizeMb: 2 },
    });
    worker.on('error', close);
    worker.on('exit', close);
    worker.on('messageerror', close);
    worker.on('message', reply => {
      if (pending?.op === 'sample') {
        try { finish(projectNative(reply, 'processes')); } catch { void close(); }
      } else if (pending?.op === 'reset' && reply?.version === 1 && reply.ok === true &&
                 Object.keys(reply).length === 2) {
        finish();
      } else {
        void close();
      }
    });
  } else {
    throw new Error('unknown engine');
  }

  function request(op) {
    if (closing || pending) return Promise.reject(new Error('observer not ready'));
    const { promise, resolve, reject } = Promise.withResolvers();
    // One deadline covers startup as well as the first response in both arms.
    pending = { op, resolve, reject, timer: setTimeout(close, REQUEST_MS) };
    if (worker) {
      worker.postMessage(op);
    } else {
      const response = op === 'sample' ? collector.sample('processes') : collector.reset();
      response.then(finish, close);
    }
    return promise;
  }

  return { sample: () => request('sample'), reset: () => request('reset'), close };
}

// A complete top-200 projection does not imply complete PID enumeration.
export function aggregate(engine, sample, ms) {
  const { collectionMs: scan, observerPids: pids, attributes: { readable, scanTruncated } } = sample;
  const rows = sample.processes.length;
  if (!Number.isFinite(scan) || scan < 0 || rows < 1 || rows > 200 ||
      scanTruncated !== 0 || rows + sample.truncated !== readable ||
      !pids.includes(process.pid) || pids.length !== (engine === 'python' ? 2 : 1) ||
      pids[0] === pids[1]) {
    throw new Error('invalid evidence');
  }
  return { ms, scan, readable, rows, pids };
}

async function serve(engine, python) {
  let client;
  // Match the controller's fixed frame directly; never buffer an unbounded line.
  const request = Buffer.from('go\n');
  let offset = 0;
  try {
    for await (const chunk of process.stdin) {
      for (const byte of chunk) {
        if (byte !== request[offset++]) throw new Error('invalid request');
        if (offset < request.length) continue;
        offset = 0;

        const start = performance.now();
        client ??= open(engine, python);
        const sample = await client.sample();
        const ms = performance.now() - start;

        const line = JSON.stringify(aggregate(engine, sample, ms)) + '\n';
        if (!process.stdout.write(line)) await once(process.stdout, 'drain');
      }
    }
    if (offset !== 0) throw new Error('incomplete request');
  } finally {
    await client?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.on('error', () => {
    process.exitCode = 1;
    process.stdin.destroy();
  });
  try {
    await serve(process.argv[2], process.argv[3]);
  } catch {
    // No input, diagnostics, paths or process data on the controller channel.
    process.exitCode = 1;
  }
}
