---
status: done
depends: [vm-process-activity]
specs:
  - specs/session-panel.md
  - specs/architecture.md
  - specs/process-activity.md
  - specs/commands.md
---

# Plan: Read-only browser session administration

## Scope

Add `mlx-graph-axi panel`: an explicitly launched local browser panel with real-time host CPU/memory, process and GPU charts, optional Colima telemetry, and existing repeatability-session evidence. The user chose observation only, including inspection and sanitized export. This plan does not authorize implementation merely by existing.

No start/cancel benchmark actions, arbitrary process/container controls, remote hosting, desktop wrapper, automatic scheduling, forecasting model or changes to benchmark/gate criteria. "Pop up" means opening the ready local URL in the default browser; the OS/browser controls tab versus window behavior.

## Implements

- `specs/session-panel.md`: command lifecycle, access controls, bounded sampling/transport, session evidence and browser interface.
- `specs/architecture.md`: extend the current one-shot-only architecture with an explicitly long-lived optional panel; retain the independent benchmark worker and packaging boundaries.
- `specs/process-activity.md`: reuse native counters, identities, sanitization, clock-domain semantics and observer-cost reporting without changing benchmark capture.
- `specs/commands.md`: document panel options, output, foreground lifetime and operational errors.

## Approach

### Design decisions

Use the existing Node/TypeScript runtime, built-in HTTP server, a shared telemetry hub and authenticated SSE framing over streaming fetch. Ship native HTML/CSS/browser JavaScript under `dist/panel/public`; no SPA framework, CDN or runtime bundler is required. Use a persistent Python subprocess for native host counters and optional guest capture, not one Python launch per sample. Keep existing read-only GPU telemetry in a separately bounded adapter.

Alternatives considered: a desktop wrapper adds signing/distribution overhead without improving the requested data flow; a remotely hosted dashboard introduces account and network-exposure requirements absent from this request. WebSockets are unnecessary for a read-only stream. These choices do not prevent later browser UI changes behind the same protocol.

A session means a persisted repeatability gate identified by its journal/report, not an OMP conversation or arbitrary shell process. Live host telemetry is useful with no session selected. Existing standalone benchmarks remain unchanged and unregistered.

### 1. Contracts and registration

Files:
- Create `src/panel/protocol.ts` for versioned public types and runtime validation.
- Add panel metadata in `src/cli/commands.ts`, implementation in new `src/commands/panel.ts`, registration in `src/index.ts`.
- Amend `specs/commands.md` and `specs/architecture.md` during implementation to incorporate the approved panel contract; do not rewrite historical done plans or the in-progress measurement gate.
- Create `test/panel-cli.test.ts`.

Actions:
1. Define `PanelSnapshot`, `SourceState`, `TelemetrySample`, `SessionSummary` and `RunDetail` as explicit projections, not arbitrary JSON passthrough. The wire envelope is `{version: 1, seq, observedAt, type, data}`; types are `snapshot`, `source`, `sessions`, `heartbeat` and `reset`.
2. Use timestamps plus numeric monotonic durations; distinguish host busy percent from process percent-of-one-core. Every source includes status/reason, observation age, coverage and collection duration.
3. Implement the exact command flags in the spec with existing argument/error conventions. Resolve browser assets relative to the installed module, not the caller's checkout.
4. Define startup JSON as `{url, pid, sources, sessionDirectoryAvailable}`; put no raw filesystem paths or tokens into later diagnostics. Startup URL is intentionally a local capability and must be treated as sensitive by users.
5. Test invalid ports, occupied port, unknown flags, explicit inaccessible directory, missing default directory, and help without Python or MLX. Existing command outputs must not gain panel fields or browser side effects.

### 2. Host and optional guest sampling

Files:
- Extract native process counter access from `src/worker/activity.py` into new `src/worker/process_sampler.py`.
- Create `src/worker/monitor.py` for the long-lived panel observer protocol.
- Reuse `src/worker/process_commands.py`, `src/worker/vm_activity.py` and `src/worker/linux_activity.py`.
- Create `src/panel/collectors.ts` and `src/panel/hub.ts`.
- Create `test/panel-telemetry.test.ts`, `test/panel_monitor_test.py` and a thin Vitest subprocess wrapper `test/panel-monitor.test.ts`.

Actions:
1. Extract only reusable raw host snapshots and identity-checked sanitized metadata. Preserve `Capture`'s three existing benchmark snapshots, sidecar fields, failure semantics and timing boundaries. Do not instantiate `Capture` merely to monitor continuously: its current constructor also creates capture lifecycle state and optional VM state.
2. Make `monitor.py` a stdlib-only entry point: it must not import MLX or allocate graph tensors. Protocol is line-delimited JSON with a versioned hello, bounded sample requests and responses. Node owns pacing and permits one outstanding request; no overlapping scans or unbounded command queue.
3. Use Node `os.cpus`, `os.totalmem` and `os.freemem` for independent host aggregate sampling. Native process data is a distinct source and can fail without taking these charts down.
4. Difference counters using the measured interval and `(pid, startId)` identity. After identity change, negative counter delta or missing predecessor emit a gap. Preserve CPU rates above 100% for multicore processes and short-interval accounting effects.
5. Cache sanitized metadata with bounded eviction. Keep the latest process ranking separate from aggregate history; identify Node/Python panel observers. Never pass raw argv buffers into the wire protocol, even transiently.
6. With `--vm`, maintain one `VmCapture` connection. Adapt its existing snapshot/interval semantics rather than comparing host and guest monotonic timestamps. Report guest observer contribution separately. No VM connection without the flag.
7. Inspect the installed `gpu-axi status --help` and actual JSON contract before implementing the adapter. Use only read-only status calls, validate known fields, cap responses at 1 MiB and execution at 5 seconds, and do not overlap calls. Null is the result for unsupported fields; never silently invent pressure/frequency data. Respect the external CLI's own lifecycle and do not manipulate its registry or leases.
8. Apply the specified 1/2/5-second cadences, ten-minute history, 200-process/100-container bounds and three-interval staleness. A hung/failed observer is unavailable, not an automatic restart loop. Pending native requests have an 8-second deadline; stopping cleans up only panel-owned observer transports.
9. Unit scenarios: PID reuse, counter reset, process exit, protected PIDs, missing Python, missing gpu-axi, guest restart, malformed/oversized reply, late source, wall-clock jump, slow sampler, metadata eviction and multiple viewers sharing one collector.

