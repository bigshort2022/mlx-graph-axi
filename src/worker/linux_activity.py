"""Read-only Linux activity snapshots and a bounded JSON-lines observer protocol.

Only sanitized command identities are retained. Counters are cumulative; absent
counters stay None, and collection/churn gaps are named in each snapshot.
"""
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import sys
import time

from process_commands import sanitize_command

VERSION = 1
MAX_REQUEST_BYTES = 4096
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_PIDS = 8192
MAX_PROC_BYTES = 64 * 1024
MAX_COMMAND_BYTES = 256 * 1024
MAX_INVENTORY_BYTES = 1024 * 1024
CPU_FIELDS = ("user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal")
CGROUP_CPU_FIELDS = {"usage_usec": "cpuUsageUs", "user_usec": "cpuUserUs",
                     "system_usec": "cpuSystemUs", "throttled_usec": "throttledUs"}
CONTAINER_ID = re.compile(r"[0-9a-f]{64}\Z")
CONTAINER_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z")
BOOT_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\Z")
DEVICE = re.compile(r"[0-9]+:[0-9]+\Z")


def _counter(value):
    if not value or not value.isascii() or not value.isdecimal():
        return None
    try:
        return int(value)
    except ValueError:
        return None


def parse_process_stat(text):
    """Parse fields by the final comm delimiter, not by spaces inside comm."""
    opening, closing = text.find(" ("), text.rfind(")")
    if opening < 1 or closing < opening + 2:
        raise ValueError("invalid process stat")
    pid = _counter(text[:opening])
    fields = text[closing + 1:].split()
    if pid is None or pid == 0 or len(fields) < 20 or len(fields[0]) != 1:
        raise ValueError("invalid process stat")
    values = [_counter(fields[field - 3]) for field in (10, 12, 14, 15, 22)]
    if any(value is None for value in values):
        raise ValueError("invalid process counters")
    minor, major, user, system, start = values
    return {"pid": pid, "comm": text[opening + 2:closing], "startId": str(start),
            "ticks": user + system, "minorFaults": minor, "majorFaults": major}


def parse_system_cpu(text):
    for line in text.splitlines():
        fields = line.split()
        if fields and fields[0] == "cpu":
            values = [_counter(value) for value in fields[1:9]]
            if len(values) == 8 and all(value is not None for value in values):
                return dict(zip(CPU_FIELDS, values))
            return None
    return None


def _key_counters(text, names, separator=None):
    result = {target: None for target in names.values()}
    seen = set()
    for line in text.splitlines():
        fields = line.split(separator, 1) if separator else line.split()
        if len(fields) != 2 or fields[0] not in names:
            continue
        key = fields[0]
        result[names[key]] = None if key in seen else _counter(fields[1].strip())
        seen.add(key)
    return result


def parse_process_io(text):
    return _key_counters(text, {"read_bytes": "readBytes", "write_bytes": "writeBytes"}, ":")


def parse_cgroup_cpu(text):
    return _key_counters(text, CGROUP_CPU_FIELDS)


def parse_cgroup_io(text):
    """An empty readable io.stat means no I/O, not unavailable counters."""
    totals = {"readBytes": 0, "writeBytes": 0}
    for line in text.splitlines():
        fields = line.split()
        if not fields:
            continue
        if not DEVICE.fullmatch(fields[0]):
            return {"readBytes": None, "writeBytes": None}
        values = {}
        for field in fields[1:]:
            key, separator, value = field.partition("=")
            if separator and key in ("rbytes", "wbytes"):
                values[key] = None if key in values else _counter(value)
        for key, target in (("rbytes", "readBytes"), ("wbytes", "writeBytes")):
            value = values.get(key)
            totals[target] = None if value is None or totals[target] is None else totals[target] + value
    return totals


def parse_cgroup(text):
    """Return safe relative unified membership and only full Docker identities."""
    memberships = [line[3:] for line in text.splitlines() if line.startswith("0::")]
    if len(memberships) != 1:
        return None, None
    path = memberships[0]
    if (not path.startswith("/") or len(path) > 4096 or
            any(ord(char) < 32 or ord(char) == 127 for char in path)):
        return None, None
    relative = path[1:]
    parts = relative.split("/") if relative else []
    if any(part in ("", ".", "..") for part in parts):
        return None, None
    for index, part in enumerate(parts):
        if part.startswith("docker-") and part.endswith(".scope"):
            identity = part[7:-6]
        elif index and parts[index - 1] == "docker":
            identity = part
        else:
            continue
        if CONTAINER_ID.fullmatch(identity):
            return relative, identity
    return relative, None


