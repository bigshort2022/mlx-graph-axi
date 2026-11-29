"""Independent float64 GCN reference for the corpus correctness gate (specs/corpus.md).

usage: python reference.py <dist/worker dir> <cpu|gpu> <graph.json>...
Prints one JSON object per graph and exits 1 when any graph is outside tolerance.
"""
import json
import os
import sys

import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import mlx.core as mx  # noqa: E402
from graph import WARMUPS, forward_gcn, gcn_device, prepare_gcn  # noqa: E402

RTOL = 1e-4
ATOL_SCALE = 1e-5
# fused auto mode switches from COO to CSR after a few uses of the same edges;
# compare the first output and one after the timed region would have started.
FORWARDS = WARMUPS + 3


def reference(graph, weight):
    """Symmetric-normalized GCN with self-loops, from the edge list: out[d] += x[s] W / sqrt(deg s * deg d)."""
    n = graph["num_nodes"]
    x = np.asarray(graph["node_features"], dtype=np.float32).astype(np.float64)
    loops = np.arange(n)
    src = np.concatenate([np.asarray(graph["edge_index"][0], dtype=np.int64), loops])
    dst = np.concatenate([np.asarray(graph["edge_index"][1], dtype=np.int64), loops])
    degree = np.bincount(dst, minlength=n).astype(np.float64)
    norm = 1.0 / np.sqrt(degree[src] * degree[dst])
    xw = x @ weight.T
    out = np.zeros((n, weight.shape[0]))
    np.add.at(out, dst, norm[:, None] * xw[src])
    return out


def worst(actual, expected):
    """Largest |error| / allowed error over all entries; at most 1 passes."""
    atol = ATOL_SCALE * float(np.max(np.abs(expected)))
    allowed = atol + RTOL * np.abs(expected)
    return float(np.max(np.abs(actual - expected) / allowed))


def main():
    device = sys.argv[2]
    failed = False
    for path in sys.argv[3:]:
        with open(path) as file:
            graph = json.load(file)
        with gcn_device(device) as aggregation:
            layer, edges, features = prepare_gcn(graph)
            outputs = []
            for _ in range(FORWARDS):
                out = forward_gcn(layer, edges, features)
                mx.eval(out)
                outputs.append(out)
            weight = np.asarray(layer.linear.weight, dtype=np.float64)
        expected = reference(graph, weight)
        ratios = [worst(np.asarray(out, dtype=np.float64), expected) for out in (outputs[0], outputs[-1])]
        result = {
            "graph": os.path.basename(path).removesuffix(".json"), "device": device, "aggregation": aggregation,
            "worstFirst": ratios[0], "worstLast": ratios[1], "pass": max(ratios) <= 1.0,
        }
        failed |= not result["pass"]
        print(json.dumps(result), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