### 3. Bounded journal and report reader

Files:
- Create `src/panel/sessions.ts` and `test/panel-sessions.test.ts`.
- Consume, but do not modify, the event contract emitted by `scripts/corpus-gate.mjs`.

Actions:
1. Resolve the session root once and assign opaque IDs to allowed regular journal/report files. Enforce realpath confinement and reject symlink escapes on each open, including sidecar paths inside old reports. Bound file reads before parsing and expose unsupported-size errors.
2. Discover journals/reports every 5 seconds; tail the selected journal every second by byte offset. Retain incomplete UTF-8/JSONL tails with the 1 MiB record cap. Do not reread a growing file from byte zero each tick.
3. Index `gate-start`, `run-start` and `run-result` with a composite attempt key. Derive expected count from declared graph/device/round lists. Detect duplicate/conflicting results, missing starts, malformed lines, file replacement and truncation without double counting.
4. Show journal-only sessions as incomplete with execution state unknown. A validated final report supplies terminal verdicts. Do not use file silence, PID absence or expected result count alone to invent completion.
5. Paginate session summaries, fetch sidecars only for the chosen run and bound caches by bytes. Whitelist fields for the UI and exports. Map operational errors to safe error codes/summaries; raw journal errors may contain sensitive paths or stderr and must not be forwarded.
6. Unit scenarios: an interrupted gate, partial final line, split UTF-8, duplicate attempt, out-of-order result, malformed complete line, replaced/truncated file, GPU RAM-pressure rejection without timings, oversized sidecar, traversal/symlink escape, missing sidecar and an exported secret sentinel in discarded raw error text.

### 4. Local server, authorization and stream lifecycle

Files:
- Create `src/panel/server.ts`, `src/panel/auth.ts` and `src/panel/open-browser.ts`.
- Create `test/panel-server.test.ts` and `test/panel-lifecycle.test.ts`.

Actions:
1. Bind only `127.0.0.1`; generate an ephemeral 32-byte random capability and constant-time compare authenticated requests. Open the browser with a direct executable/argument array only after the listening event. Never interpolate a URL into a shell command.
2. Implement only the named spec routes. Specify `sessionId` as the optional opaque selection parameter to snapshot/export; use bounded `cursor` pagination for sessions. Validate Host against the bound loopback authority and reject any foreign Origin. No CORS or cookie fallback.
3. Serve bundled assets with restrictive CSP and no external resources. Authentication failure returns a generic error, not token or path detail. Fragment tokens never enter HTTP request URLs; browser fetches include a bearer header.
4. Send a fresh snapshot at stream connect/reconnect. Heartbeats and sequence numbers let the browser detect discontinuity. Cap streams at four, buffers at 256 KiB and snapshot/export payloads at 8 MiB. Evict slow streams rather than blocking sampling.
5. Pause collection after the no-subscriber grace period and mark resumed history gaps. A non-stream API request may read cached history but does not create a permanent sampling subscription.
6. On SIGINT/SIGTERM close streams, timers and owned observers, invalidate tokens and exit. Do not signal benchmark, guest workload or gpu-axi processes belonging to other sessions. An opener error must not shut down the usable server.
7. Test no token/wrong token, foreign Origin/Host, encoded traversal, invalid opaque IDs, injected HTML strings, token-free logs, stream limit, slow consumer, disconnect/reconnect, two tabs, opener failure, expired session and observer cleanup.

### 5. Browser interface

Files:
- Create `src/panel/public/index.html`, `styles.css`, `app.js`, `charts.js` and `stream.js`.
- Create `test/panel-ui.test.ts` for pure projection/series logic and `test/panel-browser.test.ts` for real browser flows.
- Add a dev-only Playwright dependency and a dedicated `test:panel:browser` script; keep browser tests outside default portable Vitest matching via an explicit configuration.

Actions:
1. Implement the spec's overview, process ranking, session list/run detail and optional guest view as semantic HTML. Show connection state, source age and observer load prominently.
2. Build bounded SVG time-series renderers with separate unit scales, actual sample timestamps, explicit gaps and accessible latest-value text. No smoothing across gaps and no decorative animation; downsample to viewport width without losing gap boundaries or extrema.
3. Parse streaming SSE incrementally, including frames split across network chunks, and reconnect with bounded backoff capped at 10 seconds. Reconnect resets to the server snapshot; never replay duplicate samples. Abort streams on page teardown and prevent duplicate reconnect timers.
4. Consume the token once from the fragment, clear it using history replacement, keep it in memory and show "reopen the CLI URL" after an unauthenticated full reload. Never put capabilities in localStorage, exports, page text or analytics.
5. Use textContent for all process names, commands and errors. Filters operate on sanitized data. Display pause freezes viewport only; label it so users cannot mistake it for pausing measurements.
6. Export the sanitized API projection with its coverage and truncation metadata. Explicitly separate benchmark latency/hostCpu outcomes from live system series.
7. Browser scenarios: measured values changing, stale/disconnected stream, missing Python/GPU/VM, process churn, incomplete gate, failed GPU admission, two tabs, reconnect reset, export, keyboard navigation, reduced motion and layouts at 390 px and 1280 px. Validate live charts on the actual Mac; synthetic browser fixtures test states but are not proof of real telemetry.

