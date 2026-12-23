"""Read-only stdlib panel observer. Node owns pacing; one request at a time."""
import json
import os
import re
import signal
import sys
import time
from collections import OrderedDict
from datetime import datetime, timezone

from process_sampler import ProcessSampler

MAX_BYTES = 256 * 1024
NAME = re.compile(r"[A-Za-z0-9_.+@-]{1,128}\Z")


def source(kind):
    return dict(id=kind, status='measured', reason=None, observedAt=datetime.now(timezone.utc).isoformat(),
                ageMs=0, intervalMs=None, collectionMs=0, cadenceMs=5000 if kind == 'vm' else 2000,
                missedTicks=0, coverage='Readable processes only; processes between scans are not observed',
                metrics={}, units={}, attributes={}, truncated=0, observerPids=[os.getpid(), os.getppid()])


def safe_name(value):
    return value if isinstance(value, str) and NAME.fullmatch(value) else None


class ProcessMonitor:
    def __init__(self, sampler):
        self.sampler = sampler
        self.previous = None
        self.metadata = OrderedDict()

    def reset(self):
        self.previous = None

    def sample(self):
        started = time.perf_counter_ns()
        current = self.sampler.snapshot()
        previous = self.previous
        self.previous = current
        old = previous['processes'] if previous else {}
        result = source('processes')
        # Rank all identities before paying for argv, command sanitization and I/O rates.
        processes = current['processes']
        observers = result['observerPids']
        ranked, observer_rates = [], []
        for pid, b in processes.items():
            a = old.get(pid)
            interval = b['atNs'] - a['atNs'] if a else 0
            if (interval > 0 and a['startId'] == b['startId'] and b['cpuNs'] >= a['cpuNs']
                    and b['readBytes'] >= a['readBytes'] and b['writeBytes'] >= a['writeBytes']
                    and b['pageins'] >= a['pageins']):
                cpu = (b['cpuNs'] - a['cpuNs']) * 100 / interval
                ranked.append((-cpu, pid, interval))
                if pid in observers:
                    observer_rates.append(cpu)
            else:
                ranked.append((1, pid, 0))  # Unknown follows measured zero; PID breaks ties.
        ranked.sort()
        rows = []
        for score, pid, interval in ranked[:200]:
            b = processes[pid]
            key = (pid, b['startId'])
            metadata = self.metadata.get(key)
            if metadata is None:
                metadata = self.sampler.metadata(*key)
                self.metadata[key] = metadata
                if len(self.metadata) > 1024:
                    self.metadata.popitem(last=False)
            else:
                self.metadata.move_to_end(key)
            a = old.get(pid)
            rows.append(dict(pid=pid, startId=b['startId'], name=safe_name(metadata['process']),
                             commandLine=metadata['commandLine'], commandStatus=metadata['commandStatus'],
                             cpuPct=-score if interval else None,
                             readBytesPerSec=(b['readBytes'] - a['readBytes']) * 1e9 / interval if interval else None,
                             writeBytesPerSec=(b['writeBytes'] - a['writeBytes']) * 1e9 / interval if interval else None,
                             intervalMs=interval / 1e6 if interval else None, observer=pid in observers))
        result['processes'] = rows
        result['truncated'] = len(processes) - len(rows)
        result['attributes'] = dict(listed=current['listed'], readable=len(processes),
                                    unreadable=len(current['unreadablePids']), scanTruncated=int(current['truncated']))
        result['metrics'] = {'observerCpuPct': sum(observer_rates) if observer_rates else None}
        result['units'] = {'observerCpuPct': 'percent of one core'}
        result['intervalMs'] = max(0, (current['endNs'] - previous['endNs']) / 1e6) if previous else None
        result['collectionMs'] = (time.perf_counter_ns() - started) / 1e6
        return result