def docker_inventory(timeout=3.0):
    """One bounded, read-only docker ps; never start or inspect workloads."""
    process = None
    try:
        deadline = time.monotonic() + timeout
        process = subprocess.Popen(
            ["docker", "ps", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            close_fds=True)
        output = bytearray()
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    return {}, "unavailable"
                chunk = os.read(process.stdout.fileno(), min(65536, MAX_INVENTORY_BYTES + 1 - len(output)))
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > MAX_INVENTORY_BYTES:
                    return {}, "unavailable"
        remaining = deadline - time.monotonic()
        if remaining <= 0 or process.wait(timeout=remaining) != 0:
            return {}, "unavailable"
        inventory = {}
        for line in output.decode("utf-8", errors="strict").splitlines():
            identity, separator, name = line.partition("\t")
            if not separator or not CONTAINER_ID.fullmatch(identity) or not CONTAINER_NAME.fullmatch(name):
                return {}, "unavailable"
            inventory[identity] = name
        return inventory, "measured"
    except (OSError, ValueError, UnicodeError, subprocess.SubprocessError):
        return {}, "unavailable"
    finally:
        if process is not None:
            if process.poll() is None:
                process.kill()
            try:
                process.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
            if process.stdout is not None:
                process.stdout.close()


class LinuxSnapshot:
    def __init__(self, proc_root="/proc", cgroup_root="/sys/fs/cgroup", *,
                 observer_pid=None, clock_ticks=None, cpu_count=None, containers=None):
        self.proc_root = Path(proc_root)
        self.cgroup_root = Path(cgroup_root).resolve()
        self.observer_pid = os.getpid() if observer_pid is None else observer_pid
        self.clock_ticks = os.sysconf("SC_CLK_TCK") if clock_ticks is None else clock_ticks
        self.cpu_count = os.cpu_count() if cpu_count is None else cpu_count
        if not self.clock_ticks or self.clock_ticks < 1 or not self.cpu_count or self.cpu_count < 1:
            raise ValueError("system clock or CPU count unavailable")
        if containers is None:
            self.containers, self.container_status = docker_inventory()
        else:
            self.containers, self.container_status = dict(containers), "measured"
        try:
            boot_id = self._text(self.proc_root / "sys/kernel/random/boot_id", 128).strip()
            self.boot_id = boot_id if BOOT_ID.fullmatch(boot_id) else ""
        except (OSError, ValueError):
            self.boot_id = ""
        self.metadata = {}

    @staticmethod
    def _read(path, limit):
        with open(path, "rb") as handle:
            data = handle.read(limit + 1)
        if len(data) > limit:
            raise ValueError("observer input too large")
        return data

    def _text(self, path, limit=MAX_PROC_BYTES):
        return self._read(path, limit).decode("utf-8", errors="replace")

    def hello(self):
        return {"version": VERSION, "ready": True, "observerPid": self.observer_pid,
                "bootId": self.boot_id, "clockTicks": self.clock_ticks,
                "cpuCount": self.cpu_count, "containers": self.containers,
                "containerStatus": self.container_status}

    def _command(self, base):
        try:
            data = self._read(base / "cmdline", MAX_COMMAND_BYTES)
            if not data or not data.endswith(b"\0"):
                return {"commandLine": None, "commandStatus": "unavailable"}
            argv = data[:-1].decode("utf-8", errors="replace").split("\0")
            command = sanitize_command(argv) if argv[0] else None
            return {"commandLine": command, "commandStatus": "captured" if command else "unavailable"}
        except (OSError, ValueError):
            return {"commandLine": None, "commandStatus": "unavailable"}

    def _cgroup(self, relative, identity, errors):
        row = {"containerId": identity, **dict.fromkeys(CGROUP_CPU_FIELDS.values()),
               "readBytes": None, "writeBytes": None, "memoryBytes": None}
        try:
            base = (self.cgroup_root / relative).resolve()
            base.relative_to(self.cgroup_root)
            # Refuse symlinked counter files too, not just symlinked directories.
            paths = {name: (base / name).resolve() for name in ("cpu.stat", "io.stat", "memory.current")}
            for path in paths.values():
                path.relative_to(self.cgroup_root)
        except (OSError, ValueError, RuntimeError):
            errors.add("cgroup_path_unsafe")
            return row
        for name, parser in (("cpu.stat", parse_cgroup_cpu), ("io.stat", parse_cgroup_io)):
            try:
                counters = parser(self._text(paths[name]))
                row.update(counters)
                if any(value is None for value in counters.values()):
                    errors.add("cgroup_counters_unavailable")
            except (OSError, ValueError):
                errors.add("cgroup_counters_unavailable")
        try:
            row["memoryBytes"] = _counter(self._text(paths["memory.current"], 128).strip())
            if row["memoryBytes"] is None:
                errors.add("cgroup_memory_unavailable")
        except (OSError, ValueError):
            errors.add("cgroup_memory_unavailable")
        return row

    def snapshot(self):
        start_ns = time.monotonic_ns()
        errors, processes, unreadable, observed, metadata = set(), {}, [], {}, {}
        if not self.boot_id:
            errors.add("boot_id_unavailable")
        if self.container_status != "measured":
            errors.add("container_inventory_unavailable")
        try:
            cpu = parse_system_cpu(self._text(self.proc_root / "stat", 1024 * 1024))
        except (OSError, ValueError):
            cpu = None
        if cpu is None:
            errors.add("system_cpu_unavailable")
        pids = []
        try:
            with os.scandir(self.proc_root) as entries:
                for entry in entries:
                    if entry.name.isascii() and entry.name.isdecimal() and 0 < len(entry.name) <= 10:
                        pid = int(entry.name)
                        if pid > 0:
                            if len(pids) == MAX_PIDS:
                                errors.add("process_list_truncated")
                                break
                            pids.append(pid)
        except OSError:
            errors.add("process_list_unavailable")
        for pid in sorted(pids):
            base = self.proc_root / str(pid)
            try:
                stat = parse_process_stat(self._text(base / "stat"))
                at_ns = time.monotonic_ns()
                if stat["pid"] != pid:
                    raise ValueError("process identity mismatch")
                key = (pid, stat["startId"])
                command = self.metadata.get(key)
                if command is None:
                    command = self._command(base)
                if command["commandStatus"] != "captured":
                    errors.add("process_commands_unavailable")
                try:
                    io_counters = parse_process_io(self._text(base / "io"))
                except (OSError, ValueError):
                    io_counters = {"readBytes": None, "writeBytes": None}
                if any(value is None for value in io_counters.values()):
                    errors.add("process_io_unavailable")
                try:
                    relative, identity = parse_cgroup(self._text(base / "cgroup"))
                except (OSError, ValueError):
                    relative, identity = None, None
                if relative is None:
                    errors.add("process_cgroup_unavailable")
                verified = parse_process_stat(self._text(base / "stat"))
                if verified["pid"] != pid or verified["startId"] != stat["startId"]:
                    errors.add("process_identity_changed")
                    unreadable.append(pid)
                    continue
                metadata[key] = command
                processes[str(pid)] = {
                    "startId": stat["startId"], "atNs": at_ns, "ticks": stat["ticks"],
                    "minorFaults": stat["minorFaults"], "majorFaults": stat["majorFaults"],
                    "process": sanitize_command([stat["comm"]]) if stat["comm"] else None,
                    **command, "cgroup": relative, "containerId": identity,
                    **io_counters, "observer": pid == self.observer_pid}
                if identity is not None:
                    observed[relative] = identity
            except (OSError, ValueError):
                unreadable.append(pid)
                errors.add("process_stat_unavailable_or_churned")
        self.metadata = metadata
        cgroups = {relative: self._cgroup(relative, identity, errors)
                   for relative, identity in sorted(observed.items())}
        return {"startNs": start_ns, "endNs": time.monotonic_ns(), "bootId": self.boot_id,
                "clockTicks": self.clock_ticks, "cpuCount": self.cpu_count,
                "observerPid": self.observer_pid, "cpu": cpu, "processes": processes,
                "unreadablePids": unreadable, "cgroups": cgroups, "errors": sorted(errors)}


def _reply(output, value):
    line = json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False)
    if len(line) + 1 > MAX_RESPONSE_BYTES:
        line = json.dumps({"version": VERSION, "ok": False, "error": "response_too_large"})
    output.write(line + "\n")
    output.flush()


