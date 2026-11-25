import json
import platform
import statistics
import sys
import time
from contextlib import contextmanager, redirect_stdout
from importlib.metadata import version as package_version


VERSION = 1
SEED = 7
WARMUPS = 5
MAX_REQUEST_BYTES = 64 * 1024 * 1024


def available(mx, device):
    try:
        if not mx.is_available(device):
            return False
        with mx.stream(device):
            out = mx.ones((2,), dtype=mx.float32) + 1.0
            mx.eval(out)
        return True
    except RuntimeError as error:
        print(f"{device} probe failed: {error}", file=sys.stderr)
        return False


def hardware_name(mx, device):
    try:
        info = mx.device_info(device)
        return info.get("device_name") or info.get("architecture") or platform.machine()
    except RuntimeError:
        return platform.machine()


def runtime_info(mx):
    cpu = available(mx, mx.cpu)
    gpu = available(mx, mx.gpu)
    return {
        "pythonPath": sys.executable,
        "pythonVersion": platform.python_version(),
        "mlxVersion": package_version("mlx"),
        "graphVersion": package_version("mlx-graphs"),
        "clusterVersion": package_version("mlx-cluster"),
        "cpu": cpu,
        "gpu": gpu,
        "hardware": hardware_name(mx, mx.gpu if gpu else mx.cpu),
        "os": f"macOS {platform.mac_ver()[0]}".strip(),
    }


def prepare_gcn(graph):
    import mlx.core as mx
    from mlx_graphs.nn import GCNConv

    edges = mx.array(graph["edge_index"], dtype=mx.int32)
    features = mx.array(graph["node_features"], dtype=mx.float32)
    mx.random.seed(SEED)
    layer = GCNConv(features.shape[1], 16, bias=False, add_self_loops=True)
    mx.eval(edges, features, layer.linear.weight)
    return layer, edges, features


def forward_gcn(layer, edges, features):
    return layer(edges, features, normalize=True)


@contextmanager
def gcn_device(device):
    import mlx.core as mx
    from mlx_graphs.nn.message_passing import (
        fused_message_passing_mode,
        is_fused_message_passing_enabled,
    )

    # Repeated CPU fused SpMM fails with mlx 0.32.5 / mlx-cluster 0.1.4.
    # Select the algorithm up front; never time a retry or device fallback.
    gpu = device == "gpu"
    with mx.stream(mx.gpu if gpu else mx.cpu), fused_message_passing_mode(gpu, "auto" if gpu else None):
        if gpu and not is_fused_message_passing_enabled():
            raise RuntimeError("fused GPU message passing is unavailable")
        yield "fused-auto" if gpu else "gather-scatter"


def benchmark(mx, graph, device, steps, runtime):
    if not runtime[device]:
        raise RuntimeError(f"{'GPU (Metal)' if device == 'gpu' else 'CPU'} unavailable; no device fallback")
    with gcn_device(device) as aggregation:
        layer, edges, features = prepare_gcn(graph)
        for _ in range(WARMUPS):
            mx.eval(forward_gcn(layer, edges, features))

        elapsed_ns = []
        for _ in range(steps):
            start_ns = time.perf_counter_ns()
            mx.eval(forward_gcn(layer, edges, features))
            elapsed_ns.append(time.perf_counter_ns() - start_ns)

    elapsed_ns.sort()
    p95_index = (95 * steps + 99) // 100 - 1
    return {
        "runtime": runtime,
        "usedDevice": device,
        "aggregation": aggregation,
        "medianMs": statistics.median(elapsed_ns) / 1_000_000,
        "p95Ms": elapsed_ns[p95_index] / 1_000_000,
        "samples": steps,
        "seed": SEED,
    }


def execute(request):
    if not isinstance(request, dict) or type(request.get("version")) is not int or request["version"] != VERSION:
        raise ValueError("unsupported worker request version")
    action = request.get("action")
    if action not in ("probe", "bench"):
        raise ValueError("unknown worker action")
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise RuntimeError("the selected interpreter must run natively on macOS arm64")
    if sys.version_info[:2] != (3, 12):
        raise RuntimeError("the selected interpreter must be Python 3.12")

    import mlx.core as mx
    import mlx_cluster  # noqa: F401 — verify required dependencies can load
    from mlx_graphs.nn import GCNConv  # noqa: F401 — verify graph runtime can load

    runtime = runtime_info(mx)
    if action == "probe":
        return runtime

    device, steps, graph = request.get("device"), request.get("steps"), request.get("graph")
    if device not in ("cpu", "gpu") or type(steps) is not int or not 1 <= steps <= 100:
        raise ValueError("benchmark requires device cpu or gpu and 1–100 steps")
    if not isinstance(graph, dict) or type(graph.get("schema_version")) is not int or graph["schema_version"] != 1:
        raise ValueError("benchmark requires a graph with schema_version 1")
    return benchmark(mx, graph, device, steps, runtime)


def main():
    try:
        payload = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(payload) > MAX_REQUEST_BYTES:
            raise ValueError("worker request exceeds the input limit")
        with redirect_stdout(sys.stderr):
            result = execute(json.loads(payload.decode("utf-8")))
        response = {"version": VERSION, "ok": True, "result": result}
    except Exception as error:
        response = {"version": VERSION, "ok": False, "error": f"{type(error).__name__}: {error}"}
    print(json.dumps(response, allow_nan=False))
    return 0 if response["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
