"""Matched host observer trials. Only publish aggregates after both clean exits per round."""
import ctypes as c
import json
import math
import os
import select
import signal
import statistics
import subprocess
import sys
import time
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path

ENGINES = ('python', 'typescript')
DRIVER = Path(__file__).with_name('driver.mjs')
CADENCE = 2.0
PHASE = 0.100
WARMUPS = 4
MAX_REPLY = 1024


class TrialError(Exception):
    """Safe diagnostics only: never include driver messages, paths or identities."""


class Meter:
    def __init__(self):
        self.usage = c.CDLL('/usr/lib/libproc.dylib').proc_pid_rusage
        self.usage.argtypes = (c.c_int, c.c_int, c.c_void_p)
        self.usage.restype = c.c_int
        tb = (c.c_uint32 * 2)()
        if c.CDLL(None).mach_timebase_info(c.byref(tb)) != 0 or not all(tb):
            raise TrialError('Mach timebase unavailable')
        self.seconds_per_tick = tb[0] / tb[1] / 1e9
        # rusage_info_v2: 16-byte UUID then 18 uint64 counters (sys/resource.h).
        self.buffer = (c.c_uint64 * 20)()
        self.previous = {}

    def measure(self, pids):
        ticks = footprint = 0
        b = self.buffer
        for pid in pids:
            if self.usage(pid, 2, c.byref(b)) != 0 or not b[10] or not b[9]:
                raise TrialError('missing process accounting')
            birth, cpu = b[10], b[2] + b[3]
            if pid in self.previous:
                start, last = self.previous[pid]
                if birth != start or cpu < last:
                    raise TrialError('observer identity or CPU counter changed discontinuously')
            self.previous[pid] = birth, cpu
            ticks += cpu
            footprint += b[9]
        return ticks, footprint / 2**20


def read_reply(fd, deadline):
    # Readiness need not imply a complete line. Never block in a buffered readline.
    data = bytearray()
    while len(data) < MAX_REPLY:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            raise TrialError('driver reply timeout')
        chunk = os.read(fd, MAX_REPLY - len(data))
        if not chunk:
            raise TrialError('missing or incomplete driver reply')
        data.extend(chunk)
        if b'\n' in chunk:
            if data.index(b'\n') != len(data) - 1:
                raise TrialError('unsolicited driver output')
            return data
    raise TrialError('driver aggregate exceeded reply limit')


def parse_reply(line, engine, parent):
    value = json.loads(line)
    if not isinstance(value, dict) or value.keys() != {'ms', 'scan', 'readable', 'rows', 'pids'}:
        raise TrialError('invalid aggregate fields')
    for field in ('ms', 'scan'):
        x = value[field]
        if type(x) not in (float, int) or not math.isfinite(x) or x < 0 or (field == 'ms' and not x):
            raise TrialError('invalid driver timing')
    rows, readable = value['rows'], value['readable']
    if (type(rows) is not int or type(readable) is not int or readable <= 0
            or rows != min(200, readable)):
        raise TrialError('incomplete rows or output limit failure')
    ids = value.pop('pids')
    if not isinstance(ids, list) or any(type(p) is not int or not 0 < p < 2**31 for p in ids):
        raise TrialError('invalid observer identifiers')
    pids = frozenset(ids)
    if parent not in pids or len(pids) != (2 if engine == 'python' else 1):
        raise TrialError('incorrect observer process set')
    return pids, value


@contextmanager
def driver(node, engine):
    # A private group lets us reap a hung driver and stop its monitor together.
    p = subprocess.Popen([node, DRIVER, engine, sys.executable], start_new_session=True,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, bufsize=0)
    try:
        yield p
        p.stdin.close()
        if p.wait(timeout=12) != 0:
            raise TrialError('driver exited unsuccessfully')
        os.set_blocking(p.stdout.fileno(), False)
        if p.stdout.read(1) != b'':
            raise TrialError('unexpected driver output or open pipe at shutdown')
    except BaseException:
        with suppress(ProcessLookupError):
            os.killpg(p.pid, signal.SIGKILL)
        p.wait(timeout=2)
        raise
    finally:
        p.stdin.close()
        p.stdout.close()


def request(p, engine):
    fd = p.stdout.fileno()
    if select.select([fd], [], [], 0)[0] or p.stdin.write(b'go\n') != 3:
        raise TrialError('unexpected driver state before request')
    return parse_reply(read_reply(fd, time.monotonic() + 10), engine, p.pid)


