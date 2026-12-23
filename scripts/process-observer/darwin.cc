#define __STDC_WANT_LIB_EXT1__ 1  // memset_s
#include <node_api.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <time.h>

#include <algorithm>
#include <cerrno>
#include <climits>
#include <cstdint>
#include <cstring>
#include <memory>
#include <new>
#include <string_view>

namespace {
constexpr size_t kStride = 7;
constexpr size_t kMaxArgumentBytes = 1024 * 1024;
constexpr int kMaxArgc = 4096;
constexpr int kKeepArgs = 129;  // The sanitizer needs to know if more than 128 were declared.

napi_value fail(napi_env env) {
  napi_throw_error(env, nullptr, "process observer bridge unavailable");
  return nullptr;
}

#define CHECK_NAPI(call) do { if ((call) != napi_ok) return fail(env); } while (0)

bool usage(int pid, rusage_info_v6& info) {
  // Despite libproc's opaque pointer typedef, the output is the record itself.
  return proc_pid_rusage(pid, RUSAGE_INFO_V6, reinterpret_cast<rusage_info_t*>(&info)) == 0;
}

napi_value scan(napi_env env, napi_callback_info) {
  mach_timebase_info_data_t timebase{};
  if (mach_timebase_info(&timebase) != KERN_SUCCESS || !timebase.denom) return fail(env);

  const int estimate = proc_listallpids(nullptr, 0);
  if (estimate <= 0 || estimate > 1000000) return fail(env);
  const int capacity = estimate + 256;
  std::unique_ptr<int[]> ids(new (std::nothrow) int[capacity]);
  if (!ids) return fail(env);
  const int count = proc_listallpids(ids.get(), static_cast<int>(capacity * sizeof(int)));
  if (count <= 0) return fail(env);
  const int listed = std::min(count, capacity);

  napi_value buffer, data, result;
  void* storage;
  CHECK_NAPI(napi_create_arraybuffer(env, listed * kStride * sizeof(uint64_t), &storage, &buffer));
  auto* words = static_cast<uint64_t*>(storage);
  size_t used = 0;
  int unreadable = 0;
  rusage_info_v6 info{};
  for (int i = 0; i < listed; ++i) {
    const int pid = ids[i];
    if (pid <= 0) continue;
    const uint64_t before = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    if (!usage(pid, info)) {
      ++unreadable;
      continue;
    }
    const uint64_t after = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    const auto ticks = static_cast<__uint128_t>(info.ri_user_time) + info.ri_system_time;
    words[used++] = pid;
    words[used++] = info.ri_proc_start_abstime;
    words[used++] = before + (after - before) / 2;
    words[used++] = static_cast<uint64_t>(ticks * timebase.numer / timebase.denom);
    words[used++] = info.ri_diskio_bytesread;
    words[used++] = info.ri_diskio_byteswritten;
    words[used++] = info.ri_pageins;
  }

  CHECK_NAPI(napi_create_typedarray(env, napi_biguint64_array, used, buffer, 0, &data));
  CHECK_NAPI(napi_create_object(env, &result));
  CHECK_NAPI(napi_set_named_property(env, result, "data", data));
  const char* fields[] = {"listed", "unreadable", "scanTruncated"};
  const int values[] = {listed, unreadable, count >= capacity};
  for (int i = 0; i < 3; ++i) {
    napi_value value;
    CHECK_NAPI(napi_create_int32(env, values[i], &value));
    CHECK_NAPI(napi_set_named_property(env, result, fields[i], value));
  }
  return result;
}

const char* identityError(int pid, uint64_t start) {
  rusage_info_v6 info{};
  if (!usage(pid, info)) return errno == ESRCH || errno == ENOENT ? "exited" : "unavailable";
  return info.ri_proc_start_abstime == start ? nullptr : "pid-reused";
}

// The kernel buffer also contains the environment. Only bounded views of declared
// arguments may be copied into JS, and only after a successful identity recheck.
struct Arguments {
  size_t capacity = 0;
  std::unique_ptr<char[]> bytes;
  std::string_view values[kKeepArgs];
  int count = 0;

  ~Arguments() {
    if (bytes) memset_s(bytes.get(), capacity, 0, capacity);
  }

