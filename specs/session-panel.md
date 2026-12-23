# Session administration panel

## Scope

A read-only, session-scoped browser panel for local system telemetry and benchmark evidence. It opens only on an explicit `mlx-graph-axi panel` invocation. "Admin" means observing sessions, filtering evidence and exporting sanitized data; it does not grant machine or benchmark control.

The implementation is tracked in `plans/session-panel.md`. Existing commands retain their behavior. This extends the CLI beyond its current one-shot architecture with one explicit long-lived command; it does not turn benchmarks into servers.

## Command and lifetime

- `mlx-graph-axi panel` binds an ephemeral port on `127.0.0.1`, waits for readiness, prints a capability URL and opens it in the default browser on macOS. The browser decides whether it appears as a tab or window; a dedicated popup window is not guaranteed.
- `--no-open` prints the URL without launching a browser. `--port` accepts 0 (default) or 1024–65535; an occupied explicit port fails rather than choosing another. There is no public bind-address option.
- `--session-dir` selects a local gate-artifact directory, defaulting to `.corpus/gate` under the invocation directory. A missing default directory means no sessions yet, not an error. An explicit inaccessible directory is an actionable startup error.
- `--python` follows existing interpreter resolution. Missing Python does not prevent Node host CPU/memory charts or historical sessions; Python-dependent process and guest panels show unavailable with a reason.
- `--vm` requests observation of an already-running Colima guest. No VM installation, startup or reconfiguration occurs. Failure is prominently shown as unavailable; never silently fall back to host values.
- `--json` emits one startup object with URL and panel capabilities, not telemetry on stdout. Subsequent diagnostics go to stderr. The command remains in the foreground until interrupted.
- Closing a tab does not stop the panel. With no authenticated subscribers, sampling pauses after 10 seconds. Reopening resumes with an explicit gap. Ctrl-C stops the server and only its owned observers; session tokens expire with the process.
- Launch failure leaves the URL usable and reports the failure. There is no autostart daemon, browser extension or cloud service.

## Browser access boundary