### 6. Packaging, documentation and observer impact

Files:
- Update `package.json` build to copy the new worker modules and browser assets into dist.
- Update `src/skill/content.ts`, regenerate `skills/mlx-graph-axi/SKILL.md`, and update `README.md`.
- Use existing `scripts/gen-skill.mjs`; do not introduce a second command registry or generated-skill convention.

Actions:
1. Document launch/no-open, token sensitivity, shutdown, optional prerequisites, non-free-memory semantics, missing-data states, guest cadence, and browser observer overhead. Explicitly say the panel cannot administer processes or run benchmarks.
2. Verify an unpacked npm artifact serves assets and launches its packaged observer outside the repository; historical sessions must work without corpus scripts in the package.
3. Measure collector duration and process CPU over a 10-second live session with one versus two viewers. There must be one shared collector set, no leaked children and no increasing scan backlog.
4. Before calling monitoring low-overhead, run a bounded randomized paired comparison with the panel closed versus open on one cached representative graph, five pairs per device, ten timed passes per invocation. Preserve admission labels, device configuration and all failures; compare only comparable clean results and do not rerun the full corpus. If clean GPU admission is unavailable, report GPU overhead as unmeasured rather than bypassing coordination.
5. Report observed median/p95 changes and collector cost without claiming significance from this small sample. The feature ships with an explicit "monitoring may affect timings" warning regardless of result; any promise of negligible bias requires a separate larger study. No acceptance criterion may be met by relaxing GPU/RAM guards or gate thresholds.

## Verification commands for implementation

Run the narrow relevant commands after each task's complete edit set, not while edits are still pending. These are planned checks, not results from writing this document.

- `npm run build` — compile TypeScript and package all browser/worker assets.
- `npx vitest run test/panel-cli.test.ts test/panel-telemetry.test.ts test/panel-monitor.test.ts test/panel-sessions.test.ts test/panel-server.test.ts test/panel-lifecycle.test.ts test/panel-ui.test.ts` — deterministic panel contracts.
- `npx vitest run test/cli.test.ts test/worker.test.ts test/process-activity.test.ts test/corpus.test.ts` — affected existing consumers, especially the extracted native sampler and unchanged journal contract.
- `npm run test:panel:browser` — actual browser flow tests using the dedicated configuration added in task 5.
- `npm run skill:check` — generated skill matches registry and guidance.
- `node bin/mlx-graph-axi.js panel --no-open --json` — live startup, authenticated telemetry and shutdown proof; then one actual default-browser launch without `--no-open`.
- Run the CPU/Metal dense-oracle cases in `test/bench-real.test.ts` if the shared native sampler refactor touches benchmark capture; coordinate any performance measurements separately.
- `npm pack --dry-run` plus an isolated unpacked-package smoke — no missing browser/worker assets or accidental corpus/raw-data inclusion.

## Validation

- [x] Explicit panel invocation opens a ready loopback URL; no other command opens a browser or changes output.
- [x] No-open, JSON startup, occupied port, missing default artifacts and missing optional runtimes behave as specified.
- [x] Unauthorized, foreign-origin/Host and path-escape requests cannot access telemetry, artifacts or exports.
- [x] Live host CPU/memory, native process and GPU sources show real timestamped data or explicit unavailable states; no fabricated zeroes.
- [x] Optional guest observation uses one owned connection, retains clock/coverage semantics and never modifies VM services.
- [x] Charts expose stale/disconnected/paused states, render gaps, remain keyboard accessible and work at both target widths.
- [x] Session history correctly displays partial journals, duplicate records, malformed evidence and failed admissions without false completion or invented timing.
- [x] Command metadata, API output, exports and diagnostics pass secret/path sentinel tests; observed strings cannot inject executable markup.
- [x] Multiple viewers share sampling; retention, backpressure, payload caps and reconnect behavior remain bounded.
- [x] Ctrl-C and source failure leave no panel-owned observer leak; benchmark and unrelated workload processes remain untouched.
- [x] Existing benchmark capture, gate verdicts and CLI tests remain unchanged in behavior.
- [x] A packaged install works outside the repository with no CDN or unshipped scripts.
- [x] Live observer-cost measurements and paired smoke results are recorded with failures and contention labels; unavailable comparisons are stated explicitly.

## Risks / unknowns

- **Observer effect:** browser rendering itself uses CPU/GPU; separate processes do not make monitoring non-invasive. Explicit opt-in, bounded cadence and reported costs are mandatory.
- **Session liveness:** current journals do not have process identity or heartbeat. The interface must say execution state unknown rather than adding false certainty. True lifecycle controls are outside this plan.
- **External GPU schema:** installed gpu-axi fields must be verified at implementation time. Unsupported fields degrade to unavailable without adding probes that change system state.
- **macOS memory semantics:** total/free does not express pressure, reclaimability or application usage. Labels must remain literal.
- **Guest overhead and clocks:** guest observers consume resources and observe different intervals; do not imply exact attribution.
- **Local exposure:** loopback still permits hostile websites and local clients to attempt access. Capability, Host/Origin validation, strict route confinement and output sanitization are all required.
- **Popup behavior:** the browser may choose a tab. A guaranteed separate application window would need a different distribution/design decision.