def serve(collector=None, stdin=None, stdout=None):
    stdin = sys.stdin if stdin is None else stdin
    stdout = sys.stdout if stdout is None else stdout
    collector = LinuxSnapshot() if collector is None else collector
    _reply(stdout, collector.hello())
    while True:
        line = stdin.readline(MAX_REQUEST_BYTES + 1)
        if not line:
            return
        if len(line.encode("utf-8")) > MAX_REQUEST_BYTES:
            _reply(stdout, {"version": VERSION, "ok": False, "error": "request_too_large"})
            return
        try:
            request = json.loads(line)
        except (ValueError, RecursionError):
            _reply(stdout, {"version": VERSION, "ok": False, "error": "invalid_request"})
            continue
        if not isinstance(request, dict) or request != {"op": "snapshot"}:
            _reply(stdout, {"version": VERSION, "ok": False, "error": "invalid_request"})
            continue
        try:
            snapshot = collector.snapshot()
            _reply(stdout, {"version": VERSION, "ok": True, "snapshot": snapshot})
        except Exception:
            _reply(stdout, {"version": VERSION, "ok": False, "error": "snapshot_unavailable"})


if __name__ == "__main__":
    try:
        serve()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    except Exception:
        # Never send a traceback, arbitrary guest paths, or argv to the host.
        try:
            _reply(sys.stdout, {"version": VERSION, "ready": False, "error": "observer_unavailable"})
        except (BrokenPipeError, OSError):
            pass
