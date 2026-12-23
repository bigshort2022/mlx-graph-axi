# TypeScript Process Observer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a working, opt-in TypeScript host-process observer and measure its correctness, physical memory, CPU and latency against the optimized Python observer before deciding whether to ship it.

**Architecture:** Move interval math, top-200 selection, command sanitization, bounded metadata and request handling into a TypeScript worker thread, not the server event loop. A local, context-aware Node-API addon does only Darwin reads that Node's public OS APIs cannot supply. Benchmark two independent Node parents using the same `projectNative` output; leave the shipping CLI, guest transport, benchmark sidecars, LaunchAgent and GPU sampling unchanged.

**Tech Stack:** macOS arm64, existing Node 24.22.2 and matching headers, TypeScript 5.6+, Apple clang++, libproc, Node-API, node:test, Python 3.12 stdlib measurement controller. No npm install, shelling out to `ps`, global configuration, downloads or privileged APIs.

---

## Scope, evidence and file map

Use an isolated copy of `mlx-graph-axi` with the reviewed optimized Python source and existing local dependencies. `npm run build` replaces `dist`; never build in the running panel installation. Read `specs/session-panel.md` (Live telemetry), `specs/process-activity.md` (Sanitized command lines), `src/worker/{monitor,process_sampler,process_commands}.py`, `src/panel/collectors.ts` (`NativeCollector`, `projectNative`, `boundSource`) and `test/panel_monitor_test.py`. Host-only: no `--vm` in either arm. A future production switch requires a separate review including packaging, minimum Node version, native signing, VM coexistence and recovery. A worker thread isolates scheduling, not native crashes; reject deployment if that risk is unacceptable. Do not change Python defaults to run this experiment.

Reference from 60 paired local scans, two-second cadence, four warmups excluded, alternating lead, Node 24.22.2 and Python 3.12.13: optimized Python worker 0.3854% of one core, 12.1316 MiB mean footprint; collection median/mean/p95 4.325/7.106/12.419 ms; request through validated Node projection 5.382/8.711/14.589 ms. These are context, **not** the future control. Remeasure both arms in each round. Do not compare TypeScript's entire Node process with Python's child alone.

All new sources below live in `scripts/process-observer/`, outside the shipped package. Build into a fresh `.corpus/ts-observer` only. `commands.ts` sanitizes argv, `observer.ts` computes intervals and rows, `darwin.cc` reads counters and bounded metadata, `worker.ts` owns state and handles messages, `driver.mjs` adapts each arm to the same parent projection, `compare.py` owns pacing and measurement. The four explicit `*-check.mjs` files exercise privacy, accounting, native reads and real worker lifecycle without joining Vitest discovery on hosts that lack the addon. No generated binaries or inventories in source control.

Preflight, from repository root, in one shell:

```bash
set -eu
umask 077
export PYTHON="$(command -v python3.12)"
export NODE_INCLUDE="$(node -p 'require("path").resolve(process.execPath,"../../include/node")')"
test -f "$NODE_INCLUDE/node_api.h"
test "$(uname -m)" = arm64
node -p 'process.version'
"$PYTHON" -V
xcrun --find clang++
test ! -e .corpus/ts-observer
mkdir -p .corpus/ts-observer scripts/process-observer
npm run build
build_ts() {
  node_modules/.bin/tsc --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --noUncheckedIndexedAccess --skipLibCheck --rootDir scripts/process-observer --outDir .corpus/ts-observer scripts/process-observer/*.ts
}
```

Expect Node v24.22.2, Python 3.12.x, compiler path and a clean build. Stop on toolchain mismatch. Use an environment with matching headers rather than downloading them. Commit steps below are conditional on approval. For each, review only the named files for secrets and unrelated edits. In Eval Python use `d = await commit.draft(repo="../mlx-graph-axi")`, `await d.only(*paths)` with `paths` the exact listed paths, `await d.diff()` and `await d.commit(subject)` with the given subject. Do not push.

### Task 1: Match the command privacy boundary

**Files:** Create `scripts/process-observer/commands.ts`, `scripts/process-observer/commands-check.mjs`.

