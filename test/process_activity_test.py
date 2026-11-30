import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "worker"))
from activity import process_deltas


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


if __name__ == "__main__":
    unittest.main()
