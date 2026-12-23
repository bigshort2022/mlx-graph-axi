import io
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'worker'))
from monitor import ProcessMonitor, Monitor, serve, bounded_reply
from unittest.mock import patch
from vm_activity_test import capture, frame as guest_frame


def row(start='1', at=0, cpu=0, read=0):
    return dict(startId=start, atNs=at, cpuNs=cpu, readBytes=read, writeBytes=0, pageins=0)


def frame(rows, unreadable=()):
    return dict(startNs=0, endNs=max([r['atNs'] for r in rows.values()] or [0]),
                processes=rows, unreadablePids=list(unreadable), listed=len(rows), truncated=False)


class Sampler:
    def __init__(self, frames):
        self.frames = iter(frames)
    def snapshot(self):
        return next(self.frames)
    def metadata(self, pid, identity):
        return dict(process='python', commandLine="python train.py --token '<redacted>'",
                    commandStatus='captured')


class MonitorTests(unittest.TestCase):
    def test_identity_reset_exit_and_multicore_rates(self):
        monitor = ProcessMonitor(Sampler([
            frame({1: row(), 2: row(), 3: row(cpu=10), 4: row()}),
            frame({1: row(at=1_000_000_000, cpu=3_000_000_000, read=80),
                   2: row(start='2', at=1_000_000_000),
                   3: row(at=1_000_000_000, cpu=1)}, [5])]))
        first = monitor.sample()
        self.assertTrue(all(r['cpuPct'] is None for r in first['processes']))
        second = monitor.sample()
        rows = {r['pid']: r for r in second['processes']}
        self.assertEqual(rows[1]['cpuPct'], 300)
        self.assertEqual(rows[1]['readBytesPerSec'], 80)
        self.assertIsNone(rows[2]['cpuPct'])
        self.assertIsNone(rows[3]['cpuPct'])
        self.assertNotIn(4, rows)
        self.assertEqual(second['attributes']['unreadable'], 1)

    def test_rank_before_metadata_keeps_promotions_and_offscreen_observer_rates(self):
        first = {pid: row() for pid in range(1, 204)}
        second = {pid: row(at=1_000_000_000, cpu=100_000_000) for pid in first}
        second[203] = row(at=1_000_000_000, cpu=3_000_000_000, read=400)
        second[202] = row(start='2', at=1_000_000_000, cpu=5_000_000_000)
        second[201] = row(at=1_000_000_000, cpu=1_000_000)
        sampler = Sampler([frame(first), frame(second)])
        monitor = ProcessMonitor(sampler)
        with patch('monitor.os.getpid', return_value=201), patch('monitor.os.getppid', return_value=202):
            self.assertEqual([r['pid'] for r in monitor.sample()['processes']], list(range(1, 201)))
            self.assertNotIn((203, '1'), monitor.metadata)
            result = monitor.sample()
        top = result['processes'][0]
        self.assertEqual((top['pid'], top['cpuPct'], top['readBytesPerSec']), (203, 300, 400))
        self.assertEqual(top['commandStatus'], 'captured')
        self.assertEqual(result['processes'][-1]['pid'], 199)
        self.assertEqual(result['truncated'], 3)
        self.assertEqual(result['metrics']['observerCpuPct'], 0.1)

    def test_metadata_and_rates_do_not_cross_pid_reuse_or_pagein_reset(self):
        sampler = Sampler([frame({1: row(), 2: dict(row(), pageins=2)}),
                           frame({1: row(start='9', at=5), 2: row(at=5, cpu=30)})])
        monitor = ProcessMonitor(sampler)
        with patch.object(sampler, 'metadata', side_effect=lambda pid, identity: dict(
                process='p' + identity, commandLine=None, commandStatus='unavailable')):
            monitor.sample()
            rows = monitor.sample()['processes']
        self.assertEqual([r['name'] for r in rows], ['p9', 'p1'])
        self.assertTrue(all(r['cpuPct'] is None and r['intervalMs'] is None for r in rows))

    def test_cache_eviction_ranking_and_resume_gap(self):
        frames = [frame({pid: row(str(t), t * 1_000_000_000) for pid in range(1, 250)}) for t in range(10)]
        monitor = ProcessMonitor(Sampler(frames))
        for _ in range(9):
            result = monitor.sample()
        self.assertEqual(len(result['processes']), 200)
        self.assertEqual(result['truncated'], 49)
        self.assertLessEqual(len(monitor.metadata), 1024)
        monitor.reset()
        self.assertTrue(all(r['cpuPct'] is None for r in monitor.sample()['processes']))

    def test_bounded_projection_and_safe_protocol_errors(self):
        result = dict(processes=[dict(commandLine='x' * 4096) for _ in range(200)], truncated=0)
        line = bounded_reply(result)
        self.assertLessEqual(len(line.encode()), 256 * 1024)
        self.assertGreater(json.loads(line)['truncated'], 0)
        output = io.StringIO()
        serve(stdin=io.StringIO('{"op":"secret-value"}\n'), stdout=output)
        self.assertNotIn('secret-value', output.getvalue())
        self.assertEqual(json.loads(output.getvalue().splitlines()[0])['version'], 1)

    def test_bound_counts_truncation_digit_growth(self):
        result = dict(processes=[dict(commandLine='') for _ in range(80)], truncated=9)
        limit = 239 * 1024
        remaining = limit - len(json.dumps(result, separators=(',', ':')))
        for process in result['processes']:
            length = min(4096, remaining)
            process['commandLine'] = 'x' * length
            remaining -= length
        self.assertEqual(remaining, 0)
        result['processes'].append(dict(commandLine='python'))
        line = bounded_reply(result)
        self.assertLessEqual(len(line.rstrip('\n')), limit)
        self.assertEqual(json.loads(line)['truncated'], 11)
        self.assertEqual(len(json.loads(line)['processes']), 79)


