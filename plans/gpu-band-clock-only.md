---
status: in-progress
depends: [gate-host-cpu-band]
specs:
  - specs/corpus.md
---

# Plan: Judge GPU runs on host clock only

## Scope

The repeatability gate's host CPU band uses clock and IPC for CPU runs, and clock only for GPU runs. Rerun the gate. Out of scope: the 10% band, the 3-run minimum, and the 20% bound.

## Implements

- `specs/corpus.md` — Repeatability: device-specific host CPU band.

## Approach

1. Test-first: a GPU run with low IPC but a normal clock is in band; a CPU run with low IPC stays out of band.
2. `withHostCpuBand` checks IPC only for CPU runs.
3. Replay on the previous gate report, then rerun the gate on a quiet GPU.

## Validation

- [ ] Tests fail first, then pass; `npm test` passes.
- [ ] Gate rerun recorded.

## Risks / unknowns

- **GPU interference through IPC alone.** A co-runner that lowers only the host's IPC on a GPU run is no longer excluded. Under the 10% IPC rule, such runs were rarely slow (median 1.07×).

## Notes

(Populated at closeout.)

## Follow-ups

(Populated at closeout.)
