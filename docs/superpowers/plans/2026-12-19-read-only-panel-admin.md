# Read-Only Panel Administration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give a panel viewer observer-health triage, run filtering, tab-local pins and a sanitized selection download without granting control of the host or workloads.

**Architecture:** Reuse the authenticated stream and selected session already held in the browser. Pin at most 20 run IDs within the selected session, resolve them against the latest received summary, and project only explicit safe fields on download. Keep the normal full-window export intact; add no control routes, persistence, new collector or elevated role.

**Tech Stack:** Existing HTML, CSS and browser ES modules, Node asset allowlist, Vitest, Playwright.

---

## Scope and file map

Work in `mlx-graph-axi` with the existing panel code; neither of the other dated plans is required. Read `specs/session-panel.md` and `src/panel/protocol.ts:27-98`. Use an isolated checkout of the accepted baseline for builds if the current checkout serves a panel. Preserve pending work and other asset registrations. Admin means **observation and evidence curation**. No process signals, job start/stop, deletion, config changes, IAM, public binding, token reuse, write endpoint or localStorage. Never infer running or success from a journal or turn a missing time into zero.

- `src/panel/public/admin.js` owns filtering, sanitization and pin constraints. `test/panel-admin.test.ts` covers those pure transformations.
- `src/panel/public/{index.html,app.js,styles.css}` integrate health and selected-session controls into existing landmarks, with no new SPA or route.
- `src/panel/server.ts` adds a single static asset; the Playwright fixture `test/panel-browser.test.ts` mirrors that asset registration. `scripts/copy-assets.mjs` already copies this directory recursively.
- `README.md`, `specs/session-panel.md` document limits. No API change or daemon settings.

Commit instructions apply only after approval, secret and scope review. In Eval Python use `d = await commit.draft()` from the target repo (`await commit.draft(repo="../mlx-graph-axi")` from axi-toolkit), `await d.only(*paths)` with exactly that task's Files, `await d.diff()`, then `await d.commit(subject)` using the indicated subject. Never include pre-existing changes or build outputs. Defer commits depending on someone else's uncommitted baseline.

### Task 1: Define filtered rows and a narrow export projection

**Files:** Create `src/panel/public/admin.js`, `test/panel-admin.test.ts`.

- [ ] **Step 1: Create the tests.** Export only the selected session's current summaries in observed order. Filters never silently remove pins. A missing or failed measurement is a null, not a zero or a pass.

```ts
import {expect,it} from 'vitest';
// @ts-expect-error native browser JavaScript
import {filterRuns, pinSet, selection} from '../src/panel/public/admin.js';
const run={id:'r1',graph:'Tiny',device:'gpu',round:1,status:'failed',label:'unknown',
  medianMs:null,p95Ms:null,commandLine:'/private/key',error:'private'};
const session={id:'s1',name:'sensitive',state:'incomplete',verdict:null,lastEventAt:null,truncated:3,
  runs:[run,{...run,id:'r2',device:'cpu',status:'completed',round:2,medianMs:2,p95Ms:3}]};
it('filters by the combined fields without changing the original rows',()=>{
  expect(filterRuns(session.runs,' TIN ','cpu','completed').map((r:typeof run)=>r.id)).toEqual(['r2']);
  expect(filterRuns(session.runs,'','cpu','failed')).toEqual([]);
  expect(filterRuns(session.runs,'','','')).toEqual(session.runs);
});
it('caps pins and drops stale identities on changes',()=>{
  const pins=pinSet();pins.sync({id:'a',runs:Array.from({length:21},(_,i)=>({id:String(i)}))});
  for(let i=0;i<21;i++)pins.toggle(String(i));
  expect(pins.size).toBe(20);expect(pins.has('20')).toBe(false);
  pins.toggle('0');pins.toggle('20');expect(pins.has('20')).toBe(true);
  pins.sync({id:'a',runs:[{id:'20'}]});expect(pins.size).toBe(1);
  pins.sync({id:'b',runs:[{id:'20'}]});expect(pins.size).toBe(0);
});
it('omits raw properties, retains uncertainty and follows refreshed values',()=>{
  const pins=pinSet();pins.sync(session);pins.toggle('r1');
  expect(selection(session,pins)).toEqual({version:1,sessionId:'s1',state:'incomplete',verdict:null,
    lastEventAt:null,omitted:3,runs:[{id:'r1',graph:'Tiny',device:'gpu',round:1,status:'failed',label:'unknown',medianMs:null,p95Ms:null}]});
  expect(selection({...session,id:'s2'},pins)).toBeNull();
  expect(selection({...session,runs:[]},pins)).toBeNull();
  expect(selection({...session,runs:[{...run,status:'completed',medianMs:5}]},pins).runs[0].medianMs).toBe(5);
});
```

