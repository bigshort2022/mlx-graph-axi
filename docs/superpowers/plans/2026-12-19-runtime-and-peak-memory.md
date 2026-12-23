# Runtime Profiling and Peak Memory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure warmed forward construction, evaluation plus wait, and MLX allocator high-water usage for the built-in workloads, then inspect a saved result in the existing panel.

**Architecture:** A separate `profile` invocation owns one private worker, five warm-ups, five synchronized latency samples and one untimed allocator pass. The panel reads only `profile.json` from its session directory, on request, using its existing confined reader and the same typed projection as the worker. Keep `bench`, `trace`, v1 bundles, gate verdicts and live host counters separate.

**Tech Stack:** Node 24, strict TypeScript, Python 3.12, MLX 0.32.5 on macOS arm64, Vitest, Playwright, native browser modules.

---

## Scope and file map

Work from the `mlx-graph-axi` checkout containing `plans/unified-workloads.md` and `src/panel/`. Read `specs/{architecture,commands,workloads,session-panel}.md`. This is a draft, not authorization to execute native workloads. Use the existing environment and locked dependencies. Preserve other people's pending edits. Don't rebuild underneath a serving panel: use an isolated checkout containing the accepted baseline or stop only a panel you have approval to stop. The other two dated plans are independently shippable; integrate shared hunks by anchor, not by replacing entire registries. Run plans sequentially if sharing a checkout.

- `src/worker/trace.py` exposes the existing prepared attention inputs and forward. `src/worker/profiling.py` owns the synchronized measurement window; `graph.py` remains untouched.
- `src/worker/profile.ts` defines the exact versioned data boundary, `src/worker/run.ts` reuses the worker deadline and pipe caps. `scripts/copy-assets.mjs` ships Python.
- `src/{cli/commands,cli/workloads,commands/profile,index}.ts` expose the separate operation; `src/skill/content.ts` supplies generated usage.
- `src/panel/{sessions,server}.ts` read a fixed file through the existing queue. `src/panel/public/{index.html,app.js,profile.js}` add an explicitly historical view, not another live collector.
- Tests use `test/{profile_window_test.py,profile.test.ts,cli.test.ts,panel-server.test.ts,panel-browser.test.ts}` and `scripts/test-package.mjs`. No new dependencies.

Use the named commit subjects only after approval and reviewed diff/secret checks. In Eval Python, from the target repo, for each task use the exact files in its Files list (including tests) with `d = await commit.draft(); await d.only(*paths); await d.diff()` where `paths` is the list of those literal paths, then `await d.commit(subject)` with the indicated subject. When running from axi-toolkit use `commit.draft(repo="../mlx-graph-axi")`. Never select pre-existing edits. If a commit needs unrelated uncommitted prerequisites, keep it local until the baseline is integrated.

### Task 1: Make measurement windows independently testable

**Files:** Create `src/worker/profiling.py`, `test/profile_window_test.py`; modify `src/worker/trace.py:47-59`, `scripts/copy-assets.mjs:3`.

- [ ] **Step 1: Write the ordering test.** Create `test/profile_window_test.py`. A deterministic clock and allocator make an extra evaluation or a reset inside the timed loop observable without requiring MLX.

```python
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/worker'))
from profiling import measure

class Probe:
    def __init__(self):
        self.calls = []
        self.active = iter([100, 160, 104])
    def sync(self): self.calls.append('sync')
    def forward(self): self.calls.append('build'); return object()
    def eval(self, output): self.calls.append('eval')
    def get_active_memory(self): self.calls.append('active'); return next(self.active)
    def reset_peak_memory(self): self.calls.append('reset')
    def get_peak_memory(self): self.calls.append('peak'); return 190
    def get_cache_memory(self): self.calls.append('cache'); return 32

class TestWindow(unittest.TestCase):
    def test_windows(self):
        p = Probe()
        samples, memory = measure(p, p.forward, p.sync, iter(range(0, 150, 10)).__next__)
        self.assertEqual(samples, [{'buildNs': 10, 'evalWaitNs': 10}] * 5)
        self.assertEqual(memory, dict(baselineBytes=100, peakBytes=190, aboveBaselineBytes=90,
            heldBytes=160, releasedActiveBytes=104, releasedCacheBytes=32))
        self.assertEqual(p.calls, ['build', 'eval'] * 5 + ['sync'] +
            ['build', 'eval', 'sync'] * 5 + ['sync', 'active', 'reset', 'build', 'eval',
            'sync', 'peak', 'active', 'sync', 'active', 'cache'])

    def test_peak_unavailable(self):
        p = Probe()
        def missing(): raise RuntimeError('unsupported')
        p.reset_peak_memory = missing
        samples, memory = measure(p, p.forward, p.sync)
        self.assertEqual(len(samples), 5)
        self.assertIsNone(memory)
        self.assertEqual(p.calls.count('build'), 10)

    def test_never_mask_forward_failure(self):
        p = Probe()
        def fail(): raise RuntimeError('forward failed')
        with self.assertRaisesRegex(RuntimeError, 'forward failed'):
            measure(p, fail, p.sync)

if __name__ == '__main__': unittest.main()
```