class GuestMonitorTests(unittest.TestCase):
    def test_guest_restart_breaks_rates_and_reset_preserves_transport(self):
        vm = capture()
        frames = iter([guest_frame(1_000_000_000), guest_frame(2_000_000_000, 100),
                       guest_frame(3_000_000_000, 200, boot='boot-b'),
                       guest_frame(4_000_000_000, 300, boot='boot-b')])
        vm.snapshot = lambda: next(frames)
        monitor = Monitor(vm=True)
        monitor.vm = vm
        self.assertIsNone(monitor.sample('vm')['metrics']['cpuBusyPct'])
        measured = monitor.sample('vm')
        self.assertEqual(measured['metrics']['cpuBusyPct'], 50)
        self.assertEqual(measured['attributes']['clockDomain'], 'guest-monotonic')
        self.assertEqual(measured['containers'][0]['cpuPct'], 100)
        current = guest_frame(2_000_000_000, 100)
        self.assertEqual(measured['attributes']['hostRpcMs'],
                         (current['hostReceiveNs'] - current['hostSendNs']) / 1e6)
        self.assertEqual(measured['attributes']['guestScanMs'],
                         (current['guest']['endNs'] - current['guest']['startNs']) / 1e6)
        self.assertLessEqual(measured['attributes']['sampleIntervalMinMs'], measured['intervalMs'])
        self.assertGreaterEqual(measured['attributes']['sampleIntervalMaxMs'], measured['intervalMs'])
        self.assertEqual(monitor.sample('vm')['reason'], 'guest_discontinuity')
        monitor.reset()
        self.assertIs(monitor.vm, vm)
        self.assertIsNone(monitor.sample('vm')['metrics']['cpuBusyPct'])
        monitor.close()

    def test_guest_disabled_never_connects_and_failures_do_not_leak(self):
        monitor = Monitor()
        with patch('vm_activity.VmCapture') as factory:
            self.assertEqual(monitor.sample('vm')['status'], 'unavailable')
            factory.assert_not_called()
        monitor = Monitor(vm=True)
        vm = capture()
        def broken():
            raise RuntimeError('/private/SECRET_SENTINEL')
        vm.snapshot = broken
        monitor.vm = vm
        result = monitor.sample('vm')
        self.assertEqual(result['status'], 'unavailable')
        self.assertNotIn('SECRET_SENTINEL', json.dumps(result))
        self.assertEqual(monitor.sample('vm')['status'], 'unavailable')


if __name__ == '__main__':
    unittest.main()