- [ ] **Step 1: Add the differential tests** in `commands-check.mjs`. Use only synthetic argv. No live argument logging.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {sanitize} from '../../.corpus/ts-observer/commands.js';
test('matches Python sanitation and keeps neither values nor paths',()=>{
  const cases=[[],['/private/python3.12','-u','/private/train.py','--key=HIDDEN'],
    ['python','-X','HIDDEN.py','main.py','--','--HIDDEN'],['python','-m','mlx_lm.generate','HIDDEN'],
    ['python','-mpkg.run','--model=HIDDEN'],['node','--require','HIDDEN.js','a.js'],
    ['bash','-lc','echo HIDDEN'],['node','--eval=HIDDEN'],['mysql','-pHIDDEN'],
    ['python','-cHIDDEN'],['python','bad\nscript.py','https://host/HIDDEN'],
    ['node','a.js',...Array(150).fill('--'+'a'.repeat(63))]];
  const ref=spawnSync(process.env.PYTHON,['-B','-c',
    'import sys,json;sys.path.insert(0,"src/worker");from process_commands import sanitize_command as f;print(json.dumps(list(map(f,json.load(sys.stdin)))))'],
    {input:JSON.stringify(cases),encoding:'utf8'});
  assert.equal(ref.status,0); const got=cases.map(sanitize);
  assert.deepEqual(got,JSON.parse(ref.stdout));assert.doesNotMatch(JSON.stringify(got),/HIDDEN|private/);
});
```

- [ ] **Step 2: Run** `node --test scripts/process-observer/commands-check.mjs`. Expect missing `commands.js`.
- [ ] **Step 3: Implement** `commands.ts`. Admit only ASCII tokens; quote the fixed markers as Python's `shlex.join` does. The bridge supplies at most 129 arguments, where item 129 signals truncation.

```ts
const hidden='<redacted>';
const base=(s:string)=>{const b=s.slice(s.lastIndexOf('/')+1);return /^[A-Za-z0-9_.+@-]{1,128}$/.test(b)?b:hidden};
const mod=(s:string)=>s.length<=128&&/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(s)?s:hidden;
const flags=new Set(['-u','-B','-E','-I','-O','-OO','-s','-S','-q','-v','--no-warnings','--expose-gc']);
const values=new Set(['-W','-X','--check-hash-based-pycs','-r','--require','--import','--loader','--experimental-loader']);
export function sanitize(argv:string[]):string|null {
  if(!argv.length)return null;
  const exe=base(argv[0]!),py=/^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)$/.test(exe);
  const js=['node','nodejs','bun','deno'].includes(exe),shell=['sh','bash','zsh','fish'].includes(exe);
  let entry=py||js||shell||exe==='perl'||exe==='ruby',pending='',options=true;
  const out=[exe];
  for(const a of argv.slice(1,128)){
    if(pending){out.push(pending==='module'?mod(a):hidden);pending='';continue}
    if(!options){out.push(hidden);continue}
    if(entry&&py&&a.startsWith('-m')){
      out.push('-m');if(a==='-m')pending='module';else out.push(mod(a.slice(2)));entry=false;continue;
    }
    if(entry&&((py&&a.startsWith('-c'))||(js&&/^(?:--(?:eval|print)(?:=|$)|-[ep])/.test(a))||
      (shell&&a.startsWith('-')&&!a.startsWith('--')&&a.includes('c')))){
      out.push('<inline-code>');entry=false;continue;
    }
    if(a==='--'){out.push(a);options=entry=false;continue}
    if(a.startsWith('-')){
      const key=a.split('=',1)[0]!,eq=key!==a;
      out.push(/^(?:--[A-Za-z][A-Za-z0-9_-]{0,63}|-[A-Za-z])$/.test(key)||(entry&&flags.has(key))?key+(eq?'='+hidden:''):hidden);
      if(entry&&!eq){if(values.has(key))pending='value';else if(!flags.has(key))entry=false}
    }else{const b=base(a);out.push(entry&&/\.(py|pyw|js|mjs|cjs|ts|tsx|sh|bash|zsh|rb|pl)$/.test(b)?b:hidden);entry=false}
  }
  if(argv.length>128)out.push('<truncated>');
  const s=out.map(t=>t.includes('<')?`'${t}'`:t).join(' ');
  return s.length<=4096?s:s.slice(0,4080)+'<truncated>';
}
```

- [ ] **Step 4: Verify** `build_ts && node --test scripts/process-observer/commands-check.mjs`. Expect one passing test and no raw values in output.
- [ ] **Step 5: Checkpoint** the two listed paths with subject `test: establish process command parity with Python`.

### Task 2: Rank identities without losing preceding counters

**Files:** Create `scripts/process-observer/observer.ts`, `scripts/process-observer/observer-check.mjs`.

- [ ] **Step 1: Write** `observer-check.mjs`.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {Observer} from '../../.corpus/ts-observer/observer.js';
const row=(pid,t,cpu=0n,start=10n,pages=1n)=>[BigInt(pid),start,t,cpu,2n**60n+t,0n,pages];
const frame=rows=>({data:BigUint64Array.from(rows.flat()),listed:rows.length+1,unreadable:1,scanTruncated:0});
const metadata=()=>({name:'python',argv:['python','/private/a.py'],status:'captured'});
test('PID reuse, pagein reset, exact deltas, tie order and resume',()=>{
 const m=new Observer();m.sample(frame([row(9,0n),row(2,0n),row(3,0n)]),metadata);
 const b=frame([row(3,7n,0n,10n,0n),row(2,7n,8n,11n),row(9,7n,21n)]);
 const v=m.sample(b,metadata);assert.deepEqual(v.processes.map(x=>x.pid),[9,2,3]);
 assert.deepEqual(v.processes.map(x=>x.cpuPct),[300,null,null]);
 assert.equal(v.processes[0].readBytesPerSec,1e9);assert.equal(v.attributes.unreadable,1);
 m.reset();assert.equal(m.sample(b,metadata).processes[0].intervalMs,null);
});
test('promotes a previously hidden row, counts every identity, bounds metadata',()=>{
 const m=new Observer(),ids=Array.from({length:205},(_,i)=>i+1);let calls=0;
 m.sample(frame(ids.map(p=>row(p,0n))),()=>{calls++;return metadata()});assert.equal(calls,200);
 const v=m.sample(frame(ids.map(p=>row(p,10n,p===205?90n:0n))),metadata);
 assert.equal(v.processes[0].cpuPct,900);assert.equal(v.truncated,5);assert.equal(v.processes.length,200);
 assert.equal(v.processes[0].commandLine,'python a.py');
});
```

