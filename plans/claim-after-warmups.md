---
status: done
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

- [x] The order test fails before the change and passes after it.
- [x] `npm test`, `npm run test:mlx`, and `npm run skill:check` pass.
- [x] Full repeatability gate rerun; outcome recorded here with the 20% bound unchanged.

## Risks / unknowns

- **Warm-ups outside any lease.** A few milliseconds of GPU work can show as other GPU time in another holder's lease. Accepted in both specs.
- **A declined claim after warm-ups.** The worker has already prepared and warmed up, but it runs no timed pass and reports no timings, as before.

## Notes

- Order test: before the change it failed with `claim` ahead of the 5 warm-up forwards; after it, it passed. `npm test` gave 106 passed and 6 skipped; `npm run test:mlx` gave 5 passed; the skill check passed. Upstream spec amended: gpu-axi `192f10e` on branch `feat/gpu-axi-v0.1`.
- The first gate rerun did not start: the preflight refused it at 95.5% other GPU time, from the user's `mac-lora-pilot` Qwen3.5-4B rollout (pid 63531), which was left running. A background job waited until `gpu-axi admit` was `clean` twice 30 s apart, then started the gate at 02:19:15 with the display asleep.
- Gate rerun, report `.corpus/gate/repeatability-2026-11-29T10-19-15.808Z.json`: 500 runs, 0 failed, 765 s. CPU passed 40 of 50 graphs (245 of 250 runs `clean`). GPU passed 0 of 50: only 25 of 250 runs were `clean`, there was no other GPU use above 5%, and every run but 5 was at 338 MHz.
- Effect of the change: the bench lease shrank from about 510 ms to 63–94 ms, and its unattributed GPU time fell from about 107 ms to 3–8 ms. The large first-use activity is gone from the lease.
- Why GPU runs are still `contended`: about 3–4 ms of unattributed time remains at the window edges whatever the window length, and that exceeds the limit only in a short window. In an A/B on 3 graphs (display asleep, claim after the warm-ups), releasing right after 30 timed passes gave `contended` 9 of 9 (63–78 ms, 11–21% device active). Padding the window to about 300 ms with idle time gave `clean` 9 of 9 (360–381 ms, 2–4% active). The gpu-axi design already warns that windows near 100 ms are noisy for this reason.

## Follow-ups

- Decision, needs the user: hold the GPU lease for at least 300 ms (gpu-axi's admission window) by waiting after the timed passes. This is a `specs/commands.md` change; the idle time in the window makes other GPU use count against the run. The alternative is an upstream gpu-axi change to the edge allowance for short leases.
- Open, not explained by contention or clock: on timing alone, 7 GPU graphs exceed the 20% bound (up to 94.5%). Their slow runs were `clean`, at 338 MHz, with no other GPU user. 6 CPU graphs exceed it (up to 74%), also with no other GPU use. Tracked in plan `measurement-gate`.
