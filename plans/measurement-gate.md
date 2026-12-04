---
status: in-progress
depends: [pilot-corpus, gpu-axi-coordination]
specs:
  - specs/corpus.md
---

# Plan: Measurement gates on the pilot corpus

## Scope

Phase 1 of the pilot roadmap: decide whether `bench` results on this Mac can support decisions. In scope: the correctness and repeatability gates in `specs/corpus.md`, run over every benchmark-eligible corpus graph on CPU and GPU. Out of scope: throughput (queued-pass) measurement, which moves to phase 2 as a separately named workload; any change to the `bench` timing loop.

Root cause behind this plan: the ~1 ms / 2 ms steps in GPU per-pass timings come from other processes using the GPU. A concurrent matmul workload reproduced the pilot's fixture result exactly (median 0.998 ms, p95 2.005 ms), while the same benchmark on a quiet GPU took about 0.12 ms with no steps. `bench --coordinate` (plan `gpu-axi-coordination`) labels that condition; these gates require `clean`.

## Implements

- `specs/corpus.md` — Measurement gates.

## Approach

1. `scripts/corpus/reference.py`: an independent float64 NumPy GCN reference, compared against the worker's own `prepare_gcn`/`forward_gcn` on each device (as `test/gcn_oracle.py` does for the fixture). It checks the first and the eighth forward, because fused auto mode switches from COO to CSR after a few uses of the same edges.
2. `scripts/corpus-gate.mjs correctness|repeatability`: iterate eligible graphs from the manifest, run the reference or five `bench --coordinate --steps 30 --json` processes per graph and device in rounds, print every failure and each device's spreads, write the full report to `.corpus/gate/`, and exit 1 on any failure. Repeatability starts only when `gpu-axi admit` reports `clean`.
3. Run both gates on this Mac and record the results here.

## Validation

- [x] The correctness gate passes on CPU and GPU for every eligible corpus graph.
- [x] The repeatability gate reports every run with its label; record the outcome (pass, or the failing graphs and why). *Ran in full on 2026-11-29 with the display asleep: it failed, and the reasons are recorded below.*
- [x] `npm test` still passes; the gate scripts are not part of CI (they need Apple Silicon and the corpus).

## Risks / unknowns

- **Run time.** 50 graphs × 2 devices × 5 coordinated processes, about 500 runs.
- **Labels other than `clean`.** On a shared Mac, `contended` runs fail the gate by design; the remedy is a quiet machine or `--wait`, not filtering.
- **Tolerance choice.** The 20% spread bound was set before measuring. If it fails on clean runs, report the observed spread and revisit the bound in the spec deliberately.

## Notes

- **Root cause of the 1 ms steps (2026-11-28).** Trivial MLX GPU ops took about 0.1 ms with no steps; MLX waits through `MTLSharedEvent waitUntilSignaledValue` without a timeout. A clean process showed no steps in any aggregation mode (fused off, COO, CSR, or auto: 0.12–0.18 ms). Neither earlier CPU-stream use nor any Python-side host sync reproduced them. A concurrent 4096² matmul loop in another process reproduced the pilot exactly: fixture median 0.998 ms, p95 2.005 ms, 68% of passes near 1 ms. A 2048² loop gave 31%, and the steps disappeared once it stopped. Fix: `bench --coordinate` (plan `gpu-axi-coordination`, merged).
- **Correctness gate:** 50 of 50 graphs pass on CPU (gather-scatter) and GPU (fused-auto). The worst errors were 0.012 and 0.014 of tolerance. A reference with self-loops removed failed MUTAG at 24,762× tolerance, so the gate can fail.
- **Repeatability, `mutag-188` only.** All 5 CPU runs were labelled `contended`, with medians of 0.398–0.423 ms (6.5% spread). For GPU, 3 of 5 lease claims were declined with `WAIT_TIMEOUT` after 60 s (`GPU_CONTENDED`, WindowServer). The 2 `clean` runs had medians of 0.577 and 0.204 ms, a 183% spread. `gpu-axi admit` reported WindowServer at a steady 2.9–3.1% of GPU time (attribution verified), above the limit: runs at 0.8% and 1.5% were `clean`, and runs at 2–3% were `contended`.
- **Clean GPU runs still vary 2–3× between processes,** without the 1 ms pattern. In 8 fresh processes per graph with the standard 5 warm-ups (uncoordinated), the medians were: MUTAG 0.17–0.21 ms; PROTEINS bimodal at 0.22 / 0.46 ms; Elliptic t42 bimodal at 0.35–0.40 / 0.61–0.64 ms. Adding 1 s of continuous forwards before timing lowered them (MUTAG 0.12–0.18 ms) but did not remove the bimodality (Elliptic t42: 0.17–0.41 ms). Leading hypothesis, not yet confirmed: GPU clock state under a light, bursty load (`gpu-axi status` showed a 338 MHz mean while idle). The gate now records each run's lease `meanMHz` and `deviceActivePct` so the next clean run can test it.
- **Full repeatability gate (2026-11-29, display asleep via `pmset displaysleepnow`, `caffeinate -i`).** 500 runs, 0 failed processes, 554 s; report `.corpus/gate/repeatability-2026-11-29T09-12-17.402Z.json`. The preflight `gpu-axi admit` was `clean` at 0%. **CPU:** 39 of 50 graphs pass. 244 of 250 runs were `clean`. 6 runs were `contended` at 1.5–7.1% other GPU time; 6 graphs exceed 20% spread. Spread was 11% at the median and 28% at worst. **GPU:** 0 of 50 graphs pass, because 246 of 250 runs were labelled `contended`. Every GPU run had a mean clock of 338 MHz (one to 517 MHz). On timing alone, GPU spread was 8% at the median and 22% at worst; only 2 graphs exceed 20% (t08 22.2%, t28 20.4%). So with the display asleep the GPU stays at its lowest clock and its timings are stable. The 2–3× bimodality seen with the display on did not appear.
- **Why the GPU leases were `contended`.** The `gpu-axi` lease records show 239 bench leases with `UNATTRIBUTED_GPU_TIME` as the only reason and 2 that also had `OTHER_GPU_TIME`. A bench lease lasted 510 ms on average and attributed 12.9 ms of GPU time to the holder. With the display asleep, the same claim was tested at three points in fresh holder processes on 4 graphs. Claimed before input preparation (the current spec): `contended` 4 of 4. Claimed after preparation but before warm-ups: `contended` 8 of 11 (3 `clean`, 1 returned no label). Claimed after warm-ups: `clean` 4 of 4. Medians were unchanged across placements. A process running steady 512² matmuls got `clean` leases at 338 MHz with 166–173 ms attributed, so attribution works at that clock. The unattributed time comes from the first kernel uses during the warm-ups in a fresh process. This falsifies the `gpu-axi-coordination` plan's risk note that the warm-ups inside the lease count only as the holder's own time. The gpu-axi design §13.2 item 2 requires the claim *before* the warm-up passes.

