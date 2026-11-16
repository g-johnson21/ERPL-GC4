"""The daqmx I/O backend and the wiring it runs on, against a fake of the DAQmx
C binding (fake_daqmx.py). Nothing here touches hardware."""
import contextlib
import copy
import json
import os
import sys
import time
import unittest
from unittest import mock

from controller import wiring as W
from controller.io import daqmx, daqmx_c
from controller.stand import Stand, Valve

from .fake_daqmx import DaqError, Fake

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

MODS = {"relays": 1, "coilSense": 2, "pt": 3, "ptFast": 4, "tc1": 5, "tc2": 6, "lc": 7}
# The product-type strings the cRIO-9047 reported, exactly.
PRODUCT = {"relays": "NI 9476", "coilSense": "NI 9205 (DSUB)", "pt": "NI 9208", "ptFast": "NI 9208",
           "tc1": "NI 9211", "tc2": "NI 9211", "lc": "NI 9237 (DSUB)"}
ROLE = {"relays": "relays", "coilSense": "coilSense", "pt": "pt", "ptFast": "ptFast",
        "tc1": "tc", "tc2": "tc", "lc": "lc"}


def dev(mid):
    return "Mod%d" % MODS[mid]


def make_wiring(**over):
    w = {
        "chassis": "cRIO1",
        "modules": [{"id": mid, "role": ROLE[mid], "product": "NI-" + PRODUCT[mid].split()[1], "slot": MODS[mid]}
                    for mid in MODS],
        "sensors": {
            "PT1": {"module": "pt", "channel": 3, "maxPsi": 1600, "zeroMa": 4},
            "PT2": {"module": "ptFast", "channel": 0, "maxPsi": 1000},
            "TC1": {"module": "tc1", "channel": 0, "type": "K", "offset": 1.5},
            "LC1": {"module": "lc", "channel": 1, "slope": 1000.0, "offset": 2.0},
            "LC2": {"module": None, "channel": None, "slope": 1.0},
        },
        "valves": {
            "SV-A": {"line": 2, "senseChannel": 0},
            "SV-NO": {"line": 3, "senseChannel": 1, "shuntOhms": 0.5},
            "SV-X": {"line": None, "senseChannel": None},
        },
        "armLine": 0,
        "deadmanLine": 1,
    }
    w.update(over)
    return w


def wait_for(pred, timeout=3.0, step=0.005):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if pred():
                return True
        except Exception:
            pass
        time.sleep(step)
    return False


class Rig(object):
    """A fake chassis, a wiring and a DaqmxIO started on them."""

    def __init__(self, test, wiring=None, devices=True, start=True):
        self.test = test
        self.fake = Fake()
        self.fake.add_device("cRIO1", "cRIO-9047")
        if devices is True:
            for mid in MODS:
                self.fake.add_device(dev(mid), PRODUCT[mid], MODS[mid])
        elif devices:
            for mid in devices:
                self.fake.add_device(dev(mid), PRODUCT[mid], MODS[mid])
        # Healthy defaults: 12 mA on every 4-20 mA input, 70 degF, a small bridge signal.
        for mid, value, n in (("pt", 0.012, 16), ("ptFast", 0.012, 16), ("tc1", 70.0, 4), ("tc2", 70.0, 4),
                              ("lc", 0.0005, 4), ("coilSense", 0.0, 32)):
            for ch in range(n):
                self.fake.set_value(dev(mid), ch, value)
        stack = contextlib.ExitStack()
        stack.enter_context(self.fake.installed())
        test.addCleanup(stack.close)
        self.wiring = wiring if wiring is not None else make_wiring()
        self.io = daqmx.DaqmxIO(self.wiring)
        test.addCleanup(self.io.stop)            # runs BEFORE the fake is removed
        self.valves = {
            "SV-A": Valve("SV-A", "closed"),
            "SV-NO": Valve("SV-NO", "open", normally_open=True),
            "SV-X": Valve("SV-X", "closed"),
        }
        if start:
            self.io.start()
            self.io.apply_wiring(None, self.valves, ["PT1", "PT2", "TC1", "LC1", "LC2"])

    def ready(self, mids=None):
        mids = list(mids if mids is not None else self.io._rt.workers)
        return wait_for(lambda: all(self.io._rt.workers[m].state == "ok" for m in mids))

    def readings(self, *ids, **kw):
        out = {}

        def got():
            inp = self.io.read_inputs()
            out.update(inp.readings)
            out["_invalid"] = inp.invalid
            out["_feedback"] = inp.feedback
            return all(i in inp.readings for i in ids)
        self.test.assertTrue(wait_for(got, kw.get("timeout", 3.0)), "no readings for %s: %s" % (ids, out.get("_invalid")))
        return out

    def line(self, mid, n):
        return self.fake.line(dev(mid), n)


