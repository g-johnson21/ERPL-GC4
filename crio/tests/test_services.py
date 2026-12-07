"""Phase 2: GOX purge, tare, coil-current feedback, the bundle store, the black
box and the replay backend."""
import glob
import hashlib
import json
import os
import shutil
import tempfile
import time
import unittest

from controller.blackbox import BlackBox
from controller.bundle import BundleStore
from controller.io.base import IOBackend, Inputs, Tares
from controller.io.replay import ReplayIO, load
from controller.stand import Stand
from tests.helpers import FakeClock
from tests.test_control import CFG, copy_cfg, messages, scan


class TareIO(IOBackend):
    """A backend that can zero, with the readings a test gives it."""
    can_tare = True

    def __init__(self, raw):
        self.raw = raw
        self.tares = Tares()

    def tare(self, ids, clear):
        return self.tares.tare(ids, clear, self.raw)

    def tare_status(self):
        return dict(self.tares.offsets)

    def read_inputs(self):
        return Inputs(readings=self.tares.apply(self.raw))


def make(cfg=None, io=None, store=None):
    clock = FakeClock()
    stand = Stand([], clock, lambda: 1.7e9, io=io, store=store)
    ok, err = stand.configure(cfg or copy_cfg(), "abc12345", clock())
    assert ok, err
    stand.drain_events()
    return stand, clock


def gox_cfg():
    cfg = copy_cfg()
    cfg["valves"].append({"id": "SV-GOX-PURGE", "name": "GOX purge", "safeState": "closed"})
    cfg["sensors"].append("TC3")
    cfg["goxPurge"] = {"valve": "SV-GOX-PURGE", "sensor": "TC3"}
    return cfg


BAND = {"openAt": -250, "closeAt": -280, "maxOpenMs": 2000, "dwellMs": 1000}


class GoxPurgeTests(unittest.TestCase):
    def on(self):
        stand, clock = make(gox_cfg())
        stand.set_armed(True, "op", clock())
        stand.readings = {"TC3": -290}
        res = stand.ops["block.set"](dict(BAND, id="goxPurge", enabled=True), "op", clock())
        self.assertEqual(res[:2], (True, None))
        return stand, clock

    def test_it_needs_a_band_arm_and_a_reading(self):
        stand, clock = make(gox_cfg())
        stand.readings = {"TC3": -290}
        self.assertIn("band", stand.ops["block.set"]({"id": "goxPurge", "enabled": True}, "op", clock())[1])
        self.assertIn("ARMED", stand.ops["block.set"](dict(BAND, id="goxPurge", enabled=True), "op", clock())[1])
        stand.set_armed(True, "op", clock())
        stand.readings = {}
        self.assertIn("no reading", stand.ops["block.set"]({"id": "goxPurge", "enabled": True}, "op", clock())[1])

    def test_bad_bands_are_refused(self):
        stand, clock = make(gox_cfg())
        for patch in ({"openAt": -300, "closeAt": -280, "maxOpenMs": 2000, "dwellMs": 0},
                      {"openAt": -250, "closeAt": -280, "maxOpenMs": 0, "dwellMs": 0},
                      {"openAt": -250, "closeAt": -280, "maxOpenMs": 2000, "dwellMs": 99999},
                      {"openAt": -250}):
            self.assertFalse(stand.ops["block.set"](dict(patch, id="goxPurge"), "op", clock())[0], patch)
        self.assertIsNone(stand.blocks["goxPurge"].settings)

    def test_temperature_band(self):
        stand, clock = self.on()
        scan(stand, clock, {"TC3": -290})
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "closed")     # cold: liquid at the valve
        scan(stand, clock, {"TC3": -260})
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "closed")     # in the band
        scan(stand, clock, {"TC3": -240})
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "open")       # warm: gas, bleed it
        scan(stand, clock, {"TC3": -260})
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "open")       # in the band: no change
        scan(stand, clock, {"TC3": -285})
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "closed")

    def test_max_open_closes_it_stays_on_and_the_dwell_holds_it_closed(self):
        stand, clock = self.on()
        scan(stand, clock, {"TC3": -200})
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "open")
        scan(stand, clock, {"TC3": -200}, dt=2.1)
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "closed")
        self.assertTrue(stand.blocks["goxPurge"].enabled)
        scan(stand, clock, {"TC3": -200}, dt=0.5)                     # still warm, but inside the dwell
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "closed")
        scan(stand, clock, {"TC3": -200}, dt=0.6)
        self.assertEqual(stand.outputs["SV-GOX-PURGE"], "open")

    def test_off_on_disarm_abort_lost_reading_and_a_hand_close(self):
        for what in ("disarm", "abort", "lost", "hand"):
            stand, clock = self.on()
            scan(stand, clock, {"TC3": -200})
            if what == "disarm":
                stand.set_armed(False, "op", clock())
            elif what == "abort":
                stand.abort("x", clock())
            elif what == "lost":
                scan(stand, clock, {})
            else:
                stand.blocks["goxPurge"]._command("closed", clock())
                scan(stand, clock, {"TC3": -290})
                self.assertFalse(stand.gate("SV-GOX-PURGE", "open", "op", clock())[0])   # owned: hand open refused
                self.assertTrue(stand.gate("SV-GOX-PURGE", "closed", "op", clock())[0])  # hand close turns it off
            self.assertFalse(stand.blocks["goxPurge"].enabled, what)
            self.assertEqual(stand.outputs["SV-GOX-PURGE"], "closed", what)

    def test_the_band_survives_a_config_activation(self):
        stand, clock = self.on()
        stand.set_armed(False, "op", clock())
        self.assertTrue(stand.configure(gox_cfg(), "h2", clock())[0])
        self.assertEqual(stand.blocks["goxPurge"].settings["openAt"], -250)


