# Panel Computation Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user navigate the selected-output dependencies of an existing v1 capture inside the local monitoring panel without executing MLX.

**Architecture:** An explicit `panel --show-capture --session-dir DIR` reads one immutable projection at startup through the existing isolated standard-library DOT validator. Only an authenticated GET returns this bounded projection; requests cannot choose a path or start a worker. A keyboard-operable dependency explorer renders one neighborhood at a time with text equivalents, stable sharing and numbered input/producer slots.

**Tech Stack:** Python standard library, TypeScript/Node 24, native HTML/SVG, Vitest and Playwright. No Graphviz, remote assets or package changes.

---

## Scope and file map

Start in `mlx-graph-axi` with the unified workloads and session panel baseline. Read `specs/{workloads,session-panel,architecture}.md` first. This plan stands on its own. If also implementing the profile or admin plans, preserve their entries; edit shared lists additively. Use an isolated checkout with the accepted baseline for builds, not a running panel's mutable `dist/`. No benchmark, capture, arbitrary code, raw DOT response, runner permissions, graph-to-profile inference or persistent browser state.

- `src/worker/graph_diff.py` projects its already validated selected slice. `src/worker/topology.ts` checks the compact over-the-pipe contract. `src/worker/run.ts` retains the existing resolver, caps, timeout and no-site isolation.
- `src/cli/commands.ts` and `src/commands/panel.ts` take one opt-in flag. `src/panel/server.ts` holds one projection per invocation, outside snapshots, heartbeats and exports.
- `src/panel/public/{index.html,app.js,topology.js,styles.css}` present a bounded input fan-in view, unrelated to GNN data adjacency. No new collector or subscription.
- `test/{diff.test.ts,panel-cli.test.ts,panel-server.test.ts,panel-browser.test.ts}` cover native file grammar, protocol, HTTP and browser semantics. `scripts/test-package.mjs` exercises a real installed CLI without MLX. `specs/session-panel.md`, `README.md` and the package-local skill cover usage.

Commit steps below require approval, reviewed diff and secret checks. For each task in Eval Python run `d = await commit.draft()` in the target checkout (or `await commit.draft(repo="../mlx-graph-axi")` from axi-toolkit), `await d.only(*paths)` with its Files list, `await d.diff()`, then `await d.commit(subject)` with that task's subject. Never take unrelated edits. If an earlier baseline is uncommitted, leave dependent changes local until the baseline is integrated.

### Task 1: Project a validated capture to compact numeric references

**Files:** Modify `test/diff.test.ts:1-40` and append tests, `src/worker/graph_diff.py:260-300`, `src/worker/run.ts:72-112,185-244,254-280`; create `src/worker/topology.ts`.

- [ ] **Step 1: Add a selected-slice test to `test/diff.test.ts`.** Reuse the existing `bundle`, `source`, `sink`, `dot` and `op` helpers. New local indices are not exported native IDs. The test checks that repeated operands point to the same dependency, not two copied leaves.

```ts
import { readTopology } from '../src/worker/run.js';
import { isTopology } from '../src/worker/topology.js';

it.each(['0.32.4','0.32.5'])('projects only reachable slot-preserving data for %s', async mlx_version=>{
  const b=bundle(dot(source('x'),sink('pool'),sink('other'),op(901,'Add'),op(42,'Arange'),
    '"x" -> 901','"x" -> 901','901 -> "pool"','42 -> "other"'),{mlx_version});
  const view=await readTopology('python3',b.dir);
  expect(view.digest).toBe(b.meta.dot_sha256);
  expect(view.nodes.map(n=>n.label).sort()).toEqual(['Add','pool','x']);
  const root=view.roots[0]!, add=view.nodes[root]!.deps[0]![1];
  const input=view.nodes.findIndex(n=>n.label==='x');
  expect(view.nodes[add]!.deps).toEqual([['input:0',input],['input:1',input]]);
  expect(JSON.stringify(view)).not.toContain('Arange');
  expect(isTopology({...view,roots:[-1]})).toBe(false);
  expect(isTopology({...view,nodes:[{label:'<script>',deps:[]}]})).toBe(false);
  expect(isTopology({...view,nodes:[{label:'x',deps:[['producer:0',999]]}]})).toBe(false);
  writeFileSync(join(b.dir,'graph.dot'),simple+'\n');
  await expect(readTopology('python3',b.dir)).rejects.toThrow(/dot_sha256/);
});
```

