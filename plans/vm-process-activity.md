---
status: in-progress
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

## Validation

- [x] Deterministic guest/client tests cover CPU/I/O deltas, identity changes, unavailable counters, clock domains and observer exclusion.
- [x] Actual guest capture identifies an owned competitor and container membership, preserves sanitized commands and exposes observation margins; cleanup leaves user services unchanged.
- [ ] Full gate reports every completed run with guest activity and unchanged criteria; failures remain visible.
- [ ] Findings distinguish guest workloads, observer demand and unaccounted host virtualization/file-sharing cost.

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

## Follow-ups

Tracked as: `plans/slowdown-forecasting.md` for prospective modeling; no predictor or scheduler is deployed here.
