# Graph input v1

A local regular UTF-8 JSON file (maximum 8 MiB) is an object with exactly `schema_version` (integer `1`), `num_nodes` (1–10,000), `edge_index`, and `node_features`.

`edge_index` contains two equal-length arrays (up to 100,000 entries each): source and destination, in that order. Each endpoint is an integer in `[0, num_nodes)`. `node_features` has `num_nodes` rows of identical width (1–1,024, enough for common 768-dimensional text embeddings), each containing only numbers that remain finite as float32.

Inspect counts directed entries, each self-loop entry, repeated occurrences beyond the first of an ordered pair, and vertices with no incoming or outgoing incidence. Benchmark eligibility requires at least one edge, reverse edges for every directed edge, no repeated edges, and no user-supplied loops. Isolates are allowed. Use SHA-256 of original bytes as the graph identity. `--fixture` reads the bundled `fixtures/four-node.json` under the same contract.
