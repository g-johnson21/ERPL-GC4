"""Real-time setup of the scan process, best effort and reported
(ARCHITECTURE section 4.2).

    sched   SCHED_FIFO for the scan thread (os.sched_setscheduler)
    mlock   mlockall(MCL_CURRENT | MCL_FUTURE): no page of the scan process is
            ever swapped out or faulted in late
    gc      Python's cyclic collector off after start-up, run by hand at a
            safe point (GcPolicy)

Each step reports one string in the dict setup() returns, which goes to the
log, to `hello.rt` and to telemetry `scan.rt`:

    "fifo:40" | "ok" | "manual"                 it worked
    "off: not linux" | "off: --no-rt"           it was not tried
    "failed: PermissionError: ..."              it was tried and refused

None of it is fatal. A controller that cannot get SCHED_FIFO (not root, no
CAP_SYS_NICE) still runs, and says so.

WHEN TO CALL
    Linux applies a scheduling policy to the calling thread, and threads
    created afterwards inherit it. So setup() is called on the thread that
    will scan, AFTER the I/O, black-box, comms and worker threads exist: they
    stay at normal priority and cannot sit ahead of the scan.
"""
import gc as _gc
import sys
import time

# 40 sits above every normal thread and below the kernel's interrupt threads
# (50 on a PREEMPT_RT kernel, which NI Linux Real-Time is), so a network or
# DAQ interrupt is still serviced promptly. Unverified on the cRIO (0.6).
DEFAULT_PRIORITY = 40

MCL_CURRENT = 1
MCL_FUTURE = 2

GC_INTERVAL_S = 30.0


def _fail(exc):
    return "failed: %s: %s" % (type(exc).__name__, exc)


def set_scheduler(priority, os_mod=None):
    import os
    os_mod = os_mod or os
    try:
        os_mod.sched_setscheduler(0, os_mod.SCHED_FIFO, os_mod.sched_param(int(priority)))
    except (OSError, AttributeError, ValueError) as exc:
        return _fail(exc)
    return "fifo:%d" % int(priority)


def lock_memory(ctypes_mod=None):
    try:
        if ctypes_mod is None:
            import ctypes as ctypes_mod
        libc = ctypes_mod.CDLL(None, use_errno=True)
        if libc.mlockall(MCL_CURRENT | MCL_FUTURE) != 0:
            err = ctypes_mod.get_errno()
            import os
            return "failed: mlockall errno %d (%s)" % (err, os.strerror(err))
    except Exception as exc:          # no libc, no mlockall: report, carry on
        return _fail(exc)
    return "ok"


class GcPolicy(object):
    """The cyclic collector, off, with an explicit collection at a safe point.

    A collection pauses every thread for as long as the heap takes to walk
    (milliseconds once the script engine holds a few thousand objects), which
    is unacceptable inside a scan and harmless while the stand is disarmed and
    idle. So: start-up collects once, freezes the survivors (they are never
    walked again) and turns the collector off; afterwards maybe_collect() runs
    one only when `idle`, and at most once every `interval_s`.

    Reference counting still frees everything that is not in a cycle. What
    never gets collected while armed is cyclic garbage, which the engine does
    not make at a rate that matters over one test; the disarmed windows
    between tests clear it. Duration of every collection is measured and
    reported.
    """

    def __init__(self, interval_s=GC_INTERVAL_S, gc_mod=_gc, clock=time.monotonic):
        self.gc = gc_mod
        self.interval_s = float(interval_s)
        self.clock = clock
        self.manual = False
        self.runs = 0
        self.last_ms = None
        self.max_ms = 0.0
        self._last_run = None

    def take_over(self):
        """After start-up: collect, freeze, switch the collector off."""
        self.gc.collect()
        freeze = getattr(self.gc, "freeze", None)
        if freeze is not None:
            freeze()
        self.gc.disable()
        self.manual = True
        self._last_run = self.clock()

    def maybe_collect(self, idle):
        """Called once per scan. True if it collected."""
        if not self.manual or not idle:
            return False
        now = self.clock()
        if self._last_run is not None and now - self._last_run < self.interval_s:
            return False
        t0 = time.perf_counter()
        self.gc.collect()
        ms = (time.perf_counter() - t0) * 1000.0
        self._last_run = now
        self.runs += 1
        self.last_ms = round(ms, 3)
        self.max_ms = max(self.max_ms, ms)
        return True

    def stats(self):
        return {"gcRuns": self.runs, "gcLastMs": self.last_ms, "gcMaxMs": round(self.max_ms, 3)}


def setup(priority=DEFAULT_PRIORITY, enabled=True, gc_mode="auto", platform=None,
          os_mod=None, ctypes_mod=None, policy=None):
    """Apply what this platform allows. Returns (state, policy):

    state   {"sched", "mlock", "gc"}, strings as described at the top
    policy  the GcPolicy to call each scan, or None when GC was left alone

    gc_mode: "auto" takes over only on Linux with RT on; "manual" forces it
    (development, to measure the policy off Linux); "keep" never does.
    """
    platform = platform or sys.platform
    linux = platform.startswith("linux")
    if not enabled:
        why = "off: --no-rt"
        return {"sched": why, "mlock": why, "gc": "auto (cyclic collector left on)"}, None
    if linux:
        state = {"sched": set_scheduler(priority, os_mod), "mlock": lock_memory(ctypes_mod)}
    else:
        why = "off: not linux (%s)" % platform
        state = {"sched": why, "mlock": why}
    take = gc_mode == "manual" or (gc_mode == "auto" and linux)
    if take:
        policy = policy or GcPolicy()
        policy.take_over()
        state["gc"] = "manual (interval %gs)" % policy.interval_s
        return state, policy
    state["gc"] = "auto (cyclic collector left on)" if linux or gc_mode == "keep" \
        else "off: not linux (%s), cyclic collector left on" % platform
    return state, None
