"""Drives src/worker/coordination.py for test/coordination.test.ts and prints one JSON object."""
import json
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "worker"))
import coordination  # noqa: E402


def main():
    gpu_axi, mode = sys.argv[1], sys.argv[2]
    ran = []
    stamps = {}
    claim, release = coordination.claim, coordination.release

    def timed_claim(*args):
        granted = claim(*args)
        stamps["granted"] = time.monotonic()
        return granted

    def timed_release(*args):
        stamps["release"] = time.monotonic()
        return release(*args)

    coordination.claim, coordination.release = timed_claim, timed_release

    def run():
        ran.append("run")
        if mode == "raise":
            raise RuntimeError("benchmark failed")
        return {"medianMs": 1.0}

    try:
        if mode == "admit":
            result = coordination.admission(gpu_axi)
        else:
            timing, lease = coordination.leased(
                gpu_axi, os.getpid(), "mlx-graph-axi bench gpu sha256:0123456789ab steps:3", 7, run)
            result = {"timing": timing, "gpuLease": lease}
        out = {"ok": True, "result": result}
    except coordination.CoordinationError as error:
        out = {"ok": False, "code": error.code, "error": str(error), "suggestion": error.suggestion}
    except RuntimeError as error:
        out = {"ok": False, "error": str(error)}
    hold = stamps["release"] - stamps["granted"] if len(stamps) == 2 else None
    print(json.dumps({"pid": os.getpid(), "ran": ran, "holdSeconds": hold, **out}))


if __name__ == "__main__":
    main()