- [ ] **Step 2: Establish red.** `npm test -- test/panel-admin.test.ts` → module missing.
- [ ] **Step 3: Create `admin.js`.** Keep the upstream typed, sanitized `RunSummary` boundary; do not copy arbitrary objects into downloads.

```js
export function filterRuns(runs,graph,device,status){
  const query=graph.trim().toLowerCase();
  if(!query&&!device&&!status)return runs;
  return runs.filter(r=>(!device||r.device===device)&&(!status||r.status===status)&&
    (!query||r.graph.toLowerCase().includes(query)));
}
export function pinSet(){
  let owner=null;
  const ids=new Set();
  return {
    get owner(){return owner;},get size(){return ids.size;},
    has:id=>ids.has(id),clear:()=>ids.clear(),
    toggle(id){if(!ids.delete(id)&&ids.size<20)ids.add(id);},
    sync(session){
      const next=session?.id??null;
      if(owner!==next){owner=next;ids.clear();}
      if(!session||!ids.size)return;
      const present=new Set(session.runs.map(r=>r.id));
      for(const id of ids)if(!present.has(id))ids.delete(id);
    },
  };
}
export function selection(session,pins){
  if(!session||pins.owner!==session.id||!pins.size)return null;
  const runs=session.runs.filter(r=>pins.has(r.id)).map(r=>({id:r.id,graph:r.graph,
    device:r.device,round:r.round,status:r.status,label:r.label,medianMs:r.medianMs,p95Ms:r.p95Ms}));
  if(runs.length!==pins.size)return null;
  return {version:1,sessionId:session.id,state:session.state,verdict:session.verdict,
    lastEventAt:session.lastEventAt,omitted:session.truncated,runs};
}
```

- [ ] **Step 4: Verify.** `npm test -- test/panel-admin.test.ts` → three tests pass; identity changes clear pins even if run IDs repeat.
- [ ] **Step 5: Commit** `feat: scope evidence filters and sanitized pins to one panel session` using the two files above.

### Task 2: Add observer-health triage without another sampler

**Files:** Modify `src/panel/public/{index.html:19-24,app.js:100-115,styles.css:40-46}`, `test/panel-browser.test.ts` (append).

- [ ] **Step 1: Append the Playwright test.**

```ts
test('observer triage uses real freshness, cost and lost ticks, including while paused',async({page})=>{
  await page.clock.install();await open(page);
  const health=page.locator('#observer-health');
  await expect(health).toContainText('host: measured');
  await expect(page.locator('.reading').first()).toHaveText('25 % busy');
  await page.getByRole('button',{name:'Pause display'}).click();
  emit('source',{...snapshot.sources[0],ageMs:2990,missedTicks:4,collectionMs:7});
  await page.clock.fastForward(1200);
  await expect(health).toContainText('host: stale');
  await expect(health).toContainText('7 ms collection');
  await expect(health).toContainText('4 missed');
  await expect(page.locator('.reading').first()).toHaveText('25 % busy');
  await page.clock.fastForward(17000);
  await expect(health).toContainText('disconnected');
});
```

- [ ] **Step 2: Establish red.** `npm run test:panel:browser -- -g 'observer triage'` → missing health element.
- [ ] **Step 3: Reuse the existing timing semantics.** Immediately above the source register in `index.html` add:

```html
<h3 class="health-heading">Observer health</h3>
<p class="meta">Freshness continues to update while the display is paused. Expand Sources for observer PIDs and coverage.</p>
<ul id="observer-health" aria-label="Observer health"></ul>
```

Append to `styles.css`:

```css
.health-heading { margin-top:1rem; }
#observer-health { list-style:none; padding:0; margin:.4rem 0; font-variant-numeric:tabular-nums; }
#observer-health li { border-left:3px solid var(--amber); padding:.25rem .65rem; overflow-wrap:anywhere; }
#observer-health li[data-status="measured"] { border-color:var(--blue); }
```

At the end of `renderHeader()` in `app.js`, before its closing brace, insert the following. Keep connection state and observer status in the same render cycle.

```js
const now=performance.now();
const health=[];
for(const {source,receivedAt} of sources.values()){
  const status=sourceStatus(source,receivedAt,now,connection==='connected');
  const row=node('li',`${source.id}: ${status} · age ${duration(sourceAge(source,receivedAt,now))} · ${number(source.collectionMs)} ms collection · ${source.missedTicks} missed · ${source.truncated} omitted`);
  row.dataset.status=status;health.push(row);
}
$('observer-health').replaceChildren(...(health.length?health:[node('li','Awaiting source health')]));
```