- [ ] **Step 2: Run** `node --test scripts/process-observer/observer-check.mjs`; expect missing `observer.js`.
- [ ] **Step 3: Implement** `observer.ts`. The native array holds seven unsigned 64-bit words per readable PID. Keep starts and cumulative quantities exact until subtraction. Do not serialize a BigInt.

```ts
import {sanitize} from './commands.js';
type Scan={data:BigUint64Array;listed:number;unreadable:number;scanTruncated:number};
type Meta={name:string|null;argv:string[]|null;status:'captured'|'unavailable'|'pid-reused'|'exited'};
type Safe={name:string|null;commandLine:string|null;commandStatus:string};
export type Bridge={scan():Scan;metadata(pid:number,start:bigint):Meta};
export class Observer {
 private prior=new Map<number,BigUint64Array>();
 private cache=new Map<string,Safe>();
 private last:number|undefined;
 reset(){this.prior.clear();this.last=undefined}
 sample(s:Scan,metadata:Bridge['metadata']){
  const now=performance.now(),intervalMs=this.last===undefined?null:now-this.last;
  const next=new Map<number,BigUint64Array>();
  const ranked:{pid:number;b:BigUint64Array;a?:BigUint64Array;dt:number;cpuPct:number|null}[]=[];
  let observerCpuPct:number|null=null;
  if(s.data.length%7)throw Error('invalid stride');
  for(let i=0;i<s.data.length;i+=7){
    const b=s.data.subarray(i,i+7),pid=Number(b[0]!),a=this.prior.get(pid);next.set(pid,b);
    const dt=a&&a[1]===b[1]&&b[2]!>a[2]!&&b[3]!>=a[3]!&&b[4]!>=a[4]!&&b[5]!>=a[5]!&&b[6]!>=a[6]!
      ?Number(b[2]!-a[2]!):0;
    const cpuPct=dt?Number(b[3]!-a![3]!)*100/dt:null;
    if(pid===process.pid)observerCpuPct=cpuPct;
    ranked.push({pid,b,a,dt,cpuPct});
  }
  this.prior=next;this.last=now;
  ranked.sort((a,b)=>(b.cpuPct??-1)-(a.cpuPct??-1)||a.pid-b.pid);
  const processes=ranked.slice(0,200).map(({pid,a,b,dt,cpuPct})=>{
    const startId=String(b[1]),key=pid+':'+startId;
    let safe=this.cache.get(key);
    if(!safe){const m=metadata(pid,b[1]!);safe={name:m.name,commandLine:m.argv?sanitize(m.argv):null,commandStatus:m.status}}
    this.cache.delete(key);this.cache.set(key,safe);
    if(this.cache.size>1024)this.cache.delete(this.cache.keys().next().value!);
    const rate=(k:number)=>dt?Number(b[k]!-a![k]!)*1e9/dt:null;
    return {pid,startId,...safe,cpuPct,intervalMs:dt?dt/1e6:null,readBytesPerSec:rate(4),writeBytesPerSec:rate(5),observer:pid===process.pid};
  });
  return {version:1,ok:true,id:'processes',status:'measured',observerPids:[process.pid],intervalMs,
    metrics:{observerCpuPct},attributes:{listed:s.listed,readable:next.size,unreadable:s.unreadable,scanTruncated:s.scanTruncated},
    processes,truncated:next.size-processes.length};
 }
}
```

