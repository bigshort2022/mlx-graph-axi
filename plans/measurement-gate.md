---
status: planned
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

1. `test/corpus_reference.py`: an independent float64 NumPy GCN reference, compared against the worker's own `prepare_gcn`/`forward_gcn` on each device (as `test/gcn_oracle.py` does for the fixture).
2. `scripts/corpus-gate.mjs correctness|repeatability`: iterate eligible graphs from the manifest, run the reference or five `bench --coordinate --steps 30 --json` processes per graph and device, print every run and each spread, and exit 1 on any failure.
3. Run both gates on this Mac and record the results here.

## Validation

- [ ] The correctness gate passes on CPU and GPU for every eligible corpus graph.
- [ ] The repeatability gate reports every run with its label; record the outcome (pass, or the failing graphs and why).
- [ ] `npm test` still passes; the gate scripts are not part of CI (they need Apple Silicon and the corpus).

## Risks / unknowns

- **Run time.** 50 graphs × 2 devices × 5 coordinated processes, about 500 runs.
- **Labels other than `clean`.** On a shared Mac, `contended` runs fail the gate by design; the remedy is a quiet machine or `--wait`, not filtering.
- **Tolerance choice.** The 20% spread bound was set before measuring. If it fails on clean runs, report the observed spread and revisit the bound in the spec deliberately.

## Notes

(Populated at closeout.)

## Follow-ups

(Populated at closeout.)