- [ ] **Step 2: Establish red.** Run `.venv/bin/python -I -B test/profile_window_test.py -v`. Expect `ModuleNotFoundError: profiling`.

- [ ] **Step 3: Create `src/worker/profiling.py`.** Build can include synchronous work; `evalWaitNs` is not kernel time. Never clear caches or estimate an unavailable counter from RSS.

```python
import time


def measure(mx, forward, sync, clock=time.perf_counter_ns):
    for _ in range(5):
        mx.eval(forward())
    sync()
    rows = []
    for _ in range(5):
        start = clock()
        output = forward()
        built = clock()
        mx.eval(output)
        sync()
        end = clock()
        del output
        rows.append(dict(buildNs=built-start, evalWaitNs=end-built))
    sync()
    try:
        base = mx.get_active_memory()
        mx.reset_peak_memory()
    except (AttributeError, RuntimeError):
        return rows, None
    output = forward()
    mx.eval(output)
    sync()
    try:
        peak = mx.get_peak_memory()
        held = mx.get_active_memory()
    except (AttributeError, RuntimeError):
        return rows, None
    del output
    sync()
    try:
        active, cache = mx.get_active_memory(), mx.get_cache_memory()
    except (AttributeError, RuntimeError):
        return rows, None
    if peak < max(base, held):
        return rows, None
    return rows, dict(baselineBytes=base, peakBytes=peak, aboveBaselineBytes=peak-base,
                      heldBytes=held, releasedActiveBytes=active, releasedCacheBytes=cache)
```

- [ ] **Step 4: Share the actual attention computation.** In `trace.py` replace only `export_attention` with these definitions. Preserve the public oracle seam and the pre-eval export. In `scripts/copy-assets.mjs` insert `"profiling.py",` immediately before `"trace.py",` in the file list.

```python
def prepare_attention(mx):
    i, d = mx.arange(32)[:, None], mx.arange(64)[None, :]
    shape = (1, 1, 32, 64)
    query = (((3 * i + 5 * d) % 19 - 9) / 16.0).reshape(shape)
    key = (((2 * i + 7 * d) % 23 - 11) / 16.0).reshape(shape)
    value = ((((i + 1) * (d + 3)) % 37 - 18) / 16.0).reshape(shape)
    mask = i >= i.T
    mx.eval(query, key, value, mask)
    return dict(query=query, key=key, value=value, causal_mask=mask)


def forward_attention(mx, arrays):
    return mx.fast.scaled_dot_product_attention(arrays['query'], arrays['key'], arrays['value'],
                                                scale=SCALE, mask=arrays['causal_mask'])


def export_attention(mx, stream):
    with mx.stream(mx.gpu):
        arrays = prepare_attention(mx)
        arrays['attention'] = forward_attention(mx, arrays)
        mx.export_to_dot(stream, **arrays)
    return arrays
```

- [ ] **Step 5: Verify.** Run `.venv/bin/python -I -B test/profile_window_test.py -v && npm run build`. Expect three passing checks and the packaged worker. The trace source digest legitimately changes; no v1 schema change.
- [ ] **Step 6: Commit** `feat: isolate warm forward timings from the MLX allocator pass` using the four files above.

### Task 2: Enforce a bounded historical profile contract

**Files:** Create `src/worker/profile.ts`, `test/profile.test.ts`.

- [ ] **Step 1: Create `test/profile.test.ts`.**