- [ ] **Step 4: Verify** `build_ts && node --test scripts/process-observer/observer-check.mjs`. Expect two passing tests. Check that `process.pid` is the Node parent for a worker thread, not the controller's PID.
- [ ] **Step 5: Checkpoint** both paths as `feat: calculate bounded process observations in TypeScript`.

### Task 3: Read real Darwin counters and safely resolve identity

**Files:** Create `scripts/process-observer/darwin.cc`, `scripts/process-observer/native-check.mjs`.

- [ ] **Step 1: Add** `native-check.mjs`. Check the own-process identity; never print live argv. The bridge returns only declared argv, never its environment or the raw buffer.

```js
import test from 'node:test';import assert from 'node:assert/strict';import {createRequire} from 'node:module';
const api=createRequire(import.meta.url)('../../.corpus/ts-observer/darwin.node');
test('identity, live counter shape and no substitution on mismatch',()=>{
 const {data,listed}=api.scan();assert(data.length>0&&data.length%7===0&&listed>=data.length/7);
 let start;for(let i=0;i<data.length;i+=7)if(data[i]===BigInt(process.pid))start=data[i+1];
 assert.equal(typeof start,'bigint');const own=api.metadata(process.pid,start);
 assert(own.status==='captured'&&own.argv.length>0);
 assert(!own.argv.some(s=>s.includes('PRIVATE_ENV_FIXTURE')));
 const bad=api.metadata(process.pid,start+1n);assert.equal(bad.status,'pid-reused');assert(bad.name===null&&bad.argv===null);
});
```

- [ ] **Step 2: Run** `node --test scripts/process-observer/native-check.mjs`; expect missing `darwin.node`.
- [ ] **Step 3: Create** `darwin.cc`. Use the target SDK's `rusage_info_v6` fields, not guessed numeric array offsets. The addon is loadable in a worker and has no global JS handles.