No extra intervals, peer connections or status calls. This register intentionally keeps aging even when charts are frozen; do not use a constantly announcing ARIA live region.
- [ ] **Step 4: Verify.** `npm run test:panel:browser -- -g 'observer triage|staleness|silent streams'` → measured, stale and disconnected are distinct while paused readings stay fixed. `npm test -- test/panel-ui.test.ts` → unchanged cadence checks pass.
- [ ] **Step 5: Commit** `feat: show observer freshness and collection cost during display pause` with the four Task 2 files.

### Task 3: Filter before pagination and pin runs across pages

**Files:** Modify `src/panel/public/index.html:37-40`, `src/panel/public/app.js:1-23,100-115,170-220,259-284,302-321`, `src/panel/public/styles.css:49-55`, `src/panel/server.ts:23-30`, `test/panel-browser.test.ts:65-78` and append tests.

- [ ] **Step 1: Append browser assertions.**

```ts
for(const width of [390,1280])test(`run administration ${width}`,async({page},info)=>{
  session.runs=Array.from({length:102},(_,i)=>({...session.runs[0],id:'run-'+i,round:i+1,
    graph:i===101?'other':'small-graph',device:i===101?'cpu':'gpu'}));
  await page.setViewportSize({width,height:900});await open(page);
  await page.getByRole('button',{name:/Repeatability fixture/}).click();
  const pins=page.locator('#pin-count');
  const first=page.getByRole('button',{name:'Pin round 1 small-graph gpu',exact:true});
  await first.press('Enter');await expect(first).toBeFocused();
  await page.getByRole('button',{name:'Next runs',exact:true}).click();
  await page.getByLabel('Filter graph').fill('OTHER');await page.getByLabel('Run device').selectOption('cpu');
  await expect(page.locator('#run-rows tr')).toHaveCount(1);
  await expect(page.locator('#run-rows')).toContainText('round 102');
  await expect(pins).toContainText('1 pinned');
  await page.getByLabel('Run status').selectOption('completed');
  await expect(page.locator('#run-rows')).toContainText('No matching runs');
  await page.getByRole('button',{name:'Reset filters'}).click();
  await expect(first).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('#run-rows tr')).toHaveCount(100);
  await page.screenshot({path:info.outputPath(`admin-${width}.png`),fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  session.runs=session.runs.slice(1);emit('sessions',{sessions:[session],nextCursor:null,available:true});
  await expect(pins).toContainText('0 pinned');
});
```

- [ ] **Step 2: Establish red.** `npm run test:panel:browser -- -g 'run administration'` → pin control absent.
- [ ] **Step 3: Place controls inside the selected evidence pane.** Insert the following immediately after `<ul id="session-warnings" class="warnings"></ul>` on `index.html:39`. Keep the five existing table columns and the original run-detail button name unchanged. Append the CSS below.

```html
<fieldset id="run-admin" disabled>
  <legend>Manage this view</legend>
  <div class="toolbar">
    <label>Filter graph <input id="run-graph" type="search" maxlength="128" autocomplete="off"></label>
    <label>Run device <select id="run-device"><option value="">All devices</option><option value="cpu">CPU</option><option value="gpu">GPU</option></select></label>
    <label>Run status <select id="run-status"><option value="">All statuses</option><option>pending</option><option>completed</option><option>failed</option></select></label>
    <button id="reset-runs" type="button">Reset filters</button>
  </div>
  <p class="meta" id="pin-count" role="status"></p>
  <div class="actions"><button id="clear-pins" type="button">Clear pins</button></div>
</fieldset>
```

```css
#run-admin { margin:.6rem 0; min-inline-size:0; border:1px solid var(--line); }
#run-admin .toolbar { flex-wrap:wrap; gap:.75rem; }
#run-admin select { display:block; min-height:42px; font:inherit; max-width:100%; }
#run-rows [data-pin] { display:block; margin-top:.25rem; }
#run-rows [data-pin][aria-pressed="true"] { color:var(--white); background:var(--blue); }
```

- [ ] **Step 4: Mount the pure helpers.** Insert `"/admin.js":["admin.js","text/javascript; charset=utf-8"],` in `server.ts` assets and `"/admin.js":"admin.js",` in Playwright fixture assets. In `app.js` import `import {filterRuns,pinSet,selection} from './admin.js';`. Add by `lifetime`:

```js
const pins=pinSet();
let selectionAvailable=false;
function adminEnabled(){return !!selected && selectionAvailable && !paused && connection==='connected';}
function resetFilters(){
  for(const id of ['run-graph','run-device','run-status'])$(id).value='';
  runPage=0;
}
function syncControls(){
  const disabled=!adminEnabled();
  $('run-admin').disabled=disabled;
  $('clear-pins').disabled=!pins.size;
  for(const b of $('run-rows').querySelectorAll('[data-pin]')){
    b.disabled=disabled||(!pins.has(b.dataset.pin)&&pins.size>=20);
  }
}
```

Call `syncControls();` at the end of `renderHeader`. In `refreshSelection` immediately after `selected = value.selectedSession;` insert `selectionAvailable=!!selected; pins.sync(selected);`. Replace its one-line `catch` before `finally` with:

```js
} catch {
  if(version===selectionVersion){
    selectionAvailable=false;syncControls();
    if(connection!=='unauthorized')message('Selected session evidence is unavailable.');
  }
}
```

After the line assigning `sessionId = button.dataset.session;` and clearing `selected` in the session-list click handler insert `pins.sync(null); selectionAvailable=false; resetFilters();`. At the top of that handler, before looking up the button, insert `if(paused || connection!=='connected')return;` to avoid changing the selection while frozen. Pins are per selection, not a cross-session watch list.
- [ ] **Step 5: Integrate filtered pagination.** In `renderSessions` by `focusedRun`, capture `const focusedPin=document.activeElement?.dataset.pin;`. Replace the single `runNavigation.hidden =` statement with:

```js
const visible=filterRuns(selected?.runs??[],$('run-graph').value,$('run-device').value,$('run-status').value);
$('pin-count').textContent=`${visible.length} matching of ${selected?.runs.length??0} loaded · ${pins.size} pinned (max 20; includes hidden rows)`;
runNavigation.hidden=visible.length<=100;
syncControls();
```

Keep the original unfiltered session summary. Replace the block from `runPage = Math.max` through the opening `for (const run of selected.runs.slice` line, inclusive:

```js
runPage=Math.max(0,Math.min(runPage,Math.ceil(visible.length/100)-1));
runsPrevious.disabled=runPage===0;
runsNext.disabled=(runPage+1)*100>=visible.length;
runRange.textContent=`Showing runs ${runPage*100+1}–${Math.min(visible.length,(runPage+1)*100)} of ${visible.length}`;
for(const run of visible.slice(runPage*100,(runPage+1)*100)){
```

After `cell.append(button);` in that loop add:

```js
const pin=node('button',pins.has(run.id)?'Pinned':'Pin');
pin.type='button';pin.dataset.pin=run.id;
pin.setAttribute('aria-label',`Pin round ${run.round} ${run.graph} ${run.device}`);
pin.setAttribute('aria-pressed',String(pins.has(run.id)));cell.append(pin);
```

After the current empty-run check insert:

```js
if(selected.runs.length&&!visible.length)emptyRow(body,5,'No matching runs. Reset filters to show every loaded row.');
syncControls();
if(focusedPin)for(const b of body.querySelectorAll('[data-pin]')){
  if(b.dataset.pin===focusedPin)b.focus({preventScroll:true});
}
```

- [ ] **Step 6: Add event handlers.** Before the existing `run-rows` click handler add these listeners; the existing `[data-run]` selector does not match sibling `[data-pin]` buttons. Filtering affects the list, not the selected detail or session totals.

```js
for(const id of ['run-graph','run-device','run-status']){
  $(id).addEventListener(id==='run-graph'?'input':'change',()=>{runPage=0;renderSessions();});
}
$('reset-runs').addEventListener('click',()=>{resetFilters();renderSessions();});
$('clear-pins').addEventListener('click',()=>{pins.clear();renderSessions();});
$('run-rows').addEventListener('click',event=>{
  const pin=event.target.closest('[data-pin]');
  if(!pin||!adminEnabled()||!selected.runs.some(r=>r.id===pin.dataset.pin))return;
  pins.toggle(pin.dataset.pin);renderSessions();
});
```

- [ ] **Step 7: Verify.** `npm test -- test/panel-admin.test.ts test/panel-server.test.ts && npm run test:panel:browser -- -g 'run administration|large run histories|selected sidecar'` → filter, navigation, pin eviction and existing run selection pass. Inspect `admin-390.png` and `admin-1280.png` in Playwright outputs: keyboard focus visible, controls wrap, horizontal scroll confined to the table.
- [ ] **Step 8: Commit** `feat: filter session evidence and pin up to twenty runs per tab` with Task 3 paths.