```ts
import { expect, it } from 'vitest';
import { isProfile } from '../src/worker/profile.js';
export const sample = { version: 1, workload: 'gcn', device: 'cpu', mlx: '0.32.5',
  revision: 'a'.repeat(64), input: 'b'.repeat(64), recordedAt: '2026-12-19T01:02:03Z',
  samples: Array.from({length:5}, () => ({buildNs:1000, evalWaitNs:2000})),
  memory: {baselineBytes:100, peakBytes:160, aboveBaselineBytes:60, heldBytes:140,
    releasedActiveBytes:104, releasedCacheBytes:32} };
it('accepts measured counters or explicit absence; rejects inconsistent evidence', () => {
  expect(isProfile(sample)).toBe(true);
  expect(isProfile({...sample, memory:null})).toBe(true);
  for (const change of [{version:2}, {workload:'attention'}, {samples:[]}, {path:'/private'},
    {samples:Array(5).fill({buildNs:1,evalWaitNs:-1})}, {recordedAt:'not a time'},
    {memory:{...sample.memory,peakBytes:159}}, {memory:{...sample.memory,heldBytes:170}},
    {memory:{...sample.memory, releasedCacheBytes:NaN}}, {memory:{...sample.memory,raw:'secret'}}]) {
    expect(isProfile({...sample,...change})).toBe(false);
  }
});
```

- [ ] **Step 2: Establish red.** `npm test -- test/profile.test.ts` must fail resolving `profile.js`.
- [ ] **Step 3: Create the shared guard.** It rejects extra properties at every returned level, including `help` inside the profile. Do not trust a parsed JSON type cast.

```ts
import type { Graph } from '../graph/input.js';
export type ProfileRequest = {action:'profile'} & (
  {workload:'attention';device:'gpu'} | {workload:'gcn';device:'cpu'|'gpu';graph:Graph;sha256:string});
const fields = ['baselineBytes','peakBytes','aboveBaselineBytes','heldBytes','releasedActiveBytes','releasedCacheBytes'] as const;
export type Profile = {version:1;workload:'gcn'|'attention';device:'cpu'|'gpu';mlx:'0.32.5';
  revision:string;input:string;recordedAt:string;samples:{buildNs:number;evalWaitNs:number}[];
  memory: Record<typeof fields[number],number> | null};
function row(v:unknown, n:number): v is Record<string, unknown> {
  return !!v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).length===n;
}
function count(v:unknown): v is number {return typeof v==='number' && Number.isSafeInteger(v) && v>=0;}
function digest(v:unknown) {return typeof v==='string' && /^[a-f0-9]{64}$/.test(v);}
export function isProfile(v:unknown):v is Profile {
  if (!row(v,9) || v.version!==1 || v.mlx!=='0.32.5' || !digest(v.input) || !digest(v.revision) ||
    typeof v.recordedAt!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v.recordedAt) ||
    !Number.isFinite(Date.parse(v.recordedAt)) || new Date(v.recordedAt).toISOString()!==v.recordedAt.replace('Z','.000Z') ||
    !['cpu','gpu'].includes(typeof v.device==='string'?v.device:'') ||
    !(v.workload==='gcn'||(v.workload==='attention' && v.device==='gpu')) ||
    !Array.isArray(v.samples) || v.samples.length!==5 ||
    !v.samples.every(s=>row(s,2) && count(s.buildNs) && count(s.evalWaitNs))) return false;
  const m=v.memory;
  return m===null || (row(m,fields.length) && fields.every(k=>count(m[k])) &&
    count(m.peakBytes) && count(m.baselineBytes) && count(m.heldBytes) &&
    m.peakBytes>=m.heldBytes && m.peakBytes-m.baselineBytes===m.aboveBaselineBytes);
}
```

- [ ] **Step 4: Verify.** `npm test -- test/profile.test.ts` → one pass, including negative cases.
- [ ] **Step 5: Commit** `feat: validate bounded profile evidence independently of host telemetry` with the two named files.

### Task 3: Add `profile` to the unified CLI, not to `bench`

**Files:** Modify `test/cli.test.ts:45-91`, `src/worker/profiling.py` (append), `src/worker/run.ts:72-101,185-203,238-277`, `src/cli/commands.ts:62-85`, `src/cli/workloads.ts:1-4`, `src/index.ts:10-14`, `src/skill/content.ts:35`, `scripts/test-package.mjs:31-48`, `specs/workloads.md:9-13`, `specs/commands.md` (append); create `src/commands/profile.ts`; regenerate `skills/mlx-graph-axi/SKILL.md`.