```cpp
#include <node_api.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <time.h>
#include <errno.h>
#include <cstring>
#include <vector>
#include <array>
#include <cstdint>
#define OK(expr) do { if ((expr)!=napi_ok) { napi_throw_error(e,nullptr,"observer bridge failed");return nullptr; } } while(0)
static napi_value fail(napi_env e){napi_throw_error(e,nullptr,"observer unavailable");return nullptr;}
static bool usage(int pid,rusage_info_v6& v){return proc_pid_rusage(pid,RUSAGE_INFO_V6,reinterpret_cast<rusage_info_t*>(&v))==0;}
static napi_value scan(napi_env e,napi_callback_info){
 mach_timebase_info_data_t tb{};
 if(mach_timebase_info(&tb)!=KERN_SUCCESS||!tb.denom)return fail(e);
 int n=proc_listallpids(nullptr,0);if(n<=0||n>1000000)return fail(e);
 std::vector<int> ids(n+256);int count=proc_listallpids(ids.data(),int(ids.size()*sizeof(int)));
 if(count<=0)return fail(e);int cap=int(ids.size()),listed=count<cap?count:cap,unreadable=0;
 napi_value obj,buf,data;void* storage=nullptr;OK(napi_create_object(e,&obj));
 OK(napi_create_arraybuffer(e,size_t(listed)*7*sizeof(uint64_t),&storage,&buf));
 auto* out=static_cast<uint64_t*>(storage);size_t used=0;
 for(int i=0;i<listed;i++){
  int pid=ids[i];if(pid<=0)continue;rusage_info_v6 v{};
  uint64_t a=clock_gettime_nsec_np(CLOCK_UPTIME_RAW);bool ok=usage(pid,v);
  uint64_t b=clock_gettime_nsec_np(CLOCK_UPTIME_RAW);if(!ok){unreadable++;continue;}
  out[used++]=pid;out[used++]=v.ri_proc_start_abstime;out[used++]=a+(b-a)/2;
  out[used++]=uint64_t((__uint128_t(v.ri_user_time)+v.ri_system_time)*tb.numer/tb.denom);
  out[used++]=v.ri_diskio_bytesread;out[used++]=v.ri_diskio_byteswritten;out[used++]=v.ri_pageins;
 }
 OK(napi_create_typedarray(e,napi_biguint64_array,used,buf,0,&data));OK(napi_set_named_property(e,obj,"data",data));
 const char* fields[]={"listed","unreadable","scanTruncated"};int vals[]={listed,unreadable,count>=cap};
 for(int i=0;i<3;i++){napi_value v;OK(napi_create_int32(e,vals[i],&v));OK(napi_set_named_property(e,obj,fields[i],v));}
 return obj;
}
static const char* check(int pid,uint64_t id){
 rusage_info_v6 v{};if(!usage(pid,v))return errno==ESRCH||errno==ENOENT?"exited":"unavailable";
 return v.ri_proc_start_abstime==id?nullptr:"pid-reused";
}
static napi_value args(napi_env e,int pid,napi_value none){
 int mib[]={CTL_KERN,KERN_PROCARGS2,pid};size_t size=0;
 if(sysctl(mib,3,nullptr,&size,nullptr,0)||size<5||size>1048576)return none;
 std::vector<char> buf(size);if(sysctl(mib,3,buf.data(),&size,nullptr,0)||size>buf.size()||size<5)return none;
 int argc;memcpy(&argc,buf.data(),4);if(argc<1||argc>4096)return none;
 const char* end=buf.data()+size;const char* p=static_cast<const char*>(memchr(buf.data()+4,0,size-4));
 if(!p)return none;while(p<end&&!*p)p++;
 std::array<const char*,129> keep{};
 for(int i=0;i<argc;i++){
  const char* q=static_cast<const char*>(memchr(p,0,end-p));if(!q)return none;
  if(i<129)keep[i]=p;p=q+1;
 }
 int count=argc>129?129:argc;napi_value arr;OK(napi_create_array_with_length(e,count,&arr));
 for(int i=0;i<count;i++){napi_value a;OK(napi_create_string_utf8(e,keep[i],NAPI_AUTO_LENGTH,&a));OK(napi_set_element(e,arr,i,a));}
 return arr;
}
static napi_value metadata(napi_env e,napi_callback_info info){
 size_t n=2;napi_value in[2],obj,none,name,argv,status;int32_t pid;uint64_t id;bool exact;
 OK(napi_get_cb_info(e,info,&n,in,nullptr,nullptr));if(n!=2)return fail(e);
 OK(napi_get_value_int32(e,in[0],&pid));OK(napi_get_value_bigint_uint64(e,in[1],&id,&exact));if(!exact||pid<=0)return fail(e);
 OK(napi_create_object(e,&obj));OK(napi_get_null(e,&none));argv=name=none;
 const char* state=check(pid,id);
 if(!state){char text[1024]={};int len=proc_name(pid,text,sizeof(text));argv=args(e,pid,none);if(!argv)return nullptr;
  state=check(pid,id);if(state)argv=none;
  else {if(len>0&&len<129&&strspn(text,"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.+@-")==size_t(len)){
      OK(napi_create_string_utf8(e,text,len,&name));}
    state=argv==none?"unavailable":"captured";}
 }
 OK(napi_create_string_utf8(e,state,NAPI_AUTO_LENGTH,&status));OK(napi_set_named_property(e,obj,"status",status));
 OK(napi_set_named_property(e,obj,"name",name));OK(napi_set_named_property(e,obj,"argv",argv));return obj;
}
NAPI_MODULE_INIT(){
 napi_env e=env;
 napi_value a,b;OK(napi_create_function(env,"scan",NAPI_AUTO_LENGTH,scan,nullptr,&a));
 OK(napi_create_function(env,"metadata",NAPI_AUTO_LENGTH,metadata,nullptr,&b));
 OK(napi_set_named_property(env,exports,"scan",a));OK(napi_set_named_property(env,exports,"metadata",b));return exports;
}
```

