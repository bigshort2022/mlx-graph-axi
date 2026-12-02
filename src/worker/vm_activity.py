"""Bounded Colima observer transport and clock-domain-safe activity attribution."""
import json
import os
import select
import signal
import subprocess
import time
from pathlib import Path


RPC_TIMEOUT_SECONDS = 8.0
MAX_REPLY_BYTES = 8 * 1024 * 1024
_CLOSE_TIMEOUT_SECONDS = 0.5
_CPU_FIELDS = ("user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal")
_PROCESS_COUNTERS = ("ticks", "minorFaults", "majorFaults", "readBytes", "writeBytes")
_CGROUP_COUNTERS = ("cpuUsageUs", "cpuUserUs", "cpuSystemUs", "throttledUs", "readBytes", "writeBytes")


def _integer(value, minimum=0):
    return type(value) is int and value >= minimum


def _text(value, nullable=False, limit=4096):
    return (nullable and value is None) or (isinstance(value, str) and len(value) <= limit
                                           and all(ord(char) >= 32 and ord(char) != 127 for char in value))


def _require(condition):
    if not condition:
        raise ValueError("invalid observer protocol")


def _validate_hello(value):
    _require(isinstance(value, dict) and value.get("version") == 1 and value.get("ready") is True)
    _require(_integer(value.get("observerPid"), 1) and _text(value.get("bootId")))
    _require(_integer(value.get("clockTicks"), 1) and _integer(value.get("cpuCount"), 1))
    _require(value.get("containerStatus") in ("measured", "unavailable"))
    _require(isinstance(value.get("containers"), dict))
    for identity, name in value["containers"].items():
        _require(len(identity) == 64 and all(char in "0123456789abcdef" for char in identity))
        _require(_text(name, limit=256))


def _validate_snapshot(value):
    _require(isinstance(value, dict))
    for key in ("startNs", "endNs"):
        _require(_integer(value.get(key)))
    _require(value["endNs"] >= value["startNs"])
    _require(_text(value.get("bootId")))
    for key in ("clockTicks", "cpuCount", "observerPid"):
        _require(_integer(value.get(key), 1))
    cpu = value.get("cpu")
    _require("cpu" in value and (cpu is None or isinstance(cpu, dict)))
    if cpu is not None:
        _require(all(_integer(cpu.get(key)) for key in _CPU_FIELDS))
    _require(isinstance(value.get("processes"), dict))
    for pid, row in value["processes"].items():
        _require(isinstance(pid, str) and pid.isascii() and pid.isdigit() and int(pid) > 0)
        _require(isinstance(row, dict) and _text(row.get("startId")) and row["startId"])
        _require(_integer(row.get("atNs")) and value["startNs"] <= row["atNs"] <= value["endNs"])
        for key in ("ticks", "minorFaults", "majorFaults"):
            _require(_integer(row.get(key)))
        for key in ("readBytes", "writeBytes"):
            _require(key in row and (row[key] is None or _integer(row[key])))
        for key in ("process", "commandLine", "cgroup", "containerId"):
            _require(key in row and _text(row[key], nullable=True))
        _require(row.get("commandStatus") in ("captured", "unavailable"))
        _require(type(row.get("observer")) is bool)
    _require(isinstance(value.get("unreadablePids"), list)
             and all(_integer(pid, 1) for pid in value["unreadablePids"]))
    _require(isinstance(value.get("cgroups"), dict))
    for path, row in value["cgroups"].items():
        _require(_text(path) and isinstance(row, dict) and _text(row.get("containerId")))
        for key in (*_CGROUP_COUNTERS, "memoryBytes"):
            _require(key in row and (row[key] is None or _integer(row[key])))
    _require(isinstance(value.get("errors"), list) and all(_text(error) for error in value["errors"]))
    _require(cpu is not None or value["processes"] or value["cgroups"])


def _delta(old, new, key):
    left, right = old.get(key), new.get(key)
    if left is None or right is None or right < left:
        return None
    return right - left


