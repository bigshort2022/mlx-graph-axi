"""Native argv metadata. Raw argv/environment buffers never enter reports."""
import ctypes
import errno
import re
import shlex
import struct
import time

REDACTED = "<redacted>"
_NAME = re.compile(r"[A-Za-z0-9_.+@-]{1,128}\Z")
_MODULE = re.compile(r"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\Z", re.ASCII)
_OPTION = re.compile(r"--[A-Za-z][A-Za-z0-9_-]{0,63}\Z|-[A-Za-z]\Z")
_PYTHON = re.compile(r"(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)\Z")
_SCRIPTS = (".py", ".pyw", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".sh", ".bash", ".zsh", ".rb", ".pl")
_PREFIX_FLAGS = {"-u", "-B", "-E", "-I", "-O", "-OO", "-s", "-S", "-q", "-v", "--no-warnings", "--expose-gc"}
_PREFIX_VALUES = {"-W", "-X", "--check-hash-based-pycs", "-r", "--require", "--import", "--loader", "--experimental-loader"}


def _basename(value):
    name = value.rsplit("/", 1)[-1]
    return name if _NAME.fullmatch(name) else REDACTED


def sanitize_command(argv):
    """Retain identity and option names only; unknown values default to redacted."""
    if not argv:
        return None
    executable = _basename(argv[0])
    python = _PYTHON.fullmatch(executable) is not None
    interpreter = python or executable in {"node", "nodejs", "bun", "deno", "sh", "bash", "zsh", "fish", "ruby", "perl"}
    out = [executable]
    entry, pending, options = interpreter, None, True
    for arg in argv[1:128]:
        if pending:
            out.append(arg if pending == "module" and _MODULE.fullmatch(arg) and len(arg) <= 128 else REDACTED)
            pending = None
            continue
        if not options:
            out.append(REDACTED)
            continue
        if entry and python and arg.startswith("-m") and not arg.startswith("--"):
            out.append("-m")
            if arg == "-m":
                pending = "module"
            else:
                module = arg[2:]
                out.append(module if _MODULE.fullmatch(module) and len(module) <= 128 else REDACTED)
            entry = False
            continue
        python_inline = python and arg.startswith("-c")
        node_inline = executable in {"node", "nodejs", "bun", "deno"} and (
            arg in {"--eval", "--print"} or arg.startswith(("--eval=", "--print=")) or
            (arg.startswith(("-e", "-p")) and not arg.startswith("--")))
        shell_inline = executable in {"sh", "bash", "zsh", "fish"} and arg.startswith("-") and not arg.startswith("--") and "c" in arg
        if entry and (python_inline or node_inline or shell_inline):
            out.append("<inline-code>")
            entry = False
            continue
        if arg == "--":
            out.append(arg)
            options, entry = False, False
        elif arg.startswith("-"):
            name, separator, _ = arg.partition("=")
            out.append(name + ("=" + REDACTED if separator else "") if _OPTION.fullmatch(name) or (entry and name in _PREFIX_FLAGS) else REDACTED)
            if entry and name in _PREFIX_VALUES and not separator:
                pending = "value"
            elif entry and name not in _PREFIX_FLAGS and not separator:
                entry = False
        else:
            name = _basename(arg)
            out.append(name if entry and name.endswith(_SCRIPTS) else REDACTED)
            entry = False
    if len(argv) > 128:
        out.append("<truncated>")
    command = shlex.join(out)
    return command if len(command) <= 4096 else command[:4080] + "<truncated>"


def parse_procargs(data):
    """KERN_PROCARGS2: argc, executable path, padding, argc NUL-terminated argv strings; ignore environment."""
    if len(data) < 5:
        raise ValueError("invalid process argument layout")
    argc = struct.unpack_from("=i", data)[0]
    if not 1 <= argc <= 4096:
        raise ValueError("invalid process argument count")
    offset = data.find(b"\0", 4)
    if offset < 0:
        raise ValueError("missing process executable terminator")
    offset += 1
    while offset < len(data) and data[offset] == 0:
        offset += 1
    argv = []
    for _ in range(argc):
        end = data.find(b"\0", offset)
        if end < 0:
            raise ValueError("truncated process arguments")
        argv.append(data[offset:end].decode("utf-8", "replace"))
        offset = end + 1
    return argv


class CommandReader:
    def __init__(self, lib, rusage_type):
        self.lib, self.rusage_type = lib, rusage_type
        self.system = ctypes.CDLL("/usr/lib/libSystem.dylib")
        self.system.sysctl.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p,
                                      ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
        self.system.sysctl.restype = ctypes.c_int

    def _identity(self, pid):
        info = self.rusage_type()
        if self.lib.proc_pid_rusage(pid, 6, ctypes.byref(info)) != 0:
            return None, "exited" if ctypes.get_errno() in (errno.ESRCH, errno.ENOENT) else "unavailable"
        return str(info.c[8]), "captured"

    def _command(self, pid):
        mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2, pid
        size = ctypes.c_size_t()
        if self.system.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or not 0 < size.value <= 1024 * 1024:
            return None
        buf = ctypes.create_string_buffer(size.value)
        if self.system.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0 or size.value > len(buf):
            return None
        try:
            return sanitize_command(parse_procargs(buf.raw[:size.value]))
        except ValueError:
            return None

    def read(self, pid, start_id):
        result = {"pid": pid, "startId": start_id, "process": None, "commandLine": None,
                  "commandStatus": "unavailable", "observedNs": time.perf_counter_ns()}
        identity, status = self._identity(pid)
        if identity != start_id:
            result["commandStatus"] = "pid-reused" if identity is not None else status
            return result
        buf = ctypes.create_string_buffer(1024)
        name = buf.value.decode("utf-8", "replace") if self.lib.proc_name(pid, buf, len(buf)) > 0 else None
        command = self._command(pid)
        identity, status = self._identity(pid)
        if identity == start_id:
            result.update(process=name, commandLine=command, commandStatus="captured" if command is not None else "unavailable")
        else:
            result["commandStatus"] = "pid-reused" if identity is not None else status
        return result