The callback environment is local to each worker. Do not cache handles between workers.

- [ ] **Step 4: Compile and exercise** the local addon only. Expect one pass. If macOS refuses the load, stop rather than relaxing Gatekeeper or entitlements.

```bash
xcrun clang++ -std=c++17 -O2 -Wall -Wextra -bundle -undefined dynamic_lookup -I"$NODE_INCLUDE" scripts/process-observer/darwin.cc -o .corpus/ts-observer/darwin.node
PRIVATE_ENV_FIXTURE=PRIVATE_ENV_FIXTURE node --test scripts/process-observer/native-check.mjs
```

- [ ] **Step 5: Checkpoint** both paths as `feat: expose read-only Darwin process counters to the observer worker`.

### Task 4: Exercise the real message boundary

**Files:** Create `scripts/process-observer/worker.ts`, `scripts/process-observer/driver.mjs`, `scripts/process-observer/driver-check.mjs`.

- [ ] **Step 1: Test** both engines in `driver-check.mjs`.

```js
import test from 'node:test';import assert from 'node:assert/strict';
import {open} from './driver.mjs';
for(const engine of ['python','typescript'])test(engine+' warmup, fresh rates and reset',{timeout:15000},async()=>{
 const c=open(engine,process.env.PYTHON);
 try{
  const a=await c.sample();assert.equal(a.status,'measured');assert.equal(a.intervalMs,null);
  assert(a.processes.every(r=>r.cpuPct===null));const b=await c.sample();
  assert(b.intervalMs>0);assert(b.processes.some(r=>r.cpuPct!==null));
  assert.equal(b.processes.length+b.truncated,b.attributes.readable);assert(b.processes.length<=200);
  assert(Buffer.byteLength(JSON.stringify(b))<=239*1024);
  await c.reset();assert((await c.sample()).processes.every(r=>r.intervalMs===null));
 }finally{await c.close()}
});
```

- [ ] **Step 2: Run** `node --test scripts/process-observer/driver-check.mjs`. Expect missing `driver.mjs`.
- [ ] **Step 3: Implement** `worker.ts`. Only sanitized projected rows leave the worker. Limit oversized messages before structured cloning as well as after parent projection.

```ts
import {parentPort} from 'node:worker_threads';
import {createRequire} from 'node:module';
import {Observer,type Bridge} from './observer.js';
const bridge:Bridge=createRequire(import.meta.url)('./darwin.node');
const port=parentPort!;const observer=new Observer();
port.on('message',(op:unknown)=>{
 try{
  if(op==='reset'){observer.reset();port.postMessage({version:1,ok:true});return}
  if(op!=='sample')throw Error('invalid operation');
  const t=performance.now(),scan=bridge.scan();const value=observer.sample(scan,bridge.metadata);
  const reply={...value,collectionMs:performance.now()-t};
  let bytes=Buffer.byteLength(JSON.stringify(reply));
  while(bytes>239*1024){
   const row=reply.processes.pop();if(!row)throw Error('overflow');
   bytes-=Buffer.byteLength(JSON.stringify(row))+(reply.processes.length?1:0);
   const digits=String(reply.truncated).length;reply.truncated++;bytes+=String(reply.truncated).length-digits;
  }
  port.postMessage(reply);
 }catch{port.postMessage({version:1,ok:false});port.close()}
});
```

- [ ] **Step 4: Implement** `driver.mjs`. Share the production Node validation and projection; no fake result on timeout. The controller receives only aggregate numbers.