- [ ] **Step 1: Specify CLI behavior.** In `test/cli.test.ts` add `['profile']` to the no-interpreter help matrix; append `"profile"` to both expected `operations` arrays. Add inside `standalone CLI`:

```ts
it('rejects invalid profile operands before native work', () => {
  for (const args of [['attention','--fixture','--device','cpu'],['gcn','--fixture'],
    ['attention','file','--device','gpu'],['gcn','--fixture','--device','gpu','--out','x']]) {
    expect(run('profile', ...args, '--json').status).toBe(2);
  }
  const refusal=run('profile','gcn','--fixture','--device','cpu','--json');
  expect(refusal.status).toBe(1);
  expect(refusal.json()).not.toHaveProperty('profile');
});
```

- [ ] **Step 2: Establish red.** `npm test -- test/cli.test.ts -t 'help with no interpreter|operation-specific|profile operands'` → absent profile command and capability.
- [ ] **Step 3: Append the native entry point.** `trace.py` is a sibling script here (normal packaged `-B` launch, not `python -m trace`). No imports of graph packages for attention. The input digest identifies the raw graph or the fixed fixture contract, **not** the composite v1 trace digest. Do not join them by digest, filename or timestamp.

```python
import hashlib
import json
import os
import platform
import sys
from contextlib import redirect_stdout, redirect_stderr
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path
from trace import prepare_attention, forward_attention, identity


def profile(r):
    if (type(r) is not dict or type(r.get('version')) is not int or r['version'] != 2
            or r.get('action') != 'profile' or r.get('workload') not in ('gcn', 'attention')
            or r.get('device') not in ('cpu', 'gpu')):
        raise ValueError('request')
    gcn = r['workload'] == 'gcn'
    fields = {'version', 'action', 'workload', 'device'}
    if gcn:
        fields.update(('graph', 'sha256'))
    if set(r) != fields or (not gcn and r['device'] != 'gpu'):
        raise ValueError('scope')
    if (sys.platform != 'darwin' or platform.machine() != 'arm64' or
            sys.version_info[:2] != (3, 12) or version('mlx') != '0.32.5'):
        raise RuntimeError('runtime')
    import mlx.core as mx
    device = mx.gpu if r['device'] == 'gpu' else mx.cpu
    if not mx.is_available(device) or (r['device'] == 'gpu' and not mx.metal.is_available()):
        raise RuntimeError('device')
    files = ['profiling.py', 'trace.py']
    if gcn:
        from graph import prepare_gcn, forward_gcn, gcn_device
        files.append('graph.py')
        with gcn_device(r['device']):
            stream = mx.default_stream(device)
            args = prepare_gcn(r['graph'])
            samples, memory = measure(mx, lambda: forward_gcn(*args), lambda: mx.synchronize(stream))
        source = r['sha256']
    else:
        stream = mx.default_stream(device)
        with mx.stream(stream):
            arrays = prepare_attention(mx)
            samples, memory = measure(mx, lambda: forward_attention(mx, arrays), lambda: mx.synchronize(stream))
        source = identity({'fixture':'causal-32x64-v1'})
    revision = identity({f: hashlib.sha256(Path(__file__).with_name(f).read_bytes()).hexdigest() for f in files})
    return dict(version=1, workload=r['workload'], device=r['device'], mlx=version('mlx'),
                revision=revision, input=source, recordedAt=datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
                samples=samples, memory=memory)


def main():
    try:
        raw = sys.stdin.buffer.read(64 * 1024 * 1024 + 1)
        if len(raw) > 64 * 1024 * 1024:
            raise ValueError('size')
        with open(os.devnull, 'w') as sink, redirect_stdout(sink), redirect_stderr(sink):
            result = profile(json.loads(raw.decode('utf-8')))
        print(json.dumps(dict(version=2, ok=True, result=result), allow_nan=False))
        return 0
    except Exception as exc:
        print(json.dumps(dict(version=2, ok=False, error=f'profile unavailable ({type(exc).__name__}); no device fallback')))
        return 1

if __name__ == '__main__':
    sys.exit(main())
```

