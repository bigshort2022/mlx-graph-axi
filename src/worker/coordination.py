"""gpu-axi coordination for bench --coordinate (specs/commands.md).

The worker process calls these functions, so its own PID is the lease holder.
Standard library only: it must import without MLX.
"""
import json
import re
import subprocess
import time

LABELS = ("clean", "contended", "unknown")
LEASE_MAX_SECONDS = 30
# A lease window under ~100 ms is labelled contended by counter mismatch at its edges alone (specs/commands.md).
LEASE_MIN_SECONDS = 0.3
_CODE = re.compile(r"[A-Z][A-Z0-9_]*")


class CoordinationError(Exception):
    def __init__(self, code, message, suggestion):
        super().__init__(message)
        self.code = code
        self.suggestion = suggestion


def _top_other(reply):
    rows = reply.get("topOther")
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
        return ""
    top = rows[0]
    port = f" port {top['port']}" if top.get("port") is not None else ""
    return f"; top other GPU user: {top.get('process')} pid {top.get('pid')}{port}"


def call(gpu_axi, args):
    """Run gpu-axi as this process's direct child with --json and return its JSON object."""
    command = " ".join(args[:2])
    try:
        done = subprocess.run([gpu_axi, *args, "--json"], stdin=subprocess.DEVNULL, capture_output=True, check=False)
    except OSError as error:
        raise CoordinationError(
            "GPU_AXI_UNAVAILABLE", f"cannot run gpu-axi {command}: {error}",
            "Put gpu-axi on PATH or set MLX_GRAPH_AXI_GPU_AXI to its executable.") from error
    try:
        reply = json.loads(done.stdout.decode("utf-8"))
    except ValueError:
        reply = None
    if not isinstance(reply, dict):
        stderr = done.stderr.decode("utf-8", "replace").strip()[-400:]
        raise CoordinationError(
            "GPU_AXI_INVALID_RESPONSE",
            f"gpu-axi {command} exited {done.returncode} without one JSON object" + (f": {stderr}" if stderr else ""),
            f"{gpu_axi} {command} --help")
    if done.returncode != 0:
        code = reply.get("code")
        error = reply.get("error")
        suggestion = reply.get("suggestion")
        raise CoordinationError(
            code if isinstance(code, str) and _CODE.fullmatch(code) else "GPU_AXI_FAILED",
            f"gpu-axi {command}: {error if isinstance(error, str) else f'exited {done.returncode}'}{_top_other(reply)}",
            suggestion if isinstance(suggestion, str) and suggestion else "gpu-axi status")
    return reply


def _labelled(reply, command):
    if not isinstance(reply.get("lease"), str) or reply.get("label") not in LABELS:
        raise CoordinationError(
            "GPU_AXI_INVALID_RESPONSE", f"gpu-axi {command} returned no lease ID or label", "gpu-axi lease list")
    return reply


def claim(gpu_axi, pid, purpose, wait):
    return _labelled(call(gpu_axi, [
        "lease", "claim", "--pid", str(pid), "--purpose", purpose,
        "--max-seconds", str(LEASE_MAX_SECONDS), "--wait", str(wait),
    ]), "lease claim")


def release(gpu_axi, lease_id):
    return _labelled(call(gpu_axi, ["lease", "release", lease_id]), "lease release")


def lease_summary(granted, released):
    return {
        "id": granted["lease"],
        "label": released["label"],
        "reasons": released.get("reasons", []),
        "durationMs": released.get("durationMs"),
        "ownGpuMs": released.get("ownGpuMs"),
        "otherGpuMs": released.get("otherGpuMs"),
        "otherGpuPct": released.get("otherGpuPct"),
        "deviceActivePct": released.get("deviceActivePct"),
        "meanMHz": released.get("meanMHz"),
        "topOther": released.get("topOther", []),
        "exitedPids": released.get("exitedPids", []),
        "endReason": released.get("endReason"),
        "admission": {
            "label": granted["label"],
            "reasons": granted.get("reasons", []),
            "otherGpuPct": granted.get("otherGpuPct"),
        },
        "calibration": granted.get("calibration"),
    }


def leased(gpu_axi, pid, purpose, wait, run):
    """Claim for pid, call run() inside the lease, hold it LEASE_MIN_SECONDS, release, and return (result, summary)."""
    granted = claim(gpu_axi, pid, purpose, wait)
    granted_at = time.monotonic()
    try:
        result = run()
    except BaseException:
        try:
            release(gpu_axi, granted["lease"])
        except CoordinationError:
            pass  # Report the benchmark error; gpu-axi reaps the lease when this process exits.
        raise
    time.sleep(max(0.0, LEASE_MIN_SECONDS - (time.monotonic() - granted_at)))
    return result, lease_summary(granted, release(gpu_axi, granted["lease"]))


def admission(gpu_axi):
    reply = call(gpu_axi, ["admit"])
    if not isinstance(reply.get("admitted"), bool) or reply.get("label") not in LABELS:
        raise CoordinationError(
            "GPU_AXI_INVALID_RESPONSE", "gpu-axi admit returned no admitted flag or label", "gpu-axi admit --help")
    return {key: reply.get(key) for key in ("admitted", "label", "reasons", "otherGpuPct", "topOther", "ram", "attribution")}
