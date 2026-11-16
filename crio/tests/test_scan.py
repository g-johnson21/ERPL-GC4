import queue
import threading
import unittest

from controller.scan import PHASES, Scan, ScanTimer
from controller.stand import Stand
from tests.helpers import FakeClock, RecordingIO, make_valves


class FakeOutbox(object):
    def __init__(self):
        self.replies, self.events, self.frames = [], [], []

    def reply(self, conn, msg):
        self.replies.append((conn, msg))

    def event(self, msg):
        self.events.append(msg)

    def telemetry(self, frame):
        self.frames.append(frame)


def make_scan(hz=100, telemetry_hz=50, clock=None):
    clock = clock or FakeClock()
    stand = Stand(make_valves(), clock, lambda: 1.7e9)
    outbox = FakeOutbox()
    inbox = queue.Queue()
    scan = Scan(RecordingIO(readings={"PT1": 1.0}), stand, inbox, outbox, hz=hz,
                telemetry_hz=telemetry_hz, clock=clock, wall=lambda: 1.7e9, sleep=clock.sleep)
    return scan, stand, inbox, outbox, clock


class ScanTimerTests(unittest.TestCase):
    def test_steady_scans_report_the_nominal_period_and_no_jitter(self):
        t = ScanTimer(200)
        now = 0.0
        for _ in range(50):
            t.begin(now)
            t.end(now + 0.001)
            now += 0.005
        s = t.stats()
        self.assertEqual(s["hz"], 200.0)
        self.assertAlmostEqual(s["periodMs"], 5.0, places=3)
        self.assertAlmostEqual(s["jitterMs"], 0.0, places=3)
        self.assertAlmostEqual(s["maxMs"], 1.0, places=3)
        self.assertEqual(s["overruns"], 0)

    def test_jitter_is_deviation_from_the_nominal_period(self):
        t = ScanTimer(100)           # nominal 10 ms
        now = 0.0
        for gap in (0.010, 0.012, 0.008, 0.010, 0.014):
            t.begin(now)
            t.end(now + 0.001)
            now += gap
        t.begin(now)
        s = t.stats()
        # periods seen: 10, 12, 8, 10, 14 ms -> deviations 0, 2, 2, 0, 4
        self.assertAlmostEqual(s["jitterMs"], 1.6, places=3)
        self.assertAlmostEqual(s["jitterMaxMs"], 4.0, places=3)
        self.assertAlmostEqual(s["periodMs"], 10.8, places=3)

    def test_a_scan_that_outlasts_its_period_is_an_overrun(self):
        t = ScanTimer(100)
        t.begin(0.0)
        t.end(0.004)                 # fine
        t.begin(0.010)
        t.end(0.0235)                # 13.5 ms of work in a 10 ms period
        t.begin(0.030)
        t.end(0.0311)
        s = t.stats()
        self.assertEqual(s["overruns"], 1)
        self.assertAlmostEqual(s["maxMs"], 13.5, places=3)

    def test_the_window_forgets_a_startup_stall(self):
        t = ScanTimer(100, window=20)
        now = 0.0
        t.begin(now); t.end(now + 0.2)           # a 200 ms first scan
        now += 0.2
        for _ in range(40):
            t.begin(now); t.end(now + 0.001)
            now += 0.010
        s = t.stats()
        self.assertAlmostEqual(s["maxMs"], 1.0, places=3)
        self.assertEqual(s["overruns"], 1)        # but the overrun stays counted


class ArmOutputTests(unittest.TestCase):
    def test_the_scan_drives_the_arm_relay_every_scan_before_the_valve_image(self):
        scan, stand, inbox, outbox, clock = make_scan()
        order = []
        io = scan.io
        orig_arm, orig_out = io.write_arm, io.write_outputs
        io.write_arm = lambda a: (order.append(("arm", a)), orig_arm(a))
        io.write_outputs = lambda o: (order.append(("valves", dict(o))), orig_out(o))
        clock.t += 0.01
        scan.scan_once()
        stand.set_armed(True, "op", clock())
        clock.t += 0.01
        scan.scan_once()
        stand.set_armed(False, "op", clock())
        clock.t += 0.01
        scan.scan_once()
        self.assertEqual([k for k, _ in order], ["arm", "valves"] * 3)
        self.assertEqual([v for k, v in order if k == "arm"], [False, True, False])
        self.assertFalse(io.arm_output)

    def test_replay_and_null_backends_just_accept_it(self):
        from controller.io.base import NullIO
        n = NullIO()
        n.write_arm(True)
        self.assertTrue(n.arm_output)
        import os
        import tempfile
        from controller.io.replay import ReplayIO
        d = tempfile.mkdtemp()
        try:
            path = os.path.join(d, "r.csv")
            with open(path, "w") as f:
                f.write("timestamp,elapsed_s,PT1 x (psi)" + chr(10) + "x,0.0,1.0" + chr(10))
            r = ReplayIO(path)
            r.write_arm(True)
            r.write_outputs({"V": "open"})
            self.assertEqual(r.outputs, {"V": "open"})
        finally:
            import shutil
            shutil.rmtree(d)