- [ ] **Step 4: Use the established transport.** In `run.ts` add the import and append the wrapper below. Append `| ProfileRequest` to `Request`, `| Profile` to the implementation's result union, and `profile: 'profiling.py',` inside `scripts`. Insert the overload immediately before the implementation, the suggestion before the trace suggestion, and the result branch before the `trace` branch. Include `request.action === 'profile' ||` before `request.action === 'trace'` **only in the diagnostics ternary**.

```ts
import {isProfile, type Profile, type ProfileRequest} from './profile.js';
```
```ts
export function runWorker(python:string, request:ProfileRequest, timeoutMs?:number):Promise<Profile>;
```
```ts
if (action==='profile') return 'Check Python 3.12, MLX 0.32.5, the requested device and workload dependencies.';
```
```ts
} else if (request.action==='profile' && isProfile(reply.result) &&
           request.device===reply.result.device && request.workload===reply.result.workload &&
           (request.workload!=='gcn'||request.sha256===reply.result.input)) {
  resolve(reply.result);
```
```ts
export async function runProfile(python:string|undefined, request:ProfileRequest) {
  return runWorker(await selectPython(python,'profile'),request);
}
```

- [ ] **Step 5: Register the operation.** Before `commandSpecs` in `commands.ts` insert the declaration; append `profileSpec` to that array. Add `import { profileCommand } from './commands/profile.js';` to `src/index.ts` and append `profileCommand` to the dispatch list. Append `"profile"` to both `operations` arrays in `src/cli/workloads.ts`. No `--out`, coordination or steps flags.

```ts
export const profileSpec: CommandSpec = {
  name:'profile', summary:'Measure warm forward phases and a separate MLX allocator peak',
  args:traceSpec.args,
  flags:[...outputFlags,python,
    {name:'fixture',type:'boolean',description:'bundled GCN or synthetic attention inputs'},
    {name:'device',type:'string',values:['cpu','gpu'],description:'required device; attention needs gpu'}],
  examples:[`${TOOL} profile gcn --fixture --device cpu --json`,`${TOOL} profile attention --fixture --device gpu`],
};
```

Create `src/commands/profile.ts`:

```ts
import {profileSpec, TOOL} from '../cli/commands.js';
import type {CommandModule} from '../cli/router.js';
import {loadGraph} from '../graph/input.js';
import {AxiError, UsageError} from '../output/errors.js';
import {respond} from '../output/report.js';
import {emitKV,emitList} from '../output/toon.js';
import type {ProfileRequest} from '../worker/profile.js';
import {runProfile} from '../worker/run.js';
import {pythonOption} from './doctor.js';
import {graphSource, graphOperand} from './inspect.js';

export const profileCommand:CommandModule={spec:profileSpec,async run(parsed){
  const python=pythonOption(parsed), [workload,...positionals]=parsed.positionals;
  const {device,fixture}=parsed.flags, help=`${TOOL} profile --help`;
  if(device!=='cpu' && device!=='gpu') throw new UsageError('profile requires --device',help);
  let request:ProfileRequest;
  if(workload==='attention' && device==='gpu' && fixture===true && !positionals.length) {
    request={action:'profile',workload,device};
  } else if(workload==='gcn') {
    const path=graphSource({...parsed,positionals},'profile');
    const {graph,sha256,benchmarkReasons}=await loadGraph(path);
    if(benchmarkReasons.length) throw new AxiError(benchmarkReasons.join('; '),`${TOOL} inspect ${graphOperand(path)}`);
    request={action:'profile',workload,device,graph,sha256};
  } else throw new UsageError('expected gcn or attention --fixture --device gpu',help);
  const profile=await runProfile(python,request);
  const {samples,memory,...meta}=profile;
  respond(parsed,{profile},[`${TOOL} panel --help`],()=>[emitKV(Object.entries(meta)),
    emitList('samples',samples,['buildNs','evalWaitNs']),memory?emitKV(Object.entries(memory)):'memory: null']);
  return 0;
}};
```

- [ ] **Step 6: Document and package.** Replace only the two data rows in `specs/workloads.md` with:
 
```markdown
| `attention` | `fixture` | `trace`, `profile` | `gpu` |
| `gcn` | `fixture`, `graph.json` | `inspect`, `bench`, `trace`, `profile` | `cpu`, `gpu` |
```
  Append this paragraph to `specs/commands.md` and insert it as plain text under `## Monitoring` inside the template in `src/skill/content.ts`:

```text
profile gcn --fixture --device cpu --json and profile attention --fixture --device gpu --json require explicit approval of the local inputs, runtime and command. GCN also supports eligible files and Metal. Five warm-ups precede five host build and evaluation/wait samples in nanoseconds; a separate synchronized pass reports MLX allocator bytes or null. These uncoordinated diagnostics are not kernel timings, gate measurements, RSS or memory-fit guarantees. Save successful JSON as profile.json under the panel session directory to inspect it. Do not run a workload to fill missing evidence.
```

In `scripts/test-package.mjs` add `"dist/worker/profiling.py",` before `"dist/worker/trace.py",` and `['profile']` to the help matrix. Run `npm run build && npm run skill:gen && npm run skill:check` → generated local skill current. Keep this operation out of any benchmark gate or timed region.
- [ ] **Step 7: Verify the public CLI.** `npm test -- test/profile.test.ts test/cli.test.ts test/worker.test.ts test/trace.test.ts test/skill.test.ts && npm run test:package` → no failures, installed CLI discovers profile without MLX. `.venv/bin/python -I -B test/profile_window_test.py -v` → three pass.
- [ ] **Step 8: Commit** `feat: expose explicit bounded native profiling for GCN and attention` using Task 3 files only.

### Task 4: Serve the saved profile on demand

**Files:** Modify `test/panel-server.test.ts:1-35`, `src/panel/sessions.ts:219-231`, `src/panel/server.ts:95-119`.

- [ ] **Step 1: Test the real server.** Add `writeFile, symlink, unlink` to the `node:fs/promises` import. Append this test; include `/api/profile` in the existing unauthenticated and foreign-origin route matrix.

```ts
it('reads only a bounded fixed profile and never returns wrapper data',async()=>{
  const {base,headers}=await launch(), file=join(dirs[0]!, 'profile.json');
  const get=()=>fetch(base+'/api/profile',{headers});
  expect((await get()).status).toBe(404);
  const profile={version:1,workload:'attention',device:'gpu',mlx:'0.32.5',revision:'c'.repeat(64),
    input:'b'.repeat(64),recordedAt:'2026-12-19T01:02:03Z',samples:Array(5).fill({buildNs:1,evalWaitNs:2}),memory:null};
  await writeFile(file,JSON.stringify({profile,help:['private']}));
  expect(await (await get()).json()).toEqual(profile);
  expect((await fetch(base+'/api/profile?path=x',{headers})).status).toBe(400);
  expect((await fetch(base+'/api/profile',{headers,method:'POST'})).status).toBe(405);
  await writeFile(file,JSON.stringify({profile:{...profile,raw:'private'}}));
  expect((await get()).status).toBe(404);
  await writeFile(file,JSON.stringify({profile}).padEnd(32769));
  expect((await get()).status).toBe(404);
  await unlink(file); await writeFile(file+'.other',JSON.stringify({profile}));
  await symlink(file+'.other',file);
  expect((await get()).status).toBe(404);
});
```

- [ ] **Step 2: Establish red.** `npm test -- test/panel-server.test.ts -t 'bounded fixed profile'` → valid GET returns 404 instead of the saved measurement.
- [ ] **Step 3: Reuse confinement.** Import `import { isProfile } from '../worker/profile.js';` into `sessions.ts`. Insert this method before `private empty`. The existing `json` verifies regular files, parents, size, stable identity and strict UTF-8. A missing or invalid file is unavailable, not an empty sample.

```ts
profile() {
  return this.serial(async () => {
    try {
      if (!this.root && !await this.attachRoot()) return null;
      const saved=await this.json('profile.json',32*1024,'sidecar');
      return isRecord(saved) && isProfile(saved.profile) ? saved.profile : null;
    } catch { return null; }
  });
}
```

Insert after authorization and query validation, just before `/api/sessions` handling in `server.ts`:

```ts
if (url.pathname==='/api/profile') {
  const profile=await artifacts.run(()=>sessions.profile(),()=>response.destroyed);
  json(response,profile?200:404,profile??{error:'No valid saved profile'}); return;
}
```

