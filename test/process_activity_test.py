import sys
import unittest
from pathlib import Path
import struct
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "worker"))
from activity import process_deltas
from process_commands import CommandReader, parse_procargs, sanitize_command


def snapshot(rows, unreadable=()):
    return {"startNs": 0, "endNs": 0, "listed": len(rows) + len(unreadable),
            "truncated": False, "unreadablePids": list(unreadable), "processes": rows}


def counter(start=11, at=0, cpu=0, read=0):
    return {"startId": str(start), "atNs": at, "cpuNs": cpu,
            "readBytes": read, "writeBytes": 0, "pageins": 0}


class ProcessActivityTests(unittest.TestCase):
    def test_rates_allow_multiple_cores_and_exclude_worker(self):
        a = snapshot({1: counter(), 2: counter()})
        b = snapshot({1: counter(at=10_000_000, cpu=20_000_000, read=42),
                      2: counter(at=10_000_000, cpu=100_000_000)})
        out = process_deltas(a, b, 2, 1_000_000, 9_000_000)
        self.assertEqual(len(out["processes"]), 1)
        row = out["processes"][0]
        self.assertEqual((row["pid"], row["cpuMs"], row["cpuPct"], row["readBytes"]), (1, 20, 200, 42))
        self.assertEqual((row["beforeOffsetMs"], row["afterOffsetMs"]), (-1, 1))

    def test_pid_reuse_and_unreadable_are_not_idle_or_deltas(self):
        a = snapshot({1: counter(), 2: counter(), 3: counter()})
        b = snapshot({1: counter(start=12, at=100), 4: counter(at=100)}, [3])
        out = process_deltas(a, b, 9, 0, 100)
        self.assertEqual(out["processes"], [])
        self.assertEqual(out["reusedPids"], [1])
        self.assertEqual(out["appearedPids"], [4])
        self.assertEqual(out["disappearedOrUnreadablePids"], [2, 3])
        self.assertEqual(out["unreadableAfterPids"], [3])
        self.assertEqual(out["idleProcesses"], 0)

    def test_counter_reset_is_unknown_and_idle_can_recover(self):
        a = snapshot({1: counter(cpu=5), 2: counter(cpu=5)})
        b = snapshot({1: counter(at=100, cpu=4), 2: counter(at=100, cpu=5)})
        out = process_deltas(a, b, 9, 0, 100)
        self.assertEqual(out["invalidPids"], [1])
        self.assertEqual(out["idleProcesses"], 1)
        self.assertEqual(out["processes"], [])


class ProcessCommandTests(unittest.TestCase):
    def test_retains_script_and_module_but_never_values(self):
        script = sanitize_command(["/private/venv/bin/python3.12", "-u", "/private/project/train.py",
                                   "--api-key=secret-one", "--model", "private-model", "--prompt", "private-prompt",
                                   "https://user:pass@example.test/?token=secret-two"])
        self.assertIn("python3.12 -u train.py", script)
        self.assertIn("--api-key=", script)
        for secret in ("secret-one", "private-model", "private-prompt", "user:pass", "secret-two", "/private"):
            self.assertNotIn(secret, script)
        module = sanitize_command(["python", "-m", "mlx_lm.generate", "--model=secret-model"])
        self.assertIn("-m mlx_lm.generate", module)
        self.assertNotIn("secret-model", module)

    def test_inline_code_and_short_option_payloads_are_redacted(self):
        for argv in (["python", "-cprint('inline-secret')"], ["node", "--eval=inline-secret"],
                     ["bash", "-lc", "echo inline-secret"], ["mysql", "-pinline-secret"],
                     ["python", "-c", "inline-secret", "--", "--inline-secret"]):
            with self.subTest(argv=argv):
                self.assertNotIn("inline-secret", sanitize_command(argv))

    def test_interpreter_option_values_are_not_misidentified_as_scripts(self):
        out = sanitize_command(["python", "-W", "secret.py", "-X", "secret-mode", "actual.py", "--token", "secret-value"])
        self.assertIn("actual.py", out)
        for secret in ("secret.py", "secret-mode", "secret-value"):
            self.assertNotIn(secret, out)
        out = sanitize_command(["node", "--require", "secret.js", "actual.js"])
        self.assertIn("actual.js", out)
        self.assertNotIn("secret.js", out)

    def test_parser_never_includes_environment(self):
        data = struct.pack("=i", 3) + b"/path/python\0\0python\0script.py\0\0API_KEY=environment-secret\0"
        self.assertEqual(parse_procargs(data), ["python", "script.py", ""])
        self.assertNotIn("environment-secret", sanitize_command(parse_procargs(data)))
        for malformed in (b"", struct.pack("=i", -1) + b"x\0", struct.pack("=i", 2) + b"python\0python\0"):
            with self.assertRaises(ValueError):
                parse_procargs(malformed)

    def test_retained_commands_are_bounded_and_control_characters_not_retained(self):
        out = sanitize_command(["python", "bad\nscript.py"] + ["secret-value"] * 1000)
        self.assertNotIn("\n", out)
        self.assertNotIn("secret-value", out)
        self.assertIn("<truncated>", out)
        self.assertLess(len(out), 4096)

    def test_identity_change_discards_even_successfully_read_commands(self):
        class NativeNames:
            def proc_name(self, pid, buf, size):
                buf.value = b"python"
                return 6
        reader = object.__new__(CommandReader)
        reader.lib = NativeNames()
        with patch.object(reader, "_identity", side_effect=[("11", "captured"), ("12", "captured")]), \
                patch.object(reader, "_command", return_value="python other.py"):
            out = reader.read(123, "11")
        self.assertEqual(out["commandStatus"], "pid-reused")
        self.assertIsNone(out["commandLine"])
        self.assertIsNone(out["process"])


if __name__ == "__main__":
    unittest.main()