class DaqmxCase(unittest.TestCase):
    def rig(self, **kw):
        return Rig(self, **kw)

    # ------------------------------------------------------------ inputs ----

    def test_each_module_gets_its_own_task_and_only_assigned_channels(self):
        r = self.rig()
        self.assertTrue(r.ready())
        for mid, count in (("pt", 1), ("ptFast", 1), ("tc1", 1), ("lc", 1)):
            tasks = r.fake.open_tasks(dev(mid))
            self.assertEqual(len(tasks), 1, mid)
            self.assertEqual(len(tasks[0].channel_names), count, mid)
        self.assertEqual(r.fake.open_tasks(dev("tc2")), [])           # nothing assigned: no task
        self.assertEqual(r.fake.open_tasks(dev("pt"))[0].channel_names, ["Mod3/ai3"])
        self.assertEqual(len(r.fake.open_tasks(dev("coilSense"))[0].channel_names), 2)

    def test_channel_mapping_and_unit_conversion(self):
        r = self.rig()
        r.fake.set_value(dev("pt"), 3, 0.012)           # 12 mA, span 16 mA over 1600 psi
        r.fake.set_value(dev("ptFast"), 0, 0.012)       # 12 mA over 1000 psi
        r.fake.set_value(dev("tc1"), 0, 70.0)
        r.fake.set_value(dev("lc"), 1, 0.001)
        got = r.readings("PT1", "PT2", "TC1", "LC1")
        self.assertAlmostEqual(got["PT1"], 800.0)
        self.assertAlmostEqual(got["PT2"], 500.0)
        self.assertAlmostEqual(got["TC1"], 71.5)          # degF + offset
        self.assertAlmostEqual(got["LC1"], 3.0)           # slope * V/V + offset

    def test_unassigned_and_unknown_sensors_are_invalid_with_a_reason(self):
        r = self.rig()
        r.io.apply_wiring(None, r.valves, ["PT1", "LC2", "PT-NOT-IN-FILE"])
        got = r.readings("PT1")
        self.assertEqual(got["_invalid"]["LC2"], "not assigned in the wiring")
        self.assertEqual(got["_invalid"]["PT-NOT-IN-FILE"], "not in the wiring")
        self.assertNotIn("LC2", got)

    def test_open_circuit_and_unconfigured_channels_say_why(self):
        w = make_wiring()
        w["sensors"]["PT1"]["maxPsi"] = None
        r = self.rig(wiring=w)
        r.fake.set_value(dev("pt"), 3, 0.012)
        r.fake.set_value(dev("ptFast"), 0, 0.0005)       # 0.5 mA: wire off
        r.fake.set_value(dev("tc1"), 0, float("nan"))
        r.readings("LC1")
        inv = r.io.read_inputs().invalid
        self.assertIn("no maxPsi", inv["PT1"])
        self.assertIn("open circuit", inv["PT2"])
        self.assertIn("open circuit", inv["TC1"])

    def test_a_lc_without_a_calibration_is_invalid_not_guessed(self):
        w = make_wiring()
        w["sensors"]["LC1"] = {"module": "lc", "channel": 1}
        r = self.rig(wiring=w)
        r.readings("PT1")
        self.assertTrue(wait_for(lambda: "not calibrated" in r.io.read_inputs().invalid.get("LC1", "")))

    def test_lc_from_a_certificate(self):
        w = make_wiring()
        w["sensors"]["LC1"] = {"module": "lc", "channel": 1, "capacityLbf": 500.0, "ratedMvPerV": 2.0}
        r = self.rig(wiring=w)
        r.fake.set_value(dev("lc"), 1, 0.001)            # half of rated 2 mV/V: 250 lbf
        self.assertAlmostEqual(r.readings("LC1")["LC1"], 250.0)

    def test_tare_is_taken_on_the_raw_sample_and_taring_twice_does_not_stack(self):
        r = self.rig()
        r.fake.set_value(dev("pt"), 3, 0.012)
        r.readings("PT1")
        self.assertEqual(r.io.tare(["PT1"], False), (["PT1"], []))
        self.assertTrue(wait_for(lambda: abs(r.io.read_inputs().readings.get("PT1", 99)) < 1e-9))
        r.io.tare(["PT1"], False)                          # again: lands in the same place
        self.assertAlmostEqual(r.io.read_inputs().readings["PT1"], 0.0)
        r.fake.set_value(dev("pt"), 3, 0.014)               # +2 mA = +200 psi from the zero
        self.assertTrue(wait_for(lambda: abs(r.io.read_inputs().readings.get("PT1", 0) - 200.0) < 1e-6))
        self.assertAlmostEqual(r.io.tare_status()["PT1"], 800.0)
        r.io.tare(["PT1"], True)
        self.assertTrue(wait_for(lambda: abs(r.io.read_inputs().readings.get("PT1", 0) - 1000.0) < 1e-6))

    def test_tare_skips_channels_with_nothing_to_zero_against(self):
        r = self.rig()
        r.readings("PT1")
        tared, skipped = r.io.tare(["PT1", "LC2", "NOPE"], False)
        self.assertEqual(tared, ["PT1"])
        self.assertEqual(skipped, ["LC2", "NOPE"])
        self.assertEqual(sorted(r.io.tare_status()), ["LC1", "PT1", "PT2", "TC1"])    # assigned ones only

    def test_the_tare_survives_a_bundle_that_changes_nothing_and_goes_with_a_rewire(self):
        r = self.rig()
        r.fake.set_value(dev("pt"), 3, 0.012)
        r.readings("PT1")
        r.io.tare(["PT1"], False)
        r.io.apply_wiring(copy.deepcopy(r.wiring), r.valves, ["PT1"])
        self.assertAlmostEqual(r.io.tare_status()["PT1"], 800.0)
        moved = copy.deepcopy(r.wiring)
        moved["sensors"]["PT1"]["channel"] = 4
        r.io.apply_wiring(moved, r.valves, ["PT1"])
        self.assertEqual(r.io.tare_status()["PT1"], 0.0)

    # ---------------------------------------------------------- feedback ----

    def test_coil_current_is_shunt_volts_over_ohms(self):
        r = self.rig()
        self.assertTrue(r.io.has_feedback)
        r.fake.set_value(dev("coilSense"), 0, 0.05)      # 50 mV across 0.1 ohm = 0.5 A
        r.fake.set_value(dev("coilSense"), 1, 0.05)      # 50 mV across 0.5 ohm = 0.1 A
        self.assertTrue(wait_for(lambda: (r.io.read_inputs().feedback or {}).get("SV-A") is not None
                                 and abs(r.io.read_inputs().feedback["SV-A"] - 0.5) < 1e-9))
        fb = r.io.read_inputs().feedback
        self.assertAlmostEqual(fb["SV-NO"], 0.1)
        self.assertNotIn("SV-X", fb)                       # no sense channel: no number

    def test_coil_sense_is_differential_at_the_chosen_range(self):
        r = self.rig()
        r.ready(["coilSense"])
        ch = r.fake.open_tasks(dev("coilSense"))[0].params[0]
        self.assertEqual(ch["terminal"], "DIFFERENTIAL")
        self.assertEqual((ch["min_val"], ch["max_val"]), (-1.0, 1.0))
        w = make_wiring()
        for m in w["modules"]:
            if m["id"] == "coilSense":
                m["rangeV"] = 0.2
        r2 = self.rig(wiring=w)
        r2.ready(["coilSense"])
        self.assertEqual(r2.fake.open_tasks(dev("coilSense"))[0].params[0]["max_val"], 0.2)

    def test_no_sense_channels_means_no_feedback(self):
        w = make_wiring()
        for v in w["valves"].values():
            v["senseChannel"] = None
        r = self.rig(wiring=w)
        self.assertFalse(r.io.has_feedback)
        self.assertIsNone(r.io.read_inputs().feedback)
        self.assertEqual(r.fake.tasks_of(dev("coilSense")), [])

    # ----------------------------------------------------------- outputs ----

    def test_valve_lines_follow_polarity_and_only_while_armed(self):
        r = self.rig()
        r.ready()
        image = {"SV-A": "open", "SV-NO": "closed", "SV-X": "open"}
        # Disarmed: the relay is open and so are the lines, whatever the image says.
        r.io.write_arm(False)
        r.io.write_outputs(image)
        self.assertTrue(wait_for(lambda: r.line("relays", 0) is False and r.line("relays", 2) is False))
        self.assertIs(r.line("relays", 3), False)
        # Armed: OPEN energizes a normally closed valve; CLOSED energizes a normally open one.
        r.io.write_arm(True)
        r.io.write_outputs(image)
        self.assertTrue(wait_for(lambda: r.line("relays", 0) is True and r.line("relays", 2) is True))
        self.assertIs(r.line("relays", 3), True)
        image["SV-NO"] = "open"                              # the normally open valve at rest
        image["SV-A"] = "closed"
        r.io.write_outputs(image)
        self.assertTrue(wait_for(lambda: r.line("relays", 2) is False and r.line("relays", 3) is False))
        self.assertIs(r.line("relays", 0), True)             # the arm line stays up
        # The unwired valve has no line at all.
        self.assertNotIn((dev("relays"), 4), r.fake.lines)

    def test_the_arm_line_follows_write_arm(self):
        r = self.rig()
        r.ready()
        r.io.write_arm(True)
        r.io.write_outputs({})
        self.assertTrue(wait_for(lambda: r.line("relays", 0) is True))
        r.io.write_arm(False)
        r.io.write_outputs({})
        self.assertTrue(wait_for(lambda: r.line("relays", 0) is False))
        self.assertTrue(r.io.arm_output is False)

    def test_the_dead_man_line_toggles_every_scan(self):
        r = self.rig()
        r.ready()
        seen = []
        for k in range(1, 9):
            r.io.write_outputs({})
            want = (k % 2 == 1)
            self.assertTrue(wait_for(lambda: r.line("relays", 1) is want), "scan %d" % k)
            seen.append(r.line("relays", 1))
        self.assertEqual(seen, [True, False] * 4)
        time.sleep(0.6)                                       # the writer's own refresh must not toggle it
        self.assertIs(r.line("relays", 1), seen[-1])

    def test_a_stuck_scan_stops_the_toggle(self):
        r = self.rig()
        r.ready()
        r.io.write_outputs({})
        wait_for(lambda: r.line("relays", 1) is True)
        n = len(r.fake.write_log)
        time.sleep(0.7)                                       # no scans: the writer refreshes, the line holds
        self.assertTrue(all(w.get((dev("relays"), 1)) is True for w in r.fake.write_log[n - 1:]))

    def test_stop_leaves_every_line_low_and_every_task_closed(self):
        r = self.rig()
        r.ready()
        r.io.write_arm(True)
        r.io.write_outputs({"SV-A": "open"})
        wait_for(lambda: r.line("relays", 2) is True)
        r.io.stop()
        self.assertTrue(all(v is False for (d, _l), v in r.fake.lines.items() if d == dev("relays")))
        self.assertTrue(all(t.closed for t in r.fake.tasks))

    def test_one_output_task_covers_every_assigned_line(self):
        r = self.rig()
        r.ready()
        tasks = r.fake.open_tasks(dev("relays"))
        self.assertEqual(len(tasks), 1)
        lines = sorted(int(c.rsplit("line", 1)[1]) for c in tasks[0].channel_names)
        self.assertEqual(lines, [0, 1, 2, 3])                  # arm, dead-man, SV-A, SV-NO

    # ------------------------------------------------------ the safety gate ----

    def stand(self, r):
        valves = [r.valves["SV-A"], r.valves["SV-NO"], r.valves["SV-X"]]
        st = Stand(valves, time.monotonic, time.time, io=r.io)
        r.ready()
        return st

    def test_a_valve_with_no_line_can_never_be_energized(self):
        r = self.rig()
        st = self.stand(r)
        self.assertEqual(st.set_armed(True, "t", 1.0), (True, None))
        ok, why = st.gate("SV-X", "open", "t", 1.0)
        self.assertFalse(ok)
        self.assertIn("no relay line", why)
        self.assertEqual(st.outputs["SV-X"], "closed")
        self.assertTrue(st.gate("SV-X", "closed", "t", 1.0)[0])             # toward de-energized: fine
        self.assertTrue(st.gate("SV-A", "open", "t", 1.0)[0])               # a wired one still works
        # SAFE ALL and ABORT go through the same gate and cannot energize it either.
        st.safe_all("t", 2.0)
        self.assertEqual(st.outputs["SV-X"], "closed")

    def test_the_refusal_follows_polarity_for_a_normally_open_valve_with_no_line(self):
        w = make_wiring()
        w["valves"]["SV-NO"]["line"] = None
        w["valves"]["SV-NO"]["senseChannel"] = None
        r = self.rig(wiring=w)
        st = self.stand(r)
        st.set_armed(True, "t", 1.0)
        ok, why = st.gate("SV-NO", "closed", "t", 1.0)                     # closing a NO valve energizes it
        self.assertFalse(ok)
        self.assertIn("no relay line", why)
        self.assertTrue(st.gate("SV-NO", "open", "t", 1.0)[0])             # its rest state is fine

    def test_arm_is_refused_without_an_arm_line_or_a_working_relay_module(self):
        w = make_wiring(armLine=None)
        r = self.rig(wiring=w)
        st = self.stand(r)
        ok, why = st.set_armed(True, "t", 1.0)
        self.assertFalse(ok)
        self.assertIn("armLine", why)
        self.assertFalse(st.armed)
        r2 = self.rig(devices=[m for m in MODS if m != "relays"])
        st2 = Stand([Valve("SV-A", "closed")], time.monotonic, time.time, io=r2.io)
        wait_for(lambda: r2.io._rt.out.state == "missing")
        ok, why = st2.set_armed(True, "t", 1.0)
        self.assertFalse(ok)
        self.assertIn("relay output module", why)

    def test_without_any_wiring_nothing_can_be_energized_or_armed(self):
        fake = Fake()
        with fake.installed():
            io = daqmx.DaqmxIO()
            io.start()
            try:
                st = Stand([Valve("SV-A", "closed")], time.monotonic, time.time, io=io)
                self.assertFalse(io.valve_wired("SV-A"))
                self.assertFalse(st.set_armed(True, "t", 1.0)[0])
                self.assertEqual(io.describe(), {"valves": [], "sensors": []})
                self.assertFalse(io.status()["connected"])
                self.assertEqual(io.read_inputs().readings, {})
            finally:
                io.stop()

    # ------------------------------------------------------ failure modes ----

    def test_a_missing_module_is_loud_and_only_its_channels_are_invalid(self):
        r = self.rig(devices=[m for m in MODS if m != "pt"])
        r.fake.set_value(dev("tc1"), 0, 70.0)
        r.readings("TC1")
        self.assertTrue(wait_for(lambda: "missing" in r.io.read_inputs().invalid.get("PT1", "")))
        self.assertIn("NI-9208", r.io.read_inputs().invalid["PT1"])
        self.assertTrue(wait_for(lambda: any("MODULE MISSING" in m for _lv, m in r.io._notes)))
        notes = r.io.drain_notes()
        self.assertTrue(any(lv == "error" and "pt (NI-9208, slot 3)" in m for lv, m in notes))
        st = r.io.status()
        self.assertFalse(st["connected"])
        row = [m for m in st["modules"] if m["id"] == "pt"][0]
        self.assertEqual(row["state"], "missing")
        self.assertEqual([m["state"] for m in st["modules"] if m["id"] == "tc1"], ["ok"])

    def test_a_read_error_rebuilds_the_task_and_does_not_stop_anything_else(self):
        r = self.rig()
        r.fake.set_value(dev("tc1"), 0, 70.0)
        r.readings("PT1", "TC1")
        before = len(r.fake.tasks_of(dev("pt")))
        r.fake.read_errors[dev("pt")] = DaqError("The transfer was aborted by the client (-200278)")
        self.assertTrue(wait_for(lambda: "PT1" in r.io.read_inputs().invalid))
        for _ in range(200):                                                 # the scan keeps asking
            inp = r.io.read_inputs()
            r.io.write_outputs({"SV-A": "closed"})
        self.assertIn("TC1", inp.readings)
        self.assertNotIn("PT1", inp.readings)
        self.assertTrue(wait_for(lambda: any("failed" in m for _lv, m in r.io._notes)))
        del r.fake.read_errors[dev("pt")]
        r.readings("PT1")
        self.assertGreater(len(r.fake.tasks_of(dev("pt"))), before)           # rebuilt, not retried on the dead one
        self.assertTrue(r.fake.tasks_of(dev("pt"))[0].closed)

    def test_a_failed_output_write_is_loud_and_recovers(self):
        r = self.rig()
        r.ready()
        r.fake.write_errors[dev("relays")] = DaqError("write failed")
        r.io.write_outputs({})
        self.assertTrue(wait_for(lambda: any("OUTPUT MODULE FAILED" in m for _lv, m in r.io._notes)))
        self.assertIsNotNone(r.io.arm_unavailable())
        del r.fake.write_errors[dev("relays")]
        self.assertTrue(wait_for(lambda: r.io.arm_unavailable() is None))

    def test_read_and_write_never_block_on_a_slow_thermocouple_module(self):
        r = self.rig()
        r.fake.tc_delay = 3.0                  # a blocked caller would wait this long
        r.ready(["pt", "relays"])
        times = []
        for _ in range(300):
            t = time.perf_counter()
            r.io.read_inputs()
            r.io.write_outputs({"SV-A": "closed"})
            times.append(time.perf_counter() - t)
        self.assertLess(sorted(times)[len(times) // 2], 0.005)             # typical call: well under a scan
        self.assertLess(max(times), 1.0)                                    # never waits for the 9211
        self.assertTrue(r.io.read_inputs().invalid.get("TC1"))                 # still starting: invalid, not blocking
        self.assertIn("PT1", r.io.read_inputs().readings)

    def test_a_stale_module_reads_invalid_not_frozen(self):
        w = make_wiring()
        for m in w["modules"]:
            if m["id"] == "pt":
                m["staleS"] = 0.15
        r = self.rig(wiring=w)
        r.readings("PT1")
        r.fake.avail = 0                                                       # the module stops delivering samples
        self.assertTrue(wait_for(lambda: "stale" in r.io.read_inputs().invalid.get("PT1", ""), 2.0))

    def test_optional_properties_that_a_module_lacks_do_not_stop_it(self):
        r = self.rig(start=False)
        r.fake.unsupported = {"ai_adc_timing_mode", "ai_filter_enable", "ai_auto_zero_mode"}
        r.io.start()
        r.io.apply_wiring(None, r.valves, ["PT1"])
        r.fake.set_value(dev("pt"), 3, 0.012)
        self.assertAlmostEqual(r.readings("PT1", "LC1")["PT1"], 800.0)

    def test_the_9211_gets_no_sample_clock_and_the_others_do(self):
        r = self.rig()
        r.ready()
        timed = [d for d, _rate in r.fake.timing_calls]
        self.assertNotIn(dev("tc1"), timed)
        for mid in ("pt", "ptFast", "lc", "coilSense"):
            self.assertIn(dev(mid), timed)
        rates = dict(r.fake.timing_calls)
        self.assertGreater(rates[dev("ptFast")], rates[dev("pt")])              # the fast module is asked for more

    def test_the_9208s_are_high_speed_and_the_9237_buffer_follows_the_coerced_rate(self):
        r = self.rig(start=False)
        r.fake.coerce[dev("lc")] = 1612.9
        r.io.start()
        r.io.apply_wiring(None, r.valves, [])
        r.ready()
        pt = r.fake.open_tasks(dev("pt"))[0]
        self.assertEqual(pt.props["ai_adc_timing_mode"], daqmx_c.ADC_HIGH_SPEED)
        self.assertIs(pt.props["ai_filter_enable"], False)
        lc = r.fake.open_tasks(dev("lc"))[0]
        self.assertEqual(lc.input_buf_size, int(1612.9 * 60))
        self.assertAlmostEqual(r.io._rt.workers["lc"].actual_rate_hz, 1612.9)

    def test_modules_are_found_by_product_type_with_the_slot_as_fallback(self):
        r = self.rig(start=False, devices=False)
        r.fake.add_device("cRIO1", "cRIO-9047")
        for mid in MODS:
            if mid != "pt":
                r.fake.add_device(dev(mid), PRODUCT[mid], MODS[mid])
        r.fake.add_device("Mod8", "NI 9208", 8)               # the pt module is not in slot 3 after all
        r.io.start()
        r.ready()
        self.assertEqual(r.io._rt.workers["pt"].device, "Mod8")
        self.assertEqual(r.io._rt.workers["ptFast"].device, "Mod4")           # its own slot wins its own module
        self.assertTrue(any("slot 3 has no NI-9208" in m for _lv, m in r.io._notes))

    def test_device_names_come_from_enumeration_not_from_a_prefix(self):
        # Names that no prefix rule would produce: whatever DAQmx enumerates is used.
        r = self.rig(start=False, devices=False)
        names = {"relays": "Alpha", "coilSense": "Bravo", "pt": "Charlie", "ptFast": "Delta",
                 "tc1": "Echo", "tc2": "Foxtrot", "lc": "Golf"}
        for mid, name in names.items():
            r.fake.add_device(name, PRODUCT[mid], MODS[mid])
        r.io.start()
        r.io.apply_wiring(None, r.valves, [])
        r.ready()
        for mid in ("relays", "coilSense", "pt", "ptFast", "tc1", "lc"):
            self.assertEqual(r.io._rt.workers[mid].device, names[mid], mid)
        self.assertEqual(r.fake.open_tasks("Charlie")[0].channel_names, ["Charlie/ai3"])

    def test_the_exact_cRIO_9047_product_strings_match_their_modules(self):
        measured = ["cRIO-9047", "NI 9476", "NI 9205 (DSUB)", "NI 9208", "NI 9208", "NI 9211", "NI 9211",
                    "NI 9237 (DSUB)"]
        keys = [W.product_key(p) for p in measured]
        self.assertEqual(keys[1:], ["NI-9476", "NI-9205", "NI-9208", "NI-9208", "NI-9211", "NI-9211", "NI-9237"])
        r = self.rig(start=False, devices=False)
        r.fake.add_device("cRIO1", measured[0])
        for slot, product in enumerate(measured[1:], 1):
            r.fake.add_device("Mod%d" % slot, product, slot)
        rt = daqmx._Runtime(r.io, W.parse(r.wiring)[0])
        found = rt._devices()
        self.assertEqual([(d.name, d.model, d.slot) for d in found][:3],
                         [("cRIO1", "NI-9047", None), ("Mod1", "NI-9476", 1), ("Mod2", "NI-9205", 2)])
        r.io.start()
        r.ready()
        self.assertEqual(dict((m, w.device) for m, w in r.io._rt.workers.items()),
                         {"relays": "Mod1", "coilSense": "Mod2", "pt": "Mod3", "ptFast": "Mod4",
                          "tc1": "Mod5", "lc": "Mod7"})

    def test_two_modules_of_one_model_are_told_apart_by_slot(self):
        # The 9208 in slot 4 is `pt` and the one in slot 3 is `ptFast`, whatever order they enumerate in.
        w = make_wiring()
        for m in w["modules"]:
            if m["id"] == "pt":
                m["slot"] = 4
            if m["id"] == "ptFast":
                m["slot"] = 3
        r = self.rig(wiring=w)
        r.ready()
        self.assertEqual(r.io._rt.workers["pt"].device, "Mod4")
        self.assertEqual(r.io._rt.workers["ptFast"].device, "Mod3")
        # And the same for the 9211s: tc1 in slot 6, tc2 in slot 5.
        w2 = make_wiring()
        for m in w2["modules"]:
            if m["id"] == "tc1":
                m["slot"] = 6
            if m["id"] == "tc2":
                m["slot"] = 5
        w2["sensors"]["TC2"] = {"module": "tc2", "channel": 1, "type": "K"}
        r2 = self.rig(wiring=w2)
        r2.ready()
        self.assertEqual(r2.io._rt.workers["tc1"].device, "Mod6")
        self.assertEqual(r2.io._rt.workers["tc2"].device, "Mod5")

    def test_a_failed_enumeration_leaves_modules_missing_and_names_nothing_it_did_not_see(self):
        r = self.rig(start=False)
        r.fake.scan_error = "the service is not running"
        r.io.start()
        r.io.apply_wiring(None, r.valves, [])
        self.assertTrue(wait_for(lambda: r.io._rt.workers["pt"].state == "missing"))
        self.assertIn("enumeration failed", r.io._rt.workers["pt"].detail)
        self.assertEqual(r.fake.tasks, [])
        self.assertIsNotNone(r.io.arm_unavailable())

    # ------------------------------------------- reservation conflicts ----

    def test_a_reserved_relay_module_is_retried_reported_and_blocks_arm(self):
        r = self.rig(start=False)
        r.fake.reserved_by_other = {dev("relays")}
        with mock.patch.object(daqmx, "RESERVE_BACKOFF_S", 0.02), mock.patch.object(daqmx, "RESERVE_BACKOFF_MAX_S", 0.05):
            r.io.start()
            r.io.apply_wiring(None, r.valves, ["PT1"])
            out = lambda: r.io._rt.out
            self.assertTrue(wait_for(lambda: len(r.fake.reservation_attempts) >= 3))     # retried, with back-off
            self.assertEqual(out().state, "error")
            self.assertIn("reserved by another task", out().detail)
            self.assertIn("-200022", out().detail)
            row = [m for m in r.io.status()["modules"] if m["id"] == "relays"][0]
            self.assertEqual(row["state"], "error")
            self.assertGreaterEqual(row["reserveRetries"], 2)
            self.assertFalse(r.io.status()["connected"])
            self.assertTrue(wait_for(lambda: any("OUTPUT MODULE FAILED" in m and "reserved" in m
                                                 for _lv, m in r.io._notes)))
            # The gate: ARM refused, nothing written, other modules unaffected.
            st = Stand([r.valves["SV-A"]], time.monotonic, time.time, io=r.io)
            ok, why = st.set_armed(True, "t", 1.0)
            self.assertFalse(ok)
            self.assertIn("relay output module", why)
            r.io.write_arm(True)
            r.io.write_outputs({"SV-A": "open"})
            time.sleep(0.1)
            self.assertEqual(r.fake.lines, {})
            self.assertIn("PT1", r.readings("PT1"))
            # It clears: the module comes up, ARM is allowed, and the streak resets.
            r.fake.reserved_by_other = set()
            self.assertTrue(wait_for(lambda: out().state == "ok"))
            self.assertIsNone(r.io.arm_unavailable())
            self.assertEqual(out().reserve_streak, 0)
            self.assertTrue(all(t.closed for t in r.fake.tasks_of(dev("relays"))[:-1]))   # failed attempts were cleared
            self.assertTrue(wait_for(lambda: any("relays" in m and "is up" in m for _lv, m in r.io._notes)))

    def test_a_reservation_conflict_on_an_input_module_is_retried_too(self):
        r = self.rig(start=False)
        r.fake.reserved_by_other = {dev("pt")}
        with mock.patch.object(daqmx, "RESERVE_BACKOFF_S", 0.02), mock.patch.object(daqmx, "RESERVE_BACKOFF_MAX_S", 0.05):
            r.io.start()
            r.io.apply_wiring(None, r.valves, ["PT1"])
            self.assertTrue(wait_for(lambda: len(r.fake.reservation_attempts) >= 2))
            self.assertIn("reserved by another task", r.io._rt.workers["pt"].detail)
            self.assertTrue(wait_for(lambda: "PT1" in r.io.read_inputs().invalid))
            r.fake.reserved_by_other = set()
            self.assertAlmostEqual(r.readings("PT1")["PT1"], 800.0)

    def test_the_reservation_backoff_grows_and_is_capped(self):
        r = self.rig(start=False)
        w = daqmx._Worker(daqmx._Runtime(r.io, W.parse(r.wiring)[0]), W.parse(r.wiring)[0].modules["pt"], [3])
        w.rt.io._note = lambda *a: None
        with mock.patch.object(daqmx, "RESERVE_BACKOFF_S", 0.5), mock.patch.object(daqmx, "RESERVE_BACKOFF_MAX_S", 3.0):
            exc = daqmx_c.DaqmxError(-200022, "reserved")
            waits = [w._fail(exc) for _ in range(5)]
            self.assertEqual(waits, [0.5, 1.0, 2.0, 3.0, 3.0])
            self.assertEqual(w._fail(RuntimeError("other")), daqmx.REOPEN_WAIT_S)     # another fault: back to the short wait

    # --------------------------------------------------- wiring in bundles ----

    def test_unchanged_wiring_keeps_its_tasks_and_changed_wiring_rebuilds_them(self):
        r = self.rig()
        r.ready()
        n = len(r.fake.tasks)
        r.io.apply_wiring(copy.deepcopy(r.wiring), r.valves, [])
        r.io.apply_wiring(None, r.valves, [])
        time.sleep(0.1)
        self.assertEqual(len(r.fake.tasks), n)
        moved = copy.deepcopy(r.wiring)
        moved["sensors"]["PT1"]["channel"] = 9
        r.io.apply_wiring(moved, r.valves, [])
        self.assertTrue(wait_for(lambda: len(r.fake.tasks) > n))
        r.ready()
        self.assertTrue(wait_for(lambda: len(r.fake.open_tasks(dev("pt"))) == 1))
        self.assertEqual(r.fake.open_tasks(dev("pt"))[0].channel_names, ["Mod3/ai9"])

    def test_apply_wiring_logs_what_is_unassigned_once(self):
        r = self.rig()
        notes = r.io.apply_wiring(None, r.valves, ["PT1", "LC2"])
        text = " | ".join(notes)
        self.assertIn("SV-X", text)
        self.assertIn("can NEVER be energized", text)
        self.assertIn("LC2", text)

    def test_describe_comes_from_the_wiring(self):
        r = self.rig()
        d = r.io.describe()
        self.assertEqual(sorted(v["id"] for v in d["valves"]), ["SV-A", "SV-NO", "SV-X"])
        self.assertEqual(sorted(d["sensors"]), ["LC1", "LC2", "PT1", "PT2", "TC1"])

    def test_status_lists_every_module(self):
        r = self.rig()
        r.ready()
        st = r.io.status()
        self.assertEqual([m["id"] for m in st["modules"]], list(MODS))
        states = dict((m["id"], m["state"]) for m in st["modules"])
        self.assertEqual(states["tc2"], "unassigned")
        self.assertEqual(states["pt"], "ok")
        self.assertTrue(st["connected"])

    def test_a_bundle_with_bad_wiring_is_refused_and_nothing_changes(self):
        r = self.rig()
        st = Stand([r.valves["SV-A"]], time.monotonic, time.time, io=r.io)
        bad = make_wiring()
        bad["valves"]["SV-NO"]["line"] = 2                                     # SV-A's line
        res = st.configure({"valves": [{"id": "SV-A"}], "sensors": ["PT1"]}, "h" * 64, 1.0, {}, bad)
        self.assertFalse(res[0])
        self.assertIn("wiring refused", res[1])
        self.assertIn("relay line 2", res[1])
        self.assertEqual(r.io._rt.wiring.raw["valves"]["SV-NO"]["line"], 3)

    def test_wiring_is_part_of_what_an_armed_activation_may_not_change(self):
        r = self.rig()
        st = Stand([r.valves["SV-A"]], time.monotonic, time.time, io=r.io)
        cfg = {"valves": [{"id": "SV-A"}], "sensors": ["PT1"]}
        self.assertTrue(st.configure(cfg, "a" * 64, 1.0, {}, make_wiring())[0])
        r.ready()
        self.assertTrue(st.set_armed(True, "t", 2.0)[0])
        moved = make_wiring()
        moved["sensors"]["PT1"]["channel"] = 5
        ok, why = st.configure(cfg, "b" * 64, 3.0, {}, moved)
        self.assertFalse(ok)
        self.assertIn("disarm first", why)
        self.assertEqual(r.io._rt.wiring.raw["sensors"]["PT1"]["channel"], 3)
        self.assertTrue(st.configure(cfg, "c" * 64, 3.0, {}, make_wiring())[0])   # the same wiring is fine armed
        st.set_armed(False, "t", 4.0)
        self.assertTrue(st.configure(cfg, "b" * 64, 5.0, {}, moved)[0])
        self.assertEqual(r.io._rt.wiring.raw["sensors"]["PT1"]["channel"], 5)

    def test_bundle_check_reports_bad_wiring(self):
        r = self.rig()
        st = Stand([r.valves["SV-A"]], time.monotonic, time.time, io=r.io)
        bad = make_wiring()
        bad["sensors"]["PT1"]["module"] = "nope"
        text = json.dumps({"stand": {"valves": [{"id": "SV-A"}], "sensors": ["PT1"]}, "scripts": {}, "wiring": bad})
        ok, _err, extra = st._op_bundle_check({"text": text}, "t", 1.0)
        self.assertTrue(ok)
        self.assertFalse(extra["valid"])
        self.assertIn("wiring refused", extra["error"])

    # --------------------------------------------------------- start-up ----

    def test_a_missing_library_exits_naming_phase_0_3(self):
        from controller import __main__ as entry

        class Args(object):
            io = "daqmx"
            hardware = None
        gone = daqmx_c.DaqmxUnavailable("libnidaqmx.so.1: cannot open shared object file")
        with mock.patch.object(daqmx_c, "_binding", None), mock.patch.object(daqmx_c, "load_library", side_effect=gone):
            with self.assertRaises(SystemExit) as cm:
                entry.build_io(Args())
            self.assertIn("Phase 0.3", str(cm.exception))
            self.assertIn("libnidaqmx.so.1", str(cm.exception))
            with self.assertRaises(RuntimeError):
                daqmx.DaqmxIO().start()

    def test_a_hardware_file_with_a_crio_section_loads(self):
        import tempfile
        path = os.path.join(tempfile.mkdtemp(), "hw.json")
        with open(path, "w") as f:
            json.dump({"stand": "X", "crio": make_wiring()}, f)
        try:
            with Fake().installed():
                io = daqmx.DaqmxIO.from_file(path)
                self.assertEqual(sorted(io._initial["sensors"]), ["LC1", "LC2", "PT1", "PT2", "TC1"])
            with open(path, "w") as f:
                json.dump({"crio": {"modules": "nope"}}, f)
            with self.assertRaises(SystemExit):
                daqmx.DaqmxIO.from_file(path)
        finally:
            os.remove(path)
            os.rmdir(os.path.dirname(path))

    def test_the_backend_imports_nothing_outside_the_standard_library(self):
        import ast
        stdlib = set(getattr(sys, "stdlib_module_names", ())) or set(
            "ctypes json math sys threading time os re collections errno socket struct".split())
        for name in ("daqmx.py", "daqmx_c.py"):
            path = os.path.join(ROOT, "crio", "controller", "io", name)
            with open(path, encoding="utf-8") as f:
                tree = ast.parse(f.read())
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    mods = [a.name.split(".")[0] for a in node.names]
                elif isinstance(node, ast.ImportFrom):
                    if node.level:                                   # a relative import: our own package
                        continue
                    mods = [(node.module or "").split(".")[0]]
                else:
                    continue
                for m in mods:
                    self.assertIn(m, stdlib, "%s imports %s" % (name, m))
                    self.assertNotIn(m, ("nidaqmx", "numpy"))

    def test_the_backend_module_imports_without_the_library(self):
        import importlib
        gone = daqmx_c.DaqmxUnavailable("no library")
        with mock.patch.object(daqmx_c, "_binding", None), mock.patch.object(daqmx_c, "load_library", side_effect=gone):
            importlib.reload(daqmx)                  # importing it must not need the driver
            with self.assertRaises(daqmx_c.DaqmxUnavailable):
                daqmx_c.api()
        importlib.reload(daqmx)


def DaqmxErr(code):
    return daqmx_c.DaqmxError(code, "test")


def loaded_wiring():
    """Every PT channel of the general NI 9208 assigned (the benchmark wiring), two on the
    fast one, and all four load cells."""
    w = make_wiring()
    for ch in (0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13):          # with PT1 on 3: 14 channels
        w["sensors"]["G%d" % ch] = {"module": "pt", "channel": ch, "maxPsi": 1600}
    w["sensors"]["F1"] = {"module": "ptFast", "channel": 1, "maxPsi": 1000}
    for ch in (0, 2, 3):
        w["sensors"]["L%d" % ch] = {"module": "lc", "channel": ch, "slope": 1000.0}
    for m in w["modules"]:
        if m["id"] == "pt":
            m["rateHz"] = 100
        if m["id"] == "ptFast":
            m["rateHz"] = 250
    return w


class RateLimitCase(unittest.TestCase):
    """What a card can actually sample at (measured: the NI 9208 shares 500 S/s), and what a
    configuration error does (no tight rebuild loop)."""

    def rig(self, **kw):
        r = Rig(self, start=False, **kw)
        r.fake.max_aggregate = {dev("pt"): 500.0, dev("ptFast"): 500.0}
        self.stderr = []
        patcher = mock.patch.object(daqmx, "_note_err", self.stderr.append)
        patcher.start()
        self.addCleanup(patcher.stop)
        return r

    def start(self, r):
        r.io.start()
        r.io.apply_wiring(None, r.valves, [])

    def row(self, r, mid):
        return [m for m in r.io.status()["modules"] if m["id"] == mid][0]

    def test_a_rate_the_card_cannot_do_is_clamped_and_noted_once(self):
        r = self.rig(wiring=loaded_wiring())
        with mock.patch.object(daqmx, "REOPEN_WAIT_S", 0.01):
            self.start(r)
            self.assertTrue(r.ready())
            self.assertEqual(r.fake.open_tasks(dev("pt"))[0].rate, 500.0 / 14)
            row = self.row(r, "pt")
            self.assertAlmostEqual(row["rateHz"], 500.0 / 14)
            self.assertEqual(row["configuredRateHz"], 100)
            self.assertEqual(row["state"], "ok")
            before = len(r.fake.tasks_of(dev("pt")))
            r.fake.read_errors[dev("pt")] = DaqError("transient", -200324)          # force rebuilds
            self.assertTrue(wait_for(lambda: len(r.fake.tasks_of(dev("pt"))) >= before + 3))
            del r.fake.read_errors[dev("pt")]
            self.assertTrue(r.ready())
        clamp = [m for m in self.stderr if "card max" in m]
        self.assertEqual(len(clamp), 1, clamp)
        self.assertIn("configured 100 Hz", clamp[0])
        self.assertIn("14 channel", clamp[0])
        self.assertIn("running at 35.71 Hz", clamp[0])
        self.assertEqual(len([m for _lv, m in r.io._notes if "card max" in m]), 1)

    def test_a_two_channel_fast_card_at_250_hz_is_not_clamped(self):
        r = self.rig(wiring=loaded_wiring())
        self.start(r)
        self.assertTrue(r.ready())
        self.assertEqual(r.fake.open_tasks(dev("ptFast"))[0].rate, 250.0)
        row = self.row(r, "ptFast")
        self.assertEqual((row["rateHz"], row["configuredRateHz"]), (250.0, 250.0))
        self.assertEqual(len([m for m in self.stderr if "card max" in m]), 1)       # only the general card

    def test_a_card_that_cannot_say_keeps_the_old_behaviour(self):
        r = self.rig(wiring=make_wiring())                          # one PT on the 9208: fine at 100 Hz
        r.fake.max_rate_unsupported = {dev("pt")}
        self.start(r)
        self.assertTrue(r.ready())
        self.assertEqual(r.fake.open_tasks(dev("pt"))[0].rate, 100.0)
        self.assertEqual(self.row(r, "pt")["rateHz"], 100.0)
        self.assertEqual([m for m in self.stderr if "card max" in m], [])

    def test_a_configuration_error_is_not_rebuilt_in_a_tight_loop_and_recovers_later(self):
        r = self.rig(wiring=loaded_wiring())
        r.fake.max_rate_unsupported = {dev("pt")}                   # so the impossible 100 Hz is requested
        with mock.patch.object(daqmx, "REOPEN_WAIT_S", 0.01), mock.patch.object(daqmx, "CONFIG_BACKOFF_S", 0.3), \
                mock.patch.object(daqmx, "CONFIG_BACKOFF_MAX_S", 0.6):
            self.start(r)
            w = None
            self.assertTrue(wait_for(lambda: r.io._rt.workers["pt"].state == "error"))
            w = r.io._rt.workers["pt"]
            time.sleep(0.7)
            attempts = len(r.fake.tasks_of(dev("pt")))
            self.assertLessEqual(attempts, 4)                       # a transient error would have rebuilt ~70 times
            self.assertIn("configuration error", w.detail)
            self.assertIn("-200332", w.detail)
            self.assertEqual(self.row(r, "pt")["state"], "error")
            invalid = r.io.read_inputs().invalid
            self.assertIn("-200332", invalid["G0"])
            self.assertIn("failed", invalid["G0"])
            self.assertEqual(len([m for m in self.stderr if "-200332" in m]), 1, self.stderr)   # once per streak
            self.assertTrue(all(t.closed for t in r.fake.tasks_of(dev("pt"))))
            r.fake.max_aggregate = {}                               # the configuration is fixed
            self.assertTrue(wait_for(lambda: w.state == "ok", 3.0))   # the next retry picks it up
            self.assertEqual(w.config_streak, 0)

    def test_the_configuration_backoff_doubles_to_its_cap(self):
        r = self.rig(wiring=make_wiring())
        parsed = W.parse(r.wiring)[0]
        w = daqmx._Worker(daqmx._Runtime(r.io, parsed), parsed.modules["pt"], [3])
        waits = [w._fail(DaqmxErr(-200332)) for _ in range(6)]
        self.assertEqual(waits, [30.0, 60.0, 120.0, 240.0, 300.0, 300.0])
        self.assertEqual(w._fail(DaqmxErr(-200452)), 300.0)         # a REQUIRED setting that is unsupported
        self.assertEqual(w._fail(DaqmxErr(-200324)), daqmx.REOPEN_WAIT_S)     # transient: short wait, streak reset
        self.assertEqual(w.config_streak, 0)
        self.assertEqual(w._fail(DaqmxErr(-200022)), daqmx.RESERVE_BACKOFF_S)
        self.assertEqual(w._fail(DaqmxErr(-200279)), daqmx.REOPEN_WAIT_S)

    def test_a_transient_error_still_recovers_quickly(self):
        r = self.rig(wiring=make_wiring())
        self.start(r)
        self.assertTrue(r.ready())
        before = len(r.fake.tasks_of(dev("pt")))
        r.fake.read_errors[dev("pt")] = DaqmxErr(-200324)           # the device went away for a moment
        self.assertTrue(wait_for(lambda: r.io._rt.workers["pt"].state == "error"))
        self.assertEqual(r.io._rt.workers["pt"].config_streak, 0)
        self.assertNotIn("configuration", r.io._rt.workers["pt"].detail)
        del r.fake.read_errors[dev("pt")]
        self.assertTrue(wait_for(lambda: r.io._rt.workers["pt"].state == "ok", 2.0))     # ~0.25 s, not 30
        self.assertGreater(len(r.fake.tasks_of(dev("pt"))), before)

    def test_an_unsupported_best_effort_property_is_warned_once_per_module(self):
        r = self.rig(wiring=loaded_wiring())
        r.fake.unsupported = {"ai_adc_timing_mode", "ai_filter_enable", "ai_auto_zero_mode"}
        with mock.patch.object(daqmx, "REOPEN_WAIT_S", 0.01):
            self.start(r)
            self.assertTrue(r.ready())
            before_pt = len(r.fake.tasks_of(dev("pt")))
            before_lc = len(r.fake.tasks_of(dev("lc")))
            r.fake.read_errors[dev("pt")] = DaqmxErr(-200324)
            r.fake.read_errors[dev("lc")] = DaqmxErr(-200324)
            self.assertTrue(wait_for(lambda: len(r.fake.tasks_of(dev("pt"))) >= before_pt + 3
                                     and len(r.fake.tasks_of(dev("lc"))) >= before_lc + 3))
            r.fake.read_errors.clear()
            self.assertTrue(r.ready())
        for text, expected in (("9208 filter disable unavailable", 2), ("9208 ADC timing mode unavailable", 2),
                               ("9237 auto-zero unavailable", 1), ("9237 ADC timing mode unavailable", 1)):
            hits = [m for m in self.stderr if text in m]
            self.assertEqual(len(hits), expected, (text, hits))      # the two 9208 modules warn once each


class ScanIntegrationCase(unittest.TestCase):
    """The backend under the real scan and stand, as main.py wires them."""

    def test_the_scan_runs_on_it_and_a_command_reaches_the_line(self):
        import queue
        from controller.scan import Scan

        class Outbox(object):
            def __init__(self):
                self.replies, self.events, self.frames = [], [], []

            def reply(self, conn, msg):
                self.replies.append(msg)

            def event(self, msg):
                self.events.append(msg)

            def telemetry(self, frame):
                self.frames.append(frame)

        rig = Rig(self, devices=[m for m in MODS if m != "tc2"])
        valves = [rig.valves["SV-A"], rig.valves["SV-NO"], rig.valves["SV-X"]]
        stand = Stand(valves, time.monotonic, time.time, sensors=["PT1", "LC2"], io=rig.io)
        rig.io.apply_wiring(None, stand.valves, ["PT1", "LC2"])
        inbox, out = queue.Queue(), Outbox()
        scan = Scan(rig.io, stand, inbox, out, hz=100, telemetry_hz=100, link_info=lambda: {"hbAgeMs": 10, "droppedFrames": 0})
        rig.ready()

        def scans(n):
            for _ in range(n):
                scan.scan_once()
                time.sleep(0.01)

        scans(3)
        inbox.put((None, {"id": 1, "op": "arm", "args": {"armed": True}, "src": "t"}))
        inbox.put((None, {"id": 2, "op": "valve.set", "args": {"valve": "SV-A", "state": "open"}, "src": "t"}))
        inbox.put((None, {"id": 3, "op": "valve.set", "args": {"valve": "SV-X", "state": "open"}, "src": "t"}))
        scans(2)
        by_id = dict((r["re"], r) for r in out.replies if "re" in r)
        self.assertTrue(by_id[1]["ok"])
        self.assertTrue(by_id[2]["ok"])
        self.assertFalse(by_id[3]["ok"])
        self.assertIn("no relay line", by_id[3]["error"])
        self.assertTrue(wait_for(lambda: (scans(1), rig.line("relays", 2) is True and rig.line("relays", 0) is True)[1]))
        frame = out.frames[-1]
        self.assertEqual(frame["invalid"]["LC2"], "not assigned in the wiring")
        self.assertIn("PT1", frame["readings"])
        self.assertEqual([m["id"] for m in frame["io"]["modules"]], list(MODS))
        self.assertIn("amps", frame["valves"]["SV-A"])                    # feedback is wired, so the frame carries it
        scans(1)
        # Unplug the relay module's task: the scan keeps going and says so in the log.
        rig.fake.write_errors[dev("relays")] = DaqError("gone")
        scans(5)
        self.assertTrue(wait_for(lambda: (scans(1), any("OUTPUT MODULE FAILED" in e.get("message", "") for e in out.events))[1]))


class WiringCase(unittest.TestCase):
    def errors(self, mutate):
        w = make_wiring()
        mutate(w)
        return W.parse(w)[1]

    def test_the_example_file_loads_and_lists_every_sensor_and_valve_unassigned(self):
        with open(os.path.join(ROOT, "config", "hardware-crio.example.json"), encoding="utf-8") as f:
            doc = json.load(f)
        wiring, errors = W.parse(doc["crio"])
        self.assertEqual(errors, [])
        self.assertEqual([m.product for m in wiring.modules.values()],
                         ["NI-9476", "NI-9205", "NI-9208", "NI-9208", "NI-9211", "NI-9211", "NI-9237"])
        self.assertEqual(wiring.chassis, "cRIO1")
        self.assertEqual([m.slot for m in wiring.modules.values()], [1, 2, 3, 4, 5, 6, 7])
        with open(os.path.join(ROOT, "config", "stand.json"), encoding="utf-8") as f:
            stand = json.load(f)
        self.assertEqual(sorted(wiring.sensors), sorted(s["id"] for s in stand["sensors"]))
        self.assertEqual(sorted(wiring.valves), sorted(v["id"] for v in stand["valves"]))
        self.assertEqual(wiring.unassigned_sensors(), sorted(wiring.sensors))
        self.assertEqual(wiring.unwired_valves(), sorted(wiring.valves))
        self.assertIsNone(wiring.arm_line)
        self.assertIsNone(wiring.deadman_line)
        self.assertEqual(wiring.valves["SV-FBB"].shunt_ohms, 0.1)

    def test_catches_the_mistakes_that_would_read_or_drive_the_wrong_thing(self):
        def has(mutate, text):
            self.assertTrue(any(text in e for e in self.errors(mutate)), (text, self.errors(mutate)))

        has(lambda w: w["valves"]["SV-NO"].update(line=2), "both on relay line 2")
        has(lambda w: w.update(armLine=2), "armLine is line 2")
        has(lambda w: w.update(deadmanLine=0), "same line")
        has(lambda w: w["valves"]["SV-A"].update(line=32), "not an NI-9476 line")
        has(lambda w: w["valves"]["SV-A"].update(senseChannel=9), "not a differential NI-9205 input")
        has(lambda w: w["valves"]["SV-NO"].update(senseChannel=0), "both on coil-sense channel 0")
        has(lambda w: w["valves"]["SV-A"].update(shuntOhms=0), "shuntOhms")
        has(lambda w: w["sensors"]["PT1"].update(channel=16), "not an input of NI-9208")
        has(lambda w: w["sensors"]["PT1"].update(module="nope"), "not in the module list")
        has(lambda w: w["sensors"]["PT1"].update(module="relays"), "cannot carry a sensor")
        has(lambda w: w["sensors"]["PT2"].update(module="pt", channel=3), "both on pt channel 3")
        has(lambda w: w["sensors"]["PT1"].update(channel=None), "both module and channel")
        has(lambda w: w["sensors"]["PT1"].update(maxPsi=-1), "maxPsi")
        has(lambda w: w["sensors"]["TC1"].update(type="Q"), "thermocouple type")
        has(lambda w: w["modules"][2].update(slot=1), "both in slot 1")
        has(lambda w: w["modules"][2].update(role="relays", product="NI-9476"), "only one module may have the role relays")
        has(lambda w: w["modules"][3].update(product="NI-9205"), "needs a NI-9208")
        has(lambda w: w["modules"][1].update(rangeV=3), "rangeV")

    def test_two_modules_of_one_model_need_slots_once_channels_are_assigned(self):
        def unslot(w):
            for m in w["modules"]:
                if m["id"] in ("pt", "ptFast"):
                    m["slot"] = None
        errors = self.errors(unslot)
        self.assertTrue(any("shares its model" in e for e in errors), errors)
        w = make_wiring()
        unslot(w)
        w["sensors"] = {"PT1": {"module": None, "channel": None}}
        self.assertEqual(W.parse(w)[1], [])                     # nothing assigned on them: fine

    def test_everything_null_is_legal(self):
        w = make_wiring()
        for m in w["modules"]:
            m["slot"] = None
        for s in w["sensors"].values():
            s["module"] = s["channel"] = None
        for v in w["valves"].values():
            v["line"] = v["senseChannel"] = None
        w["armLine"] = w["deadmanLine"] = None
        wiring, errors = W.parse(w)
        self.assertEqual(errors, [])
        self.assertEqual(wiring.wired_valves(), set())

    def test_comments_are_ignored_and_stripped(self):
        w = make_wiring()
        w["_comment"] = ["x"]
        w["modules"][0]["_why"] = "y"
        self.assertEqual(W.parse(w)[1], [])
        self.assertNotIn("_comment", W.strip_comments(w))
        self.assertNotIn("_why", W.strip_comments(w)["modules"][0])

    def test_report_names_what_is_unassigned(self):
        wiring, _ = W.parse(make_wiring())
        text = " ".join(wiring.report(["SV-A", "SV-X", "SV-NEW"], ["PT1", "LC2", "GHOST"]))
        self.assertIn("SV-NEW, SV-X", text)
        self.assertIn("GHOST, LC2", text)


if __name__ == "__main__":
    unittest.main()


class SafeStateCase(unittest.TestCase):
    """ARCHITECTURE 3.3: a valve's safeState must be its de-energized state."""

    def activate(self, valves):
        st = Stand([], time.monotonic, time.time)
        res = st.configure({"valves": valves, "sensors": []}, "a" * 64, 1.0, {})
        return st, res

    def test_a_mismatched_valve_is_refused_and_named(self):
        for bad in ({"id": "V-OPEN", "safeState": "open"},                      # safe open, not normally open
                    {"id": "V-OPEN", "safeState": "closed", "normallyOpen": True}):
            st, res = self.activate([{"id": "V-OK", "safeState": "closed"}, bad])
            self.assertFalse(res[0])
            self.assertIn("V-OPEN", res[1])
            self.assertNotIn("V-OK", res[1])
            self.assertEqual(st.valves, {})                                        # nothing was taken

    def test_an_exception_with_a_reason_is_accepted_and_logged_as_an_error(self):
        v = {"id": "V-X", "safeState": "open", "safeStateException": True, "safeStateExceptionReason": "bench valve, vented by hand"}
        st, res = self.activate([v])
        self.assertTrue(res[0])
        lines = [e for e in st.drain_events() if e.get("level") == "error" and "V-X" in e["message"]]
        self.assertEqual(len(lines), 1)
        self.assertIn("bench valve, vented by hand", lines[0]["message"])

    def test_an_exception_without_a_reason_is_refused(self):
        for reason in (None, "", "  ", 5):
            v = {"id": "V-X", "safeState": "open", "safeStateException": True}
            if reason is not None:
                v["safeStateExceptionReason"] = reason
            res = self.activate([v])[1]
            self.assertFalse(res[0])
            self.assertIn("V-X", res[1])
            self.assertIn("safeStateExceptionReason", res[1])

    def test_the_real_stand_configs_activate(self):
        for name in ("stand.json", "moe.json"):
            with open(os.path.join(ROOT, "config", name), encoding="utf-8") as f:
                cfg = json.load(f)
            valves = [dict((k, v[k]) for k in ("id", "name", "safeState", "abortState", "normallyOpen", "requiresArm",
                                               "momentary", "momentaryMs") if k in v) for v in cfg["valves"]]
            res = self.activate(valves)[1]
            self.assertTrue(res[0], "%s: %s" % (name, res[1:]))