```js
import {Worker} from 'node:worker_threads';import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {NativeCollector,projectNative} from '../../dist/panel/collectors.js';
export function open(engine,python){
 if(engine==='python'){
  const c=new NativeCollector({python});return {sample:()=>c.sample('processes'),reset:()=>c.reset(),close:()=>c.close()};
 }
 if(engine!=='typescript')throw Error('unknown engine');
 const w=new Worker(new URL('../../.corpus/ts-observer/worker.js',import.meta.url));let pending,closed=false;
 function fail(){if(closed)return;closed=true;const q=pending;pending=undefined;
  if(q){clearTimeout(q.timer);q.reject(Error('observer unavailable'))}void w.terminate()}
 w.on('error',fail);w.on('exit',fail);w.on('message',v=>{
  const q=pending;if(!q||v?.version!==1||v.ok!==true||(q.op==='sample'&&v.id!=='processes'))return fail();
  pending=undefined;clearTimeout(q.timer);q.resolve(v);
 });
 function request(op){if(closed||pending)throw Error('observer not ready');
  return new Promise((resolve,reject)=>{pending={op,resolve,reject,timer:setTimeout(fail,8000)};w.postMessage(op)})}
 return {sample:async()=>projectNative(await request('sample'),'processes'),reset:()=>request('reset'),
  close:async()=>{if(pending)fail();closed=true;await w.terminate()}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 let c;
 try{for await(const op of createInterface({input:process.stdin})){
  if(op!=='go')throw Error('unexpected input');
  const begin=performance.now();
  c??=open(process.argv[2],process.argv[3]);
  const v=await c.sample(),ms=performance.now()-begin;
  if(v.status!=='measured'||v.processes.length+v.truncated!==v.attributes.readable)throw Error('invalid evidence');
  console.log(JSON.stringify({ms,scan:v.collectionMs,readable:v.attributes.readable,rows:v.processes.length,pids:v.observerPids}));
 }}finally{await c?.close()}
}
```

- [ ] **Step 5: Verify** `build_ts && node --test scripts/process-observer/*-check.mjs`. Expect six passes, including both live engines. Run `npm test -- test/panel-monitor.test.ts test/panel-telemetry.test.ts test/process-activity.test.ts` in the isolated copy; expect all passed. This rebuilds `dist`, not `.corpus/ts-observer`.
- [ ] **Step 6: Checkpoint** the three listed paths as `feat: compare process observers behind the panel projection`.

### Task 5: Measure matched costs and make a decision

**Files:** Create `scripts/process-observer/compare.py`. Use only aggregates from `driver.mjs`; no saved snapshots, capabilities, process names, commands or paths. Record a redacted decision in `plans/session-panel.md` after measurement.

- [ ] **Step 1: Define the acceptance test.** Run `"$PYTHON" -I -B scripts/process-observer/compare.py "$(command -v node)" 2`. Expect failure for missing controller. A pass later must include two rounds, both arm summaries, finite values, opposite lead order, a clean exit for every driver and unchanged process start identities. Reject missing, partial or overlapping trials.
- [ ] **Step 2: Write** `compare.py`. `proc_pid_rusage` v2 uses the 16-byte UUID followed by counters; indexes below include the UUID. CPU is Mach ticks converted to percent of one core. Sum unique PIDs so Python includes Node **and** Python while Node's TS worker thread counts once. First sample includes worker startup but not Node program loading (driver starts lazily); report it separately. CPU spans exactly the timed request series, not the controller.

