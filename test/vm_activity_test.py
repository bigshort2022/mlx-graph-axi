import copy
import json
import signal
import subprocess
import sys
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "worker"))
from vm_activity import VmCapture


CONTAINER = "a" * 64
GROUP = "system.slice/docker-" + CONTAINER + ".scope"
HELLO = {"version": 1, "ready": True, "observerPid": 99, "bootId": "boot-a",
         "clockTicks": 100, "cpuCount": 8, "containers": {CONTAINER: "runner"},
         "containerStatus": "measured"}


def process(at, ticks, start="12", observer=False, read=100):
    return {"startId": start, "atNs": at, "ticks": ticks, "minorFaults": ticks,
            "majorFaults": 0, "process": "python3", "commandLine": "python3 train.py",
            "commandStatus": "captured", "cgroup": GROUP, "containerId": CONTAINER,
            "readBytes": read, "writeBytes": None, "observer": observer}


def frame(at, ticks=0, host=0, boot="boot-a"):
    return {"hostSendNs": host, "hostReceiveNs": host + 2_000_000,
            "guest": {"startNs": at - 10_000_000, "endNs": at + 10_000_000,
                      "bootId": boot, "clockTicks": 100, "cpuCount": 8, "observerPid": 99,
                      "cpu": {"user": ticks, "nice": 0, "system": ticks, "idle": ticks * 2,
                              "iowait": 0, "irq": 0, "softirq": 0, "steal": 0},
                      "processes": {"1": process(at, ticks),
                                    "99": process(at, ticks // 10, observer=True)},
                      "unreadablePids": [], "cgroups": {GROUP: {
                          "containerId": CONTAINER, "cpuUsageUs": ticks * 10_000,
                          "cpuUserUs": ticks * 8_000, "cpuSystemUs": ticks * 2_000,
                          "throttledUs": ticks * 100, "readBytes": ticks * 10,
                          "writeBytes": None, "memoryBytes": 4096 + ticks}}, "errors": []}}


def capture():
    result = VmCapture.__new__(VmCapture)
    result.hello = copy.deepcopy(HELLO)
    result.hostObserverPid = 444
    result.startupMs = 3.0
    result.closeMs = 0.0
    result._closed = True
    return result


class VmReportTests(unittest.TestCase):
    def setUp(self):
        self.capture = capture()
        self.initial = frame(1_000_000_000, 0, 100_000_000)
        self.before = frame(2_000_000_000, 100, 200_000_000)
        self.after = frame(4_000_000_000, 300, 500_000_000)

    def report(self):
        return self.capture.report(self.initial, self.before, self.after,
                                   250_000_000, 450_000_000)

    def test_rates_use_guest_per_process_clocks_not_host_timer(self):
        self.after["guest"]["processes"]["1"]["atNs"] = 3_000_000_000
        out = self.report()
        row = out["during"]["processes"][0]
        self.assertEqual(row["cpuMs"], 2000)
        self.assertEqual(row["cpuPct"], 200)
        self.assertEqual(row["sampleIntervalMs"], 1000)
        self.assertEqual(row["hostBeforeOffsetMsBounds"], [-50, -48])
        self.assertEqual(row["hostAfterOffsetMsBounds"], [50, 52])
        self.assertEqual(out["during"]["system"]["busyCoreEquivalents"], 2)
        self.assertEqual(out["during"]["observer"][0]["cpuMs"], 200)
        self.assertEqual(out["during"]["cgroups"][0]["cpuCoreEquivalents"], 1)
        self.assertEqual(out["during"]["cgroups"][0]["containerName"], "runner")
        self.assertEqual(out["during"]["cgroups"][0]["memoryBytes"], 4396)
        self.assertEqual(out["frames"]["after"]["guestScanMs"], 20)
        self.assertEqual(out["scope"], "colima")
        self.assertEqual(out["tickResolutionMs"], 10)
        json.dumps(out, allow_nan=False)

    def test_guest_epoch_shift_does_not_change_host_bracket_bounds_or_rates(self):
        expected = self.report()
        for item in (self.initial, self.before, self.after):
            item["guest"]["startNs"] += 10**18
            item["guest"]["endNs"] += 10**18
            for row in item["guest"]["processes"].values():
                row["atNs"] += 10**18
        actual = self.report()
        self.assertEqual(actual["during"], expected["during"])
        self.assertEqual(actual["frames"], expected["frames"])

    def test_pid_reuse_missing_reads_and_counter_resets_are_not_deltas(self):
        self.after["guest"]["processes"]["1"]["startId"] = "reused"
        self.before["guest"]["processes"]["2"] = process(2_000_000_000, 20)
        self.after["guest"]["unreadablePids"] = [2]
        self.before["guest"]["processes"]["3"] = process(2_000_000_000, 30)
        self.after["guest"]["processes"]["3"] = process(4_000_000_000, 10)
        out = self.report()["during"]
        self.assertEqual(out["processes"], [])
        self.assertEqual(out["coverage"]["reusedPids"], [1])
        self.assertEqual(out["coverage"]["counterResetPids"], [3])
        self.assertEqual(out["coverage"]["unreadableAfterPids"], [2])
        self.assertEqual(out["coverage"]["disappearedPids"], [2])

    def test_boot_or_tick_identity_changes_prevent_cross_identity_deltas(self):
        for key, value in (("bootId", "boot-b"), ("clockTicks", 250), ("cpuCount", 4)):
            with self.subTest(key=key):
                old = self.after["guest"][key]
                self.after["guest"][key] = value
                out = self.report()["during"]
                self.assertEqual(out["status"], "unavailable")
                self.assertEqual(out["processes"], [])
                self.assertIsNone(out["system"])
                self.after["guest"][key] = old

    def test_missing_optional_metrics_stay_unknown_and_state_is_not_delta(self):
        self.after["guest"]["cpu"] = None
        self.after["guest"]["processes"]["1"]["readBytes"] = None
        self.after["guest"]["cgroups"][GROUP]["cpuUserUs"] = None
        out = self.report()["during"]
        self.assertIsNone(out["system"])
        self.assertIsNone(out["processes"][0]["readBytes"])
        self.assertIsNone(out["processes"][0]["writeBytes"])
        self.assertIsNone(out["cgroups"][0]["cpuUserUs"])
        self.assertEqual(out["cgroups"][0]["memoryBytes"], 4396)

    def test_cgroup_and_system_resets_are_explicit_not_negative_rates(self):
        self.after["guest"]["cpu"]["idle"] = 0
        self.after["guest"]["cgroups"][GROUP]["readBytes"] = 0
        out = self.report()["during"]
        self.assertIsNone(out["system"])
        self.assertIsNone(out["cgroups"][0]["readBytes"])
        self.assertIn("readBytes", out["cgroups"][0]["counterResets"])
        self.assertIn("system-counter-reset", out["coverage"]["gaps"])

    def test_inventory_keeps_observer_out_of_workload_but_retains_identity(self):
        out = self.report()
        self.assertEqual([row["pid"] for row in out["during"]["processes"]], [1])
        self.assertEqual(len(out["inventory"]), 2)
        self.assertTrue(next(row for row in out["inventory"] if row["pid"] == 99)["observer"])
        self.assertIn("host-only", " ".join(out["uncertainty"]))
        self.assertEqual(out["status"], "measured")

    def test_missing_boot_identity_prevents_attribution_even_when_both_are_empty(self):
        self.before["guest"]["bootId"] = ""
        self.after["guest"]["bootId"] = ""
        out = self.report()["during"]
        self.assertEqual(out["status"], "unavailable")
        self.assertIn("guest-boot-unavailable", out["coverage"]["gaps"])

    def test_new_cgroup_memory_is_observed_state_not_an_invented_delta(self):
        self.before["guest"]["cgroups"] = {}
        out = self.report()
        self.assertEqual(out["during"]["cgroups"], [])
        self.assertIn(GROUP, out["during"]["coverage"]["newCgroups"])
        self.assertEqual(out["cgroupInventory"][0]["memoryBytes"], 4396)
        self.assertEqual(out["cgroupInventory"][0]["frames"], ["initial", "after"])


class VmTransportTests(unittest.TestCase):
    def native(self):
        proc = Mock()
        proc.pid = 12345
        proc.stdin = Mock()
        proc.stdout = Mock()
        proc.stdin.fileno.return_value = 10
        proc.stdout.fileno.return_value = 11
        proc.poll.return_value = None
        proc.wait.return_value = 0
        return proc

    def launch(self, chunks):
        proc = self.native()
        stack = ExitStack()
        self.addCleanup(stack.close)
        popen = stack.enter_context(patch("vm_activity.subprocess.Popen", return_value=proc))
        stack.enter_context(patch("vm_activity.os.set_blocking"))
        stack.enter_context(patch("vm_activity.select.select", side_effect=lambda r, w, x, t: (r, w, [])))
        stack.enter_context(patch("vm_activity.os.read", side_effect=chunks))
        stack.enter_context(patch("vm_activity.os.write", side_effect=lambda fd, data: len(data)))
        kill = stack.enter_context(patch("vm_activity.os.killpg"))
        return proc, popen, kill

    def test_constructor_packages_sources_without_guest_files_and_snapshot_brackets(self):
        reply = {"version": 1, "ok": True, "snapshot": frame(1_000_000_000)["guest"]}
        proc, popen, _ = self.launch([json.dumps(HELLO).encode() + b"\n",
                                      json.dumps(reply).encode() + b"\n"])
        with patch("vm_activity.time.perf_counter_ns", side_effect=[1, 3, 10, 20, 30, 40]):
            vm = VmCapture()
            snap = vm.snapshot()
            vm.close()
        self.assertEqual((snap["hostSendNs"], snap["hostReceiveNs"]), (10, 20))
        args = popen.call_args.args[0]
        self.assertEqual(args[:6], ["colima", "ssh", "--", "python3", "-u", "-c"])
        self.assertIn("types.ModuleType", args[6])
        self.assertTrue(popen.call_args.kwargs["start_new_session"])
        self.assertEqual(vm.hostObserverPid, proc.pid)
        vm.report(snap, snap, snap, 10, 20)

    def test_missing_colima_is_clear_and_does_not_expose_exception(self):
        with patch("vm_activity.subprocess.Popen", side_effect=FileNotFoundError("private-secret")):
            with self.assertRaisesRegex(RuntimeError, "Colima") as raised:
                VmCapture()
        self.assertNotIn("private-secret", str(raised.exception))

    def test_invalid_startup_closes_owned_connection_without_raw_output(self):
        proc, _, kill = self.launch([b"private-secret\n"])
        proc.wait.side_effect = [subprocess.TimeoutExpired("hidden", 1), 0]
        with self.assertRaisesRegex(RuntimeError, "Python3") as raised:
            VmCapture()
        self.assertNotIn("private-secret", str(raised.exception))
        proc.stdin.close.assert_called_once()
        kill.assert_called_once_with(proc.pid, signal.SIGTERM)

    def test_missing_guest_python_is_not_an_empty_capture(self):
        proc, _, _ = self.launch([b""])
        with self.assertRaisesRegex(RuntimeError, "Python3"):
            VmCapture()
        proc.stdin.close.assert_called_once()

    def test_snapshot_error_closes_transport_and_suppresses_guest_error(self):
        proc, _, _ = self.launch([json.dumps(HELLO).encode() + b"\n",
                                  b'{"version":1,"ok":false,"error":"private-secret"}\n'])
        vm = VmCapture()
        with self.assertRaises(RuntimeError) as raised:
            vm.snapshot()
        self.assertNotIn("private-secret", str(raised.exception))
        vm.close()
        proc.stdin.close.assert_called_once()
        with self.assertRaisesRegex(RuntimeError, "closed"):
            vm.snapshot()

    def test_reply_size_and_deadline_are_bounded_and_cleanup_is_idempotent(self):
        from vm_activity import MAX_REPLY_BYTES
        for oversized in (False, True):
            with self.subTest(oversized=oversized):
                proc, _, _ = self.launch([json.dumps(HELLO).encode() + b"\n",
                                          b"x" * (MAX_REPLY_BYTES + 1)])
                vm = VmCapture()
                if oversized:
                    with self.assertRaises(RuntimeError):
                        vm.snapshot()
                else:
                    with patch("vm_activity.select.select", return_value=([], [], [])):
                        with self.assertRaisesRegex(RuntimeError, "deadline"):
                            vm.snapshot()
                vm.close()
                proc.stdin.close.assert_called_once()

    def test_bad_snapshot_shape_is_rejected_instead_of_claiming_measured(self):
        _, _, _ = self.launch([json.dumps(HELLO).encode() + b"\n",
                               b'{"version":1,"ok":true,"snapshot":{}}\n'])
        vm = VmCapture()
        with self.assertRaises(RuntimeError):
            vm.snapshot()

    def test_fragmented_json_reply_is_assembled_without_another_request(self):
        reply = json.dumps({"version": 1, "ok": True, "snapshot": frame(1_000_000_000)["guest"]}).encode()
        _, _, _ = self.launch([json.dumps(HELLO).encode() + b"\n", reply[:20], reply[20:] + b"\n"])
        vm = VmCapture()
        self.assertEqual(vm.snapshot()["guest"]["bootId"], "boot-a")
        vm.close()

    def test_entirely_unreadable_snapshot_is_a_clear_failure(self):
        guest = frame(1_000_000_000)["guest"]
        guest.update(cpu=None, processes={}, cgroups={}, errors=["process_list_unavailable"])
        _, _, _ = self.launch([json.dumps(HELLO).encode() + b"\n",
                               json.dumps({"version": 1, "ok": True, "snapshot": guest}).encode() + b"\n"])
        vm = VmCapture()
        with self.assertRaises(RuntimeError):
            vm.snapshot()

    def test_close_escalates_only_owned_group_and_never_repeats_signals(self):
        proc, _, kill = self.launch([json.dumps(HELLO).encode() + b"\n"])
        vm = VmCapture()
        proc.wait.side_effect = [subprocess.TimeoutExpired("hidden", 1),
                                 subprocess.TimeoutExpired("hidden", 1), 0]
        vm.close()
        vm.close()
        self.assertEqual([call.args for call in kill.call_args_list],
                         [(proc.pid, signal.SIGTERM), (proc.pid, signal.SIGKILL)])


if __name__ == "__main__":
    unittest.main()
