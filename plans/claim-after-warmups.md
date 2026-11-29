---
status: in-progress
depends: [gpu-axi-coordination, measurement-gate]
specs:
  - specs/commands.md
upstream-specs:
  - gpu-axi:docs/superpowers/specs/2026-11-25-gpu-axi-design.md
---

# Plan: Claim the GPU lease after the warm-ups

## Scope

Move the `bench --coordinate --device gpu` lease claim from before input preparation to after the warm-ups, immediately before the timed passes, and rerun the repeatability gate with the 20% bound unchanged. Out of scope: CPU admission placement (CPU warm-ups submit no GPU work), the 20% bound, and any change to `gpu-axi`'s attribution.

## Implements

- `specs/commands.md` — GPU coordination: claim placement and its reason.
- Upstream `gpu-axi` design §13.2 item 2, amended in the `gpu-axi` repository to match.

## Approach

1. A real-MLX test (`npm run test:mlx`) drives `graph.benchmark` with a fake `gpu-axi` and records the order of forward passes, claim, and release. Expected: 5 warm-up forwards, claim, N timed forwards, release. It must fail against the current code (claim first).
2. Split the worker's measurement so preparation and warm-ups run under the device context before the lease, and only the timed loop runs inside `coordination.leased`.
3. Rerun the full repeatability gate with the display asleep.

## Validation

- [ ] The order test fails before the change and passes after it.
- [ ] `npm test`, `npm run test:mlx`, and `npm run skill:check` pass.
- [ ] Full repeatability gate rerun; outcome recorded here with the 20% bound unchanged.

## Risks / unknowns

- **Warm-ups outside any lease.** A few milliseconds of GPU work can show as other GPU time in another holder's lease. Accepted in both specs.
- **A declined claim after warm-ups.** The worker has already prepared and warmed up, but it runs no timed pass and reports no timings, as before.

## Notes

(Populated at closeout.)

## Follow-ups

(Populated at closeout.)