- [ ] **Step 2: Verify red.** `npm test -- test/diff.test.ts -t 'projects only reachable'` → missing topology module.
- [ ] **Step 3: Reuse `_read_bundle`.** Immediately before `def execute` in `graph_diff.py` insert:

```python
def topology(snapshot):
    meta = snapshot.meta
    ids = {path: index for index, path in enumerate(snapshot.nodes)}
    anchors = set(meta['anchors'])
    nodes = [dict(label=path if path in anchors else label, deps=[])
             for path, label in snapshot.nodes.items()]
    for (consumer, slot), target in snapshot.edges.items():
        nodes[ids[consumer]]['deps'].append([slot, ids[target]])
    return dict(version=1, mlx=meta['mlx_version'], digest=meta['dot_sha256'],
                device=meta['device'], workload=meta['workload'], point=meta['capture_point'],
                roots=[ids[name] for name in sorted(meta['selected_outputs'])], nodes=nodes)
```

Insert at the top of `execute(request)` before the diff-only checks:

```python
    if (isinstance(request, dict) and request.keys() == {'version', 'action', 'directory'}
            and type(request['version']) is int and request['version'] == VERSION
            and request['action'] == 'topology' and isinstance(request['directory'], str)
            and request['directory']):
        return topology(_read_bundle(request['directory']))
```

No DOT parser fork. The existing `_snapshot` already enforces digest, anchors, cycle rejection, full-graph limits, selected-output reachability and canonicalized sharing. Local indices are valid for this view alone. No matching to another invocation by index.

- [ ] **Step 4: Create `src/worker/topology.ts`.** Require exact field counts and bounded strings; avoid a large flatten or recursive walk. This is a second check on transport integrity, not a replacement for Python validation.

```ts
export type TopologyRequest={action:'topology';directory:string};
export type Topology={version:1;mlx:'0.32.4'|'0.32.5';digest:string;device:string;workload:string;point:string;
  roots:number[];nodes:{label:string;deps:[string,number][]}[]};
function row(v:unknown,n:number):v is Record<string,unknown>{
  return !!v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).length===n;
}
export function isTopology(v:unknown):v is Topology {
  if(!row(v,8)||v.version!==1||(v.mlx!=='0.32.4'&&v.mlx!=='0.32.5')||
    typeof v.digest!=='string'||!/^[0-9a-f]{64}$/.test(v.digest)||
    ![v.device,v.workload,v.point].every(s=>typeof s==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(s))||
    !Array.isArray(v.nodes)||!v.nodes.length||v.nodes.length>10000||
    !Array.isArray(v.roots)||!v.roots.length||v.roots.length>256) return false;
  const size=v.nodes.length;
  const ref=(i:unknown)=>typeof i==='number' && Number.isSafeInteger(i) && i>=0 && i<size;
  if(!v.roots.every(ref)||new Set(v.roots).size!==v.roots.length) return false;
  let edges=0;
  for(const node of v.nodes){
    if(!row(node,2)||typeof node.label!=='string'||
       !(/^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(node.label)||(v.mlx==='0.32.5'&&node.label==='Scatter Sum'))||
       !Array.isArray(node.deps)||(edges+=node.deps.length)>50000) return false;
    for(const d of node.deps) if(!Array.isArray(d)||d.length!==2||typeof d[0]!=='string'||
       !/^(input|producer):[0-9]{1,5}$/.test(d[0])||!ref(d[1])) return false;
  }
  return true;
}
```

- [ ] **Step 5: Extend `run.ts`.** Add the import, append `| TopologyRequest` to `Request` and `| Topology` to the implementation result union. Add `topology:'graph_diff.py',` inside `scripts`. Insert the overload before the implementation, and the wrapper at file end:

```ts
import { isTopology, type Topology, type TopologyRequest } from './topology.js';
```
```ts
export function runWorker(python:string,request:TopologyRequest,timeoutMs?:number):Promise<Topology>;
```
```ts
export async function readTopology(python:string|undefined,directory:string):Promise<Topology>{
  return runWorker(await selectPython(python,'topology'),{action:'topology',directory});
}
```

Add `if(action==='topology') return 'Select a supported v1 capture directory and a standard-library Python interpreter.';` first in `suggestion`. For platform selection replace `action !== "diff" &&` with `action !== "diff" && action !== "topology" &&`. Define `const offline=request.action==='diff'||request.action==='topology';` before the first `try` in `runWorker`; use `const flags=offline?['-I','-S','-B']:['-B'];`, `const cap=offline && name==='stdout'?4*1024*1024:maxPipeBytes;` and replace the diff condition in the stderr suppression ternary with `offline`. Keep other suppression conditions. Before the existing `diff` result branch insert:

```ts
} else if(request.action==='topology' && isTopology(reply.result)) {
  resolve(reply.result);
```

- [ ] **Step 6: Verify.** `npm test -- test/diff.test.ts test/worker.test.ts` → same-version .4/.5 projections, tamper refusal, prior comparison and transport tests pass. A supported-host skip is not MLX evidence.
- [ ] **Step 7: Commit** `feat: project selected MLX dependencies without executing workloads` with Task 1 files.

### Task 2: Opt into one read-only graph per panel process

**Files:** Modify `src/cli/commands.ts:49-59`, `src/commands/panel.ts:17-32`, `src/panel/server.ts:10-20,54-65,99-113`, `test/panel-cli.test.ts:32-54`, `test/panel-server.test.ts:25-55`, `scripts/test-package.mjs:62-95`.

- [ ] **Step 1: Add red tests.** Inside the CLI suite add:

```ts
it('requires an explicit capture root',()=>{
  const reply=run('--show-capture','--no-open');
  expect(reply.status).toBe(2);
  expect(JSON.parse(reply.stdout).error).toContain('--session-dir');
});
```

Include `'/api/topology'` in the server test's unauthenticated and foreign-origin path array. Append:

```ts
it('will not discover captures or start workers from a GET',async()=>{
  const {base,headers}=await launch();
  expect((await fetch(base+'/api/topology',{headers})).status).toBe(404);
  expect((await fetch(base+'/api/topology?directory=x',{headers})).status).toBe(400);
  expect((await fetch(base+'/api/topology',{headers,method:'POST'})).status).toBe(405);
});
```

In `scripts/test-package.mjs`, change only the panel launch argv to `["panel","--no-open","--json","--show-capture","--session-dir",join(temporary,"base"),"--python","python3"]`. The preceding package test already created a valid base capture. After the authorization variable add:

```js
const topologyURL = url.origin + '/api/topology';
const loadTopology = async () => {
  const res=await fetch(topologyURL,{headers:{authorization}});
  assert.equal(res.status,200);return res.json();
};
const view=await loadTopology();
assert.deepEqual(view.nodes.map(n=>n.label).sort(),['Square','x','y']);
assert.equal(JSON.stringify(view).includes(temporary),false);
assert.equal(JSON.stringify(view).includes('digraph'),false);
writeFileSync(join(temporary,'base','graph.dot'),'changed after start');
assert.deepEqual(await loadTopology(),view);
```

- [ ] **Step 2: Verify red.** `npm test -- test/panel-cli.test.ts -t 'explicit capture root'` → unknown flag diagnostic, not a missing directory diagnostic.
- [ ] **Step 3: Add the CLI opt-in.** Add this entry to `panelSpec.flags`:

```ts
{name:'show-capture',type:'boolean',description:'read a v1 capture once from explicit --session-dir; no MLX execution'},
```

In `src/commands/panel.ts`, before the `python` declaration add:

```ts
if(parsed.flags['show-capture']===true && directory===undefined){
  throw new UsageError('--show-capture requires --session-dir',`${TOOL} panel --help`);
}
```

Pass `showCapture: parsed.flags['show-capture']===true,` as an additional property to `startPanel`. In `server.ts` add `showCapture?:boolean;` to `PanelOptions`, import `import {readTopology} from '../worker/run.js';`, and insert immediately **after** `SessionStore.open`, before starting the hub:

```ts
const topology=options.showCapture && options.explicitSessionDirectory
  ? await readTopology(options.python,options.sessionDirectory).catch(()=>null)
  : undefined;
```

After authentication and query checks and before the `sessions` branch insert:

```ts
if(url.pathname==='/api/topology'){
  if(topology===undefined) json(response,404,{error:'No capture selected'});
  else if(topology===null) json(response,422,{error:'Capture invalid or reader unavailable'});
  else json(response,200,topology);
  return;
}
```

An invalid capture cannot become an empty graph. No shell, API path option, cache refresh, Python stderr, automatic fallback, topology in export/SSE or second reader on reconnect. A missing optional reader does not take the telemetry view down.
- [ ] **Step 4: Verify.** `npm test -- test/panel-cli.test.ts test/panel-server.test.ts test/panel-lifecycle.test.ts && npm run test:package` → private installed panel returns the verified original projection even after the fixture changes. Keep the normal no-Python panel start covered by `panel-cli.test.ts`. Retain the original package test launch as well: wrap the existing `const panel = spawn` through its cleanup in `for (const showCapture of [false,true]) {` and `}`. In that loop use the following argv instead of the single capture-only argv from Step 1:
 
```js
const args=['panel','--no-open','--json'];
if(showCapture)args.push('--show-capture','--session-dir',join(temporary,'base'),'--python','python3');
const panel=spawn(bin,args,{cwd:temporary,env,stdio:['ignore','pipe','pipe']});
```
 
Wrap the Step 1 projection assertions (from `const topologyURL` through the second `loadTopology()` assertion) in `if (showCapture) {` and `}`. Keep both the existing static response and authenticated snapshot assertions outside that condition, inside the loop. Run the verification command after these edits.
- [ ] **Step 5: Commit** `feat: gate a fixed capture projection behind panel authentication` with the Task 2 paths.

### Task 3: Navigate dependencies without drawing an unbounded graph

**Files:** Create `src/panel/public/topology.js`; modify `src/panel/public/{app.js:1-3,app.js:100-110,index.html:22-25,styles.css:35-42}`, `src/panel/server.ts:23-30`, `test/panel-browser.test.ts:1-100` and append tests, `specs/session-panel.md`, `README.md`, `src/skill/content.ts:35-39`, `skills/mlx-graph-axi/SKILL.md`.

- [ ] **Step 1: Exercise navigation, duplicate edges, paging and read failure.** Add this branch immediately after the authenticated fixture's JSON Content-Type header:

```ts
if(url.pathname==='/api/topology'){
  response.end(JSON.stringify({version:1,mlx:'0.32.5',digest:'a'.repeat(64),device:'cpu',workload:'gcn-v1',
    point:'post-forward-pre-eval',roots:[0],nodes:[{label:'output',deps:[['producer:0',1]]},
      {label:'Concatenate',deps:Array.from({length:13},(_,i)=>['input:'+i,2])},{label:'features',deps:[]}]}));return;
}
```

Append to `test/panel-browser.test.ts`:

```ts
for(const width of [390,1280])test(`capture dependencies ${width}`,async({page},info)=>{
  await page.setViewportSize({width,height:900});await open(page);
  const graph=page.locator('#dependency-view');
  const load=page.getByRole('button',{name:'Inspect capture'});
  await load.click();await graph.getByRole('button',{name:'producer:0 → Concatenate #1'}).press('Enter');
  await expect(graph.locator('svg path')).toHaveCount(12);
  await expect(graph.locator('li button')).toHaveCount(12);
  await expect(graph.getByRole('button',{name:'input:0 → features #2'})).toBeVisible();
  await expect(graph.getByRole('button',{name:'input:1 → features #2'})).toBeVisible();
  await page.screenshot({path:info.outputPath(`dependencies-${width}.png`),fullPage:true});
  await graph.getByRole('button',{name:'Next inputs'}).click();
  await graph.getByRole('button',{name:'input:12 → features #2'}).click();
  await expect(graph).toContainText('No visible upstream dependencies');
  await graph.getByRole('button',{name:'Back one node'}).click();
  await expect(graph).toContainText('input:12');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.route('**/api/topology',route=>route.fulfill({status:422,body:'{}'}));
  await load.click();await expect(graph).toContainText('Capture unavailable');
  await expect(graph.locator('svg')).toHaveCount(0);
});
```

- [ ] **Step 2: Verify red.** `npm run test:panel:browser -- -g 'capture dependencies'` → no Inspect capture button.
- [ ] **Step 3: Build an accessible local diagram.** Create `topology.js`. Arrows point **from consumer to dependency**, not in execution order. Full text remains available beside the small SVG. Repeated slots have separate arrows but the same local ID. The stack holds at most the validated DAG depth; each path only navigates upstream.

```js
const perPage=12;
function glyph(tag,attrs,text){
  const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [key,value] of Object.entries(attrs))el.setAttribute(key,String(value));
  if(text!==undefined)el.textContent=text;
  return el;
}
function diagram(id,items){
  const height=items.length*32+16, y=height/2;
  const svg=glyph('svg',{viewBox:`0 0 310 ${height}`,'aria-hidden':'true'});
  svg.append(glyph('text',{x:4,y:y+4},`#${id}`));
  items.forEach(([slot,to],i)=>{
    const row=24+32*i;
    svg.append(glyph('path',{d:`M54 ${y} C80 ${y} 84 ${row} 102 ${row} h12 l-5 -4 m5 4 l-5 4`}),
      glyph('text',{x:122,y:row+4},`${slot} → #${to}`));
  });
  return svg;
}
export function showGraph(target,data,node){
  const stack=[];
  let id=data.roots[0],page=0;
  const title=i=>`${data.nodes[i].label} #${i}`;
  const roots=node('select'); roots.setAttribute('aria-label','Selected output');
  for(const i of data.roots){const opt=node('option',title(i));opt.value=String(i);roots.append(opt);}
  const body=node('div');
  const button=(text,run,disabled=false)=>{
    const b=node('button',text);b.type='button';b.disabled=disabled;
    b.addEventListener('click',()=>{run();draw(true);});return b;
  };
  function draw(focus){
    const deps=data.nodes[id].deps, start=page*perPage, items=deps.slice(start,start+perPage);
    const heading=node('h3',title(id));heading.tabIndex=-1;
    const actions=node('div',undefined,'actions');
    actions.append(button('Back one node',()=>{[id,page]=stack.pop();},!stack.length),
      button('Previous inputs',()=>page--,page===0),button('Next inputs',()=>page++,start+items.length>=deps.length));
    body.replaceChildren(heading,actions);
    if(!deps.length) body.append(node('p','No visible upstream dependencies; earlier evaluation is unknown.'));
    else {
      const list=node('ul');
      for(const [slot,to] of items){
        const li=node('li');li.append(button(`${slot} → ${title(to)}`,()=>{stack.push([id,page]);id=to;page=0;}));list.append(li);
      }
      const pair=node('div',undefined,'dependency-pair');pair.append(diagram(id,items),list);
      body.append(node('p',`Dependencies ${start+1}–${start+items.length} of ${deps.length}`),pair);
    }
    if(focus)heading.focus();
  }
  roots.addEventListener('change',()=>{id=Number(roots.value);stack.length=0;page=0;draw(false);});
  target.replaceChildren(node('p',`${data.workload} / ${data.device} · MLX ${data.mlx} · ${data.point} · ${data.nodes.length} reachable nodes`),
    node('p',`DOT SHA-256: ${data.digest}`),roots,body);
  draw(false);
}
```

- [ ] **Step 4: Mount the explorer.** Add before the host processes section in `index.html`:

```html
<section aria-labelledby="dependency-title">
  <div class="section-heading"><h2 id="dependency-title">Recorded computation graph</h2><button type="button" id="inspect-capture" disabled>Inspect capture</button></div>
  <p>Consumer → dependency. Numbers identify nodes in this view only. Not execution order, kernel timing or memory use.</p>
  <fieldset id="dependency-view" aria-label="Visible dependencies" disabled>Use --show-capture with a saved bundle.</fieldset>