## Follow-ups

- Done: the gate ran on a quiet Mac with the display asleep.
- Done: GPU lease placement moved after the warm-ups (plan `claim-after-warmups`). The rerun still fails. Its follow-ups are the lease window length (a decision) and timing outliers that contention and clock speed do not explain.
- Kept by the user: the 20% bound.
- Done: the 300 ms minimum lease window (plan `lease-window-and-outliers`). GPU now passes 42 of 50 and CPU 39 of 50. The remaining failures are attributed to CPU interference from co-running jobs, which `gpu-axi` cannot label. The next step is the user's decision recorded in that plan.
- Done: `bench` reports `hostCpu` (plan `host-cpu-conditions`). A gate rerun under a load average of 11 passed CPU 7 of 50 and GPU 11 of 50, and clock×IPC drops track the slow runs (CPU r = 0.90, GPU r = 0.84). The next step is the gate-policy decision recorded in that plan.
- Done: host CPU band (plan `gate-host-cpu-band`). Under a load average of 13–17, CPU passes 49 of 50 (the only failure is one `contended` run) and GPU 27 of 50, because the 10% IPC band rejects GPU runs that were not slow. The next step is the GPU-criterion decision recorded in that plan.
- Done: clock-only GPU band (plan `gpu-band-clock-only`). Under a load average of 11–13, CPU passes 46 of 50 and GPU 39 of 50. The remaining GPU spread failures are single slow runs. The next step is the decision recorded in that plan.
- Done: per-process activity capture (plan `process-activity`). The instrumented 500-run gate passes CPU 40/50 and GPU 34/50 with the same rules. Python PID 60477's overlapping compute demand rises markedly during slow runs, but preceding aggregate CPU demand is weakly associated with subsequent latency. Snapshot overhead and protected-process gaps are explicit. Forecasting remains planned in `slowdown-forecasting`, not deployed.
- Done: sanitized process commands (plan `sanitized-process-commands`). After waiting for `paper_domain_benchmark.py` to stop blocking admission, the full 500-run gate passes CPU 44/50 and GPU 40/50 with unchanged rules. Every run retains an observed-process inventory and conservative sanitized command identities; top overlapping CPU workloads include archival ingestion, ingest governors, L2 collectors, and virtualization. These are concurrency observations, not causal assignments.
- Done: guest process/system/container capture (plan `vm-process-activity`) and durable per-attempt journals. The full journaled VM gate completed all 500 attempts: CPU 47/50 graphs pass; all 250 GPU claims were declined for `RAM_PRESSURE`, so GPU repeatability remains unmeasured. The completed CPU session had mostly idle VM containers and no positive VM-demand/latency association; earlier interrupted captures had shown active CI workers. No gate threshold, filtering rule, memory guard or lease wait was relaxed.