## Notes

Implementation verified on Apple Silicon with Node 26.7.0 and the native Python environment:

- Build, generated-skill consistency and isolated packaged-install checks passed. The package smoke served its browser assets and authenticated API outside the repository.
- Fourteen scoped Vitest files passed: 145 tests, one opt-in test skipped. Eleven Playwright flows passed, including keyboard/mobile layout, stale/disconnected metrics, partial events, reconnect, multiple viewers and selected evidence refresh. Native CPU and GPU dense-oracle cases both passed separately.
- Actual browser launch, live CPU/memory/GPU/process readings, pause/resume, filtering, historical selection and a 213,756-byte JSON download were exercised. Desktop 1280×900 and mobile 390×844 rendering were inspected; mobile document width remained 390 px. No browser errors were recorded.
- The live Colima observer could not start; the panel correctly reported unavailable without changing VM services. Guest clock, transport bounds, reset and shutdown behavior passed fixture tests. Existing journal-backed evidence projected real host and guest windows, including two containers.
- A 146,551,402-byte final report was explicitly rejected by the 64 MiB cap. Its journal still exposed 500 results and readable sidecars, but completion/verdict remained unknown. This is a supported-size limitation, not evidence of a running or failed benchmark.
- Two ten-second collector-only windows, with one then two streaming viewers, consumed 52.628 ms then 33.346 ms of Node CPU. Both used the same native observer, had zero missed ticks and retained 23 then 43 aggregate points. Final native collection durations were 6.547 and 3.307 ms; GPU status collection durations were 364.687 and 359.280 ms. These are smoke observations, not a browser-inclusive overhead estimate.
- Five randomized open/closed pairs per device used the cached 7,265-node proteins graph, ten timed passes and normal admission. All ten CPU runs were labelled contended; all ten GPU attempts were declined with `GPU_CONTENDED`. Zero clean pairs were available. No admission bypass or reliable overhead comparison was made.
- Smoke servers, managed browser tabs and recorded native observers were closed. Recorded observer PIDs were no longer alive. `jev-axi` was unavailable on PATH; independent server and UI reviews found no remaining defects after corrections.

## On-demand GPU polling — 2026-12-21

- [x] Keep the two-second cadence and nominal 300 ms window, reuse the read-only `gpu-axi status --json` reader without port lookup, retain one-shot compatibility, and release the reader at the no-viewer pause. Both packages were built in an isolated directory with Node 24.22.2; no global binaries were replaced.
- [x] `gpu-axi`: `npm test -- test/cli.test.ts test/read-only.test.ts test/sample.test.ts` passed 17/17. `mlx-graph-axi`: `npm test -- test/panel-{telemetry,lifecycle,monitor,server,cli,ui,requests}.test.ts test/gpu-axi.test.ts` passed 72/72. Real two-subscriber smoke shared a reader, released it after 10.06 seconds without viewers, and resumed with a new PID. Actual windows were 142 ms on cold start, 300 ms on the next request and 299 ms after resume. The panel reports the measured window, not an assumed duration.
- [x] One Firefox viewer, two separate 16.01-second local observations, 100 ms sampling of process footprints and cumulative CPU including reaped children. Excluding Firefox: GPU polling fell from 3.423% to 0.842% of one core; the supervised service fell from 3.980% to 1.233%. Mean sampled footprint rose from 68.16 to 88.90 MiB. Short-lived helpers may fall between memory samples. The optimized reader completed eight windows during measurement with no missed ticks. Not a controlled benchmark of workload speed.

## Opt-in shared GPU reader — 2026-12-21

- [x] Share the trusted local status module with `panel --shared-gpu`. Keep the subprocess reader as default. Node 24.22.2 isolated builds and both `npm run skill:check` commands passed. `gpu-axi`: `npm test -- test/cli.test.ts test/read-only.test.ts test/sample.test.ts test/admission.test.ts test/window.test.ts test/calibration-store.test.ts` passed 35/35. `mlx-graph-axi`: `npm test -- test/panel-{telemetry,lifecycle,monitor,server,cli,ui,requests}.test.ts test/gpu-axi.test.ts` passed 78/78.
- [x] Missing module yielded unavailable GPU telemetry, and the CLI refused an inherited executable override. Without the override, two real subscribers shared one GPU owner (the panel PID). Last disconnect paused at 10.08 s; reconnect produced a fresh 301 ms window.
- [x] Paired 16 s physical footprint observations (one Firefox viewer per service, browser excluded, supervisor included, 100 ms sampling): isolated 101.02 MiB vs shared 70.20 MiB; CPU including reaped helpers 1.539% vs 1.558% of a core. The isolated history was full and the new service still warming. After retiring the isolated service, shared alone averaged 69.38 MiB and 1.39% of a core over 16 s with eight new GPU readings and zero missed ticks. Not a sustained peak or matched-uptime comparison.

## Paired native GPU sampling — 2026-12-21

