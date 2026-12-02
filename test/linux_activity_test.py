import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "worker"))
from linux_activity import (
    LinuxSnapshot, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, docker_inventory,
    parse_cgroup, parse_cgroup_cpu, parse_cgroup_io, parse_process_io,
    parse_process_stat, parse_system_cpu, serve,
)


CONTAINER = "a" * 64
CGROUP = "system.slice/docker-" + CONTAINER + ".scope"
BOOT_ID = "11111111-2222-3333-4444-555555555555"


def stat(pid=41, comm="python3", start=123, ticks=17):
    fields = ["S"] + ["0"] * 21
    for field, value in ((10, 7), (12, 3), (14, ticks), (15, 5), (22, start)):
        fields[field - 3] = str(value)
    return f"{pid} ({comm}) " + " ".join(fields) + "\n"


class ParserTests(unittest.TestCase):
    def test_stat_uses_last_closing_parenthesis_and_start_identity(self):
        row = parse_process_stat(stat(comm="worker ) with (spaces))"))
        self.assertEqual(row, {"pid": 41, "comm": "worker ) with (spaces))",
                               "startId": "123", "ticks": 22,
                               "minorFaults": 7, "majorFaults": 3})
        for text in ("41 (x) S 0", stat().replace(" 123 ", " -1 ")):
            with self.subTest(text=text), self.assertRaises(ValueError):
                parse_process_stat(text)

    def test_system_cpu_does_not_add_guest_again(self):
        self.assertEqual(parse_system_cpu("cpu 10 2 3 40 5 6 7 8 9 10\ncpu0 1 2\n"),
                         dict(zip(("user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"),
                                  (10, 2, 3, 40, 5, 6, 7, 8))))
        self.assertIsNone(parse_system_cpu("cpu 1 2 invalid\n"))
        self.assertIsNone(parse_system_cpu("cpu0 1 2 3 4 5 6 7 8\n"))

    def test_missing_io_counters_are_not_zero(self):
        self.assertEqual(parse_process_io("read_bytes: 0\nwrite_bytes: 17\nrchar: 999\n"),
                         {"readBytes": 0, "writeBytes": 17})
        self.assertEqual(parse_process_io("read_bytes: -1\n"),
                         {"readBytes": None, "writeBytes": None})
        self.assertEqual(parse_cgroup_io("8:0 rbytes=10 wbytes=20 rios=1\n8:1 rbytes=3 wbytes=4\n"),
                         {"readBytes": 13, "writeBytes": 24})
        self.assertEqual(parse_cgroup_io("8:0 rbytes=10\n8:1 rbytes=3 wbytes=4\n"),
                         {"readBytes": 13, "writeBytes": None})
        self.assertEqual(parse_cgroup_io(""), {"readBytes": 0, "writeBytes": 0})
        self.assertEqual(parse_cgroup_io("bad-device rbytes=9 wbytes=10"),
                         {"readBytes": None, "writeBytes": None})

    def test_cgroup_cpu_and_docker_membership(self):
        self.assertEqual(parse_cgroup_cpu("usage_usec 100\nuser_usec 70\nsystem_usec 30\nthrottled_usec 9\nnr_periods 5\n"),
                         {"cpuUsageUs": 100, "cpuUserUs": 70, "cpuSystemUs": 30, "throttledUs": 9})
        self.assertEqual(parse_cgroup_cpu("usage_usec 0\n"),
                         {"cpuUsageUs": 0, "cpuUserUs": None, "cpuSystemUs": None, "throttledUs": None})
        self.assertEqual(parse_cgroup("0::/" + CGROUP + "\n"), (CGROUP, CONTAINER))
        self.assertEqual(parse_cgroup("0::/docker/" + CONTAINER + "/child\n"),
                         ("docker/" + CONTAINER + "/child", CONTAINER))
        self.assertEqual(parse_cgroup("0::/user.slice\n"), ("user.slice", None))
        for text in ("0::/docker/../" + CONTAINER, "0::/docker/" + CONTAINER[:12],
                     "1:cpu:/docker/" + CONTAINER, "0::/docker/" + CONTAINER + "/\x1bsecret"):
            with self.subTest(text=text):
                self.assertIsNone(parse_cgroup(text)[1])


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.proc = self.root / "proc"
        self.cgroup = self.root / "cgroup"
        self.proc.mkdir()
        self.cgroup.mkdir()
        self.put(self.proc / "sys/kernel/random/boot_id", BOOT_ID)
        self.put(self.proc / "stat", "cpu 10 2 3 40 5 6 7 8 9 10\n")

    @staticmethod
    def put(path, content):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else content.encode())

    def process(self, pid=41, command=b"/private/bin/python3\0-u\0/private/train.py\0--token=secret-token\0private-value\0"):
        base = self.proc / str(pid)
        self.put(base / "stat", stat(pid=pid))
        self.put(base / "cmdline", command)
        self.put(base / "io", "read_bytes: 0\nwrite_bytes: 23\n")
        self.put(base / "cgroup", "0::/" + CGROUP + "\n")
        self.put(base / "environ", b"PASSWORD=environment-secret\0")
        return base

    def collector(self, **kwargs):
        return LinuxSnapshot(self.proc, self.cgroup, observer_pid=41,
                             clock_ticks=100, cpu_count=8, containers={CONTAINER: "fixture"}, **kwargs)

    def test_snapshot_has_sanitized_identity_counters_and_observer(self):
        self.process()
        group = self.cgroup / CGROUP
        self.put(group / "cpu.stat", "usage_usec 150\nuser_usec 100\nsystem_usec 50\nthrottled_usec 2\n")
        self.put(group / "io.stat", "8:0 rbytes=9 wbytes=20\n8:1 rbytes=1 wbytes=3\n")
        self.put(group / "memory.current", "4096\n")
        collector = self.collector()
        snapshot = collector.snapshot()
        row = snapshot["processes"]["41"]
        self.assertEqual(row["startId"], "123")
        self.assertEqual((row["ticks"], row["minorFaults"], row["majorFaults"]), (22, 7, 3))
        self.assertEqual((row["process"], row["commandStatus"], row["observer"]), ("python3", "captured", True))
        self.assertIn("train.py", row["commandLine"])
        self.assertEqual((row["readBytes"], row["writeBytes"]), (0, 23))
        self.assertEqual(snapshot["cgroups"][CGROUP], {
            "containerId": CONTAINER, "cpuUsageUs": 150, "cpuUserUs": 100,
            "cpuSystemUs": 50, "throttledUs": 2, "readBytes": 10,
            "writeBytes": 23, "memoryBytes": 4096})
        self.assertEqual(set(snapshot), {"startNs", "endNs", "bootId", "clockTicks", "cpuCount",
                                         "observerPid", "cpu", "processes", "unreadablePids", "cgroups", "errors"})
        self.assertLessEqual(snapshot["startNs"], row["atNs"])
        self.assertLessEqual(row["atNs"], snapshot["endNs"])
        self.assertEqual(collector.hello()["containers"], {CONTAINER: "fixture"})
        stored = json.dumps((snapshot, list(collector.metadata.items())))
        for secret in ("secret-token", "private-value", "environment-secret", "/private"):
            self.assertNotIn(secret, stored)

    def test_unavailable_counters_and_kernel_threads_remain_explicit(self):
        base = self.process(command=b"")
        (base / "io").unlink()
        snapshot = self.collector().snapshot()
        row = snapshot["processes"]["41"]
        self.assertIsNone(row["readBytes"])
        self.assertIsNone(row["writeBytes"])
        self.assertIsNone(row["commandLine"])
        self.assertEqual(row["commandStatus"], "unavailable")
        self.assertEqual(row["process"], "python3")
        self.assertTrue(snapshot["errors"])
        self.assertTrue(all(value is None for key, value in snapshot["cgroups"][CGROUP].items()
                            if key != "containerId"))

    def test_metadata_cache_is_keyed_by_pid_and_starttime(self):
        base = self.process()
        collector = self.collector()
        collector.snapshot()
        self.put(base / "stat", stat(start=124))
        self.put(base / "cmdline", b"node\0/private/new.mjs\0--token=second-secret\0")
        row = collector.snapshot()["processes"]["41"]
        self.assertEqual(row["startId"], "124")
        self.assertIn("new.mjs", row["commandLine"])
        self.assertNotIn("second-secret", repr(collector.__dict__))
        self.assertEqual(len(collector.metadata), 1)

    def test_pid_reuse_during_metadata_read_is_not_attributed(self):
        base = self.process()
        collector = self.collector()
        original = collector._read

        def read_and_reuse(path, limit):
            result = original(path, limit)
            if Path(path) == base / "cmdline":
                self.put(base / "stat", stat(start=999))
            return result

        with patch.object(collector, "_read", side_effect=read_and_reuse):
            snapshot = collector.snapshot()
        self.assertEqual(snapshot["processes"], {})
        self.assertEqual(snapshot["unreadablePids"], [41])
        self.assertIn("process_identity_changed", snapshot["errors"])
        self.assertEqual(collector.metadata, {})

    def test_cgroup_symlink_cannot_escape_root(self):
        self.process()
        outside = self.root / "outside"
        self.put(outside / "cpu.stat", "usage_usec 999\n")
        (self.cgroup / "system.slice").mkdir()
        (self.cgroup / CGROUP).symlink_to(outside, target_is_directory=True)
        snapshot = self.collector().snapshot()
        self.assertIsNone(snapshot["cgroups"][CGROUP]["cpuUsageUs"])
        self.assertIn("cgroup_path_unsafe", snapshot["errors"])

    def test_unreadable_stat_and_missing_system_cpu_are_evidence(self):
        self.process()
        self.put(self.proc / "42/stat", "not a stat file")
        (self.proc / "stat").unlink()
        snapshot = self.collector().snapshot()
        self.assertIsNone(snapshot["cpu"])
        self.assertEqual(snapshot["unreadablePids"], [42])
        self.assertIn("system_cpu_unavailable", snapshot["errors"])

    def test_server_replies_with_only_generic_errors_and_stops_at_eof(self):
        self.process()
        output = io.StringIO()
        serve(self.collector(), io.StringIO('{"op":"snapshot"}\nnot-json-secret\n{"op":"secret-op"}\n'), output)
        replies = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertTrue(replies[0]["ready"])
        self.assertTrue(replies[1]["ok"])
        self.assertFalse(replies[2]["ok"])
        self.assertFalse(replies[3]["ok"])
        self.assertNotIn("secret", output.getvalue())

    def test_server_bounds_requests_and_responses(self):
        output = io.StringIO()
        serve(self.collector(), io.StringIO("x" * (MAX_REQUEST_BYTES + 1) + "\n"), output)
        self.assertFalse(json.loads(output.getvalue().splitlines()[-1])["ok"])
        output = io.StringIO()
        collector = self.collector()
        with patch.object(collector, "snapshot", return_value={"padding": "x" * MAX_RESPONSE_BYTES}):
            serve(collector, io.StringIO('{"op":"snapshot"}\n'), output)
        self.assertFalse(json.loads(output.getvalue().splitlines()[-1])["ok"])
        self.assertLess(len(output.getvalue()), 4096)


class InventoryTests(unittest.TestCase):
    def test_unavailable_docker_inventory_is_safe(self):
        with patch("linux_activity.subprocess.Popen", side_effect=OSError("secret/path")):
            self.assertEqual(docker_inventory(), ({}, "unavailable"))


if __name__ == "__main__":
    unittest.main()
