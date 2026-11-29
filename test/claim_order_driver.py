"""Runs the worker's GPU benchmark through a fake gpu-axi and prints the order of
forward passes, lease claim, and lease release (test/bench-real.test.ts)."""
import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import mlx.core as mx  # noqa: E402
import coordination  # noqa: E402
import graph  # noqa: E402

events = []
forward = graph.forward_gcn


def recorded_forward(*args, **kwargs):
    events.append("forward")
    return forward(*args, **kwargs)


graph.forward_gcn = recorded_forward
for name in ("claim", "release"):
    original = getattr(coordination, name)

    def recorded(*args, _original=original, _name=name, **kwargs):
        events.append(_name)
        return _original(*args, **kwargs)

    setattr(coordination, name, recorded)

fixture = {
    "schema_version": 1, "num_nodes": 4,
    "edge_index": [[0, 1, 1, 2], [1, 0, 2, 1]], "node_features": [[1, 0], [0, 1], [1, 1], [2, 3]],
}
steps = int(sys.argv[3])
result = graph.benchmark(mx, fixture, "gpu", steps, graph.runtime_info(mx),
                         {"gpuAxi": sys.argv[2], "purpose": "claim order test", "wait": 0})
print(json.dumps({"events": events, "label": result["gpuLease"]["label"], "samples": result["samples"]}))
