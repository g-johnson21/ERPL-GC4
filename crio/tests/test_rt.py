"""Real-time setup reporting (controller/rt.py) and the GC policy."""
import sys
import unittest

from controller import rt
from controller.scan import Scan
from controller.stand import Stand
from tests.helpers import FakeClock, RecordingIO, make_valves


class FakeGc(object):
    def __init__(self):
        self.calls = []

    def collect(self):
        self.calls.append("collect")

    def freeze(self):
        self.calls.append("freeze")

    def disable(self):
        self.calls.append("disable")


class FakeOs(object):
    SCHED_FIFO = 1

    def __init__(self, error=None):
        self.error = error
        self.set = None

    def sched_param(self, p):
        return p

    def sched_setscheduler(self, pid, policy, param):
        if self.error:
            raise self.error
        self.set = (pid, policy, param)


class FakeLibc(object):
    def __init__(self, result=0):
        self.result = result
        self.arg = None

    def mlockall(self, flags):
        self.arg = flags
        return self.result


class FakeCtypes(object):
    def __init__(self, libc):
        self.libc = libc

    def CDLL(self, name, use_errno=False):
        return self.libc

    def get_errno(self):
        return 1


class SetupReportTests(unittest.TestCase):
    def test_off_linux_every_step_says_so_and_changes_nothing(self):
        gcm = FakeGc()
        state, policy = rt.setup(platform="win32", policy=rt.GcPolicy(gc_mod=gcm))
        self.assertIn("not linux", state["sched"])
        self.assertIn("not linux", state["mlock"])
        self.assertIn("not linux", state["gc"])
        self.assertIsNone(policy)
        self.assertEqual(gcm.calls, [])

    def test_no_rt_skips_everything(self):
        gcm = FakeGc()
        state, policy = rt.setup(enabled=False, platform="linux", policy=rt.GcPolicy(gc_mod=gcm))
        self.assertEqual(state["sched"], "off: --no-rt")
        self.assertEqual(state["mlock"], "off: --no-rt")
        self.assertIsNone(policy)
        self.assertEqual(gcm.calls, [])

    def test_linux_success_reports_each_step_and_takes_over_gc(self):
        fos, libc, gcm = FakeOs(), FakeLibc(0), FakeGc()
        state, policy = rt.setup(priority=33, platform="linux", os_mod=fos, ctypes_mod=FakeCtypes(libc),
                                 policy=rt.GcPolicy(gc_mod=gcm))
        self.assertEqual(state["sched"], "fifo:33")
        self.assertEqual(fos.set, (0, 1, 33))
        self.assertEqual(state["mlock"], "ok")
        self.assertEqual(libc.arg, rt.MCL_CURRENT | rt.MCL_FUTURE)
        self.assertTrue(state["gc"].startswith("manual"))
        self.assertEqual(gcm.calls, ["collect", "freeze", "disable"])
        self.assertIs(policy.manual, True)

    def test_linux_refusals_are_reported_with_the_reason_and_are_not_fatal(self):
        fos = FakeOs(error=PermissionError(1, "Operation not permitted"))
        state, policy = rt.setup(platform="linux", os_mod=fos, ctypes_mod=FakeCtypes(FakeLibc(-1)),
                                 policy=rt.GcPolicy(gc_mod=FakeGc()))
        self.assertTrue(state["sched"].startswith("failed: PermissionError"))
        self.assertIn("not permitted", state["sched"])
        self.assertTrue(state["mlock"].startswith("failed: mlockall errno 1"))
        self.assertIsNotNone(policy)          # GC is independent of the privileges

    def test_gc_keep_leaves_the_collector_alone_even_on_linux(self):
        gcm = FakeGc()
        state, policy = rt.setup(platform="linux", gc_mode="keep", os_mod=FakeOs(),
                                 ctypes_mod=FakeCtypes(FakeLibc()), policy=rt.GcPolicy(gc_mod=gcm))
        self.assertIsNone(policy)
        self.assertEqual(gcm.calls, [])

    @unittest.skipIf(sys.platform.startswith("linux"), "the real calls are only a no-op off Linux")
    def test_the_real_call_off_linux_is_a_reported_no_op(self):
        state, policy = rt.setup()
        self.assertIn("not linux", state["sched"])
        self.assertIsNone(policy)


class GcPolicyTests(unittest.TestCase):
    def policy(self, interval=30.0):
        self.clock = FakeClock(100.0)
        self.gcm = FakeGc()
        p = rt.GcPolicy(interval, gc_mod=self.gcm, clock=self.clock)
        p.take_over()
        self.gcm.calls.clear()
        return p

    def test_never_collects_before_take_over(self):
        p = rt.GcPolicy(gc_mod=FakeGc())
        self.assertFalse(p.maybe_collect(True))

    def test_collects_only_when_idle_and_at_most_once_per_interval(self):
        p = self.policy(30.0)
        self.clock.t += 31
        self.assertFalse(p.maybe_collect(False), "collected while the stand was busy")
        self.assertEqual(self.gcm.calls, [])
        self.assertTrue(p.maybe_collect(True))
        self.assertEqual(self.gcm.calls, ["collect"])
        self.clock.t += 29
        self.assertFalse(p.maybe_collect(True), "collected again inside the interval")
        self.clock.t += 2
        self.assertTrue(p.maybe_collect(True))
        self.assertEqual(p.runs, 2)

    def test_duration_is_measured_and_reported(self):
        p = self.policy()
        self.clock.t += 31
        p.maybe_collect(True)
        st = p.stats()
        self.assertEqual(st["gcRuns"], 1)
        self.assertIsNotNone(st["gcLastMs"])
        self.assertGreaterEqual(st["gcMaxMs"], st["gcLastMs"])

    def test_the_scan_collects_between_scans_only_when_disarmed_and_idle(self):
        clock = FakeClock(1000.0)
        stand = Stand(make_valves(), clock, lambda: 0.0)
        gcm = FakeGc()
        policy = rt.GcPolicy(1.0, gc_mod=gcm, clock=clock)
        policy.take_over()
        gcm.calls.clear()
        scan = Scan(RecordingIO(), stand, __import__("queue").Queue(), _Sink(), hz=100, clock=clock,
                    sleep=clock.sleep, gc_policy=policy, rt_info=lambda: dict({"sched": "x"}, **policy.stats()))
        clock.t += 2
        stand.set_armed(True, "t", clock())
        scan.scan_once()
        self.assertEqual(gcm.calls, [], "collected while armed")
        stand.set_armed(False, "t", clock())
        scan.scan_once()
        self.assertEqual(gcm.calls, ["collect"])
        # What it measured is in the telemetry frame's scan.rt.
        rt_info = scan.frame()["scan"]["rt"]
        self.assertEqual(rt_info["sched"], "x")
        self.assertEqual(rt_info["gcRuns"], 1)


class _Sink(object):
    def reply(self, conn, msg):
        pass

    def event(self, msg):
        pass

    def telemetry(self, frame):
        pass


if __name__ == "__main__":
    unittest.main()