- [ ] **Step 4: Verify.** `npm test -- test/panel-server.test.ts test/panel-sessions.test.ts test/panel-requests.test.ts` → pass; no new stream payload or collector.
- [ ] **Step 5: Commit** `feat: expose a confined historical profile through authenticated GET` with Task 4 files.

### Task 5: Inspect runtime and memory in the panel

**Files:** Create `src/panel/public/profile.js`; modify `src/panel/public/index.html:22-24`, `src/panel/public/app.js:1-2,100-110,301-309`, `src/panel/server.ts:23-30`, `test/panel-browser.test.ts:1-100` and append tests, `specs/session-panel.md` and `README.md` (append).

- [ ] **Step 1: Supply Playwright evidence and assertions.** Before the fixture server add `let savedProfile: unknown = null;`. Inside `fixture()` reset `savedProfile = null;`. Inside the authenticated JSON handler, before the snapshot branch, insert:

```ts
if(url.pathname==='/api/profile') {
  response.statusCode=savedProfile?200:404;response.end(JSON.stringify(savedProfile));return;
}
```

Append:

```ts
for(const width of [390,1280]) test(`historical profile at ${width}`,async({page},info)=>{
  await page.setViewportSize({width,height:900});await open(page);
  expect(requests.some(x=>x.path==='/api/profile')).toBe(false);
  const load=page.getByRole('button',{name:'Load saved profile'});
  await load.click();await expect(page.locator('#profile-data')).toContainText('unavailable');
  savedProfile={version:1,workload:'attention',device:'gpu',mlx:'0.32.5',revision:'a'.repeat(64),
    input:'b'.repeat(64),recordedAt:'2026-12-19T01:02:03Z',samples:Array(5).fill({buildNs:1000,evalWaitNs:4000}),
    memory:{baselineBytes:100,peakBytes:160,aboveBaselineBytes:60,heldBytes:150,releasedActiveBytes:108,releasedCacheBytes:9}};
  await load.click();await expect(page.locator('#profile-data')).toContainText('Above baseline: 60 B');
  await expect(page.locator('#profile-data li')).toHaveCount(5);
  await expect(page.locator('#profile-data li').first()).toContainText('1.000 µs build + 4.000 µs evaluation/wait');
  await page.getByRole('button',{name:'Pause display'}).click();await expect(load).toBeDisabled();
  await page.getByRole('button',{name:'Resume display'}).click();
  await page.screenshot({path:info.outputPath(`profile-${width}.png`),fullPage:true});
  savedProfile={...(savedProfile as object),memory:null};await load.click();
  await expect(page.locator('#profile-data')).toContainText('Allocator counters unavailable');
  await expect(page.locator('#profile-data')).not.toContainText('60 B');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
```

- [ ] **Step 2: Establish red.** `npm run test:panel:browser -- -g 'historical profile'` → missing button.
- [ ] **Step 3: Add the view.** Before the host processes section in `index.html`:

```html
<section aria-labelledby="profile-title">
  <div class="section-heading"><h2 id="profile-title">Recorded forward profile</h2><button type="button" id="load-profile" disabled>Load saved profile</button></div>
  <p>Uncoordinated host timings, not kernels. MLX allocator bytes from a separate pass, not host RSS. Not associated with a gate run.</p>
  <div id="profile-data" role="status">No profile loaded.</div>
</section>
```

Create `profile.js`:

```js
export function showProfile(target, p, node, detailsList) {
  const rows=node('ol');
  for(const s of p.samples) rows.append(node('li',`${(s.buildNs/1000).toFixed(3)} µs build + ${(s.evalWaitNs/1000).toFixed(3)} µs evaluation/wait`));
  const m=p.memory;
  target.replaceChildren(node('h3',`${p.workload} / ${p.device} · MLX ${p.mlx} · ${p.recordedAt}`),
    detailsList([['Source revision',p.revision],['Input identity',p.input]]),
    node('p','Five warm-ups excluded. Five synchronized samples:'),rows,
    node('h3',m?`Above baseline: ${m.aboveBaselineBytes} B`:'Allocator counters unavailable'));
  if(m) target.append(detailsList([['Prepared baseline',`${m.baselineBytes} B`],['Peak',`${m.peakBytes} B`],
    ['Output held',`${m.heldBytes} B`],['After release: active',`${m.releasedActiveBytes} B`],
    ['After release: cache',`${m.releasedCacheBytes} B`]]));
}
```

