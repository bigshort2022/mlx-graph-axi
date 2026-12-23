"""Opt-in diagnostic snapshots. No subprocesses or polling inside pass timers."""
import json
import os
import time
from pathlib import Path
from contextlib import contextmanager

from process_commands import CommandReader
from process_sampler import ProcessSampler, RusageInfo
from vm_activity import VmCapture




def process_deltas(before, after, worker_pid, timed_start, timed_end):
    """Counter differences over per-process read intervals, not scan-wide averages."""
    old, new = before["processes"], after["processes"]
    rows, reused, invalid, idle = [], [], [], 0
    for pid in sorted(old.keys() & new.keys()):
        if pid == worker_pid:
            continue
        a, b = old[pid], new[pid]
        if a["startId"] != b["startId"]:
            reused.append(pid)
            continue
        interval = b["atNs"] - a["atNs"]
        delta = {key: b[key] - a[key] for key in ("cpuNs", "readBytes", "writeBytes", "pageins")}
        if interval <= 0 or any(value < 0 for value in delta.values()):
            invalid.append(pid)
            continue
        if not any(delta.values()):
            idle += 1
            continue
        rows.append({
            "pid": pid, "startId": a["startId"], "cpuMs": delta.pop("cpuNs") / 1e6,
            "cpuPct": (b["cpuNs"] - a["cpuNs"]) / interval * 100,
            "intervalMs": interval / 1e6, "beforeOffsetMs": (a["atNs"] - timed_start) / 1e6,
            "afterOffsetMs": (b["atNs"] - timed_end) / 1e6, **delta,
        })
    rows.sort(key=lambda row: row["cpuPct"], reverse=True)
    return {
        "processes": rows, "idleProcesses": idle, "reusedPids": reused, "invalidPids": invalid,
        "appearedPids": sorted(new.keys() - old.keys()),
        "disappearedOrUnreadablePids": sorted(old.keys() - new.keys()),
        "unreadableBeforePids": before["unreadablePids"], "unreadableAfterPids": after["unreadablePids"],
    }


class Capture:
    def __init__(self, path):
        self.path = Path(path)
        self.pid = os.getpid()
        self.sampler = ProcessSampler()
        self.anchor_ns = time.perf_counter_ns()
        self.wall_ns = time.time_ns()
        self.vm = VmCapture() if os.environ.get("MLX_GRAPH_AXI_VM_COLIMA") == "1" else None
        try:
            self.initial = self.snapshot()
            # Keep metadata initialization after the initial counter snapshot.
            self.sampler.command_reader = CommandReader(self.sampler.lib, RusageInfo)
            self.command_metadata = {}
            self.initial_metadata_ms = self.collect_metadata(self.initial)
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.vm:
            self.vm.close()

    def collect_metadata(self, *snapshots):
        start = time.perf_counter_ns()
        for snapshot in snapshots:
            for pid, row in snapshot["processes"].items():
                key = (pid, row["startId"])
                if key not in self.command_metadata:
                    self.command_metadata[key] = self.sampler.metadata(pid, row["startId"])
        return (time.perf_counter_ns() - start) / 1e6

    def snapshot(self):
        result = self.sampler.snapshot()
        if self.vm:
            result["vm"] = self.vm.snapshot()
        return result

    def finish(self, before, after, timed_start, timed_end, starts, elapsed):
        pre = process_deltas(self.initial, before, self.pid, timed_start, timed_start)
        during = process_deltas(before, after, self.pid, timed_start, timed_end)
        final_metadata_ms = self.collect_metadata(before, after)
        inventory = []
        for metadata in self.command_metadata.values():
            row = dict(metadata)
            row["commandObservedOffsetMs"] = (row.pop("observedNs") - timed_start) / 1e6
            inventory.append(row)
        known_pids = {row["pid"] for row in inventory}
        unreadable = set().union(*(set(s["unreadablePids"]) for s in (self.initial, before, after)))
        inventory.extend({"pid": pid, "startId": None, "process": None, "commandLine": None,
                          "commandStatus": "unavailable", "commandObservedOffsetMs": None}
                         for pid in sorted(unreadable - known_pids))
        metadata_by_identity = {(row["pid"], row["startId"]): row for row in inventory}
        for row in pre["processes"] + during["processes"]:
            metadata = metadata_by_identity[(row["pid"], row["startId"])]
            row.update({key: metadata[key] for key in
                        ("process", "commandLine", "commandStatus", "commandObservedOffsetMs")})
        def scan_summary(scan):
            return {"startOffsetMs": (scan["startNs"] - timed_start) / 1e6,
                    "endOffsetMs": (scan["endNs"] - timed_start) / 1e6,
                    "durationMs": (scan["endNs"] - scan["startNs"]) / 1e6,
                    "listed": scan["listed"], "readable": len(scan["processes"]), "truncated": scan["truncated"]}
        report = {
            "version": 1, "instrumented": True, "workerPid": self.pid,
            "timedStartUnixNs": str(self.wall_ns + timed_start - self.anchor_ns),
            "timedDurationMs": (timed_end - timed_start) / 1e6,
            "scans": {"initial": scan_summary(self.initial), "before": scan_summary(before), "after": scan_summary(after)},
            "passes": [{"offsetMs": (start - timed_start) / 1e6, "elapsedMs": ns / 1e6}
                       for start, ns in zip(starts, elapsed)],
            "before": pre, "during": during,
            "processes": inventory,
            "commandCaptureMs": {"initial": self.initial_metadata_ms, "final": final_metadata_ms},
        }
        if self.vm:
            report["vm"] = self.vm.report(self.initial["vm"], before["vm"], after["vm"], timed_start, timed_end)
        self.path.write_text(json.dumps(report, allow_nan=False) + "\n", encoding="utf-8")


def requested_capture():
    path = os.environ.get("MLX_GRAPH_AXI_ACTIVITY_PATH")
    if os.environ.get("MLX_GRAPH_AXI_VM_COLIMA") == "1" and not path:
        raise ValueError("VM activity requires MLX_GRAPH_AXI_ACTIVITY_PATH")
    return Capture(path) if path else None


@contextmanager
def capturing():
    capture = requested_capture()
    try:
        yield capture
    finally:
        if capture:
            capture.close()