```py
import ctypes as c, json, math, os, selectors, statistics as st, subprocess as sp, sys, time
lib=c.CDLL('/usr/lib/libproc.dylib')
tb=(c.c_uint32*2)();assert c.CDLL(None).mach_timebase_info(c.byref(tb))==0 and tb[1]
scale=tb[0]/tb[1]/1e9
node=sys.argv[1];n=int(sys.argv[2]);assert 2<=n<=450

def stats(xs):
    assert xs and all(math.isfinite(x) and x>=0 for x in xs)
    return dict(zip(('median','mean','p95','max'),[round(x,4) for x in
        (st.median(xs),st.mean(xs),sorted(xs)[math.ceil(.95*len(xs))-1],max(xs))]))

def measure(ids):
    cpu=mem=0;birth=[]
    for pid in sorted(ids):
        b=(c.c_uint64*20)();assert lib.proc_pid_rusage(pid,2,c.byref(b))==0
        birth.append(b[10]);cpu+=(b[2]+b[3])*scale;mem+=b[9]/1048576
    return birth,cpu,mem

def sample(p):
    p.stdin.write('go\n');p.stdin.flush()
    with selectors.DefaultSelector() as sel:
        sel.register(p.stdout,selectors.EVENT_READ);assert sel.select(10)
    value=json.loads(p.stdout.readline());assert 0<value['rows']<=200 and value['rows']<=value['readable']
    return value

def run(order):
    clients={};ids={};data={k:[] for k in order};before={}
    try:
        for k in order:
            p=clients[k]=sp.Popen([node,'scripts/process-observer/driver.mjs',k,sys.executable],
                stdin=sp.PIPE,stdout=sp.PIPE,text=True)
            first=sample(p);ids[k]=set(first['pids']);assert p.pid in ids[k]
            assert len(ids[k])==(2 if k=='python' else 1)
            print(k,'first request ms',round(first['ms'],3),flush=True)
        for _ in range(4):
            for k in order:sample(clients[k])
        for k in order:before[k]=measure(ids[k])
        start=time.monotonic()
        for i in range(n):
            for j,k in enumerate(order if i%2==0 else order[::-1]):
                due=start+2*(i+1)+.1*j;time.sleep(max(0,due-time.monotonic()))
                assert time.monotonic()-due<.1,'missed phase; reject round'
                v=sample(clients[k]);assert set(v['pids'])==ids[k]
                b,cpu,mem=measure(ids[k]);assert b==before[k][0]
                assert v['ms']<100,'overlapping arms; widen phase equally and rerun'
                data[k].append(dict(v,mib=mem))
        elapsed=time.monotonic()-start
        for k in order:
            birth,cpu,_=measure(ids[k]);assert birth==before[k][0]
            print(k,'n',n,'elapsed',round(elapsed,3),'CPU % core',round(100*(cpu-before[k][1])/elapsed,4))
            for field in ('scan','ms','mib','readable','rows'):print(field,stats([d[field] for d in data[k]]))
        print('faster TS round trips',sum(a['ms']<b['ms'] for a,b in zip(data['typescript'],data['python'])))
    finally:
        for p in clients.values():p.stdin.close()
        for p in clients.values():assert p.wait(timeout=12)==0

run(['python','typescript']);run(['typescript','python'])
```

- [ ] **Step 3: Smoke.** Run `"$PYTHON" -I -B scripts/process-observer/compare.py "$(command -v node)" 2`. Expect two `n 2` reports per engine, stable PID sets and no assertions. Never quote these four samples as tail estimates.
- [ ] **Step 4: Measure.** Without builds or tests competing, run `"$PYTHON" -I -B scripts/process-observer/compare.py "$(command -v node)" 60` under a 300 s outer deadline. Expect two complete 120 s rounds, 120 measured samples per engine. Keep the same normal scheduling, viewer count and host workload. Keep round-level numbers, not an average of percentiles. A missed phase invalidates the round; report the outlier, do not drop slow samples. A larger phase must be declared before rerunning both arms. Never subtract overlapping costs or compare live history memory against a fresh harness.
- [ ] **Step 5: Decide.** Require no safety/identity/rate discrepancies, no lost samples or output-cap failures, equal row limits, comparable coverage (median readable counts within 5%), and in **both** rounds at least 10% lower total CPU or request p95 with neither of those regressing more than 5% and at most 2 MiB additional total mean footprint. Report first request separately, scan and request median/mean/p95/max, CPU in core-percent, mean/peak physical footprint, counts, privacy outcomes, Node/Python versions, hardware and reader selection. Keep Python if either round fails or results disagree. Do not extrapolate to launchd, a busy UI, guest mode or long-run memory stability. Before any later switch require a separate 15-minute full-panel run through history rollover, authenticated Firefox smoke, pause/reconnect and simulated sleep tests, native crash containment decision and rollback proof. No new daemon, dependency or install is authorized by this plan.
- [ ] **Step 6: Checkpoint** `scripts/process-observer/compare.py` and only the new measured decision in `plans/session-panel.md` as `perf: record matched TypeScript and Python observer costs`. Preserve all unrelated ledger entries.