- [x] The private LaunchAgent now uses one short-lived `gpu-axi` helper per panel window. The two reads share driver setup, not counters, client inventory or timestamps. The installed global CLI was not rebuilt. `npm run build:native`, native signature verification, TypeScript build, `npm run skill:check`, 78 tests in 11 targeted GPU suites and 4 hardware helper tests passed. Real polling returned two verified 303 ms windows. The helper accepted the 100 and 2000 ms bounds, rejected malformed and out-of-range requests, and returned no partial data on EOF.
- [x] Alternating hardware observations after one warmup per implementation (four timed windows each) averaged 17.49 → 8.79 ms native CPU per window. Two Firefox-only 16 s samples per build, browser excluded, including reaped helper CPU: service 3.036% and 2.967% → 2.058% and 2.111% of one core. Sampled mean physical footprint 47.80 and 49.78 → 48.29 and 49.34 MiB. These were short observations with different history lengths and host load, not sustained memory limits.
- [x] Isolated Chromium before/after: 39/39 and 37/37 measured events rendered, no errors or missed ticks. Ten GPU windows each: median collection 324.56 → 323.37 ms; p95 329.37 → 361.92 ms (maximum of ten). Median GPU event-to-DOM remained 9.6 ms. The LaunchAgent restarted with a new capability. Firefox connected, saved profile matched, and attribution stayed verified.

## Tail latency — normal LaunchAgent scheduling

- [x] Offset process and guest collection from GPU startup, preserve periodic deadlines across resume, and avoid rebuilding unchanged process rows. The first browser run exposed a missing three-digit formatter on session reconnect. After correcting it, the isolated TypeScript build, `npm test -- test/panel-{telemetry,lifecycle,monitor,server,cli,ui,requests}.test.ts` (72/72), `npm run skill:check` and `npm run test:panel:browser` (23/23) passed.
- [x] Four sequential headless Chromium runs of 60 GPU windows each, in order: paired baseline, optimized, original two-helper control, optimized repeat. Event-to-DOM p95 across all sources was 24.1 / 4.9 / 21.7 / 14.6 ms. For GPU events only it was 10.1 / 1.9 / 10.6 / 2.0 ms. All 954 measured events rendered; no missed ticks or browser errors. These are DOM completion times, not physical display times.
- [x] GPU collection p95 was 349.07 / 346.87 / 825.00 / 433.75 ms; measured window p95 was 304 / 303 / 579 / 303 ms. Workload varied across runs. No repeatable collection-tail improvement established over paired baseline. Service CPU including reaped children over 60 seconds each: 2.167 / 2.060 / 3.161 / 2.236% of a core. After reopening Firefox alone, 16 seconds averaged 45.88 MiB and 2.225% of one core. Verified attribution, saved profile and authentication. Prior runtime retained for rollback.

## Isolated persistent GPU reader comparison — 2026-12-21

- [x] Tested two private LaunchAgent copies alongside the unchanged Firefox panel. The prototype kept native setup alive only while viewed, reading fresh counters and clients on request. Native build, signature check, verified attribution, duplicate request coalescing, pause/resume, close, cancellation and invalid/overlapping command checks passed. No production rollout.
- [x] Two simultaneous rounds with reversed start order, 2 s cadence, 300 ms target, observed median phase separations 875 and 990 ms. Each arm contributed 120 steady-state GPU windows excluding the first on each connection. Host CPU averaged 79–81% busy. Short-lived vs persistent collection p95: 587.35 vs 316.74 ms then 376.07 vs 325.69 ms. Pooled median 323.93 vs 306.61 ms, p95 501.92 vs 325.69 ms, maximum 757.66 vs 500.43 ms. Persistent was faster in 116/120 paired windows. Target window medians both 302 ms. Collection plus event-to-DOM p95 503.32 vs 326.70 ms. 484 rendered events per arm, no missed ticks or browser errors.
- [x] Per-arm resource sampling at 100 ms for 116 s per round, excluding browsers: CPU 2.023 vs 1.265% of one core including helper CPU (1.014 vs 0.326%); mean physical footprint 42.756 vs 43.749 MiB including helper (0.338 vs 2.393 MiB). Native readers exited after each disconnect, and reconnect used a new PID. Both temporary jobs unloaded. This comparison does not establish overnight memory stability or behavior across sleep and wake.

## Viewer-bound native reader adoption

- [x] Per-hub native session for shared observation only. Isolated TypeScript builds, native build and signature verification, both skill checks, 41 GPU tests, 5 hardware tests, 75 panel tests and 23 Playwright tests passed. Direct pipe checks rejected malformed, duplicate, out-of-order, wrong-boot, short and oversized frames. Real 100 and 2000 ms requests succeeded; invalid bounds and overlapping commands failed closed.
- [x] Isolated suspension of the test collector and native helper during a window (2.25 s) and between windows (4.25 s), plus injected wall/uptime jumps: interrupted data was unavailable, prior helper exited, fresh counters returned with verified attribution. Eight pause cycles, two-viewer sharing, grace expiry, reconnect and shutdown passed. No physical system sleep or global changes.
- [x] One process served 300 consecutive verified hardware windows in 91.43 s. After warmup the first/last median footprints were 2.578/2.594 MiB with three file descriptors. Private LaunchAgent updated with prior binaries retained for rollback. Firefox remained connected during a 900 s live measurement. Native minute medians held at 2.516 MiB from minute three through fifteen, three descriptors after warmup; no PID changes. After ten-minute history rollover total service footprint averaged 47.271 MiB (47.208–47.411); full-run CPU averaged 1.389% of one core, excluding Firefox. Saved profile, rotated capability, denied unauthenticated access, native signature and attribution verified. Final history: 600 host, 300 process and 300 GPU measured entries, zero missed ticks.

