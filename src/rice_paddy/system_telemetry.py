"""Lightweight, zero-dependency host RAM and CPU telemetry (macOS Mach & Linux /proc).

Used for:
1. Live, non-autoscaled 0-100% RAM/CPU pressure gauges in the Rice Paddy HUD.
2. Automatic parallel-worker throttling when host RAM >= 85% so parallel test
   runners (`pytest`, `vitest`, Next.js, Cargo) never swap-thrash the machine.
"""

from __future__ import annotations

import ctypes
import os
import sys
import threading
import time
from dataclasses import asdict, dataclass
from typing import Any

RAM_ELEVATED_PCT = 70.0
RAM_THROTTLE_PCT = 85.0


@dataclass(slots=True)
class HostTelemetry:
    ram_pct: float = 0.0
    ram_used_gb: float = 0.0
    ram_total_gb: float = 0.0
    cpu_pct: float = 0.0
    cpu_cores: int = 1
    memory_pressure: str = "normal"  # "normal" | "elevated" | "high"
    should_throttle_workers: bool = False
    ram_throttle_pct: float = RAM_THROTTLE_PCT
    available: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


# --- macOS Mach kernel bindings (microsecond reads, zero subprocesses) ---
_HOST_VM_INFO64 = 4
_HOST_VM_INFO64_COUNT = 38  # sizeof(vm_statistics64_data_t) / sizeof(integer_t)
_HOST_CPU_LOAD_INFO = 3
_HOST_CPU_LOAD_INFO_COUNT = 4  # user, system, idle, nice


class _VMStatistics64(ctypes.Structure):
    _fields_ = [
        ("free_count", ctypes.c_uint32),
        ("active_count", ctypes.c_uint32),
        ("inactive_count", ctypes.c_uint32),
        ("wire_count", ctypes.c_uint32),
        ("zero_fill_count", ctypes.c_uint64),
        ("reactivations", ctypes.c_uint64),
        ("pageins", ctypes.c_uint64),
        ("pageouts", ctypes.c_uint64),
        ("faults", ctypes.c_uint64),
        ("cow_faults", ctypes.c_uint64),
        ("lookups", ctypes.c_uint64),
        ("hits", ctypes.c_uint64),
        ("purges", ctypes.c_uint64),
        ("purgeable_count", ctypes.c_uint32),
        ("speculative_count", ctypes.c_uint32),
        ("decompressions", ctypes.c_uint64),
        ("compressions", ctypes.c_uint64),
        ("swapins", ctypes.c_uint64),
        ("swapouts", ctypes.c_uint64),
        ("compressor_page_count", ctypes.c_uint32),
        ("throttled_count", ctypes.c_uint32),
        ("external_page_count", ctypes.c_uint32),
        ("internal_page_count", ctypes.c_uint32),
        ("total_uncompressed_pages_in_compressor", ctypes.c_uint64),
    ]


class _HostCPULoadInfo(ctypes.Structure):
    _fields_ = [("cpu_ticks", ctypes.c_uint32 * 4)]  # user, system, idle, nice


_libc_singleton: ctypes.CDLL | None = None
_state_lock = threading.Lock()
_prev_cpu_ticks: tuple[int, int] | None = None  # (busy_ticks, total_ticks)
_cached_sample: tuple[float, HostTelemetry] | None = None


def _get_macos_libc() -> ctypes.CDLL | None:
    global _libc_singleton
    if _libc_singleton is None:
        try:
            libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
            libc.mach_host_self.restype = ctypes.c_uint32
            libc.host_page_size.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_size_t)]
            libc.host_page_size.restype = ctypes.c_int
            libc.host_statistics64.argtypes = [
                ctypes.c_uint32,
                ctypes.c_int,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint32),
            ]
            libc.host_statistics64.restype = ctypes.c_int
            libc.host_statistics.argtypes = [
                ctypes.c_uint32,
                ctypes.c_int,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint32),
            ]
            libc.host_statistics.restype = ctypes.c_int
            libc.sysctlbyname.argtypes = [
                ctypes.c_char_p,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_size_t),
                ctypes.c_void_p,
                ctypes.c_size_t,
            ]
            libc.sysctlbyname.restype = ctypes.c_int
            _libc_singleton = libc
        except Exception:
            return None
    return _libc_singleton


def _read_macos_ram() -> tuple[float, float, float] | None:
    """Return `(used_pct, used_gb, total_gb)` using Mach `host_statistics64`."""
    libc = _get_macos_libc()
    if libc is None:
        return None
    try:
        memsize = ctypes.c_uint64(0)
        sz = ctypes.c_size_t(ctypes.sizeof(memsize))
        if libc.sysctlbyname(b"hw.memsize", ctypes.byref(memsize), ctypes.byref(sz), None, 0) != 0:
            return None
        total_bytes = int(memsize.value)
        if total_bytes <= 0:
            return None

        host = libc.mach_host_self()
        page_size = ctypes.c_size_t(0)
        if libc.host_page_size(host, ctypes.byref(page_size)) != 0 or page_size.value <= 0:
            ps = os.sysconf("SC_PAGE_SIZE")
        else:
            ps = int(page_size.value)

        vm = _VMStatistics64()
        count = ctypes.c_uint32(_HOST_VM_INFO64_COUNT)
        if libc.host_statistics64(host, _HOST_VM_INFO64, ctypes.byref(vm), ctypes.byref(count)) != 0:
            return None

        # Match macOS Activity Monitor "Memory Used": app (internal - purgeable) + wired + compressed
        app_pages = max(0, int(vm.internal_page_count) - int(vm.purgeable_count))
        used_pages = app_pages + int(vm.wire_count) + int(vm.compressor_page_count)
        used_bytes = min(total_bytes, used_pages * ps)
        used_pct = max(0.0, min(100.0, (used_bytes / total_bytes) * 100.0))
        gb = 1024.0 ** 3
        return round(used_pct, 1), round(used_bytes / gb, 2), round(total_bytes / gb, 2)
    except Exception:
        return None