def _metadata(pid, row, containers):
    return {"pid": int(pid), "startId": row["startId"], "process": row.get("process"),
            "commandLine": row.get("commandLine"), "commandStatus": row["commandStatus"],
            "cgroup": row.get("cgroup"), "containerId": row.get("containerId"),
            "containerName": containers.get(row.get("containerId")), "observer": row["observer"]}


def _frame_summary(frame, timed_start, timed_end):
    guest = frame["guest"]
    return {"hostSendOffsetMs": (frame["hostSendNs"] - timed_start) / 1e6,
            "hostReceiveOffsetMs": (frame["hostReceiveNs"] - timed_start) / 1e6,
            "hostSendFromEndMs": (frame["hostSendNs"] - timed_end) / 1e6,
            "hostReceiveFromEndMs": (frame["hostReceiveNs"] - timed_end) / 1e6,
            "roundTripMs": (frame["hostReceiveNs"] - frame["hostSendNs"]) / 1e6,
            "guestScanMs": (guest["endNs"] - guest["startNs"]) / 1e6,
            "bootId": guest["bootId"], "processesRead": len(guest["processes"]),
            "unreadablePids": guest["unreadablePids"], "errors": guest["errors"]}


def _interval(before, after, timed_start, timed_end, containers):
    left, right = before["guest"], after["guest"]
    old, new = left["processes"], right["processes"]
    coverage = {"newPids": sorted(map(int, new.keys() - old.keys())),
                "disappearedPids": sorted(map(int, old.keys() - new.keys())),
                "reusedPids": [], "counterResetPids": [], "invalidIntervalPids": [],
                "unreadableBeforePids": left["unreadablePids"],
                "unreadableAfterPids": right["unreadablePids"],
                "missingProcessMetrics": [], "gaps": [],
                "newCgroups": sorted(right["cgroups"].keys() - left["cgroups"].keys()),
                "disappearedCgroups": sorted(left["cgroups"].keys() - right["cgroups"].keys())}
    result = {"status": "measured", "processes": [], "observer": [], "system": None,
              "cgroups": [], "coverage": coverage}
    if not left["bootId"] or not right["bootId"]:
        coverage["gaps"].append("guest-boot-unavailable")
    for key, reason in (("bootId", "guest-boot-changed"), ("clockTicks", "guest-tick-rate-changed"),
                        ("cpuCount", "guest-cpu-count-changed")):
        if left[key] != right[key]:
            coverage["gaps"].append(reason)
    if coverage["gaps"]:
        result["status"] = "unavailable"
        return result
    hz = right["clockTicks"]
    before_bounds = [(before[key] - timed_start) / 1e6 for key in ("hostSendNs", "hostReceiveNs")]
    after_bounds = [(after[key] - timed_end) / 1e6 for key in ("hostSendNs", "hostReceiveNs")]
    for pid in sorted(old.keys() & new.keys(), key=int):
        a, b = old[pid], new[pid]
        if a["startId"] != b["startId"]:
            coverage["reusedPids"].append(int(pid))
            continue
        elapsed = b["atNs"] - a["atNs"]
        if elapsed <= 0:
            coverage["invalidIntervalPids"].append(int(pid))
            continue
        if any(a.get(key) is not None and b.get(key) is not None and b[key] < a[key]
               for key in _PROCESS_COUNTERS):
            coverage["counterResetPids"].append(int(pid))
            continue
        differences = {key: _delta(a, b, key) for key in _PROCESS_COUNTERS}
        missing = [key for key, value in differences.items() if value is None]
        if missing:
            coverage["missingProcessMetrics"].append({"pid": int(pid), "metrics": missing})
        row = _metadata(pid, b, containers)
        observer = a["observer"] or b["observer"] or int(pid) in (left["observerPid"], right["observerPid"])
        row.update({"observer": observer, "sampleIntervalMs": elapsed / 1e6,
                    "cpuTicks": differences.pop("ticks"), "hostBeforeOffsetMsBounds": before_bounds,
                    "hostAfterOffsetMsBounds": after_bounds})
        row.update(differences)
        row["cpuMs"] = row["cpuTicks"] * 1000 / hz
        row["cpuCoreEquivalents"] = row["cpuTicks"] * 1e9 / hz / elapsed
        row["cpuPct"] = row["cpuCoreEquivalents"] * 100
        result["observer" if observer else "processes"].append(row)
    result["processes"].sort(key=lambda row: (-row["cpuPct"], row["pid"]))
    if left["observerPid"] != right["observerPid"]:
        coverage["gaps"].append("guest-observer-changed")

    # No host clock participates in guest rates. Snapshot-end timing is an
    # approximation for counters read somewhere within each guest scan.
    elapsed = right["endNs"] - left["endNs"]
    result["sampleIntervalMs"] = elapsed / 1e6
    result["sampleIntervalBasis"] = "guest-snapshot-end"
    result["sampleIntervalMsBounds"] = [max(0, right["startNs"] - left["endNs"]) / 1e6,
                                         max(0, right["endNs"] - left["startNs"]) / 1e6]
    if elapsed <= 0:
        coverage["gaps"].append("invalid-guest-snapshot-interval")
        return result
    if left["cpu"] is None or right["cpu"] is None:
        coverage["gaps"].append("system-cpu-unavailable")
    else:
        cpu = {key: _delta(left["cpu"], right["cpu"], key) for key in _CPU_FIELDS}
        if any(value is None for value in cpu.values()):
            coverage["gaps"].append("system-counter-reset")
        else:
            total = sum(cpu.values())
            busy = total - cpu["idle"] - cpu["iowait"]
            result["system"] = {"ticks": cpu, "totalTicks": total, "busyTicks": busy,
                                "busyCoreEquivalents": busy * 1e9 / hz / elapsed,
                                "busyPct": busy * 100 / total if total else None,
                                "cpuCount": right["cpuCount"], "sampleIntervalMs": elapsed / 1e6}
    for path in sorted(left["cgroups"].keys() & right["cgroups"].keys()):
        a, b = left["cgroups"][path], right["cgroups"][path]
        if a["containerId"] != b["containerId"]:
            coverage["gaps"].append("cgroup-container-identity-changed")
            continue
        values = {key: _delta(a, b, key) for key in _CGROUP_COUNTERS}
        resets = [key for key in _CGROUP_COUNTERS
                  if a.get(key) is not None and b.get(key) is not None and b[key] < a[key]]
        row = {"cgroup": path, "containerId": b["containerId"],
               "containerName": containers.get(b["containerId"]), "memoryBytes": b["memoryBytes"],
               "sampleIntervalMs": elapsed / 1e6, "counterResets": resets,
               "unavailableMetrics": [key for key, value in values.items() if value is None]}
        row.update(values)
        row["cpuCoreEquivalents"] = (values["cpuUsageUs"] * 1000 / elapsed
                                      if values["cpuUsageUs"] is not None else None)
        row["cpuPct"] = row["cpuCoreEquivalents"] * 100 if row["cpuCoreEquivalents"] is not None else None
        row["readBytesPerSecond"] = values["readBytes"] * 1e9 / elapsed if values["readBytes"] is not None else None
        row["writeBytesPerSecond"] = values["writeBytes"] * 1e9 / elapsed if values["writeBytes"] is not None else None
        result["cgroups"].append(row)
    return result