def run(node, count, order):
    meter = Meter()
    clients, ids, cold_ms = {}, {}, {}
    samples = {k: [] for k in order}
    with ExitStack() as stack:
        for k in order:
            p = clients[k] = stack.enter_context(driver(node, k))
            ids[k], first = request(p, k)
            if any(os.getpgid(pid) != p.pid for pid in ids[k]):
                raise TrialError('observer outside its driver group')
            meter.measure(ids[k])
            cold_ms[k] = first['ms']
        if not ids['python'].isdisjoint(ids['typescript']):
            raise TrialError('overlapping observer process sets')

        def sample(k):
            current, value = request(clients[k], k)
            if current != ids[k]:
                raise TrialError('observer process set changed')
            _, value['mib'] = meter.measure(current)
            return value

        for _ in range(WARMUPS):
            for k in order:
                sample(k)
        before = {k: meter.measure(ids[k])[0] for k in order}
        start = time.monotonic()
        for i in range(count):
            for j, k in enumerate(order if i % 2 == 0 else order[::-1]):
                due = start + CADENCE * (i + 1) + PHASE * j
                time.sleep(max(0, due - time.monotonic()))
                if time.monotonic() >= due + PHASE:
                    raise TrialError(f'missed {k} phase at pair {i + 1}')
                value = sample(k)
                occupied = time.monotonic() - due
                if occupied >= PHASE or value['ms'] >= PHASE * 1000:
                    raise TrialError(f'{k} phase overrun at pair {i + 1}: {occupied * 1000:.2f} ms')
                samples[k].append(value)
        elapsed = time.monotonic() - start
        ticks = {k: meter.measure(ids[k])[0] - before[k] for k in order}
        if any(cpu <= 0 for cpu in ticks.values()):
            raise TrialError('missing CPU delta')
    return dict(lead=order[0], cold_ms=cold_ms, samples=samples,
                ticks=ticks, seconds_per_tick=meter.seconds_per_tick, elapsed=elapsed)


def stats(values):
    ordered = sorted(values)
    return dict(median=statistics.median(ordered), mean=statistics.mean(ordered),
                p95=ordered[math.ceil(0.95 * len(ordered)) - 1], max=ordered[-1])


def summarize(trials):
    # Pool raw timed observations, never percentiles. Weight CPU by actual elapsed time.
    elapsed = sum(t['elapsed'] for t in trials)
    ticks = {k: sum(t['ticks'][k] for t in trials) for k in ENGINES}
    faster = sum(ts['ms'] < py['ms'] for t in trials
                 for py, ts in zip(t['samples']['python'], t['samples']['typescript'], strict=True))
    result = dict(n=sum(len(t['samples']['python']) for t in trials), elapsed_s=elapsed,
                  faster_ts_requests=faster)
    for k in ENGINES:
        seconds = ticks[k] * trials[0]['seconds_per_tick']
        arm = result[k] = dict(cpu_pct_core=100 * seconds / elapsed)
        for field in ('scan', 'ms', 'mib', 'readable', 'rows'):
            arm[field] = stats(s[field] for t in trials for s in t['samples'][k])

    py, ts = result['python'], result['typescript']
    # Identical clocks and elapsed time cancel; don't round twice at a gate boundary.
    cpu = ticks['typescript'] / ticks['python']
    p95 = ts['ms']['p95'] / py['ms']['p95']
    coverage = ts['readable']['median'] / py['readable']['median']
    extra = ts['mib']['mean'] - py['mib']['mean']
    gates = dict(coverage_within_5pct=0.95 <= coverage <= 1.05,
                 cpu_or_p95_gain_10pct=min(cpu, p95) <= 0.90,
                 cpu_regression_at_most_5pct=cpu <= 1.05,
                 p95_regression_at_most_5pct=p95 <= 1.05,
                 added_mean_mib_at_most_2=extra <= 2)
    result.update(cpu_ratio=cpu, request_p95_ratio=p95, readable_ratio=coverage,
                  added_mean_mib=extra, gates=gates, performance_pass=all(gates.values()))
    return result


def main():
    if len(sys.argv) != 3 or not sys.argv[2].isascii() or not sys.argv[2].isdigit():
        raise TrialError('expected Node executable and pair count')
    node, count = sys.argv[1], int(sys.argv[2])
    if not 2 <= count <= 450 or count % 2:
        raise TrialError('use an even pair count from 2 through 450')
    trials = [run(node, count, order) for order in (ENGINES, ENGINES[::-1])]
    rounds = [dict(first_lead=t['lead'], cold_ms=t['cold_ms'], **summarize([t])) for t in trials]
    pooled = summarize(trials)
    # No pooled result can rescue a failed round. Safety/rate checks are independent.
    repeatable = [metric for metric in ('cpu_ratio', 'request_p95_ratio')
                  if all(r[metric] <= 0.90 for r in rounds)]
    report = dict(cadence_s=CADENCE, phase_ms=PHASE * 1000, warmups=WARMUPS,
                  smoke=count < 60, rounds=rounds, pooled=pooled,
                  repeatable_gains=repeatable,
                  both_rounds_pass=bool(repeatable) and all(r['performance_pass'] for r in rounds))
    print(json.dumps(report, allow_nan=False))


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        main()
    except TrialError as exc:
        sys.exit(f'trial rejected: {exc}')
    except KeyboardInterrupt:
        sys.exit('trial interrupted')
    except (OSError, subprocess.SubprocessError, ValueError, OverflowError, RecursionError):
        sys.exit('trial rejected: invalid reply, system call or driver failure')
