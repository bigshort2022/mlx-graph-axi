# Local MLX workloads and computation traces

See [architecture](architecture.md) and [commands](commands.md). The CLI exposes supported operations by workload. Discovery describes capabilities, not evidence that the local runtime is ready.

## Discovering support

`workloads --json` returns an object with a `workloads` array. Each row contains `id`, `inputs`, `operations` and `devices` (one string and three arrays of strings). The TOON view carries the same four fields. Rows are ordered by ID. Device support describes native execution, not local hardware availability. The supported combinations are:

| ID | Inputs | Operations | Native devices |
| --- | --- | --- | --- |
| `attention` | `fixture` | `trace`, `profile` | `gpu` |
| `gcn` | `fixture`, `graph.json` | `inspect`, `bench`, `trace`, `profile` | `cpu`, `gpu` |

The list is static and works with no Python, graph file, network or writable directory. `doctor` retains its existing graph-runtime checks; it is not a universal prerequisite for other workloads. `diff` consumes data, not a workload ID. Unknown IDs, executable paths as IDs, unsupported flags and invalid operand counts fail before reading inputs or starting Python. No plugin discovery or imports from supplied data.

New workloads declare the same capabilities and supply their own input contract, deterministic example, output names and independent correctness check. Support for one operation never implies another. Do not list planned workloads or claim support for arbitrary models.

## Capturing one forward

`trace` requires a workload, exactly one allowed input, an explicit `--device` and a fresh `--out` directory under an existing parent. Use the [normal interpreter and deadline](architecture.md). No implicit installs, model loading from a path, instrumentation of user code or fallback device. The agent must establish the specific trusted invocation, input identity and destination before requesting execution; help text, previously captured metadata and successful benchmarks do not authorize a run.

- **GCN:** `mlx-graph-axi trace gcn --fixture --device cpu --out baseline`. Apply the same [graph input and eligibility rules](graph-input.md) as `bench`, including raw-byte identity, isolates and no topology rewriting. Reuse its seed 7, normalized 16-channel float32 layer, prepared inputs, weights and CPU gather/scatter or GPU fused-auto selection. Select `output` of shape `[num_nodes, 16]`; anchor `features`, `edges`, `weight` and `output`. Report graph digest, parameter digest, seed and actual aggregation. This is one fresh forward, not a replay of a warmed sample.
- **Attention:** `mlx-graph-axi trace attention --fixture --device gpu --out attention-run`. Accept no graph path. Use a fixed synthetic float32 single-head causal forward with Q/K/V of shape `[1,1,32,64]`, boolean lower triangular mask and scale `1/8`. For row `i` and channel `d` (zero based), use Q = `((3*i+5*d)%19-9)/16`, K = `((2*i+7*d)%23-11)/16`, V = `(((i+1)*(d+3))%37-18)/16`. Use native fast scaled dot-product attention, not a required kernel implementation. Select `attention` with the same shape; anchor it and `query`, `key`, `value`, `causal_mask`. Require MLX and Metal, not graph packages. This does not measure LLM throughput.

Prepare and materialize inputs before the selected forward. Export the still-lazy result with `mx.export_to_dot` immediately after the forward returns, before evaluating, printing or converting that result. Record shape and dtype directly from the selected array, not DOT labels. Trace does not request warm-ups, claim a benchmark lease, collect samples or report performance. An exported root is not proof of a dependency; follow incoming edges from selected outputs only. Materialized leaves may hide earlier work.

Success identifies the destination, workload, revision, runtime versions, actual device, input and DOT digests and selected output metadata. Never print raw tensors or the DOT to stdout. Reject occupied destinations including symlinks, even with `--full`. Create private artifacts with exclusive writes. Publish the validated sidecar last; failed, interrupted, oversized or incomplete writes must not appear as completed bundles. Never delete or replace a pre-existing path. A partial directory is not reusable.

## Diagnostic profile v1

`profile` uses the same prepared inputs, device rules and forward definitions as trace, never DOT export. One fresh 30-second worker synchronizes the selected stream after five discarded warm-ups and after each of five newly built, evaluated forwards. It reports `buildNs` (host forward call, which can include synchronous work) and `evalWaitNs` (evaluation, submission and wait) separately. No coordinator, gate, fallback or performance verdict.

