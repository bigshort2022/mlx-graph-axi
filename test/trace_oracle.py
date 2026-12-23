"""Check native CLI dependencies and evaluate the same packaged forwards only after export."""

import hashlib
import io
import json
import math
import re
import runpy
import struct
import sys
from collections import defaultdict
from pathlib import Path

import mlx.core as mx


def check_dependencies(dot, workload, device):
    labels = dict(re.findall(r'(\d+)\s*\[label\s*=\s*"([^"]+)"', dot))
    incoming = defaultdict(list)
    for src, dst in re.findall(r'("\w+"|\d+)\s*->\s*("\w+"|\d+)', dot):
        incoming[dst.strip('"')].append(src.strip('"'))

    def producer(array, name):
        op, = incoming[array]
        assert labels[op] == name, (array, name, labels[op])
        return incoming[op]

    if workload == "attention-v1":
        q, k, v, mask = producer("attention", "ScaledDotProductAttention")
        assert (q, k, v) == ("query", "key", "value")
        assert producer(mask, "Broadcast") == ["causal_mask"]
        leaves = (q, k, v, "causal_mask")
    else:
        producer("output", "Scatter Sum" if device == "cpu" else "SpMMCOO")
        reachable = set()
        pending = ["output"]
        while pending:
            node = pending.pop()
            if node not in reachable:
                reachable.add(node)
                pending.extend(incoming[node])
        leaves = ("features", "edges", "weight")
        assert reachable.issuperset(leaves)
        matmul, = [node for node in reachable if labels.get(node) == "Matmul"]
        features, transposed = incoming[matmul]
        assert features == "features"
        assert producer(transposed, "Transpose") == ["weight"]
    assert all(not incoming[leaf] for leaf in leaves), "prepared inputs must be materialized"


def floats_sha256(rows):
    digest = hashlib.sha256()
    for row in rows:
        digest.update(struct.pack(f"<{len(row)}f", *row))
    return digest.hexdigest()


def check_rows(actual, expected, rel_tol):
    for i, (row, reference) in enumerate(zip(actual, expected, strict=True)):
        for d, (x, target) in enumerate(zip(row, reference, strict=True)):
            assert math.isclose(x, target, rel_tol=rel_tol, abs_tol=1e-6), (i, d)


def check_gcn(worker, report, stream):
    from gcn_oracle import dense_gcn

    raw = (Path(__file__).parent.parent / "fixtures" / "four-node.json").read_bytes()
    graph = json.loads(raw)
    arrays, aggregation = worker["export_gcn"](mx, graph, report["device"], stream)
    assert stream.tell() and aggregation == report["aggregation"]
    result = arrays["output"]
    assert result.shape == (4, 16) and result.dtype == mx.float32
    weights = arrays["weight"].tolist()
    check_rows(result.tolist(), dense_gcn(graph, weights), 1e-5)
    assert report["sha256"] == hashlib.sha256(raw).hexdigest()
    assert report["weightSha256"] == floats_sha256(weights)
    return {
        "graph_sha256": report["sha256"], "weight_sha256": report["weightSha256"],
        "seed": 7, "aggregation": aggregation, "graph_version": report["runtime"]["graphVersion"],
        "cluster_version": report["runtime"]["clusterVersion"],
    }


def check_attention(worker, stream):
    arrays = worker["export_attention"](mx, stream)
    assert stream.tell() and "mlx_graphs" not in sys.modules and "mlx_cluster" not in sys.modules
    result = arrays["attention"]
    assert result.shape == (1, 1, 32, 64) and result.dtype == mx.float32
    q = [[((3*i + 5*d) % 19 - 9) / 16 for d in range(64)] for i in range(32)]
    k = [[((2*i + 7*d) % 23 - 11) / 16 for d in range(64)] for i in range(32)]
    v = [[(((i+1)*(d+3)) % 37 - 18) / 16 for d in range(64)] for i in range(32)]
    expected = []
    for i, query in enumerate(q):
        scores = [math.sumprod(query, k[j]) / 8 for j in range(i + 1)]
        peak = max(scores)
        exps = [math.exp(score - peak) for score in scores]
        total = sum(exps)
        expected.append([sum(p * v[j][d] for j, p in enumerate(exps)) / total for d in range(64)])
    check_rows(result.tolist()[0][0], expected, 0)
    mask = bytes(j <= i for i in range(32) for j in range(32))
    return {
        "fixture": "causal-32x64-v1", "scale": 0.125,
        "query_sha256": floats_sha256(q), "key_sha256": floats_sha256(k),
        "value_sha256": floats_sha256(v), "mask_sha256": hashlib.sha256(mask).hexdigest(),
    }


def main():
    report = json.load(sys.stdin)
    dot = (Path(sys.argv[2]) / "graph.dot").read_text(encoding="utf-8")
    check_dependencies(dot, report["workload"], report["device"])
    sys.path.insert(0, sys.argv[1])
    worker = runpy.run_path(str(Path(sys.argv[1]) / "trace.py"))
    stream = io.StringIO()
    if report["workload"] == "gcn-v1":
        identity = check_gcn(worker, report, stream)
    else:
        identity = check_attention(worker, stream)
    encoded = json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()
    assert report["inputs_sha256"] == hashlib.sha256(encoded).hexdigest()


if __name__ == "__main__":
    main()