class ScanLoopTests(unittest.TestCase):
    def test_phases_run_in_the_documented_order(self):
        scan, *_ = make_scan()
        self.assertEqual(tuple(n for n, _ in scan.phases), PHASES)
        self.assertEqual(PHASES, ("INPUTS", "SAFETY", "BLOCKS", "SCRIPTS", "GATE", "OUTPUTS", "PUBLISH"))
        order = []
        scan.phases = tuple((n, (lambda n=n: order.append(n))) for n, _ in scan.phases)
        scan.scan_once()
        self.assertEqual(tuple(order), PHASES)

    def test_a_valve_command_is_gated_then_written_then_published_in_one_scan(self):
        scan, stand, inbox, outbox, _ = make_scan(telemetry_hz=100)
        stand.armed = True
        inbox.put(("c1", {"op": "valve.set", "id": 9, "src": "op@x", "args": {"valve": "SV-PRESS", "state": "open"}}))
        scan.scan_once()
        self.assertEqual(scan.io.writes[-1]["SV-PRESS"], "open")
        (conn, reply), = outbox.replies
        self.assertEqual((conn, reply["re"], reply["ok"]), ("c1", 9, True))
        self.assertEqual(reply["state"]["valves"]["SV-PRESS"]["state"], "open")
        self.assertEqual(reply["state"]["valves"]["SV-PRESS"]["src"], "op@x")
        self.assertTrue(any("SV-PRESS -> OPEN" in e["message"] for e in outbox.events))

    def test_unknown_and_internal_ops_are_refused(self):
        scan, _, inbox, outbox, _ = make_scan()
        inbox.put(("c", {"op": "bundle.upload", "id": 1}))
        inbox.put(("c", {"op": "_hello", "id": 2}))        # only the link may send that
        inbox.put(("c", {"op": "_nope", "id": 3}))
        scan.scan_once()
        by_id = dict((r.get("re"), r) for _, r in outbox.replies if "re" in r)
        self.assertFalse(by_id[1]["ok"])
        self.assertIn("unknown op", by_id[1]["error"])
        self.assertFalse(by_id[3]["ok"])

    def test_telemetry_frame_carries_scan_stats_and_inputs(self):
        scan, _, _, outbox, _ = make_scan(hz=100, telemetry_hz=100)
        for _ in range(3):
            scan.scan_once()
        f = outbox.frames[-1]
        self.assertEqual(f["ev"], "telemetry")
        self.assertEqual(f["readings"], {"PT1": 1.0})
        self.assertEqual(f["scan"]["hz"], 100.0)
        for key in ("periodMs", "jitterMs", "maxMs", "overruns"):
            self.assertIn(key, f["scan"])
        self.assertEqual([x["seq"] for x in outbox.frames], [0, 1, 2])
        self.assertEqual(f["abort"], {"active": False, "reason": None})
        # Valve current feedback is Phase 2: the fields must be absent, not faked.
        for v in f["valves"].values():
            self.assertNotIn("amps", v)
            self.assertNotIn("energized", v)
            self.assertNotIn("fault", v)

    def test_telemetry_is_decimated_to_its_own_rate(self):
        scan, _, _, outbox, _ = make_scan(hz=100, telemetry_hz=20)
        for _ in range(50):
            scan.scan_once()
        self.assertEqual(len(outbox.frames), 10)

    def test_run_holds_the_period_and_counts_no_overruns_when_work_is_short(self):
        scan, _, _, _, clock = make_scan(hz=100)
        n = [0]

        class Stop(object):
            def is_set(self):
                n[0] += 1
                return n[0] > 101

        scan.run(Stop())
        s = scan.timer.stats()
        self.assertAlmostEqual(s["periodMs"], 10.0, places=2)
        self.assertEqual(s["overruns"], 0)

    def test_an_overrunning_scan_is_counted_and_does_not_trigger_a_catch_up_burst(self):
        scan, _, _, _, clock = make_scan(hz=100)
        starts = []
        original = scan.phase_inputs

        def slow():
            starts.append(clock.t)
            if len(starts) == 3:
                clock.t += 0.045             # one scan takes 4.5 periods
            original()

        scan.phases = (("INPUTS", slow),) + scan.phases[1:]
        n = [0]

        class Stop(object):
            def is_set(self):
                n[0] += 1
                return n[0] > 8

        scan.run(Stop())
        self.assertEqual(scan.timer.overruns, 1)
        gaps = [round(b - a, 4) for a, b in zip(starts, starts[1:])]
        # After the long scan the loop re-anchors: no run of back-to-back scans.
        self.assertTrue(all(g >= 0.0099 for g in gaps[3:]), gaps)


if __name__ == "__main__":
    unittest.main()
