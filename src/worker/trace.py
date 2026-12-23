"""Capture one prepared, still-lazy forward. The caller publishes the sidecar last."""

import hashlib
import io
import json
import os
import platform
import re
import sys
from contextlib import redirect_stderr, redirect_stdout
from importlib.metadata import PackageNotFoundError, version as package_version
from pathlib import Path


VERSION = 2
MAX_REQUEST_BYTES = 64 * 1024 * 1024
SCALE = 0.125


class TraceError(Exception):
    """A diagnostic safe to return over the worker protocol."""


def identity(fields):
    encoded = json.dumps(fields, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def source_revision(sources):
    return identity({s: hashlib.sha256(Path(__file__).with_name(s).read_bytes()).hexdigest() for s in sources})


def array_digest(array):
    # Native arm64 float32 is little-endian; MLX booleans occupy one byte.
    view = memoryview(array)
    return hashlib.sha256(view if view.c_contiguous else view.tobytes()).hexdigest()


def export_gcn(mx, graph, device, stream):
    from graph import forward_gcn, gcn_device, prepare_gcn

    with gcn_device(device) as aggregation:
        layer, edges, features = prepare_gcn(graph)
        arrays = {"features": features, "edges": edges, "weight": layer.linear.weight}
        arrays["output"] = forward_gcn(layer, edges, features)
        mx.export_to_dot(stream, **arrays)
    return arrays, aggregation


def prepare_attention(mx):
    i, d = mx.arange(32)[:, None], mx.arange(64)[None, :]
    shape = (1, 1, 32, 64)
    query = (((3 * i + 5 * d) % 19 - 9) / 16.0).reshape(shape)
    key = (((2 * i + 7 * d) % 23 - 11) / 16.0).reshape(shape)
    value = ((((i + 1) * (d + 3)) % 37 - 18) / 16.0).reshape(shape)
    mask = i >= i.T
    mx.eval(query, key, value, mask)
    return {"query": query, "key": key, "value": value, "causal_mask": mask}


def forward_attention(mx, arrays):
    return mx.fast.scaled_dot_product_attention(
        arrays["query"], arrays["key"], arrays["value"], scale=SCALE, mask=arrays["causal_mask"]
    )


def export_attention(mx, stream):
    with mx.stream(mx.gpu):
        arrays = prepare_attention(mx)
        arrays["attention"] = forward_attention(mx, arrays)
        mx.export_to_dot(stream, **arrays)
    return arrays


def check_request(request):
    if (not isinstance(request, dict) or type(request.get("version")) is not int
            or request["version"] != VERSION or request.get("action") != "trace"):
        raise TraceError("invalid trace worker request")
    out = request.get("out")
    if not isinstance(out, str) or not os.path.isabs(out):
        raise TraceError("trace requires an absolute destination")
    device = request.get("device")
    if request.get("workload") == "gcn":
        graph = request.get("graph")
        digest = request.get("sha256")
        if (device not in ("cpu", "gpu") or not isinstance(graph, dict)
                or type(graph.get("schema_version")) is not int or graph["schema_version"] != 1
                or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest)):
            raise TraceError("GCN trace requires a v1 graph, its digest and device cpu or gpu")
    elif request.get("workload") == "attention":
        if device != "gpu" or "graph" in request or "sha256" in request:
            raise TraceError("attention trace requires the built-in GPU fixture")
    else:
        raise TraceError("unsupported trace workload")


def capture(request):
    from graph_diff import validate_capture

    if sys.platform != "darwin" or platform.machine() != "arm64" or sys.version_info[:2] != (3, 12):
        raise TraceError("trace requires native Python 3.12 on macOS arm64")
    runtime = {"pythonVersion": platform.python_version(), "mlxVersion": package_version("mlx")}
    if runtime["mlxVersion"] != "0.32.5":
        raise TraceError("trace requires MLX 0.32.5")

    import mlx.core as mx

    device = request["device"]
    if device == "gpu" and not (mx.is_available(mx.gpu) and mx.metal.is_available()):
        raise TraceError("GPU (Metal) unavailable; no device fallback")
    if device == "cpu" and not mx.is_available(mx.cpu):
        raise TraceError("CPU unavailable; no device fallback")

    stream = io.StringIO()
    result = {"runtime": runtime}
    workload = request["workload"]
    if workload == "gcn":
        from graph import SEED

        runtime.update(graphVersion=package_version("mlx-graphs"), clusterVersion=package_version("mlx-cluster"))
        arrays, aggregation = export_gcn(mx, request["graph"], device, stream)
        weight_digest = array_digest(arrays["weight"])
        result.update(sha256=request["sha256"], weightSha256=weight_digest, aggregation=aggregation, seed=SEED)
        inputs = {
            "graph_sha256": request["sha256"], "weight_sha256": weight_digest,
            "seed": SEED, "aggregation": aggregation, "graph_version": runtime["graphVersion"],
            "cluster_version": runtime["clusterVersion"],
        }
        sources = ("graph.py", "trace.py")
        name = "output"
    else:
        arrays = export_attention(mx, stream)
        inputs = {
            "fixture": "causal-32x64-v1", "scale": SCALE,
            "query_sha256": array_digest(arrays["query"]), "key_sha256": array_digest(arrays["key"]),
            "value_sha256": array_digest(arrays["value"]), "mask_sha256": array_digest(arrays["causal_mask"]),
        }
        sources = ("trace.py",)
        name = "attention"

    output = arrays[name]
    dot = stream.getvalue().encode("utf-8")
    meta = {
        "schema_version": 1, "workload": f"{workload}-v1",
        "revision": source_revision(sources),
        "mlx_version": runtime["mlxVersion"], "device": device, "capture_point": "post-forward-pre-eval",
        "inputs_sha256": identity(inputs), "dot_sha256": hashlib.sha256(dot).hexdigest(),
        "anchors": list(arrays),
        "selected_outputs": {name: {"shape": list(output.shape), "dtype": str(output.dtype).rsplit(".", 1)[-1]}},
    }
    validate_capture(meta, dot)
    result["capture"] = meta
    return result, dot


def write_dot(out, dot):
    directory = os.open(out, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open("graph.dot", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        with os.fdopen(fd, "wb") as file:
            file.write(dot)
    finally:
        os.close(directory)


def main():
    try:
        payload = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(payload) > MAX_REQUEST_BYTES:
            raise TraceError("trace worker request exceeds the input limit")
        request = json.loads(payload.decode("utf-8"))
        check_request(request)
        with open(os.devnull, "w") as sink, redirect_stdout(sink), redirect_stderr(sink):
            result, dot = capture(request)
        write_dot(request["out"], dot)
    except TraceError as error:
        message = str(error)
    except (ImportError, PackageNotFoundError):
        message = "required native trace dependencies are missing or could not load"
    except OSError:
        message = "could not access packaged sources or write graph.dot exclusively"
    except Exception as error:
        # Native exceptions and parser diagnostics can contain raw arrays or DOT.
        message = f"trace capture failed ({type(error).__name__})"
    else:
        print(json.dumps({"version": VERSION, "ok": True, "result": result}, allow_nan=False))
        return 0
    print(json.dumps({"version": VERSION, "ok": False, "error": message}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