  bool read(int pid) {
    int mib[] = {CTL_KERN, KERN_PROCARGS2, pid};
    if (sysctl(mib, 3, nullptr, &capacity, nullptr, 0) != 0 ||
        capacity <= sizeof(int) || capacity >= kMaxArgumentBytes) return false;
    // exec can grow the block without changing process start time. XNU may
    // return its tail as a successful full-buffer read. Require a spare byte.
    ++capacity;
    bytes.reset(new (std::nothrow) char[capacity]);
    if (!bytes) return false;
    size_t size = capacity;
    if (sysctl(mib, 3, bytes.get(), &size, nullptr, 0) != 0 ||
        size <= sizeof(int) || size >= capacity) return false;

    int argc;
    std::memcpy(&argc, bytes.get(), sizeof(argc));
    if (argc < 1 || argc > kMaxArgc) return false;
    std::string_view payload(bytes.get() + sizeof(argc), size - sizeof(argc));
    const size_t pathEnd = payload.find('\0');
    if (pathEnd == std::string_view::npos || pathEnd == 0) return false;

    // Darwin arm64 aligns the executable path to a word *after* the argc header.
    // Skipping arbitrary NULs here would swallow empty argv[0] and expose env[0].
    constexpr size_t word = sizeof(uintptr_t);
    const size_t offset = (pathEnd + word) & ~(word - 1);
    if (offset >= payload.size()) return false;
    for (size_t i = pathEnd + 1; i < offset; ++i) {
      if (payload[i] != '\0') return false;
    }
    payload.remove_prefix(offset);
    for (int i = 0; i < argc; ++i) {
      const size_t end = payload.find('\0');
      if (end == std::string_view::npos) return false;
      if (i < kKeepArgs) values[i] = payload.substr(0, end);
      payload.remove_prefix(end + 1);
    }
    count = std::min(argc, kKeepArgs);
    return true;
  }
};

napi_value metadata(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value inputs[3];
  CHECK_NAPI(napi_get_cb_info(env, info, &argc, inputs, nullptr, nullptr));
  if (argc != 2) return fail(env);
  double number;
  uint64_t start;
  bool exact;
  CHECK_NAPI(napi_get_value_double(env, inputs[0], &number));
  CHECK_NAPI(napi_get_value_bigint_uint64(env, inputs[1], &start, &exact));
  if (!exact || !(number >= 1 && number <= INT_MAX) || static_cast<int>(number) != number) {
    return fail(env);
  }
  const int pid = static_cast<int>(number);
  napi_value name, argv, status, result;
  CHECK_NAPI(napi_get_null(env, &name));
  argv = name;
  const char* state = identityError(pid, start);
  if (!state) {
    char text[1024]{};
    const int length = proc_name(pid, text, sizeof(text));
    Arguments args;
    const bool captured = args.read(pid);
    state = identityError(pid, start);
    if (!state) {
      constexpr auto allowed = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.+@-";
      if (length > 0 && length <= 128 &&
          std::string_view(text, length).find_first_not_of(allowed) == std::string_view::npos) {
        CHECK_NAPI(napi_create_string_utf8(env, text, length, &name));
      }
      if (captured) {
        CHECK_NAPI(napi_create_array_with_length(env, args.count, &argv));
        for (int i = 0; i < args.count; ++i) {
          napi_value value;
          const auto arg = args.values[i];
          CHECK_NAPI(napi_create_string_utf8(env, arg.data(), arg.size(), &value));
          CHECK_NAPI(napi_set_element(env, argv, i, value));
        }
      }
      state = captured ? "captured" : "unavailable";
    }
  }
  CHECK_NAPI(napi_create_string_utf8(env, state, NAPI_AUTO_LENGTH, &status));
  CHECK_NAPI(napi_create_object(env, &result));
  CHECK_NAPI(napi_set_named_property(env, result, "status", status));
  CHECK_NAPI(napi_set_named_property(env, result, "name", name));
  CHECK_NAPI(napi_set_named_property(env, result, "argv", argv));
  return result;
}
}  // namespace

NAPI_MODULE_INIT() {
  napi_value scanFn, metadataFn;
  CHECK_NAPI(napi_create_function(env, "scan", NAPI_AUTO_LENGTH, scan, nullptr, &scanFn));
  CHECK_NAPI(napi_create_function(env, "metadata", NAPI_AUTO_LENGTH, metadata, nullptr, &metadataFn));
  CHECK_NAPI(napi_set_named_property(env, exports, "scan", scanFn));
  CHECK_NAPI(napi_set_named_property(env, exports, "metadata", metadataFn));
  return exports;
}