- [ ] **Step 4: Wire the named asset and loading state.** Add `"/profile.js": ["profile.js", "text/javascript; charset=utf-8"],` to `server.ts` assets and `"/profile.js":"profile.js",` to the fixture asset map. In `app.js` import `import { showProfile } from './profile.js';`. Add `let profileLoading=false;` alongside `lifetime`; inside `renderHeader` add `$('load-profile').disabled=profileLoading||paused||connection!=='connected';`. Before the pause listener insert:

```js
$('load-profile').addEventListener('click',async()=>{
  const target=$('profile-data');
  profileLoading=true;renderHeader();target.textContent='Reading saved profile';
  try {
    const p=await json('/api/profile');
    if(!paused && !stopped && connection==='connected') showProfile(target,p,node,detailsList);
    else target.textContent='Profile not displayed; reload once connected and resumed.';
  } catch { target.textContent='Saved profile unavailable or invalid.'; }
  finally { profileLoading=false;renderHeader(); }
});
```

- [ ] **Step 5: Document the boundary.** Append to `specs/session-panel.md` and `README.md`:

```markdown
### Saved profiles

Use a fresh private session directory. Save the successful JSON from an explicitly requested `mlx-graph-axi profile gcn --fixture --device cpu --json` as `profile.json` there. For example, with a private directory named `observations`, start `mlx-graph-axi panel --session-dir observations`, then choose **Load saved profile**. Authenticated `GET /api/profile` reads only that file (32 KiB maximum). A missing, invalid or changed record is unavailable. No workload runs in the panel. The five host build and evaluation/wait pairs are not device kernel timings; a separate allocator peak includes prepared state. The input identity is not a trace digest. Profiles never affect telemetry, gate verdicts or default export.
```

- [ ] **Step 6: Verify browser, CLI and package.** Run `npm test -- test/panel-server.test.ts test/profile.test.ts test/panel-ui.test.ts test/cli.test.ts test/worker.test.ts && npm run test:panel:browser && npm run skill:check && npm run test:package`. Expect no failures. Inspect `profile-390.png` and `profile-1280.png` in Playwright output: labels wrap, values have units, profile is distinct from live metrics and gate evidence.
- [ ] **Step 7: Native acceptance, only with separate approval.** Preview absolute checkout, `.venv/bin/python`, packaged worker hashes, fixture digest, temporary destination and commands below first. Require local Apple Silicon, exact locked packages and a quiet GPU; do not substitute CPU or silently retry. Keep the unrelated live panel out of comparative measurements. From the checkout run once after approval:

```bash
set -euo pipefail
export MLX_GRAPH_AXI_PYTHON="$PWD/.venv/bin/python"
npm run test:mlx -- --no-file-parallelism
node --input-type=module <<'JS'
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const dir=mkdtempSync('.corpus/approved-profile-');
for (const [workload,device] of [['gcn','cpu'],['gcn','gpu'],['attention','gpu']]) {
  const text=execFileSync(process.execPath,['bin/mlx-graph-axi.js','profile',workload,'--fixture','--device',device,'--json'],{timeout:35000,encoding:'utf8'});
  const {profile:p}=JSON.parse(text);
  assert.equal(p.workload,workload);assert.equal(p.device,device);assert.equal(p.samples.length,5);
  assert(p.samples.every(s=>s.buildNs>=0 && s.evalWaitNs>=0));
  assert(p.memory,'unavailable counters cannot certify native peak measurement');
  assert.equal(p.memory.peakBytes-p.memory.baselineBytes,p.memory.aboveBaselineBytes);
  assert(p.memory.peakBytes>=p.memory.heldBytes);
  if(workload==='attention') writeFileSync(dir+'/profile.json',text,{mode:0o600,flag:'wx'});
  console.log(workload,device,'verified');
}
console.log('Panel evidence directory:',dir);
JS
```

Expected: existing native benchmark and trace oracles pass, three `verified` lines, a private directory containing one saved profile. If `.corpus` does not exist, create it with `mkdir -p .corpus` before the approved run. Unsupported counters mean partial evidence, not a passing peak check.
- [ ] **Step 8: Commit** `feat: inspect saved forward phases and allocator evidence in the panel` using Task 5 files. No push, install or service restart.