- Generate a fresh 256-bit bearer capability per panel process. Put it in the URL fragment, not a query string or server logs. Browser code removes the fragment from history after reading it and retains it only in memory. A full reload requires reopening the printed capability URL.
- Static assets are non-sensitive. Every data request, stream and export requires an `Authorization: Bearer` header; use fetch-based streaming rather than token-bearing EventSource URLs.
- Reject unexpected Host headers, reject cross-origin requests, emit no CORS permission, and validate Origin when present. Bind only IPv4 loopback. These checks supplement capability authentication against DNS rebinding; they do not protect against a compromised local account.
- Serve only bundled assets and named API routes. No file browsing, arbitrary paths in API requests, shell execution API, proxy endpoints, process signals or container mutations.
- Use a restrictive CSP, no remote scripts/fonts, no inline executable scripts, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` for sensitive responses. Render all observed strings as text, never HTML.
- Read artifacts beneath the configured real directory only; reject symlink escapes, non-regular files and oversized records. Server-issued opaque IDs select sessions and runs. Never accept a client-supplied filesystem path.
- Export only a typed, sanitized projection. Do not expose raw stderr, absolute paths, arguments, environment variables, observer transport commands, or raw journals. Existing command sanitization remains the sole policy for process identities.

## Live telemetry semantics

One collector set serves all connected tabs; viewers never multiply sampling work. Scheduling is serial per source, skips missed ticks and never queues a backlog.

- Host CPU: sample cumulative per-core counters every 1 second with Node `os.cpus()`. Show host busy percent normalized to 0–100% and core count. It is not the sum of readable process CPU rates.
- Host memory: sample total and free bytes every 1 second using Node OS APIs. Label the complement as "non-free memory", not application RSS, memory pressure, or proof of insufficient RAM. Show GPU admission's RAM assessment separately, with its source and timestamp.
- Host processes: one persistent native Python observer samples every 2 seconds. Reuse the existing PID/start-identity, per-process interval and conservative command-sanitization rules. Show CPU percent with 100% meaning one logical core, read/write byte rates, coverage and scan duration. Never delta across PID reuse or counter reset.
  Rank every readable identity before looking up display metadata. Count observer CPU even outside the display limit. A newly promoted row must retain its preceding counter interval, and command lookup must verify the same start identity. This live projection does not narrow the benchmark sidecar inventory.
- GPU: request a fresh 300 ms telemetry window every 2 seconds through read-only `gpu-axi status --json` or its opt-in shared status module. Share one request across tabs. Report available activity, clock, attribution status and GPU users. Never claim/release leases, calibrate or call admission. Missing metrics remain unknown.
- Opt into the [on-demand status protocol](#on-demand-gpu-status) when spawning the CLI. A compatible reader remains asleep between requests; do not start a reader at panel startup, refresh data during a no-viewer pause, or carry a measurement across a gap. Keep the existing single invocation per tick for older executables.
- Colima: only with `--vm`, use one persistent guest observer at a 5-second cadence. Show guest CPU, container CPU/I/O/current memory and sanitized identities. Preserve guest clock domain, counter granularity, coverage and transport bounds. Do not subtract guest rates from host rates to invent virtualization overhead.
- Observer request deadlines (8 s native, 5 s GPU) measure an unanswered request, not host suspension. Node's monotonic timers on macOS keep counting through sleep and `SIGSTOP`, so a deadline that fires over a second late restarts its full wait instead of failing the request in flight. A deadline that fires on time still fails the observer terminally.
- All sources carry wall-clock observation time, monotonic interval, source, unit, status, coverage and collection duration. Status is measured, stale, unavailable or paused. A source is stale after three nominal intervals without a successful observation; the browser also detects a disconnected stream independently.
- Unknown readings are null and chart gaps, not zeroes or indefinitely extended last values. CPU frequency/IPC from completed benchmarks remains historical outcome data, not live machine frequency.
- Retain at most ten minutes of aggregate observations, the latest 200 ranked processes and latest 100 containers. Make truncation explicit. Do not store repeated full process inventories in every chart point. Limit process metadata to current identities plus bounded eviction history.
- Sampling and rendering consume resources, even in separate processes. Show observer PID(s), collection cost and missed ticks. Opening the panel does not change gate criteria or make benchmark measurements "clean". Never label a workload as the cause of a slowdown from correlation alone.

## On-demand GPU status

`panel --shared-gpu` opts into a trusted, package-local `gpu-axi` status module in the panel’s Node runtime. It runs the same read-only status calculation and native snapshots as the status pipe. Never resolve JavaScript from PATH, the session directory, the current directory or an executable override. Refuse conflicting CLI/helper overrides. Missing, failed or late shared readings disable only GPU observation; never fall back to a different reader. A five-second deadline cancels pending work and prevents another snapshot; each already-running native helper retains its own watchdog. The default is still the isolated status pipe.

The shared reader belongs to one hub, reports its native observer PID, and exits after the last viewer's grace period or shutdown. On a sleep clock discontinuity or a missed full polling period, retire the old subscription. Never publish a window spanning a discontinuity; mark it unavailable and start fresh on the next scheduled tick. Ordinary reader failure remains terminal. Retain the two-second cadence and 300 ms measurement window.

Both modes preserve two-second GPU cadence, ten-minute history, the 200-row process limit and no-viewer pause. Only the panel owns scheduling. After the grace period no new GPU request starts until a viewer reconnects.

`GPU_AXI_STATUS_POLL=1` applies only to the child running `status --json`. Its first result is a real reading. A single JSON document with no protocol marker and successful exit is a legacy result, not a reason to repeat the request. A new reader writes a newline-terminated JSON object with `pollVersion: 1` and `pollId: 1`; each subsequent `?` byte on stdin requests one fresh window, with the next consecutive ID. No free-running timer or backlog. Omit port lookups, not process activity. Keep the existing per-source projection and bounded history.

Allow five seconds and 1 MiB per reply. Reject unsupported versions, out-of-order, extra, malformed or oversized replies, deadline expiry and unexpected worker loss. Report GPU unavailable without leaking diagnostics, reusing stale values, restarting in a loop or disturbing other sources. Release the reader after the last viewer’s ten-second grace period, restarting once on resume. Close the reader with the panel. Verify with legacy and persistent readers, lifecycle and failure tests, then compare active CPU including descendants and memory against the prior build with one Firefox viewer.

## Session evidence

- Discover repeatability journals and reports in the configured directory. Tail journals incrementally with bounded byte offsets; incomplete final lines wait for completion. Malformed complete records show a warning, not a fabricated result. Truncation/replacement resets the parser and marks an evidence discontinuity.
- Recognize existing `gate-start`, `run-start` and `run-result` records. Deduplicate by session, round, graph and device. A result without its start is retained with an evidence warning. Completed final reports remain the authority for gate verdicts.
- Journal writes prove observed progress, not a currently live benchmark process. Without a valid final report show "incomplete; execution state unknown" and last-event age. Do not infer running, cancelled or successful completion from silence or file timestamps.
- Show attempts observed, results observed, expected attempts, graph/device/round, admission failures, median/p95, host CPU outcome fields and contention labels. A declined GPU claim is missing timing, not a zero-latency measurement.
- Load activity sidecars on demand for the selected run; never scan all sidecars every tick. Distinguish live host samples, pre-run observations, timed-window deltas and longer GPU lease evidence. Do not present wall-clock proximity as exact causal alignment.
- Individual `bench` invocations are not discoverable sessions today. The panel does not pretend they are: only persisted gate evidence appears in the session list. Any future bench-session recording needs its own explicit contract.

## Historical diagnostics and read-only administration

- **Load saved profile** requests `GET /api/profile` through the artifact queue. Only the fixed `profile.json` in the session directory is considered, with a 32 KiB limit. Return only a validated [profile](workloads.md#diagnostic-profile-v1) or 404 if absent, unstable or invalid. Five sample pairs use a common scale and text in µs. Display the baseline, peak, additional bytes, held allocation and post-release active/cache separately from host memory.
- **Inspect capture** requests `GET /api/topology`. Only an explicit `--show-capture --session-dir DIR` reads the existing v1 bundle at startup, without importing MLX. Return 404 without opt-in, 422 on reader or validation failure, otherwise one immutable selected-output projection. Neither endpoint accepts a path or query, changes telemetry or adds evidence to the default export.
- Show at most twelve slots at once, with keyboard navigation, text equivalents and per-view numeric references. Traverse consumer to dependency, preserve repeated slots and sharing and expose only reachable nodes. A leaf need not be an original input. No execution order, per-node memory or kernel costs are inferred.
- Observer status, age, cost and missed ticks remain live during display pause. Filters by graph, device and status operate on the selected session's loaded runs before pagination. Pin at most 20 runs within one selection and tab. Refresh drops missing IDs, switching or reselecting sessions clears pins. No persistence. Export pinned JSON includes the latest received pinned summaries even when filtered out, session ID, state, verdict, last event time and omission count. Exclude raw errors, process data, paths, credentials and sidecars. No admin action mutates a session or starts a workload.

## Interface

- Header: panel connection state, data age, selected session, observer-active indicator, pause/resume display and export.
- Overview: CPU, non-free memory and GPU activity time series with independent units, latest values, gaps and source badges.
- Processes: sortable/filterable sanitized identity, CPU, I/O and observation coverage. Observer processes are identified separately from workload rankings.
- Sessions: progress evidence, errors, labels and selected-run details. Live series and historical benchmark values occupy distinct sections.
- Optional guest view: Colima system and container data, observer contribution and unavailable states.
- Display pause freezes the selected viewport while shared collection continues; it is not a benchmark or collector pause. No process, benchmark, container or gate controls exist.
- Use accessible semantic HTML, keyboard controls, high-contrast labels and non-color-only status markers. Charts have a textual latest-value/interval equivalent, no continuous animation, and bounded point counts. Respect reduced motion and reflow at 390 px and desktop widths.

## Transport and limits

- `GET /api/snapshot`: bounded current state and aggregate history.
- `GET /api/events`: authenticated SSE framing over streaming fetch; sequence numbers, snapshot/reset events and 5-second heartbeats. On reconnect send a fresh bounded snapshot, not unlimited replay.
- `GET /api/sessions` and `GET /api/sessions/:id/runs/:runId`: paginated summaries and on-demand sanitized evidence.
- `GET /api/export`: sanitized current ten-minute telemetry window and selected session summary as JSON. Detailed sidecars are not implicitly exported.
- `GET /api/profile` and `GET /api/topology`: separate authenticated historical evidence as described above. The topology reader must match the device and inode of the pinned session directory before reading either file. A replacement directory is not an alternative evidence source.
- Maximum 4 connected streams; disconnect a slow client exceeding 256 KiB queued output with an explicit reconnect path. Live frames are at most 256 KiB; snapshot/export responses at most 8 MiB, truncating with counts rather than exhausting memory. Artifact work admits at most eight outstanding requests; disconnected queued requests are skipped.
- Session discovery returns at most 100 summaries per page; run lists load on selection. Journal records are capped at 1 MiB, sidecars at 32 MiB and final reports at 64 MiB. Larger evidence is shown as unsupported with its size, not partially interpreted as complete. A readable journal and its sidecars remain available when its final report exceeds the limit.
- Source failure degrades only that source. No automatic observer restart loops. A new panel invocation is the explicit retry after a persistent collector crash.

## Principles

- Preserve benchmark inputs, timing boundaries and verdicts from `specs/architecture.md` and `specs/corpus.md`.
- Inherit `specs/process-activity.md`: missing is unknown; rates need intervals; PID reuse breaks identity; sanitize before persistence or transmission; observer load is evidence too.
- Observe by default, never manage the machine. Localhost is a network boundary, not authentication.
- A responsive chart must not hide stale data or turn an incomplete session into a successful gate.
