---
status: in-progress
depends: [host-cpu-conditions]
specs:
  - specs/corpus.md
---

# Plan: Judge repeatability on runs with undisturbed host CPU

## Scope

The repeatability gate judges the 20% spread only on runs whose `hostCpu.ghz` and `hostCpu.ipc` are each within 10% of the graph's best for that device, requires at least 3 such runs, and keeps failing every run that is not `clean`. Rerun the gate. Out of scope: changing `bench`, the 20% bound, or the GPU preflight.

## Implements

- `specs/corpus.md` — Repeatability: host CPU band.

## Approach

1. Test-first in `test/corpus.test.ts`: out-of-band slow runs do not fail the spread; fewer than 3 in-band runs fail; a non-`clean` out-of-band run still fails; an unmeasured `hostCpu` is out of band.
2. `repeatabilityVerdicts` computes the band per graph and device and reports `judged` and `outOfBand`; the gate prints them.
3. Replay the new verdict on the previous gate report for a preview, then rerun the gate on a quiet GPU.

## Validation

- [ ] Verdict tests fail first, then pass; `npm test` passes.
- [ ] Gate rerun recorded, with the number of runs judged and out of band.

## Risks / unknowns

- **Best-run anchor.** The band is relative to the best run of the same five, so a uniformly disturbed set of runs looks in band. The 3-run minimum and the per-run report limit, but do not remove, that risk.

## Notes

(Populated at closeout.)

## Follow-ups

(Populated at closeout.)
