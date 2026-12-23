"""Native counters and identity-checked metadata, without capture lifecycle state."""
import ctypes
import time

from process_commands import CommandReader


class RusageInfo(ctypes.Structure):
    # rusage_info_v6, sys/resource.h: UUID followed by counters and reserved slots.
    _fields_ = [("uuid", ctypes.c_uint8 * 16), ("c", ctypes.c_uint64 * 72)]


class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


class ProcessSampler:
    def __init__(self):
        self.lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        self.lib.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.lib.proc_listallpids.restype = ctypes.c_int
        self.lib.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
        self.lib.proc_pid_rusage.restype = ctypes.c_int
        self.lib.proc_name.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        self.lib.proc_name.restype = ctypes.c_int
        tb = Timebase()
        if ctypes.CDLL("/usr/lib/libSystem.dylib").mach_timebase_info(ctypes.byref(tb)) != 0 or not tb.denom:
            raise RuntimeError("process activity: unavailable Mach timebase")
        self.ns_per_tick = tb.numer / tb.denom
        self.command_reader = None

    def metadata(self, pid, start_id):
        if self.command_reader is None:
            self.command_reader = CommandReader(self.lib, RusageInfo)
        return self.command_reader.read(pid, start_id)

    def snapshot(self):
        start = time.perf_counter_ns()
        capacity = self.lib.proc_listallpids(None, 0) + 256
        if capacity <= 256:
            raise RuntimeError("process activity: cannot enumerate processes")
        pids = (ctypes.c_int * capacity)()
        count = self.lib.proc_listallpids(pids, ctypes.sizeof(pids))
        if count <= 0:
            raise RuntimeError("process activity: process enumeration failed")
        rows, unreadable = {}, []
        # libproc fills the same record on each successful call. Only copied scalars escape.
        info = RusageInfo()
        address, c = ctypes.byref(info), info.c
        read_usage, clock = self.lib.proc_pid_rusage, time.perf_counter_ns
        for index in range(min(count, capacity)):
            pid = pids[index]
            if pid <= 0:
                continue
            t0 = clock()
            result = read_usage(pid, 6, address)
            t1 = clock()
            if result != 0:
                unreadable.append(pid)
                continue
            rows[pid] = {
                "startId": str(c[8]), "atNs": (t0 + t1) // 2,
                "cpuNs": (c[0] + c[1]) * self.ns_per_tick,
                "readBytes": c[16], "writeBytes": c[17], "pageins": c[4],
            }
        return {"startNs": start, "endNs": time.perf_counter_ns(), "listed": min(count, capacity),
                "truncated": count >= capacity, "unreadablePids": unreadable, "processes": rows}