### Task 4: Download only pinned, sanitized run summaries

**Files:** Modify `src/panel/public/index.html` (Task 3 controls), `src/panel/public/app.js` (`syncControls` and original export handler at baseline lines 317-327), `test/panel-browser.test.ts` (append), `README.md` and `specs/session-panel.md` (append).

- [ ] **Step 1: Append Playwright coverage for the real browser download.**

```ts
test('pinned export is a tab-local allowlist, not a telemetry or sidecar export',async({page,context})=>{
  session.runs.push({...session.runs[0],id:'run-b',round:2,graph:'private-other'});
  await open(page);await page.getByRole('button',{name:/Repeatability fixture/}).click();
  const save=page.getByRole('button',{name:'Export pinned JSON'});
  await expect(save).toBeDisabled();
  await page.getByRole('button',{name:'Pin round 1 small-graph gpu'}).click();
  await page.getByLabel('Filter graph').fill('private-other');
  const second=await context.newPage();await open(second);
  await second.getByRole('button',{name:/Repeatability fixture/}).click();
  await expect(second.locator('#pin-count')).toContainText('0 pinned');await second.close();
  await page.getByRole('button',{name:'Pause display'}).click();await expect(save).toBeDisabled();
  await page.getByRole('button',{name:'Resume display'}).click();
  const download=page.waitForEvent('download');await save.click();
  const file=await download;expect(file.suggestedFilename()).toBe('mlx-pinned-runs.json');
  const text=await readFile((await file.path())!,'utf8');
  expect(JSON.parse(text)).toEqual({version:1,sessionId:'session-a',state:'incomplete',verdict:null,
    lastEventAt:session.lastEventAt,omitted:0,runs:[{id:'run-a',graph:'small-graph',device:'gpu',round:1,
    status:'failed',label:'unknown',medianMs:null,p95Ms:null}]});
  expect(text).not.toContain(token);expect(requests.some(r=>r.path.startsWith('/api/export'))).toBe(false);
  await page.getByRole('button',{name:'Clear pins'}).click();await expect(save).toBeDisabled();
});
```

- [ ] **Step 2: Verify red.** `npm run test:panel:browser -- -g 'pinned export'` → missing Export pinned JSON.
- [ ] **Step 3: Add the control.** After `Clear pins` inside the same fieldset add `<button id="export-pins" type="button" disabled>Export pinned JSON</button>`. In `syncControls()` add `$('export-pins').disabled=disabled || !pins.size;`. Replace the full original `$('export')` click handler with:

```js
function downloadJSON(blob,name){
  const url=URL.createObjectURL(blob),anchor=node('a');
  anchor.href=url;anchor.download=name;anchor.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
$('export-pins').addEventListener('click',()=>{
  const data=adminEnabled()?selection(selected,pins):null;
  if(!data){message('Refresh the selected session and pin current runs before exporting.');return;}
  downloadJSON(new Blob([JSON.stringify(data)+'\n'],{type:'application/json'}),'mlx-pinned-runs.json');
});
$('export').addEventListener('click',async()=>{
  try {
    const response=await request(`/api/export${sessionId?`?sessionId=${encodeURIComponent(sessionId)}`:''}`);
    downloadJSON(await response.blob(),'mlx-graph-panel.json');
  } catch {if(connection!=='unauthorized')message('Export unavailable. Reconnect before exporting current evidence.');}
});
```

- [ ] **Step 4: Document the contract.** Append this text to `README.md` and `specs/session-panel.md`:

```markdown
### Read-only administration

Observer health shows freshness, collection cost, missed ticks and omitted records. Display pause does not stop sampling. Filter the selected session's loaded runs by graph, device or status before pagination; totals still describe the recorded session. Pin up to 20 runs in this tab. Pins survive filtering but clear on reselection or reload; missing runs drop out on refresh. Export pinned JSON downloads the latest received summaries for all pins, including hidden rows, with the session state, last event time, verdict and omission count. It excludes raw errors, process data, commands, paths, credentials and sidecars. Export JSON remains the separate telemetry export. Neither operation starts, cancels or changes anything on the host.
```

- [ ] **Step 5: Verify the integrated panel.** `npm test -- test/panel-admin.test.ts test/panel-ui.test.ts test/panel-server.test.ts test/panel-cli.test.ts test/panel-sessions.test.ts && npm run test:panel:browser && npm run test:package` → no failures; original full export, auth, pause, reconnect, guest, mobile and desktop tests remain green. No native workload is needed.
- [ ] **Step 6: Commit** `feat: download sanitized pinned summaries without adding write privileges` with Task 4 paths. No service restart or publication.