## Live Python observer optimization — 2026-12-22

- [x] Scan all readable identities, rank before metadata, reuse the native counter buffer within a scan, and load guest support only on demand. Benchmark sidecars still collect full metadata. Isolated build, 78 focused tests, 23 browser tests, skill consistency, Python 3.12 panel (8) and process activity (9) tests passed. Frozen-baseline comparison matched 72 synthetic inventories excluding observation wall time and collection duration.
- [x] Two local Node parents with Python 3.12.13, 60 paired scans at two-second cadence, 100 ms stagger, alternating lead, first request and four warmups excluded. Original → optimized: Python CPU 0.4692 → 0.3854% of one core; mean physical footprint 13.9855 → 12.1316 MiB. Collection median/mean/p95 5.271/8.761/16.348 → 4.325/7.106/12.419 ms. Node request through projection 6.290/10.331/18.681 → 5.382/8.711/14.589 ms, faster in 49/60 pairs. Both medians 676 readable processes and every reply returned 200 rows.
- [x] Deployed only the two changed Python files with previous runtime retained. Firefox, saved profile, denied unauthenticated requests and verified GPU attribution checked. Before restart GPU was unavailable, after restart measured; not a controlled whole-service comparison. Live 60-second sample: Python 0.520% of one core, 11.78 MiB; three-process service 1.105%, 46.63 MiB excluding browser. Live process collection median/mean/p95 9.712/10.276/13.130 ms in 30 updates, zero missed ticks.
- [x] Prepared [TypeScript comparison plan](../docs/superpowers/plans/2026-12-22-typescript-process-observer.md). All 12 examples statically checked. No TypeScript candidate was deployed or benchmarked.

### 2026-12-22 — isolated TypeScript process observer comparison

**Keep optimized Python in the panel.** TypeScript was faster on 120/120 paired requests but exceeded the allowed +2 MiB mean physical footprint in both rounds (+3.03, +5.50 MiB). No new CLI mode, installed addon, panel restart or LaunchAgent change. The candidate is confined to `scripts/process-observer/`.

M4 Pro, macOS 26.4.1 arm64, Node 24.22.2, Python 3.12.13. Same built panel projection and process inventory, not a browser or full-panel measurement. Counted each distinct driver PID once plus its Python child where applicable; the TypeScript worker shares its driver's PID. CPU is a percentage of one core from Mach-scaled user + system time. Footprint is the sum of physical footprints sampled after each request; peak means largest observed sum. Two independent 60-pair rounds (240.21 seconds measured), two-second cadence, 100 ms stagger, alternating leader and reversed first leader. Cold request and four warmups per arm excluded. Each request returned 200 rows, with no partial PID enumerations. No dropped pairs. Pooled percentiles use all 120 observations per engine.

| Round / engine | Cold ms | CPU % | Mean / peak MiB | Collection median / p95 ms | Request median / p95 / max ms | Median readable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 Python | 36.52 | 0.2692 | 32.48 / 34.10 | 3.832 / 5.772 | 4.803 / 7.403 / 12.721 | 689.5 |
| 1 TypeScript | 30.06 | 0.2015 | 35.51 / 36.25 | 2.814 / 3.836 | 3.422 / 4.625 / 7.032 | 690.5 |
| 2 Python | 37.71 | 0.2656 | 32.02 / 33.41 | 3.945 / 5.094 | 4.993 / 6.329 / 7.058 | 706.5 |
| 2 TypeScript | 30.65 | 0.2060 | 37.52 / 38.32 | 2.966 / 3.578 | 3.593 / 4.238 / 4.960 | 709.5 |
| Pooled Python | — | 0.2674 | 32.25 / 34.10 | 3.884 / 5.229 | 4.851 / 6.416 / 12.721 | 697 |
| Pooled TypeScript | — | 0.2037 | 36.51 / 38.32 | 2.909 / 3.680 | 3.521 / 4.432 / 7.032 | 696.5 |

Coverage differed by less than 0.5% per round. CPU and request p95 both improved by more than 10% in each round; pooled reductions were 23.8% and 30.9%. The memory gate failed independently of privacy parity. On a 680-process live comparison, one stable command differed: the candidate preserved and redacted an empty argv[0] rather than shifting subsequent tokens. It also intentionally redacts option-shaped inline source operands. Do not claim byte-identical command output. No command strings retained as evidence. The 36 synthetic counter/ranking inventories agreed. A synthetic full-buffer Darwin read was rejected rather than interpreting a truncated tail as arguments.

Reproduce in a clean isolated checkout with the same dependencies, matching Node headers, `PYTHON` exported to the Python executable and no existing `.corpus/ts-observer`. Build with `npm run build` then `sh scripts/process-observer/build.sh`. `PRIVATE_ENV_FIXTURE=PRIVATE_ENV_FIXTURE node --test --test-concurrency=1 scripts/process-observer/*-check.mjs` passed 29/29. `npm test -- test/panel-monitor.test.ts test/panel-telemetry.test.ts test/process-activity.test.ts` passed 39/39. `"$PYTHON" -I -B scripts/process-observer/compare.py "$(command -v node)" 2` passed the four-pair smoke; change `2` to `60` for the matched comparison. Results do not establish long-run memory stability or justify rollout.

### 2026-12-22 — TypeScript observer memory optimization

**Both isolated performance rounds now pass; leave the live panel on Python.** The optimized benchmark worker uses a 2 MiB V8 young-generation setting (not a total memory cap), reuses ranking records by PID, removes absent identities each scan, and refreshes metadata recency without deleting and reinserting cache hits. Limits remain 200 displayed processes and 1,024 sanitized cache entries. Reusing JSON for transport and changing module format did not consistently reduce footprint and were discarded.

