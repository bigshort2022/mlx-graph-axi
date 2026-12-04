---
status: done
depends: [sanitized-process-commands]
specs:
  - specs/process-activity.md
  - specs/corpus.md
---

# Plan: Timed-pass activity inside Colima

## Scope

Capture guest processes, system CPU and Docker cgroups bracketing the timed passes; rerun the full gate and compare guest activity with host virtualization demand. No VM/container restarts, installations, workload suspension, admission or forecasting-policy changes.

## Implements

- `specs/process-activity.md` — optional Colima capture, persistent observer, Linux counters, sanitized identity, clock-domain bounds and explicit gaps.
- `specs/corpus.md` — repeatability retains the additional evidence without changing verdicts.

## Approach

1. Add a stdlib Linux observer reading `/proc` and cgroup-v2 counters and a bounded host bridge over one persistent `colima ssh` process per benchmark. Transfer code in memory, no guest installation.
2. Integrate initial/before/after snapshots outside per-pass timers, always close the owned connection, and record transport margins plus observer contribution.
3. Add `--vm` to the development gate, preflight guest access and retain its evidence in each sidecar. No optional failure hiding when explicitly requested.
4. Verify arithmetic/churn/permissions/clock separation with fixtures, then exercise actual CPU/GPU CLI capture and an owned guest CPU competitor. Measure observer costs and remove the owned workload.
5. Run 50 graphs × 2 devices × 5 rounds with the display asleep and analyze the observed runner/alerts/daemon workloads, keeping attribution provisional.
6. Persist attempt-start and per-run timing/condition/error records in a JSONL journal between benchmarks, retaining sidecar paths, so command interruption cannot erase completed evidence. Rerun the full gate without an external one-hour cutoff; per-benchmark deadlines and the 60 s GPU wait remain unchanged.

## Validation

- [x] Deterministic guest/client tests cover CPU/I/O deltas, identity changes, unavailable counters, clock domains and observer exclusion.
- [x] Actual guest capture identifies an owned competitor and container membership, preserves sanitized commands and exposes observation margins; cleanup leaves user services unchanged.
- [x] Full gate reports every completed run with guest activity and unchanged criteria; failures remain visible.
- [x] Findings distinguish guest workloads, observer demand and unaccounted host virtualization/file-sharing cost.

## Risks / unknowns

- Linux CPU ticks are 10 ms, comparable to some entire timed loops. Cgroup microsecond CPU counters provide complementary evidence.
- Persistent connection startup and guest snapshots can perturb host scheduling even though they are outside timers; record costs and avoid causal claims.
- Guest restarts, process exits, unreadable `/proc` entries and cgroup churn create explicit gaps.
- Host virtiofs/hypervisor work is not fully represented by guest process CPU.

## Notes

Initial inspection finds an 8-CPU Colima guest with cgroup v2. Both `pmqtu-runner-pmqtu-mini-1` and `macro-shadow-ecb` are currently running; do not assume the earlier single-container snapshot still applies.