</section>
```

Append `styles.css`:

```css
#dependency-view { min-inline-size:0; margin:.6rem 0; border:1px solid var(--line); overflow-wrap:anywhere; }
#dependency-view select, #dependency-view button { max-width:100%; font:inherit; white-space:normal; overflow-wrap:anywhere; }
.dependency-pair { display:grid; grid-template-columns:minmax(0,340px) minmax(0,1fr); align-items:center; gap:1rem; }
.dependency-pair ul { margin:0; padding:0; list-style:none; }
.dependency-pair svg { height:auto; width:100%; font:13px monospace; fill:var(--ink); }
.dependency-pair path { fill:none; stroke:var(--blue); stroke-width:1.5; }
@media (max-width:700px) { .dependency-pair { grid-template-columns:minmax(0,1fr); } }
```

In `server.ts` assets insert `"/topology.js":["topology.js","text/javascript; charset=utf-8"],`; in fixture assets add `"/topology.js":"topology.js",`. In `app.js` import `import {showGraph} from './topology.js';`, declare `let graphLoading=false;` by `lifetime`, and insert in `renderHeader`:

```js
$('inspect-capture').disabled=graphLoading||paused||connection!=='connected';
$('dependency-view').disabled=paused||connection!=='connected';
```

Before the pause listener insert:

```js
$('inspect-capture').addEventListener('click',async()=>{
  const view=$('dependency-view');graphLoading=true;renderHeader();view.textContent='Reading selected capture';
  try {
    const data=await json('/api/topology');
    if(!paused&&!stopped&&connection==='connected')showGraph(view,data,node);
    else view.textContent='Select Inspect capture after reconnecting and resuming.';
  } catch {view.textContent='Capture unavailable. Check --show-capture, the v1 bundle and Python.';}
  finally {graphLoading=false;renderHeader();}
});
```

- [ ] **Step 5: Document use.** Append this text to `README.md` and `specs/session-panel.md`. Insert the first paragraph as plain text under Monitoring in `src/skill/content.ts`:

```text
For a previously saved computation graph, run mlx-graph-axi panel --show-capture --session-dir baseline --python python3 and choose Inspect capture. The directory must itself contain capture.json and graph.dot. A standard-library reader validates the bundle once at startup; choose another invocation for another capture. Only selected-output dependencies appear. This is not runtime history, kernel attribution or graph-dataset adjacency.

GET /api/topology requires the panel capability, accepts no query, and returns the fixed projection, 404 without opt-in, or 422 for unusable evidence. Nothing in the browser can request a different path or rerun a workload. The visualization shows up to twelve slots per page. Local node numbers preserve sharing, not cross-run identity. No graph is included in the default export.
```

- [ ] **Step 6: Verify.** `npm run build && npm run skill:gen && npm run skill:check && npm test -- test/diff.test.ts test/worker.test.ts test/panel-server.test.ts test/panel-cli.test.ts test/panel-ui.test.ts && npm run test:panel:browser && npm run test:package`. Expect all applicable tests pass. Inspect `dependencies-390.png` and `dependencies-1280.png` from Playwright: slot arrows terminate at readable IDs, the duplicate input is apparent, no page overflow, focus remains visible. With no approved saved capture use only packaged synthetic inputs; never generate a capture to satisfy this check.
- [ ] **Step 7: Commit** `feat: navigate recorded MLX dependencies in the read-only panel` with Task 3 files only. Do not restart existing sessions or change global skills.
