import { createRequire } from 'node:module';
import { parentPort } from 'node:worker_threads';
import { Observer, type Bridge } from './observer.js';

// Reserve the same framing space as the Python monitor before crossing threads.
const MAX_REPLY_BYTES = 239 * 1024;

interface ProcessReply {
  processes: object[];
  truncated: number;
}

export function boundReply(reply: ProcessReply): void {
  let bytes = Buffer.byteLength(JSON.stringify(reply));
  while (bytes > MAX_REPLY_BYTES) {
    const row = reply.processes.pop();
    if (!row) throw new Error('response too large');
    bytes -= Buffer.byteLength(JSON.stringify(row)) + (reply.processes.length ? 1 : 0);
    const digits = String(reply.truncated).length;
    reply.truncated++;
    bytes += String(reply.truncated).length - digits;
  }
}

if (parentPort) {
  const port = parentPort;
  const bridge: Bridge = createRequire(import.meta.url)('./darwin.node');
  const observer = new Observer();

  port.on('message', function receive(op: unknown) {
    try {
      if (op === 'reset') {
        observer.reset();
        port.postMessage({ version: 1, ok: true });
        return;
      }
      if (op !== 'sample') throw new Error('invalid operation');

      const start = performance.now();
      const value = observer.sample(bridge.scan(), bridge.metadata);
      const reply = { ...value, collectionMs: performance.now() - start };
      boundReply(reply);
      port.postMessage(reply);
    } catch {
      port.off('message', receive);
      port.postMessage({ version: 1, ok: false });
      port.close();
    }
  });
}
