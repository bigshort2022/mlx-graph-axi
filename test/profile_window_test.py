import io
import json
import sys
import unittest
import weakref
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "worker"))
from profiling import check_request, main, measure


class Output:
    pass


class Probe:
    def __init__(self):
        self.calls = []
        self.live = weakref.WeakSet()
        self.active = iter([100, 100, 104])
        self.ticks = iter(t for start in range(0, 500, 100) for t in (start, start + 10, start + 40))

    def clock(self):
        self.calls.append("clock")
        return next(self.ticks)

    def sync(self):
        self.calls.append("sync")

    def forward(self):
        self.calls.append("build")
        output = Output()
        self.live.add(output)
        return output

    def eval(self, output):
        self.calls.append("eval")

    def get_active_memory(self):
        self.calls.append("active")
        return next(self.active) + 60 * len(self.live)

    def reset_peak_memory(self):
        self.calls.append("reset")

    def get_peak_memory(self):
        self.calls.append("peak")
        return 190

    def get_cache_memory(self):
        self.calls.append("cache")
        return 32


class WindowTests(unittest.TestCase):
    def test_order_timing_and_output_lifetimes(self):
        p = Probe()
        samples, memory = measure(p, p.forward, p.sync, p.clock)
        self.assertEqual(samples, [{"buildNs": 10, "evalWaitNs": 30}] * 5)
        self.assertEqual(memory, dict(baselineBytes=100, peakBytes=190, aboveBaselineBytes=90,
                                      heldBytes=160, releasedActiveBytes=104, releasedCacheBytes=32))
        self.assertEqual(p.calls, ["build", "eval"] * 5 + ["sync"] +
                         ["clock", "build", "clock", "eval", "sync", "clock"] * 5 +
                         ["sync", "active", "reset", "build", "eval", "sync", "peak", "active",
                          "sync", "active", "cache"])

    def test_missing_counters_preserve_samples(self):
        def missing():
            raise RuntimeError("unsupported")

        for counter, builds in [("reset_peak_memory", 10), ("get_peak_memory", 11), ("get_cache_memory", 11)]:
            with self.subTest(counter=counter):
                p = Probe()
                setattr(p, counter, missing)
                samples, memory = measure(p, p.forward, p.sync, p.clock)
                self.assertEqual(samples, [{"buildNs": 10, "evalWaitNs": 30}] * 5)
                self.assertIsNone(memory)
                self.assertEqual(p.calls.count("build"), builds)

    def test_peak_below_held_bytes_is_unavailable(self):
        p = Probe()
        p.get_peak_memory = lambda: 159
        _, memory = measure(p, p.forward, p.sync, p.clock)
        self.assertIsNone(memory)

    def test_forward_failure_is_not_a_missing_counter(self):
        for pass_number in (1, 6, 11):
            with self.subTest(pass_number=pass_number):
                p = Probe()

                def forward():
                    if p.calls.count("build") + 1 == pass_number:
                        raise RuntimeError("forward failed")
                    return p.forward()

                with self.assertRaisesRegex(RuntimeError, "forward failed"):
                    measure(p, forward, p.sync, p.clock)


class RequestTests(unittest.TestCase):
    def test_invalid_scope_rejected_before_importing_mlx(self):
        attention = dict(version=2, action="profile", workload="attention", device="gpu")
        graph = dict(schema_version=1, num_nodes=2, edge_index=[[0, 1], [1, 0]], node_features=[[1], [2]])
        gcn = dict(attention, workload="gcn", device="cpu", graph=graph, sha256="a" * 64)
        for request in [None, dict(attention, device="cpu"), dict(attention, version=2.0),
                        dict(attention, action="trace"), dict(attention, workload="other"),
                        dict(attention, graph=graph), dict(attention, sha256="a" * 64),
                        dict(gcn, steps=1), dict(gcn, sha256="A" * 64), dict(gcn, graph=None),
                        dict(gcn, graph=dict(graph, schema_version=True)),
                        dict(gcn, graph=dict(graph, edge_index=[[0, 2], [2, 0]]))]:
            with self.subTest(request=request), self.assertRaises(ValueError):
                check_request(request)

    def test_protocol_failure_never_echoes_input(self):
        raw = b'{"action":"secret-value","version":2}'
        output, errors = io.StringIO(), io.StringIO()
        with io.TextIOWrapper(io.BytesIO(raw)) as stdin, patch.object(sys, "stdin", stdin), \
                redirect_stdout(output), redirect_stderr(errors):
            self.assertEqual(main(), 1)
        reply = json.loads(output.getvalue())
        self.assertEqual(set(reply), {"version", "ok", "error"})
        self.assertEqual(reply["version"], 2)
        self.assertIs(reply["ok"], False)
        self.assertLess(len(reply["error"]), 160)
        self.assertNotIn("secret-value", output.getvalue())
        self.assertEqual(errors.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