class TareTests(unittest.TestCase):
    def test_tare_zeroes_against_the_current_reading_and_is_logged_loudly(self):
        io = TareIO({"PT4": 12.5, "PT9": 3.0})
        stand, clock = make(io=io)
        res = stand.ops["tare"]({"sensors": ["PT4"]}, "op", clock())
        self.assertEqual((res[0], res[2]["tared"]), (True, ["PT4"]))
        self.assertEqual(io.read_inputs().readings, {"PT4": 0.0, "PT9": 3.0})
        self.assertEqual(io.tare_status(), {"PT4": 12.5})
        self.assertTrue(any("*** TARE ***" in m for m in messages(stand)))
        # Taring again re-zeroes at the current raw reading; it does not stack.
        io.raw["PT4"] = 20.0
        stand.ops["tare"]({"sensors": ["PT4"]}, "op", clock())
        self.assertEqual(io.tare_status(), {"PT4": 20.0})
        self.assertTrue(stand.ops["tare"]({"sensors": ["PT4"], "clear": True}, "op", clock())[0])
        self.assertEqual(io.tare_status(), {})
        self.assertTrue(any("TARE CLEARED" in m for m in messages(stand)))

    def test_a_channel_with_no_reading_is_skipped_and_named(self):
        io = TareIO({"PT4": 12.5})
        stand, clock = make(io=io)
        res = stand.ops["tare"]({"sensors": ["PT4", "PT9"]}, "op", clock())
        self.assertEqual((res[2]["tared"], res[2]["skipped"]), (["PT4"], ["PT9"]))
        self.assertFalse(stand.ops["tare"]({"sensors": ["PT9"]}, "op", clock())[0])

    def test_refused_for_a_sensor_a_live_regulator_is_steering_on(self):
        io = TareIO({"PT4": 100.0})
        stand, clock = make(io=io)
        stand.set_armed(True, "op", clock())
        self.assertTrue(stand.ops["tare"]({"sensors": ["PT4"], "clear": True}, "op", clock())[0])   # ARM alone is no reason
        stand.blocks["bb-ox"].enable("op", clock(), {"PT4": 100})
        ok, err = stand.ops["tare"]({"sensors": ["PT4"]}, "op", clock())[:2]
        self.assertFalse(ok)
        self.assertIn("regulator", err)
        self.assertEqual(io.tare_status(), {})

    def test_bad_requests_and_a_backend_that_cannot_tare(self):
        stand, clock = make(io=TareIO({}))
        self.assertFalse(stand.ops["tare"]({}, "op", clock())[0])
        self.assertIn("unknown", stand.ops["tare"]({"sensors": ["NOPE"]}, "op", clock())[1])
        stand2, clock2 = make()
        self.assertIn("cannot zero", stand2.ops["tare"]({"sensors": ["PT4"]}, "op", clock2())[1])


