import math
import sys

import mlx.core as mx

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from graph import forward_gcn, gcn_device, prepare_gcn


def dense_gcn(graph, weight):
    n = graph["num_nodes"]
    features = graph["node_features"]
    adjacency = [[float(dst == src) for src in range(n)] for dst in range(n)]
    for src, dst in zip(*graph["edge_index"]):
        adjacency[dst][src] = 1.0
    degree = [sum(row) for row in adjacency]
    normalized = [
        [adjacency[dst][src] / math.sqrt(degree[dst] * degree[src]) for src in range(n)]
        for dst in range(n)
    ]
    aggregated = [
        [sum(normalized[dst][src] * features[src][f] for src in range(n)) for f in range(len(features[0]))]
        for dst in range(n)
    ]
    return [[sum(x * w for x, w in zip(row, channel)) for channel in weight] for row in aggregated]


def main():
    graph = {
        "schema_version": 1,
        "num_nodes": 4,
        "edge_index": [[0, 1, 1, 2], [1, 0, 2, 1]],
        "node_features": [[1.0, 2.0], [3.0, -1.0], [0.5, 4.0], [-1.5, 0.25]],
    }
    with gcn_device(sys.argv[2]):
        layer, edge_index, features = prepare_gcn(graph)
        result = forward_gcn(layer, edge_index, features)
        for _ in range(8):
            mx.eval(result)
            result = forward_gcn(layer, edge_index, features)
        assert result.shape == (4, 16), result.shape
        assert result.dtype == mx.float32, result.dtype
        weights = layer.linear.weight.tolist()
        other_layer, _, _ = prepare_gcn(graph)
        assert other_layer.linear.weight.tolist() == weights, "GCN initialization must be repeatable"
        expected = dense_gcn(graph, weights)
        for node, (actual_row, expected_row) in enumerate(zip(result.tolist(), expected)):
            for channel, (actual, want) in enumerate(zip(actual_row, expected_row)):
                assert math.isclose(actual, want, rel_tol=1e-5, abs_tol=1e-6), (node, channel, actual, want)


if __name__ == "__main__":
    main()