class Monitor:
    def __init__(self, vm=False):
        self.vm_enabled = vm
        self.processes = None
        self.vm = None
        self.vm_previous = None
        self.failed = set()

    def reset(self):
        if self.processes:
            self.processes.reset()
        self.vm_previous = None

    def sample(self, kind):
        started = time.perf_counter_ns()
        try:
            if kind in self.failed:
                raise RuntimeError()
            if kind == 'processes':
                if self.processes is None:
                    self.processes = ProcessMonitor(ProcessSampler())
                return self.processes.sample()
            if not self.vm_enabled:
                raise RuntimeError()
            from vm_activity import VmCapture, _interval
            result = source(kind)
            if self.vm is None:
                # Own the transport before initialization so SIGTERM cleanup also
                # closes a guest connection interrupted during its handshake.
                self.vm = VmCapture.__new__(VmCapture)
                self.vm.__init__()
            current = self.vm.snapshot()
            previous = self.vm_previous
            self.vm_previous = current
            guest = current['guest']
            result['observerPids'] = [os.getpid(), os.getppid(), self.vm.hostObserverPid]
            result['coverage'] = 'Guest snapshot-end intervals; host and guest clocks are not aligned'
            result['attributes'] = dict(clockDomain='guest-monotonic', clockTicks=guest['clockTicks'],
                                        tickResolutionMs=1000 / guest['clockTicks'], cores=guest['cpuCount'],
                                        guestObserverPid=guest['observerPid'],
                                        containerStatus=self.vm.hello['containerStatus'],
                                        unreadable=len(guest['unreadablePids']))
            result['attributes']['hostRpcMs'] = (current['hostReceiveNs'] - current['hostSendNs']) / 1e6
            result['attributes']['guestScanMs'] = (guest['endNs'] - guest['startNs']) / 1e6
            result['metrics'] = dict(cpuBusyPct=None, observerCpuPct=None)
            result['units'] = dict(cpuBusyPct='percent of guest capacity', observerCpuPct='percent of one core')
            result['containers'] = []
            if previous:
                interval = _interval(previous, current, previous['hostReceiveNs'], current['hostReceiveNs'], self.vm.hello['containers'])
                result['status'] = interval['status']
                result['reason'] = 'guest_discontinuity' if interval['status'] != 'measured' else None
                result['attributes']['coverageGaps'] = len(interval['coverage']['gaps'])
                result['intervalMs'] = interval.get('sampleIntervalMs')
                bounds = interval.get('sampleIntervalMsBounds')
                result['attributes']['sampleIntervalMinMs'] = bounds[0] if bounds else None
                result['attributes']['sampleIntervalMaxMs'] = bounds[1] if bounds else None
                result['metrics']['cpuBusyPct'] = interval['system']['busyPct'] if interval['system'] else None
                result['metrics']['observerCpuPct'] = sum(r['cpuPct'] for r in interval['observer']) if interval['observer'] else None
                containers = [dict(id=r['containerId'], name=safe_name(r['containerName']), cpuPct=r['cpuPct'],
                                   readBytesPerSec=r['readBytesPerSecond'], writeBytesPerSec=r['writeBytesPerSecond'],
                                   memoryBytes=r['memoryBytes']) for r in interval['cgroups'] if r['containerId']]
                containers.sort(key=lambda r: -(r['cpuPct'] if r['cpuPct'] is not None else -1))
                result['containers'] = containers[:100]
                result['truncated'] = max(0, len(containers) - 100)
        except Exception:
            self.failed.add(kind)
            if kind == 'vm' and self.vm:
                self.vm.close()
            result = source(kind)
            result.update(status='unavailable', reason=kind + '_unavailable', observedAt=None, ageMs=None)
        result['collectionMs'] = (time.perf_counter_ns() - started) / 1e6
        return result

    def close(self):
        if self.vm:
            self.vm.close()


def bounded_reply(value):
    # Reserve framing space and count removed rows, not repeated whole inventories.
    line = json.dumps(value, separators=(',', ':'), ensure_ascii=True, allow_nan=False)
    size = len(line)
    if size <= MAX_BYTES - 17 * 1024:
        return line + '\n'
    rows = value.get('processes') or value.get('containers')
    while size > MAX_BYTES - 17 * 1024:
        if not rows:
            return '{"version":1,"ok":false,"error":"response_too_large"}\n'
        removed = rows.pop()
        size -= len(json.dumps(removed, separators=(',', ':'), ensure_ascii=True, allow_nan=False)) + (1 if rows else 0)
        digits = len(str(value['truncated']))
        value['truncated'] += 1
        size += len(str(value['truncated'])) - digits
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True, allow_nan=False) + '\n'


def serve(stdin=None, stdout=None, monitor=None):
    stdin = sys.stdin if stdin is None else stdin
    stdout = sys.stdout if stdout is None else stdout
    monitor = Monitor('--vm' in sys.argv) if monitor is None else monitor
    def emit(value):
        stdout.write(bounded_reply(value))
        stdout.flush()
    try:
        emit(dict(version=1, ready=True, observerPid=os.getpid()))
        while True:
            line = stdin.readline(4097)
            if not line:
                break
            if len(line) > 4096 or not line.endswith('\n'):
                emit(dict(version=1, ok=False, error='invalid_request'))
                break
            try:
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ValueError()
                if request.get('op') == 'reset':
                    monitor.reset()
                    emit(dict(version=1, ok=True))
                elif request.get('op') == 'sample' and request.get('source') in ('processes', 'vm'):
                    result = monitor.sample(request['source'])
                    result.update(version=1, ok=True)
                    emit(result)
                else:
                    raise ValueError()
            except (ValueError, TypeError):
                emit(dict(version=1, ok=False, error='invalid_request'))
    finally:
        monitor.close()


if __name__ == '__main__':
    def stop(_signal, _frame):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop)
    try:
        serve()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
