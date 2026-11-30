---
status: done
depends: [process-activity]
specs:
  - specs/process-activity.md
  - specs/corpus.md
---

# Plan: Sanitized process command lines

## Scope

Record sanitized command lines for observed processes so concurrent workloads can be identified after exit, then rerun the full repeatability gate. No gate or forecasting-policy change.

## Implements

- `specs/process-activity.md` — conservative argument sanitization, identity-checked early metadata, complete observed-process inventory and explicit gaps.
- `specs/corpus.md` — process evidence retained in each gate report.

## Approach

1. Read macOS native argument vectors; parse argc arguments only, never environment entries.
2. Preserve only executable/script basenames, Python module identity, and option names; redact other values and inline code.
3. Cache sanitized metadata for initial process identities before warm-ups; collect new identities after timing/release. Retain idle/unknown inventory and metadata cost.
4. Verify parser/sanitizer edge cases, PID reuse/exit, and an actual script process carrying secret arguments/environment.
5. Run all 500 gate processes with unchanged criteria; record outcomes and command attribution for the largest concurrent contributors.

## Validation

- [x] Deterministic checks prove secret arguments, inline code, environments, malformed buffers, and PID reuse cannot become persisted commands.
- [x] Live CLI capture identifies a controlled script workload, redacts secret arguments/environment, and retains its cached metadata after exit.
- [x] The full gate retains sanitized process inventories and reports unchanged-rule results.

## Risks / unknowns

- Protected processes and processes that exit before their first metadata read remain unknown.
- Conservative value redaction sacrifices model/dataset/prompt details and ambiguous interpreter invocations.
- Metadata collection can perturb the host; measure its cost outside pass timers and retain instrumented labels.

## Notes

- Verification: 32 focused Vitest tests passed, including the expanded nine-case Python suite and five native CPU/Metal cases.
- Live CLI smoke on CPU and GPU retained `python -u command-smoke-worker.py --api-key '<redacted>'`; argument and environment secret sentinels were absent from the complete sidecars. Cached script identity survived terminating the controlled process before report writing.
- Smoke inventories contained 819/811 observed identities, 578/577 with captured sanitized commands. Initial command collection cost 114.5 ms CPU / 17.4 ms GPU, before preparation/warm-ups; final collection cost 0.34/0.25 ms after timing. These are small-sample observations, not a gate-wide overhead estimate.
- First gate attempt was refused by the existing admission check: `OTHER_GPU_TIME`, Python PID 94329 at 99.7% GPU. The new reader identified `python -I -B paper_domain_benchmark.py ... --model <redacted> --weights-sha <redacted> --out <redacted>`. Full sanitized metadata is in `.corpus/gate/admission-blocker.json`. No process was terminated; a bounded 600 s wait for clean admission was started before another unchanged gate attempt.
- Clean admission became available within the bounded wait. The unchanged gate completed all 500 runs and 15,000 passes, with zero failed processes: `.corpus/gate/repeatability-2026-11-30T07-26-17.548Z.json`. CPU passes 44/50 (227 judged, 23 out of band); GPU passes 40/50 (244 judged, 6 out of band). Eleven runs were not clean: four CPU and seven GPU. No admission, host-CPU-band, minimum-run, or 20% spread rule was changed.
- CPU failure categories: four non-clean graphs, one with too few in-band runs, one spread failure (t10 at 20.01%, printed rounded as 20.0%). GPU: seven non-clean graphs and four spread failures, with one overlap. Worst in-band GPU spread 62.0%.
- Every completed run retained its process inventory. Median inventory/captured-command counts were CPU 731.5/523, GPU 736.5/524; protected/unavailable entries retain null commands. Active-row command coverage was 12,496/12,502 CPU and 11,818/11,965 GPU. Median initial command-collection cost was 14.50 ms CPU / 14.25 ms GPU, before preparation/warm-ups; final collection 0.17/0.30 ms after timing.
- Largest overlapping CPU contributors were virtualization PID 67403, `archivist_batch_ingest.py` PID 37979, `run_ingest_governor.py` PID 6044, and `collect_l2.py` PID 82299. Commands retained option names while values stayed redacted. Aggregate activity identifies concurrent workloads, not which one caused an individual slowdown.
- PID 60477 from the earlier gate was not observed in this rerun; its old script remains unrecoverable from the original name-only reports. The new metadata prevents that gap for processes captured before exit, not retroactively.
- Sanitized attribution summary: `.corpus/gate/commands-analysis-repeatability-2026-11-30T07-26-17.548Z.json`. The initial blocking GPU workload was `paper_domain_benchmark.py`; it was not terminated.

## Follow-ups

Tracked as: `plans/slowdown-forecasting.md`; no predictor or automatic scheduling change in this plan.