class VmCapture:
    """One owned SSH process per capture; report() remains usable after close()."""

    def __init__(self):
        self._process = None
        self._closed = False
        self._buffer = bytearray()
        self.closeMs = 0.0
        started = time.perf_counter_ns()
        try:
            directory = Path(__file__).resolve().parent
            commands = (directory / "process_commands.py").read_text(encoding="utf-8")
            linux = (directory / "linux_activity.py").read_text(encoding="utf-8")
            payload = ("import sys,types\n"
                       "module=types.ModuleType('process_commands')\n"
                       "sys.modules['process_commands']=module\n"
                       "exec(compile(" + repr(commands) + ",'process_commands.py','exec'),module.__dict__)\n"
                       "exec(compile(" + repr(linux) + ",'linux_activity.py','exec'),"
                       "{'__name__':'__main__','__file__':'linux_activity.py'})\n")
            self._process = subprocess.Popen(
                ["colima", "ssh", "--", "python3", "-u", "-c", payload],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                bufsize=0, start_new_session=True)
            self.hostObserverPid = self._process.pid
            os.set_blocking(self._process.stdin.fileno(), False)
            os.set_blocking(self._process.stdout.fileno(), False)
            hello = self._read_json(time.monotonic() + RPC_TIMEOUT_SECONDS)
            _validate_hello(hello)
            # Keep only protocol fields, never unexpected output from SSH.
            self.hello = {key: hello[key] for key in ("version", "ready", "observerPid", "bootId",
                                                     "clockTicks", "cpuCount", "containers", "containerStatus")}
            self.startupMs = (time.perf_counter_ns() - started) / 1e6
        except FileNotFoundError:
            self.close()
            raise RuntimeError("Colima activity requires Colima and the packaged guest observer sources.") from None
        except Exception:
            self.close()
            raise RuntimeError("Colima guest Python3 observer did not start: check guest Python3, Colima availability, and startup deadline.") from None

    def _read_json(self, deadline):
        while True:
            end = self._buffer.find(b"\n")
            if end >= 0:
                if end > MAX_REPLY_BYTES:
                    raise RuntimeError("Colima observer reply exceeded size limit.")
                line = bytes(self._buffer[:end])
                del self._buffer[:end + 1]
                try:
                    return json.loads(line)
                except (ValueError, UnicodeError):
                    raise RuntimeError("Colima observer sent invalid JSON.") from None
            if len(self._buffer) > MAX_REPLY_BYTES:
                raise RuntimeError("Colima observer reply exceeded size limit.")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("Colima observer reply deadline expired.")
            ready, _, _ = select.select([self._process.stdout.fileno()], [], [], remaining)
            if not ready:
                raise RuntimeError("Colima observer reply deadline expired.")
            try:
                chunk = os.read(self._process.stdout.fileno(), min(65536, MAX_REPLY_BYTES + 1 - len(self._buffer)))
            except BlockingIOError:
                continue
            if not chunk:
                raise RuntimeError("Colima guest Python3 observer connection closed.")
            self._buffer.extend(chunk)

    def snapshot(self):
        if self._closed:
            raise RuntimeError("Colima observer is closed.")
        sent = time.perf_counter_ns()
        deadline = time.monotonic() + RPC_TIMEOUT_SECONDS
        try:
            pending = b'{"op":"snapshot"}\n'
            while pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError("Colima observer request deadline expired.")
                _, ready, _ = select.select([], [self._process.stdin.fileno()], [], remaining)
                if not ready:
                    raise RuntimeError("Colima observer request deadline expired.")
                try:
                    count = os.write(self._process.stdin.fileno(), pending)
                except BlockingIOError:
                    continue
                if count <= 0:
                    raise RuntimeError("Colima observer request failed.")
                pending = pending[count:]
            reply = self._read_json(deadline)
            received = time.perf_counter_ns()
            _require(isinstance(reply, dict) and reply.get("version") == 1 and reply.get("ok") is True)
            guest = reply.get("snapshot")
            _validate_snapshot(guest)
            return {"hostSendNs": sent, "hostReceiveNs": received, "guest": guest}
        except Exception as error:
            self.close()
            if isinstance(error, RuntimeError):
                raise RuntimeError(str(error)) from None
            raise RuntimeError("Colima observer snapshot failed or returned an invalid protocol reply.") from None

    def close(self):
        if self._closed:
            return
        self._closed = True
        started = time.perf_counter_ns()
        process = self._process
        if process is not None:
            # EOF normally stops the guest loop and SSH forwards channel closure.
            try:
                process.stdin.close()
            except (OSError, ValueError):
                pass
            for sig in (None, signal.SIGTERM, signal.SIGKILL):
                if sig is not None:
                    try:
                        os.killpg(process.pid, sig)
                    except ProcessLookupError:
                        break
                    except OSError:
                        pass
                try:
                    process.wait(timeout=_CLOSE_TIMEOUT_SECONDS)
                    break
                except subprocess.TimeoutExpired:
                    continue
                except OSError:
                    break
            try:
                process.stdout.close()
            except (OSError, ValueError):
                pass
        self.closeMs = (time.perf_counter_ns() - started) / 1e6

    def report(self, initialFrame, beforeFrame, afterFrame, timedStartNs, timedEndNs):
        """Pure attribution: guest counters use guest clocks; bounds use host clocks."""
        frames = {"initial": initialFrame, "before": beforeFrame, "after": afterFrame}
        containers = self.hello["containers"]
        inventory = {}
        cgroup_inventory = {}
        for label, frame in frames.items():
            guest = frame["guest"]
            for pid, process in guest["processes"].items():
                identity = (guest["bootId"], int(pid), process["startId"])
                seen = inventory.get(identity, {}).get("frames", [])
                row = _metadata(pid, process, containers)
                row.update({"bootId": guest["bootId"], "frames": [*seen, label]})
                inventory[identity] = row
            for path, group in guest["cgroups"].items():
                identity = (guest["bootId"], path, group["containerId"])
                seen = cgroup_inventory.get(identity, {}).get("frames", [])
                cgroup_inventory[identity] = {
                    "bootId": guest["bootId"], "cgroup": path, "containerId": group["containerId"],
                    "containerName": containers.get(group["containerId"]),
                    "memoryBytes": group["memoryBytes"], "frames": [*seen, label]}
        summaries = {label: _frame_summary(frame, timedStartNs, timedEndNs) for label, frame in frames.items()}
        before = _interval(initialFrame, beforeFrame, timedStartNs, timedStartNs, containers)
        during = _interval(beforeFrame, afterFrame, timedStartNs, timedEndNs, containers)
        return {"scope": "colima", "status": "measured", "hello": self.hello,
                "hostObserverPid": self.hostObserverPid, "tickResolutionMs": 1000 / self.hello["clockTicks"],
                "startupMs": self.startupMs, "closeMs": self.closeMs,
                "frames": summaries, "before": before, "during": during,
                "inventory": sorted(inventory.values(), key=lambda row: (row["bootId"], row["pid"], row["startId"])),
                "cgroupInventory": sorted(cgroup_inventory.values(),
                                         key=lambda row: (row["bootId"], row["cgroup"], row["containerId"])),
                "coverageGaps": {"before": before["coverage"], "during": during["coverage"],
                                 "frames": {label: {"unreadablePids": value["unreadablePids"], "errors": value["errors"]}
                                            for label, value in summaries.items()},
                                 "containerStatus": self.hello["containerStatus"]},
                "uncertainty": [
                    "Host RPC offset bounds bracket guest reads; host and guest clocks are never aligned or subtracted.",
                    "System and cgroup rates use guest snapshot-end intervals with scan-width uncertainty bounds.",
                    "Snapshots miss processes that start and exit between scans; unreadable metrics are unknown, not zero.",
                    "Cgroup counters can reset on recreation; decreasing counters are unknown. Recreation above prior counters is not detectable.",
                    "Guest activity cannot explain host-only virtiofs, hypervisor, or SSH overhead; host observer PID is the connection process.",
                    "Guest observer CPU is excluded from workload process rankings, but remains in system and its cgroup totals."]}
