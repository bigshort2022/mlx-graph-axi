import ctypes
import json
import os
import platform
import statistics
import sys
import time
from contextlib import contextmanager, redirect_stdout
from importlib.metadata import version as package_version

import coordination
import activity


VERSION = 2
SEED = 7
WARMUPS = 5
MAX_REQUEST_BYTES = 64 * 1024 * 1024


class _RusageInfoV6(ctypes.Structure):
    # struct rusage_info_v6 (<sys/resource.h>): a 16-byte UUID, then uint64 counters. 72 slots cover it.
    _fields_ = [("uuid", ctypes.c_uint8 * 16), ("counters", ctypes.c_uint64 * 72)]


class _TimebaseInfo(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


RUSAGE_INFO_V6 = 6
USER_TIME, SYSTEM_TIME, INSTRUCTIONS, CYCLES = 0, 1, 29, 30
_host_counters = None


def cpu_counters():
    """(CPU ns, cycles, instructions) of this process from proc_pid_rusage, or None when unavailable."""
    global _host_counters
    try:
        if _host_counters is None:
            timebase = _TimebaseInfo()
            ctypes.CDLL("/usr/lib/libSystem.dylib").mach_timebase_info(ctypes.byref(timebase))
            _host_counters = (ctypes.CDLL("/usr/lib/libproc.dylib").proc_pid_rusage, timebase.numer / timebase.denom)
        proc_pid_rusage, ns_per_tick = _host_counters
        info = _RusageInfoV6()
        if proc_pid_rusage(os.getpid(), RUSAGE_INFO_V6, ctypes.byref(info)) != 0:
            return None
        c = info.counters
        return (c[USER_TIME] + c[SYSTEM_TIME]) * ns_per_tick, c[CYCLES], c[INSTRUCTIONS]
    except (OSError, AttributeError):
        return None


def host_cpu(before, after):
    """Effective clock (cycles per CPU-ns = GHz) and instructions per cycle between two cpu_counters() reads."""
    if before is None or after is None:
        return {"ghz": None, "ipc": None}
    cpu_ns, cycles, instructions = (b - a for a, b in zip(before, after))
    return {
        "ghz": round(cycles / cpu_ns, 2) if cpu_ns > 0 and cycles > 0 else None,
        "ipc": round(instructions / cycles, 2) if cycles > 0 and instructions > 0 else None,
    }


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


def measure(mx, graph, device, steps, timed_region=lambda run: (run(), {})):
    """Prepares and warms up, then runs the timed passes through timed_region (a gpu-axi lease when coordinated)."""
    capture = activity.requested_capture()
    activity_window = None
    with gcn_device(device) as aggregation:
        layer, edges, features = prepare_gcn(graph)
        for _ in range(WARMUPS):
            mx.eval(forward_gcn(layer, edges, features))

        def timed():
            nonlocal activity_window
            process_before = capture.snapshot() if capture else None
            elapsed_ns = []
            starts = []
            before = cpu_counters()
            timed_start = time.perf_counter_ns()
            for _ in range(steps):
                start_ns = time.perf_counter_ns()
                mx.eval(forward_gcn(layer, edges, features))
                elapsed_ns.append(time.perf_counter_ns() - start_ns)
                if capture:
                    starts.append(start_ns)
            timed_end = time.perf_counter_ns()
            host = host_cpu(before, cpu_counters())
            if capture:
                activity_window = (process_before, capture.snapshot(), timed_start, timed_end, starts, elapsed_ns)
            return elapsed_ns, host

        timing, extra = timed_region(timed)
    if capture:
        capture.finish(*activity_window)
    return aggregation, timing, extra


def benchmark(mx, graph, device, steps, runtime, coordinate):
    if not runtime[device]:
        raise RuntimeError(f"{'GPU (Metal)' if device == 'gpu' else 'CPU'} unavailable; no device fallback")
    if coordinate is None:
        aggregation, (elapsed_ns, host), extra = measure(mx, graph, device, steps)
    elif device == "gpu":
        # This process submits the GPU work, so it is the lease holder (gpu-axi design 8.3, 13.2). The claim
        # follows the warm-ups: their first kernel uses show as unattributed GPU time inside a lease.
        def leased(run):
            elapsed_ns, lease = coordination.leased(
                coordinate["gpuAxi"], os.getpid(), coordinate["purpose"], coordinate["wait"], run)
            return elapsed_ns, {"gpuLease": lease}

        aggregation, (elapsed_ns, host), extra = measure(mx, graph, device, steps, leased)
    else:
        admission = coordination.admission(coordinate["gpuAxi"])
        aggregation, (elapsed_ns, host), _ = measure(mx, graph, device, steps)
        extra = {"gpuAdmission": admission}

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
        "hostCpu": host,
        **extra,
    }


def coordination_request(value, device):
    if value is None:
        return None
    if (not isinstance(value, dict) or not isinstance(value.get("gpuAxi"), str) or not value["gpuAxi"]
            or not isinstance(value.get("purpose"), str) or not 1 <= len(value["purpose"]) <= 500
            or type(value.get("wait")) is not int or not 0 <= value["wait"] <= 600
            or (device == "cpu" and value["wait"] != 0)):
        raise ValueError("coordinate requires gpuAxi, purpose (1–500 characters), and wait (0–600; 0 for cpu)")
    return value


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
    return benchmark(mx, graph, device, steps, runtime, coordination_request(request.get("coordinate"), device))


def main():
    try:
        payload = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(payload) > MAX_REQUEST_BYTES:
            raise ValueError("worker request exceeds the input limit")
        with redirect_stdout(sys.stderr):
            result = execute(json.loads(payload.decode("utf-8")))
        response = {"version": VERSION, "ok": True, "result": result}
    except coordination.CoordinationError as error:
        response = {"version": VERSION, "ok": False, "error": str(error), "code": error.code, "suggestion": error.suggestion}
    except Exception as error:
        response = {"version": VERSION, "ok": False, "error": f"{type(error).__name__}: {error}"}
    print(json.dumps(response, allow_nan=False))
    return 0 if response["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