Same M4 Pro, Node 24.22.2, Python 3.12.13, Darwin reader and per-process physical-footprint accounting as above. An isolated extension of `compare.py` measured all three independent arms at two-second cadence, 100 ms apart, cycling all six orderings and reversing the starting order in round two. Each round excluded a separate cold request and four warmups per arm. All 360 timed requests returned 200 rows, no missed phases or partial enumerations. Original TypeScript is the pre-edit snapshot, not the historical run. Peak is the largest sampled footprint. Durations in ms, ordered **median / mean / p95 / max**.

| Round / engine | Cold | CPU % core | Mean / peak MiB | Collection | Request through projection | Median readable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 Python | 34.89 | 0.2622 | 33.05 / 33.63 | 3.888 / 3.976 / 4.771 / 6.302 | 4.981 / 4.966 / 5.770 / 7.448 | 695 |
| 1 Original TS | 29.30 | 0.2009 | 36.05 / 37.63 | 2.914 / 2.990 / 3.570 / 4.375 | 3.519 / 3.600 / 4.289 / 4.993 | 696 |
| 1 Optimized TS | 29.68 | 0.2037 | 34.08 / 37.19 | 2.826 / 2.913 / 3.438 / 4.315 | 3.425 / 3.525 / 4.048 / 5.126 | 697 |
| 2 Python | 35.53 | 0.2577 | 32.62 / 33.69 | 3.807 / 3.907 / 4.432 / 7.906 | 4.789 / 4.901 / 5.588 / 9.246 | 694.5 |
| 2 Original TS | 27.57 | 0.1979 | 34.93 / 36.02 | 2.844 / 2.901 / 3.300 / 4.881 | 3.439 / 3.502 / 3.998 / 5.683 | 695 |
| 2 Optimized TS | 26.70 | 0.2067 | 33.82 / 37.22 | 2.850 / 2.952 / 3.387 / 5.927 | 3.426 / 3.582 / 4.098 / 8.070 | 694.5 |
| Pooled Python | — | 0.2599 | 32.83 / 33.69 | 3.847 / 3.942 / 4.617 / 7.906 | 4.815 / 4.933 / 5.770 / 9.246 | 695 |
| Pooled original TS | — | 0.1994 | 35.49 / 37.63 | 2.870 / 2.945 / 3.530 / 4.881 | 3.463 / 3.551 / 4.229 / 5.683 | 695 |
| Pooled optimized TS | — | 0.2052 | 33.95 / 37.22 | 2.831 / 2.932 / 3.438 / 5.927 | 3.425 / 3.554 / 4.098 / 8.070 | 696 |

Across 240.42 measured seconds, average footprint fell 1.54 MiB versus original TS, at 2.9% higher CPU. Requests were faster than original TS in only 62/120 comparisons, with a higher maximum; no reliable latency gain against that control. Against Python, additional mean footprint was 1.03 and 1.20 MiB (limit 2), with lower CPU and p95 in both rounds and 119/120 faster requests. These are not full-panel or sustained-memory results. Prior command-redaction differences still apply. Require separate panel soak, recovery, packaging and privacy review before switching.

Verification: isolated strict TypeScript and signed-addon build passed; `PRIVATE_ENV_FIXTURE=PRIVATE_ENV_FIXTURE node --test --test-concurrency=1 scripts/process-observer/*-check.mjs` passed 31/31 including repeated/reordered PID deltas, LRU eviction and 36 synthetic Python parity inventories. `npm test -- test/panel-monitor.test.ts test/panel-telemetry.test.ts test/process-activity.test.ts` passed 39/39. Three-arm smoke returned six complete observations per arm. No installation, live configuration or service changes.

### 2026-12-23 — full-panel TypeScript observer soak and recovery

**Decision: do not switch the live panel to TypeScript.** Across the full panel it used 16% less CPU and cut process-scan p95 by 45%, but mean footprint rose 2.60 MiB (gate: 2 MiB) with a 42–49 MiB sawtooth, and it held 7.3 MiB more while paused. The run also exposed a recovery defect shared by both designs, detailed below.

Two private trial LaunchAgents (`KeepAlive`, normal priority), each a copy of the deployed runtime with a shared GPU reader and an empty profile, ran together for 900 s. The only change in the TypeScript arm was a trial-only `hub.js` collector adapter that kept the Python collector's lifecycle (single request slot, 8 s deadline, no restart after failure, reset on resume) and the 2 MiB young-generation worker. Each arm had a separate headless Chromium context, opened 1 s apart. Footprint was sampled each second as physical footprint across the panel and its child processes. CPU included reaped children. Firefox and the live panel were not counted.

| 900 s, 1 Hz | Python observer | TypeScript observer |
| --- | ---: | ---: |
| Footprint mean / median / p95 / max (MiB) | 42.88 / 42.99 / 43.47 / 43.49 | 45.48 / 45.37 / 48.96 / 50.24 |
| Minute medians (MiB) | 42.07–43.47, increasing about 0.1 MiB/min after minute 5 | 41.99–48.82 sawtooth, falling at minute 8 |
| CPU (% of one core): mean (range) | 1.253 (1.169–1.328) | 1.048 (0.970–1.123) |
| Descriptors / threads / children | 22–27 / 12 / 2 | 22–27 / 13 / 1 |
| Process collection median / p95 / p99 / max (ms) | 11.38 / 19.50 / 33.57 / 195.94 | 7.29 / 10.66 / 17.12 / 21.33 |
| Process event-to-DOM p95 (ms) | 6.9 | 7.5 |
| Measured events: host / processes / GPU; missed ticks | 906 / 453 / 453; 0 | 905 / 453 / 453; 0 |