- Focused verification exercised corpus tests, native CPU/Metal tests and the three Python activity suites. One new test incorrectly tried to JSON-serialize tuple dictionary keys; its assertion was corrected to serialize key/value pairs, and all 13 Linux fixture checks then passed. The production collector was unchanged by that fixture fix.
- Live CPU/GPU CLI proof used 100 PROTEINS passes and an owned guest CPU competitor. It captured the competitor (140 ms / 40 ms CPU in the bracketing intervals), both running containers, sanitized commands, and separate observer rows. Secret argument/environment sentinels were absent from complete sidecars.
- Smoke costs: timed loops 127.3 ms CPU / 29.1 ms GPU; guest observer startup 353.3 / 216.9 ms before preparation; before-snapshot RPC 11.87 / 7.57 ms, after-snapshot RPC 7.98 / 7.94 ms; connection close 9.78 / 8.33 ms after timing/release. These are small-sample observations, not a gate-wide observer-bias estimate. Sidecar: `.corpus/gate/vm-smoke.json`.
- Cleanup was checked by PID plus guest start identity: the owned workload and both observers had exited. User services were not stopped.
- Initial full-gate attempt was refused by unchanged GPU admission (`contended`, `UNATTRIBUTED_GPU_TIME`). No benchmark run occurred in that attempt; wait for clean admission rather than relaxing it.
- The first admitted full run was externally terminated after 3600 s, before round 5 finished. Its progress had reached 400 attempts with three failures by round 4; sidecars survived, but the old runner did not persist timing/condition/error results until its final report. This is an incomplete gate, not a pass or a reconstructed verdict. Add durable per-run journaling before the next full attempt; preserve all interrupted-run artifacts separately.
- A provisional analysis of 406 completed sidecars from the interrupted run found container CPU dominated by `pmqtu-runner-pmqtu-mini-1` (13,530 ms of summed cgroup CPU versus 2.94 ms for `macro-shadow-ecb`, over their bracketing windows). Pytest collection/test workers were visible. Median host virtualization demand was 1.46 cores; guest system busy 1.60 cores, including 0.38 cores from the observer. Different intervals and tick quantization prevent subtracting these numbers as an exact host/guest accounting identity. These observations are not gate verdicts or causal assignments. Artifact: `.corpus/gate/vm-provisional-2026-12-02T08-32-13.071Z.json`.
- The journaled rerun exposed a real long-wait reason immediately: a GPU lease returned `WAIT_TIMEOUT` with last reason `RAM_PRESSURE`. Durable success and failure records were checked: successful records retain host clock/IPC, complete coordination and sidecar paths; errors survive independently of the final report. The linked sidecar contained measured VM activity. No timing/verdict was reconstructed for the interrupted run, and no memory guard or 60 s per-GPU wait was relaxed.
- User explicitly chose to continue the exact 60 s-wait gate rather than fail fast or stop for healthier memory admission. The journaled attempt finished all 500 unique attempts in 15,529.82 s. Report: `.corpus/gate/repeatability-2026-12-02T09-34-26.337Z.json`; durable journal has 500 attempt-start and 500 result records, consistent with the report.
- CPU: all 250 runs completed with measured guest activity and 7,500 timestamped passes; 47/50 graphs pass, 240 runs judged and 10 out of band. All in-band timing spreads pass (median 8.0%, maximum 16.0%). The three failed graphs, t02/t45/t49, each have one non-clean pre-run GPU admission label, not a timing-spread failure.
- GPU: all 250 claims were declined after the existing wait, each `WAIT_TIMEOUT` with last reason `RAM_PRESSURE`. No GPU timed passes or GPU timing comparisons exist for this completed rerun. Zero passing GPU graphs means blocked/missing measurements, not demonstrated bad GPU repeatability. Console spread `NaN` is unavailable timing, not a measured value.
- During this completed run, both containers were mostly idle in the CPU timing windows: summed cgroup CPU over 250 bracketing intervals was 3.545 ms for `macro-shadow-ecb`, 0.708 ms for `pmqtu-runner-pmqtu-mini-1`; median CPU rates were zero. This differs from the earlier interrupted CI-heavy run. Linux process ticks are coarse; these cgroup counters use microseconds, but remain non-atomic bracketing observations.
- Median host VM demand was 0.278 cores; guest system busy 0.286 cores, including observer 0.203 cores. Median CPU timed loop was 16.18 ms versus a 25.25 ms guest counter interval; before/after RPC medians were 6.77/6.65 ms, observer startup 307 ms. Do not subtract the rates as exact accounting; the collector materially contributes guest demand.
- Within-graph correlations of log CPU latency were -0.11 with host VM demand and -0.06 with guest system demand, exploratory only. This completed session does not support blaming VM workloads for CPU slowdowns. It cannot establish causes or forecasting behavior for GPU latency because admission prevented measurement. Detailed analysis: `.corpus/gate/vm-analysis-repeatability-2026-12-02T09-34-26.337Z.json`.

## Follow-ups

Tracked as: `plans/slowdown-forecasting.md` for prospective modeling; no predictor or scheduler is deployed here.