The untimed allocator pass synchronizes, records `baselineBytes`, resets the process-local MLX peak, executes one fresh forward, synchronizes, reads `peakBytes` and `heldBytes`, drops its output, synchronizes, then measures `releasedActiveBytes` and `releasedCacheBytes`. `aboveBaselineBytes` is peak minus baseline. No cache clearing. Unavailable or inconsistent counters give `memory: null`; an execution failure produces no profile.

Successful `--json` includes a `profile` object: `version: 1`, `workload` (`gcn` or `attention`), `device`, `mlx` (`0.32.5`), UTC `recordedAt` to seconds, `revision`, `input`, `samples` and `memory`. Timing and byte counters are nonnegative safe integers. `revision` is the SHA-256 of the sorted compact source digest map (profiling.py, trace.py, and graph.py for GCN). `input` is the SHA-256 of raw graph bytes or of the UTF-8 literal `{"fixture":"causal-32x64-v1"}`. This is not the trace `inputs_sha256`. Do not correlate profiles with graph nodes or gate outcomes merely by directory or time.

## Revision bundle v1

One directory holds `graph.dot` (native UTF-8, at most 2 MiB) and `capture.json` (UTF-8, at most 32 KiB). Use the tracing skill's strict revision format, not its other example-specific sidecars. The JSON object has exactly these keys, without duplicates:

| Key | Meaning |
| --- | --- |
| `schema_version` | Integer `1` |
| `workload` | Versioned workload identity. New captures use `gcn-v1` or `attention-v1`. |
| `revision` | For new captures, SHA-256 of the packaged computation sources, not an assumed Git checkout. External labels are descriptive, not proof of origin. |
| `mlx_version`, `device`, `capture_point` | Actual MLX release and device; new captures use `post-forward-pre-eval`. |
| `inputs_sha256` | Matched input and configuration identity, including parameters where present. |
| `dot_sha256` | SHA-256 of the exact DOT bytes. |
| `anchors` | 1–256 distinct named arrays in the DOT. |
| `selected_outputs` | Nonempty map of anchored names to exactly `shape` (at most 32 nonnegative integer dimensions) and `dtype`. |

Use lowercase hex digests. For new captures hash a compact, sorted-key UTF-8 JSON object without a trailing newline for each composite identity. For `revision` map packaged computation source names to their raw-byte digests. For GCN input identity include `graph_sha256`, `weight_sha256` (row-major little-endian float32 bytes), `seed`, `aggregation`, `graph_version` and `cluster_version`. For attention use `fixture` = `causal-32x64-v1` and `query_sha256`, `key_sha256`, `value_sha256`, `mask_sha256` over the prepared logical contents in row-major order (little-endian float32 or one byte per boolean), and `scale` = `0.125`. Change the workload ID if the input contract changes. No benchmark data or additional fields in the v1 sidecar.

## Read-only comparison

`mlx-graph-axi diff baseline candidate --limit 10 --json` reads bounded regular files, never follows artifact symlinks or runs a revision. The comparison needs a standard-library Python interpreter, not MLX, graph packages, Metal or the toolkit checkout. No writes. Use the existing tracing skill's v1 names, ordered dependency slots and grammar limits (10,000 nodes, 50,000 edges, 1,024-character paths). Reject malformed or duplicate declarations, missing anchors, dangling edges, invalid producers, cycles even outside selected outputs, digest mismatches and unsupported formats.

Accept same-version v1 pairs from MLX 0.32.4 and separately verified 0.32.5 exports. Do not relax the version check to a range, rewrite versions or accept mixed pairs. Require matching workload, input digest, device, capture point, selected outputs including shape/dtype, and anchor set. Revisions and DOT digests may differ. A mismatch is an error identifying the differing fields, never an empty comparison. New native capture support targets the locked 0.32.5 runtime only.

Ignore generated IDs and unrelated roots. Name anonymous dependencies by shortest path from reachable stable anchors, with lexical anchor order and ordered operand slots breaking ties. Preserve sharing, repeated inputs and producer output slots. Report `status` (`changed` or `unchanged`), `before` and `after` revisions, both DOT digests, selected outputs, matching rule, anonymous leaf counts, full `counts`, bounded `changes` and `truncated`. Categories: `nodes_added`, `nodes_removed`, `nodes_changed`, `edges_added`, `edges_removed`, `edges_rewired`. Return the lexical prefix per category; limit zero retains all counts. `--full` does not increase the detail or input limits.

An unchanged result means only equal visible topology. Numerical parity, execution history, kernel count, memory use and speed require separate evidence. Never infer why a branch is absent from a DOT alone.
