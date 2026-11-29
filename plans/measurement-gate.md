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
- [ ] The repeatability gate reports every run with its label; record the outcome (pass, or the failing graphs and why). *Partial: a one-graph run failed and is recorded below. The full run is blocked because this Mac is not quiet.*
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

## Follow-ups

- Blocked, needs the user: run `npm run corpus:gate:repeatability` on a quiet Mac, for example with the display asleep, so that `gpu-axi admit` reports `clean`.
- Decision, needs the user: if clean GPU medians still spread more than 20%, choose either a warm-up policy change in `bench` (a `specs/commands.md` change, for example time-based warm-up) or an explicit revision of the 20% bound. The evidence for that choice is the `meanMHz` correlation in the gate report.
