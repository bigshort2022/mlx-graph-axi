"""Profile one warmed forward at a time, then measure allocator usage separately."""

import json
import os
import platform
import re
import runpy
import sys
import time
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
from functools import partial
from importlib.metadata import PackageNotFoundError, version as package_version
from pathlib import Path


VERSION = 2
MAX_REQUEST_BYTES = 64 * 1024 * 1024


class ProfileError(ValueError):
    """A fixed diagnostic safe to expose over the worker protocol."""


def measure(mx, forward, sync, clock=time.perf_counter_ns):
    for _ in range(5):
        mx.eval(forward())
    sync()

    samples = []
    for _ in range(5):
        start = clock()
        output = forward()
        built = clock()
        mx.eval(output)
        sync()
        end = clock()
        del output
        samples.append({"buildNs": built - start, "evalWaitNs": end - built})
    return samples, allocator_pass(mx, forward, sync)


def allocator_pass(mx, forward, sync):
    # Only unavailable allocator counters degrade to null. Execution failures are fatal.
    sync()
    try:
        baseline = mx.get_active_memory()
        mx.reset_peak_memory()
    except (AttributeError, RuntimeError):
        return None

    output = forward()
    mx.eval(output)
    sync()
    try:
        peak = mx.get_peak_memory()
        held = mx.get_active_memory()
    except (AttributeError, RuntimeError):
        return None
    finally:
        del output
        sync()

    try:
        active = mx.get_active_memory()
        cache = mx.get_cache_memory()
    except (AttributeError, RuntimeError):
        return None
    if not all(type(n) is int and 0 <= n < 2**53 for n in (baseline, peak, held, active, cache)):
        return None
    if peak < max(baseline, held):
        return None
    return {"baselineBytes": baseline, "peakBytes": peak, "aboveBaselineBytes": peak - baseline,
            "heldBytes": held, "releasedActiveBytes": active, "releasedCacheBytes": cache}


def check_graph(graph):
    if (type(graph) is not dict or graph.keys() != {"schema_version", "num_nodes", "edge_index", "node_features"}
            or type(graph["schema_version"]) is not int or graph["schema_version"] != 1):
        raise ProfileError("GCN profiling requires a v1 graph")
    nodes, edges, rows = graph["num_nodes"], graph["edge_index"], graph["node_features"]
    if (type(nodes) is not int or not 1 <= nodes <= 10_000 or type(rows) is not list or len(rows) != nodes
            or type(rows[0]) is not list or not 1 <= len(rows[0]) <= 1024):
        raise ProfileError("invalid GCN profile dimensions")
    # Half an ulp above the largest finite float32 rounds to infinity.
    overflow = 2**128 - 2**103
    for row in rows:
        if (type(row) is not list or len(row) != len(rows[0])
                or not all(type(x) in (int, float) and abs(x) < overflow for x in row)):
            raise ProfileError("invalid GCN profile features")
    if (type(edges) is not list or len(edges) != 2 or not all(type(row) is list for row in edges)
            or not 1 <= len(edges[0]) == len(edges[1]) <= 100_000):
        raise ProfileError("invalid GCN profile edges")
    seen = set()
    for src, dst in zip(*edges):
        if (type(src) is not int or type(dst) is not int or not 0 <= src < nodes or not 0 <= dst < nodes
                or src == dst or (src, dst) in seen):
            raise ProfileError("invalid GCN profile edge")
        seen.add((src, dst))
    if any((dst, src) not in seen for src, dst in seen):
        raise ProfileError("GCN profiling requires reverse edges")


def check_request(request):
    if (type(request) is not dict or type(request.get("version")) is not int or request["version"] != VERSION
            or request.get("action") != "profile" or request.get("workload") not in ("gcn", "attention")
            or request.get("device") not in ("cpu", "gpu")):
        raise ProfileError("invalid profile worker request")
    fields = {"version", "action", "workload", "device"}
    if request["workload"] == "attention":
        if request.keys() != fields or request["device"] != "gpu":
            raise ProfileError("attention profiling requires the built-in GPU fixture")
    else:
        if (request.keys() != fields | {"graph", "sha256"} or type(request["sha256"]) is not str
                or not re.fullmatch(r"[0-9a-f]{64}", request["sha256"])):
            raise ProfileError("GCN profiling requires a graph and its digest")
        check_graph(request["graph"])


def profile(request):
    check_request(request)
    if sys.platform != "darwin" or platform.machine() != "arm64" or sys.version_info[:2] != (3, 12):
        raise ProfileError("profiling requires native Python 3.12 on macOS arm64")
    mlx_version = package_version("mlx")
    if mlx_version != "0.32.5":
        raise ProfileError("profiling requires MLX 0.32.5")

    # Resolve our packaged script even if Python's stdlib trace is already loaded.
    trace = runpy.run_path(str(Path(__file__).with_name("trace.py")))
    sources = ["profiling.py", "trace.py"]
    if request["workload"] == "gcn":
        sources.append("graph.py")
    revision = trace["source_revision"](sources)

    import mlx.core as mx

    gpu = request["device"] == "gpu"
    device = mx.gpu if gpu else mx.cpu
    if not mx.is_available(device) or (gpu and not mx.metal.is_available()):
        raise ProfileError("requested device unavailable; no device fallback")

    if request["workload"] == "gcn":
        from graph import forward_gcn, gcn_device, prepare_gcn

        with gcn_device(request["device"]):
            stream = mx.default_stream(device)
            forward = partial(forward_gcn, *prepare_gcn(request["graph"]))
            samples, memory = measure(mx, forward, partial(mx.synchronize, stream))
        source = request["sha256"]
    else:
        stream = mx.default_stream(device)
        with mx.stream(stream):
            forward = partial(trace["forward_attention"], mx, trace["prepare_attention"](mx))
            samples, memory = measure(mx, forward, partial(mx.synchronize, stream))
        source = trace["identity"]({"fixture": "causal-32x64-v1"})
    if revision != trace["source_revision"](sources):
        raise ProfileError("worker sources changed during profiling")
    return {
        "version": 1, "workload": request["workload"], "device": request["device"], "mlx": mlx_version,
        "revision": revision, "input": source,
        "recordedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "samples": samples, "memory": memory,
    }


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ProfileError("duplicate profile request field")
    return fields


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw) > MAX_REQUEST_BYTES:
            raise ProfileError("profile worker request exceeds the input limit")
        request = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
        del raw
        with open(os.devnull, "w") as sink, redirect_stdout(sink), redirect_stderr(sink):
            result = profile(request)
        response = json.dumps({"version": VERSION, "ok": True, "result": result}, allow_nan=False)
    except ProfileError as error:
        message = str(error)
    except (ImportError, PackageNotFoundError):
        message = "required native profiling dependencies are missing or could not load"
    except Exception:
        # Parser and native exceptions can include paths, input values or tensor contents.
        message = "profile unavailable; no device fallback"
    else:
        print(response)
        return 0
    print(json.dumps({"version": VERSION, "ok": False, "error": message}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