Host and GPU collection and delivery matched. Both arms kept the same panel process with no page errors.

Recovery drills, run on both arms after the soak:

- **Viewer disconnect, then reconnect:** both arms paused and released the GPU helper 10.2 s after the viewers closed. Idle footprint was 40.96 MiB for Python and 48.29 MiB for TypeScript. On reconnect, the first measured process sample arrived after 918 ms for Python and 754 ms for TypeScript. In both arms that sample had no rates (0 of 200 rows) and the next had all 200.
- **30 s whole-tree `SIGSTOP`, as a stand-in for sleep:** TypeScript recovered its process sample 49 ms after `SIGCONT`. That sample's 30.8 s window spanned the gap, and one footprint sample taken 60 s later read 55.96 MiB. In the full run, Python lost its process observer permanently and reported `monitor_unavailable` on all 30 later events; host and GPU recovered in both arms. Python recovered in the one-minute smoke run (31.9 s window) and in all 8 random-phase repeats; TypeScript also recovered in all 8.
- **Root cause, confirmed in an instrumented copy of the Python arm:** an 8 s request deadline runs out while the panel is suspended with a request in flight. With the observer stopped first so a request was certainly pending, then the whole tree suspended, two of two 30 s trials failed with `timeout pending=true`. The process source then stayed unavailable. A 5 s control recovered (`measured` plus one `stale:observation_late`). libuv on macOS times with `mach_continuous_time`, which keeps counting through system sleep. [INFERENCE] Real sleep during a request (about 7–12 ms of each 2 s cycle) therefore disables process monitoring until the panel restarts. The TypeScript adapter has the same deadline and no-restart design, so the risk is not specific to Python.
- **Observer killed (smoke run; Python only):** the process source became unavailable after 1.8 s and stayed unavailable, while host and GPU continued. The TypeScript observer is a worker thread with no separate process to kill. A crash in its addon would take the whole panel down, and launchd would then restart it.
- **Panel `SIGKILL`:** launchd restarted both arms. Both links were ready 1.09 s after the kill, with a new token. Per-arm restart times were polled one after another, so they are not comparable. The old pages stayed `Disconnected · reconnecting` and did not recover until reopened. No orphaned children remained after 5 s. After reopening, the first measured process sample arrived after 2,247 ms for Python (cold interpreter start) and 1,053 ms for TypeScript.
- **Cleanup:** no trial processes lingered. The live panel was unchanged.

Next fix, before any engine switch: make the native observer deadline survive sleep, either by re-arming when its timer fires late or by restarting a failed observer with backoff, and test a forced in-flight suspension.

### 2026-12-23 — suspension-aware observer deadlines

**Fixed and deployed to the live panel on 2026-12-23.** The previous runtime is preserved as `dist.before-deadline` in the panel home for rollback. After deployment, the live `dist` matched the build exactly. A `launchctl kickstart -k` restart and a Firefox reopen left the panel healthy, with host, processes and GPU measured and no missed ticks. `deadline()` in `src/panel/collectors.ts` now replaces the bare `setTimeout` deadlines for the native observer (8 s) and both GPU paths (5 s). When the callback runs more than 1 s late, it restarts the full wait instead of failing. That only happens if the process was suspended (sleep or `SIGSTOP`), since libuv 1.52.1 times with `mach_continuous_time`. A request that misses an on-time deadline still fails terminally, and restart-on-failure policy is unchanged. The GPU path also had this defect. After the fix, its own missed-period check still discards the window that spans the gap (`gpu_discontinuity`) and opens a fresh reader on the next tick. The comment claiming that the uptime clock stops during sleep was corrected. The rule is in `specs/session-panel.md`.

Forced mid-request suspension: two fresh private LaunchAgent copies of the deployed runtime, one unchanged and one differing only in `collectors.js`, ran with headless viewers. In each trial both arms booted fresh. We stopped the observer process first, waited 2.2 s so the panel's next request was in flight, suspended each whole panel tree for 30 s and resumed it. We then counted events over 14 s.

| Trial | Live runtime | Fixed runtime |
| --- | --- | --- |
| Python observer request in flight (2 trials) | 2 of 2: `monitor_unavailable` on all 7 later process events; no recovery | 2 of 2: 8 of 8 process events measured |
| GPU helper request in flight (2 trials) | 2 of 2: `gpu_unavailable` on all 7 later GPU events; no recovery | 2 of 2: one `gpu_discontinuity`, then 7 measured |
| Whole tree only (control) | all sources measured | all sources measured |

Host stayed measured throughout, and every panel process survived. Verification: `npm run build` passed (strict `tsc`). `npx vitest run --exclude '**/.corpus/**' --exclude '**/node_modules/**' test/panel- test/process-activity.test.ts` passed 111/111 in 11 files, including new tests: a native request whose deadline fires late after a 30 s suspension stays measured, while an on-time expiry fails; and a suspended shared GPU window becomes `gpu_discontinuity` before a fresh measured window. The first post-resume process sample still averages rates over the suspension, consistent with existing behavior.

## Follow-ups

None within the approved read-only scope. Process controls, remote access, forecast overlays and standalone-benchmark session recording require separately approved contracts.