def _read_macos_cpu_ticks() -> tuple[int, int] | None:
    """Return `(busy_ticks, total_ticks)` from Mach `HOST_CPU_LOAD_INFO`."""
    libc = _get_macos_libc()
    if libc is None:
        return None
    try:
        host = libc.mach_host_self()
        info = _HostCPULoadInfo()
        count = ctypes.c_uint32(_HOST_CPU_LOAD_INFO_COUNT)
        if libc.host_statistics(host, _HOST_CPU_LOAD_INFO, ctypes.byref(info), ctypes.byref(count)) != 0:
            return None
        user, system, idle, nice = (int(info.cpu_ticks[i]) for i in range(4))
        busy = user + system + nice
        total = busy + idle
        return busy, total
    except Exception:
        return None


def _read_linux_ram() -> tuple[float, float, float] | None:
    try:
        vals: dict[str, int] = {}
        with open("/proc/meminfo", encoding="utf-8") as fh:
            for line in fh:
                if ":" not in line:
                    continue
                k, rest = line.split(":", 1)
                parts = rest.strip().split()
                if parts and parts[0].isdigit():
                    vals[k] = int(parts[0]) * 1024
        total = vals.get("MemTotal", 0)
        avail = vals.get("MemAvailable", vals.get("MemFree", 0))
        if total <= 0:
            return None
        used = max(0, total - avail)
        used_pct = max(0.0, min(100.0, (used / total) * 100.0))
        gb = 1024.0 ** 3
        return round(used_pct, 1), round(used / gb, 2), round(total / gb, 2)
    except Exception:
        return None


def _read_linux_cpu_ticks() -> tuple[int, int] | None:
    try:
        with open("/proc/stat", encoding="utf-8") as fh:
            first = fh.readline().strip().split()
        if len(first) < 5 or first[0] != "cpu":
            return None
        nums = [int(x) for x in first[1:] if x.isdigit()]
        idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
        total = sum(nums)
        return total - idle, total
    except Exception:
        return None


def _compute_cpu_pct(cores: int) -> float:
    global _prev_cpu_ticks
    ticks = _read_macos_cpu_ticks() if sys.platform == "darwin" else _read_linux_cpu_ticks()
    if ticks is not None:
        busy, total = ticks
        prev = _prev_cpu_ticks
        _prev_cpu_ticks = (busy, total)
        if prev is not None:
            d_busy = busy - prev[0]
            d_total = total - prev[1]
            if d_total > 0 and d_busy >= 0:
                return round(max(0.0, min(100.0, (d_busy / d_total) * 100.0)), 1)
    # Cold-start fallback on first sample before we have a delta
    try:
        load1 = os.getloadavg()[0]
        return round(max(0.0, min(100.0, (load1 / max(1, cores)) * 100.0)), 1)
    except Exception:
        return 0.0


def sample_host_telemetry(
    *,
    ram_throttle_pct: float = RAM_THROTTLE_PCT,
    cache_ttl_seconds: float = 0.5,
) -> HostTelemetry:
    """Return current host RAM and CPU utilization on an absolute 0-100% scale."""
    global _cached_sample
    now = time.monotonic()
    with _state_lock:
        if (
            _cached_sample is not None
            and (now - _cached_sample[0]) < cache_ttl_seconds
            and _cached_sample[1].ram_throttle_pct == ram_throttle_pct
        ):
            return _cached_sample[1]

        cores = max(1, os.cpu_count() or 1)
        ram = _read_macos_ram() if sys.platform == "darwin" else _read_linux_ram()
        cpu_pct = _compute_cpu_pct(cores)

        if ram is None:
            snap = HostTelemetry(
                cpu_pct=cpu_pct,
                cpu_cores=cores,
                ram_throttle_pct=ram_throttle_pct,
                available=False,
            )
        else:
            ram_pct, used_gb, total_gb = ram
            if ram_pct >= ram_throttle_pct:
                pressure = "high"
            elif ram_pct >= RAM_ELEVATED_PCT:
                pressure = "elevated"
            else:
                pressure = "normal"
            snap = HostTelemetry(
                ram_pct=ram_pct,
                ram_used_gb=used_gb,
                ram_total_gb=total_gb,
                cpu_pct=cpu_pct,
                cpu_cores=cores,
                memory_pressure=pressure,
                should_throttle_workers=(ram_pct >= ram_throttle_pct),
                ram_throttle_pct=ram_throttle_pct,
                available=True,
            )
        _cached_sample = (now, snap)
        return snap
