# Pilot corpus

The pilot corpus is a fixed set of real graphs that every checkout can rebuild byte-for-byte and use as shared inputs for `inspect`, `bench`, and the measurement gates below. It is development tooling: it is not part of the npm package, and the CLI never downloads data (see [Architecture](architecture.md)).

## Manifest

`corpus/manifest.json` is the committed definition of the corpus. It holds:

- **Sources:** each download, with its URL, SHA-256, byte size, and citation. The repository stores URLs and hashes only and never redistributes the data.
- **Graphs:** each corpus graph, with its source, its recipe and parameters, a list of declared changes (empty when the graph is the published data as-is), the SHA-256 and byte size of the built graph-input file, and the expected `inspect` result: `nodes`, `edges`, `features`, `isolatedNodes`, `selfLoops`, `duplicateEdges`, `benchmarkEligible`, and `benchmarkReasons`, or the expected input error for a file the CLI rejects.

A built file whose bytes, size, or `inspect` result differs from the manifest is a failed build. A download whose hash differs is a failed build; it is never accepted under a new hash. Changing the corpus means changing the manifest deliberately (freezing), never as a side effect of a build.

## Graphs

Every built file follows [Graph input v1](graph-input.md) and is serialized as compact JSON with keys in the order `schema_version`, `num_nodes`, `edge_index`, `node_features`, a single line, and no trailing newline.

- **`mutag-188`** — TU MUTAG: all 188 molecules as one disjoint-union graph, nodes in `graph_indicator` order. Features are the one-hot node label (one column per distinct label in the dataset, ascending), written as the integers `0` and `1`. Edges are the rows of `MUTAG_A.txt` in file order, converted to 0-based indices. Declared change: batching into one graph.
- **`proteins-128`** — TU PROTEINS: graphs 1–128 as one disjoint-union graph, built the same way as `mutag-188` (one-hot over all of PROTEINS's distinct labels), keeping only edges whose endpoints are both kept. Declared change: batching the first 128 graphs.
- **`elliptic-tNN-directed`**, NN = 01–49 — Elliptic Bitcoin: one graph per time step. Nodes are that step's transactions in feature-file order. Features are the 93 local features (CSV columns 2–94, after `txId` and `time_step`); `time_step` is excluded because it is constant within a step. Edges are the edge-list rows inside that step, in file order. Each feature value is written as the shortest decimal (fewest significant digits) that converts to exactly the same float32 as the published value, because the benchmark computes in float32. Declared change: that float32-identical number text.
- **`elliptic-tNN-symmetrized`**, NN = 01–49 — the same nodes and features as `elliptic-tNN-directed`. Edges are the union of every published edge and its reverse, without duplicates or self-loops, sorted by source and then destination. Declared changes: float32-identical number text, and added reverse edges. These graphs make the GCN aggregate in both directions; their results do not describe a model of directed payment flows.

Expected exclusions are part of the corpus, not omissions: the directed Elliptic graphs are not benchmark eligible (missing reverse edges), and both `t01` files exceed the 8 MiB input limit.

## Build

`npm run corpus:build` rebuilds the corpus from the manifest:

1. Download each source missing from the cache, or reuse the cached file when its hash matches. The cache and built files live in the git-ignored `.corpus/` directory at the repository root.
2. Build every graph and compare its bytes, size, and `inspect` result with the manifest.
3. Exit 0 only when every source and graph matches. Otherwise exit 1 and list each mismatch with its expected and actual value.

`npm run corpus:freeze` records the current sources and build results in the manifest. Use it only for a deliberate corpus change, then review the manifest diff.

## Measurement gates

These gates decide whether bench results on a Mac can support a decision. Both run only on macOS arm64 with the locked runtime, over every benchmark-eligible corpus graph, on CPU and on GPU.

- **Correctness:** the warm GCN forward used by `bench` matches an independent float64 reference (the symmetric-normalized GCN with self-loops, computed directly from the edge list and the layer's weights) within `rtol = 1e-4` and an absolute tolerance of `1e-5` times the reference's largest magnitude.
- **Repeatability:** five separate `bench --coordinate --steps 30` processes per graph and device. Every run must be labelled `clean` (CPU: admitted `clean` before the run). A run that is not `clean` fails the gate rather than being dropped, so contention is reported, not hidden. The spread is judged only on runs whose host CPU was undisturbed. A CPU run is *in band* when its `hostCpu.ghz` and `hostCpu.ipc` are each at least 90% of the best among that graph's completed CPU runs. A GPU run is in band when its `hostCpu.ghz` alone is at least 90% of the best among that graph's completed GPU runs. A run with an unmeasured value it is judged on is out of band. At least 3 of the 5 runs must be in band, and their medians must agree within 20%: `(max − min) / min ≤ 0.20`. Out-of-band runs are reported with their host CPU, not judged. Reason: on a shared Mac, other jobs lower the clock and IPC of the benchmark process, and that drop tracks its slowdowns (r = 0.90 on CPU, 0.84 on GPU); `gpu-axi` cannot label it. GPU runs ignore IPC because the host's IPC on the GPU path varies about 1.25× between runs of one graph without changing speed: under a 10% IPC limit, 116 of 117 excluded GPU runs were excluded for IPC, yet their median slowdown was 1.07×. The 3-run minimum keeps a spread from resting on one or two runs. The gate starts only when `gpu-axi admit` reports `clean`; otherwise it exits 1 before any run and names the other GPU user, because a busy machine can only fail the gate, slowly.

The gate reports every run (graph, device, label, host CPU, in or out of band, median, p95) and, for each graph, its spread and how many runs were judged, not just pass or fail.

The repeatability gate also retains [timed-pass process activity](process-activity.md): per-process CPU/I/O deltas, a pre-timing baseline, individual pass timestamps, coverage gaps, and snapshot costs. The full GPU admission or lease object is retained separately. This instrumentation does not change any verdict rule.

`repeatability --vm` additionally retains Colima guest process, system-CPU and container cgroup activity bracketing the timed passes, with sanitized identities, observer demand, counter resolution and transport margins. The VM must already be running with Python 3 and cgroup v2; explicitly requested capture failures remain failed runs. No VM-based run exclusion or verdict change is introduced.

## Principles

**Inherited:**
- [Preserve inputs over making them eligible](architecture.md#principles) — every change to published data is declared per graph; an ineligible published graph stays in the corpus as published.
- [Report the conditions of a measurement](architecture.md#principles) — `bench` keeps reporting every label with its timings and exit 0. The gate is a separate decision about whether a set of runs can support a comparison: it reports each run's label and fails when any run is not `clean`, never discarding the run.

**Local:**
- **Pin bytes, not descriptions.** A corpus graph is identified by the hash of its exact bytes. When two encodings would mean the same thing, choose one and freeze it, because a hash that tolerates reformatting cannot detect a changed input.