class FeedbackTests(unittest.TestCase):
    def amps(self, stand, **over):
        """What a healthy feedback card would read for the current outputs."""
        out = {}
        for vid, v in stand.valves.items():
            out[vid] = 0.5 if v.energized(stand.outputs[vid]) else 0.0
        out.update(over)
        return out

    def step(self, stand, clock, fb, dt=0.1):
        clock.t += dt
        stand.safety(clock(), {}, 0.0, fb)

    def test_normally_open_polarity(self):
        cfg = copy_cfg()
        cfg["valves"][0]["normallyOpen"] = True              # the vent: energized to CLOSE
        stand, clock = make(cfg)
        self.assertFalse(stand.valves["SV-VENT"].energized("open"))
        self.assertTrue(stand.valves["SV-VENT"].energized("closed"))
        self.assertTrue(stand.valves["SV-PRESS"].energized("open"))

    def test_agreeing_current_is_reported_and_is_no_fault(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.gate("SV-PRESS", "open", "op", clock())
        self.step(stand, clock, self.amps(stand), dt=1)
        f = stand.valves_frame()["SV-PRESS"]
        self.assertEqual((f["amps"], f["energized"], f["fault"]), (0.5, True, None))

    def test_a_coil_that_did_not_energize_faults_after_the_settling_time(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.gate("SV-PRESS", "open", "op", clock())
        self.step(stand, clock, self.amps(stand, **{"SV-PRESS": 0.0}), dt=0.2)
        self.assertIsNone(stand.valves_frame()["SV-PRESS"]["fault"])      # inside the 500 ms settle
        self.step(stand, clock, self.amps(stand, **{"SV-PRESS": 0.0}), dt=0.6)
        self.assertIn("commanded ENERGIZED", stand.valves_frame()["SV-PRESS"]["fault"])
        self.assertTrue(any("VALVE FEEDBACK FAULT" in m for m in messages(stand)))
        self.assertFalse(stand.aborted)                                   # an alert, not a trip, by default
        # It clears itself, and says so, when they agree again.
        self.step(stand, clock, self.amps(stand))
        self.assertIsNone(stand.valves_frame()["SV-PRESS"]["fault"])
        self.assertTrue(any("agrees" in m for m in messages(stand)))

    def test_a_welded_contact_is_a_fault_too(self):
        stand, clock = make()
        self.step(stand, clock, self.amps(stand, **{"SV-PRESS": 0.5}), dt=1)
        self.step(stand, clock, self.amps(stand, **{"SV-PRESS": 0.5}), dt=1)
        self.assertIn("commanded DE-ENERGIZED", stand.valves_frame()["SV-PRESS"]["fault"])

    def test_a_valve_that_just_moved_gets_its_settling_time(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        self.step(stand, clock, self.amps(stand), dt=5)
        stand.gate("SV-PRESS", "open", "op", clock())
        self.step(stand, clock, self.amps(stand, **{"SV-PRESS": 0.0}), dt=0.1)   # current still building
        self.assertIsNone(stand.valves_frame()["SV-PRESS"]["fault"])

    def test_it_can_be_made_a_trip(self):
        cfg = copy_cfg()
        cfg["feedback"] = {"trip": True, "settleMs": 100}
        stand, clock = make(cfg)
        self.step(stand, clock, self.amps(stand, **{"SV-PRESS": 0.5}), dt=1)
        self.step(stand, clock, self.amps(stand, **{"SV-PRESS": 0.5}), dt=1)
        self.assertTrue(stand.aborted)
        self.assertIn("feedback fault", stand.abort_reason)

    def test_no_feedback_card_means_no_fields(self):
        stand, clock = make()
        self.step(stand, clock, None)
        self.assertNotIn("amps", stand.valves_frame()["SV-PRESS"])


class BundleStoreTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="gc-store-")
        self.addCleanup(shutil.rmtree, self.dir, True)

    @staticmethod
    def bundle(cfg):
        text = json.dumps({"stand": cfg})
        return text, hashlib.sha256(text.encode()).hexdigest()

    def test_an_activated_bundle_is_what_the_next_boot_runs(self):
        stand, clock = make(store=BundleStore(self.dir))
        text, digest = self.bundle(CFG)
        self.assertTrue(stand.ops["bundle.activate"]({"text": text, "hash": digest}, "gc", clock())[0])

        clock2 = FakeClock()
        fresh = Stand([], clock2, lambda: 1.7e9, store=BundleStore(self.dir))
        self.assertEqual(fresh.load_stored(clock2()), "active")
        self.assertEqual(fresh.bundle_hash, digest)
        self.assertIn("bb-ox", fresh.blocks)
        self.assertFalse(fresh.armed)
        self.assertEqual(fresh.outputs["SV-PRESS"], "closed")

    def test_a_corrupt_active_bundle_falls_back_to_the_previous_one(self):
        store = BundleStore(self.dir)
        stand, clock = make(store=store)
        first = self.bundle(CFG)
        second_cfg = copy_cfg()
        second_cfg["bangbang"][0]["setpoint"] = 300
        second = self.bundle(second_cfg)
        stand.ops["bundle.activate"]({"text": first[0], "hash": first[1]}, "gc", clock())
        stand.ops["bundle.activate"]({"text": second[0], "hash": second[1]}, "gc", clock())
        self.assertEqual([c[0] for c in store.candidates()], ["active", "previous"])

        with open(os.path.join(self.dir, "bundle.active.json"), "w") as f:
            f.write('{"hash": "' + second[1] + '", "text": "{\\"stand\\": tr')     # a write cut short
        clock2 = FakeClock()
        fresh = Stand([], clock2, lambda: 1.7e9, store=BundleStore(self.dir))
        self.assertEqual(fresh.load_stored(clock2()), "previous")
        self.assertEqual(fresh.bundle_hash, first[1])
        self.assertTrue(any("PREVIOUS" in m for m in messages(fresh)))

    def test_no_stored_bundle_and_an_unwritable_directory(self):
        clock = FakeClock()
        fresh = Stand([], clock, lambda: 1.7e9, store=BundleStore(os.path.join(self.dir, "empty")))
        self.assertIsNone(fresh.load_stored(clock()))
        blocker = os.path.join(self.dir, "file")
        open(blocker, "w").close()
        stand, clock = make(store=BundleStore(os.path.join(blocker, "sub")))
        text, digest = self.bundle(CFG)
        self.assertTrue(stand.ops["bundle.activate"]({"text": text, "hash": digest}, "gc", clock())[0])
        self.assertTrue(any("could NOT be saved" in m for m in messages(stand)))


class BlackBoxTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="gc-bb-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.bb = BlackBox(self.dir)
        self.bb.start()

    def wait(self, pred, timeout=3.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if pred():
                return True
            time.sleep(0.02)
        return pred()

    def test_records_every_scan_while_armed_and_for_the_tail_after(self):
        stand, clock = make()
        inputs = Inputs(readings={"PT4": 101.25})
        self.bb.sample(clock(), 1.7e9, stand, inputs, [])              # disarmed: nothing
        stand.set_armed(True, "op", clock())
        stand.gate("SV-PRESS", "open", "op", clock())
        for i in range(10):
            clock.t += 0.01
            self.bb.sample(clock(), 1.7e9 + i * 0.01, stand, inputs, stand.drain_events())
        stand.set_armed(False, "op", clock())
        for i in range(3):                                             # the tail, still recorded
            clock.t += 1
            self.bb.sample(clock(), 1.7e9 + 1 + i, stand, inputs, stand.drain_events())
        clock.t += 6                                                   # past the hold: file closes
        self.bb.sample(clock(), 1.7e9 + 10, stand, inputs, [])
        self.assertTrue(self.wait(lambda: self.bb.file is None and self.bb.rows == 13))

        ok, _, listing = self.bb.op_list({})
        self.assertTrue(ok)
        self.assertEqual(len(listing["files"]), 1)
        name = listing["files"][0]["name"]
        ok, _, got = self.bb.op_fetch({"name": name})
        self.assertTrue(got["eof"])
        lines = got["data"].strip().split("\n")
        header = lines[0].split(",")
        self.assertEqual(header[:4], ["t", "time", "armed", "abort"])
        self.assertEqual(len(lines), 14)
        first = dict(zip(header, lines[1].split(",")))
        self.assertEqual((first["armed"], first["PT4"], first["SV-PRESS"], first["SV-VENT"]), ("1", "101.25", "1", "1"))
        self.assertIn("STAND ARMED", lines[1])
        self.assertEqual(dict(zip(header, lines[-1].split(",")))["armed"], "0")

    def test_fetch_in_chunks_and_refuses_anything_but_its_own_files(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        for _ in range(50):
            clock.t += 0.01
            self.bb.sample(clock(), 1.7e9, stand, Inputs(readings={"PT4": 1.0}), [])
        self.assertTrue(self.wait(lambda: self.bb.rows == 50))
        self.bb.stop()
        name = self.bb.op_list({})[2]["files"][0]["name"]
        whole = self.bb.op_fetch({"name": name})[2]
        parts, offset = "", 0
        while True:
            got = self.bb.op_fetch({"name": name, "offset": offset, "length": 100})[2]
            parts += got["data"]
            offset += len(got["data"])
            if got["eof"]:
                break
        self.assertEqual(parts, whole["data"])
        for bad in ("../bundle.active.json", "bb_../../x.csv", "/etc/passwd", "other.csv", None):
            self.assertFalse(self.bb.op_fetch({"name": bad})[0], bad)
        # A well-formed name that is not there is said the same way on every OS.
        ok, err, _ = self.bb.op_fetch({"name": "bb_19990101_000000.csv"})
        self.assertFalse(ok)
        self.assertIn("no such black-box file", err)

    def test_a_full_queue_drops_rows_and_counts_them(self):
        self.bb.stop()                                   # nobody draining
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        for _ in range(5100):
            self.bb.sample(clock(), 1.7e9, stand, None, [])
        self.assertGreater(self.bb.dropped, 0)


class ReplayTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="gc-replay-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.path = os.path.join(self.dir, "rec.csv")
        with open(self.path, "w", encoding="utf-8") as f:
            f.write("timestamp,elapsed_s,PT4 LOX Tank Downstream (psi),TC3 Dragon (degF),DC2 LOX BB (state),bb-ox setpoint,armed,sequence,event\n")
            f.write("x,0.00,100.0,-290,0,470,1,,\n")
            f.write("x,1.00,500.0,,1,470,1,,\n")
            f.write("x,2.00,1300.0,-200,1,470,1,,\n")

    def test_columns_and_blank_cells(self):
        times, sensors, rows = load(self.path)
        self.assertEqual(sensors, ["PT4", "TC3"])
        self.assertEqual(times, [0.0, 1.0, 2.0])
        self.assertIsNone(rows[1][1])

    def test_rows_play_on_the_controllers_clock_and_the_last_is_held(self):
        clock = FakeClock()
        io = ReplayIO(self.path, clock=clock)
        io.start()
        self.assertEqual(io.read_inputs().readings, {"PT4": 100.0, "TC3": -290.0})
        clock.t += 1.5
        inp = io.read_inputs()
        self.assertEqual(inp.readings, {"PT4": 500.0})
        self.assertIn("TC3", inp.invalid)
        clock.t += 10
        self.assertEqual(io.read_inputs().readings["PT4"], 1300.0)
        self.assertTrue(io.finished)

    def test_speed_and_loop(self):
        clock = FakeClock()
        io = ReplayIO(self.path, speed=2.0, loop=True, clock=clock)
        io.start()
        clock.t += 0.5
        self.assertEqual(io.read_inputs().readings["PT4"], 500.0)
        clock.t += 0.6                                   # 2.2 s into a 2 s file: wrapped
        self.assertEqual(io.read_inputs().readings["PT4"], 100.0)

    def test_a_trip_fires_at_the_point_in_the_trace_where_it_should(self):
        clock = FakeClock()
        io = ReplayIO(self.path, clock=clock)
        io.start()
        stand = Stand([], clock, lambda: 1.7e9, io=io)
        self.assertTrue(stand.configure(copy_cfg(), "h", clock())[0])
        fired_at = None
        for _ in range(300):
            clock.t += 0.01
            stand.safety(clock(), io.read_inputs().readings, 0.0)
            if stand.aborted and fired_at is None:
                fired_at = clock() - 1000.0
        self.assertIsNotNone(fired_at)
        self.assertAlmostEqual(fired_at, 2.0, delta=0.02)   # the row where PT4 passes 1200
        self.assertIn("abort threshold", stand.abort_reason)

    @unittest.skipUnless(glob.glob(os.path.join(os.path.dirname(__file__), "..", "..", "data", "previousdata", "*.csv")),
                         "no recordings in data/previousdata")
    def test_a_real_recording_loads(self):
        path = sorted(glob.glob(os.path.join(os.path.dirname(__file__), "..", "..", "data", "previousdata", "*.csv")))[0]
        times, sensors, rows = load(path)
        self.assertGreater(len(rows), 10)
        self.assertTrue(sensors)


if __name__ == "__main__":
    unittest.main()
