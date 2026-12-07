"""@rule, @when, trip and permit: the always-on half of StandScript."""
import os
import shutil
import tempfile
import unittest

from controller.io.replay import ReplayIO
from controller.stand import Stand
from tests.helpers import FakeClock
from tests.script_helpers import Rig, make_cfg, READINGS


def rig_for(src, readings=None, armed=True, cfg=None, **kw):
    return Rig(cfg or make_cfg(), scripts={"t.py": src}, armed=armed, readings=readings, **kw)


class RuleTests(unittest.TestCase):
    def test_a_rule_runs_every_scan_from_top_to_bottom(self):
        r = rig_for("n = 0\n@rule\ndef a():\n    global n\n    n += 1\n    n += 1\n")
        before = r.eng.vars["n"]
        r.run_for(0.1)
        self.assertEqual(r.eng.vars["n"] - before, 20)

    def test_armed_only_and_enabled_false(self):
        r = rig_for("n = 0\nm = 0\n@rule(armed_only=True)\ndef a():\n    global n\n    n += 1\n"
                    "@rule(enabled=False)\ndef b():\n    global m\n    m += 1\n", armed=False)
        r.run_for(0.05)
        self.assertEqual((r.eng.vars["n"], r.eng.vars["m"]), (0, 0))
        r.stand.set_armed(True, "op", r.clock())
        r.run_for(0.05)
        self.assertEqual(r.eng.vars["n"], 5)
        self.assertEqual(r.eng.vars["m"], 0)
        r.stand.set_armed(False, "op", r.clock())
        r.run_for(0.05)
        self.assertEqual(r.eng.vars["n"], 5)
        self.assertTrue(r.op("rule.enable", name="b", enabled=True)[0])
        r.run_for(0.03)
        self.assertEqual(r.eng.vars["m"], 3)

    def test_rule_enable_is_disarmed_only_and_names_must_exist(self):
        r = rig_for("@rule\ndef a():\n    pass\n", armed=True)
        ok, err = r.op("rule.enable", name="a", enabled=False)[:2]
        self.assertFalse(ok)
        self.assertIn("DISARMED", err)
        r.stand.set_armed(False, "op", r.clock())
        self.assertTrue(r.op("rule.enable", name="a", enabled=False)[0])
        self.assertFalse(r.eng.frame(r.clock())["rules"]["a"]["enabled"])
        self.assertFalse(r.op("rule.enable", name="nope", enabled=True)[0])

    def test_a_rule_that_commands_a_valve_every_scan_holds_it_against_an_operator(self):
        r = rig_for("@rule\ndef hold():\n    if PT1 > 5:\n        open(V1)\n", readings=dict(READINGS, PT1=9))
        r.scan()
        self.assertEqual(r.out("V1"), "open")
        self.assertEqual(r.stand.valves_frame()["V1"]["owner"], "rule:hold")
        self.assertEqual(r.stand.valves_frame()["V1"]["src"], "rule:hold")
        # the operator clicks it shut (toward safe: accepted) ...
        self.assertTrue(r.stand.gate("V1", "closed", "operator", r.clock())[0])
        self.assertEqual(r.out("V1"), "closed")
        # ... and the rule opens it again a scan later: that is an interlock
        r.scan()
        self.assertEqual(r.out("V1"), "open")
        # when the rule stops acting the owner label goes away
        r.scan(PT1=0)
        self.assertIsNone(r.stand.valves_frame()["V1"]["owner"])

    def test_the_rule_frame_says_whether_it_acted_and_when_a_rule_started_a_sequence(self):
        r = rig_for("@sequence\ndef s():\n    wait(1)\n@rule\ndef go():\n    if PT1 > 5:\n        start(s)\n", readings=READINGS)
        r.scan()
        self.assertFalse(r.eng.frame(r.clock())["rules"]["go"]["true"])
        r.scan(PT1=9)
        self.assertTrue(r.eng.frame(r.clock())["rules"]["go"]["true"])
        self.assertTrue(r.running())
        self.assertEqual(r.active_id(), "s")
        r.scan()
        self.assertTrue(r.has_log("start(s) REFUSED: \"s\" is already running", "error"))
        self.assertEqual(len([m for m in r.messages("error") if "REFUSED" in m]), 1, "logged once, not every scan")


class WhenTests(unittest.TestCase):
    SRC = "n = 0\n@when(PT1 > 5, hold=0.05)\ndef w():\n    global n\n    n += 1\n"

    def test_it_runs_once_per_edge_after_its_hold(self):
        r = rig_for(self.SRC)
        r.scan(0.01, PT1=9)
        r.run_for(0.03)
        self.assertEqual(r.eng.vars["n"], 0, "still inside the hold")
        r.run_for(0.05)
        self.assertEqual(r.eng.vars["n"], 1)
        r.run_for(0.5)
        self.assertEqual(r.eng.vars["n"], 1, "not again while the condition stays true")
        r.scan(0.01, PT1=0)
        r.run_for(0.02)
        r.scan(0.01, PT1=9)
        r.run_for(0.1)
        self.assertEqual(r.eng.vars["n"], 2)
        self.assertEqual(r.eng.frame(r.clock())["rules"]["w"]["fired"], 2)

    def test_a_blip_shorter_than_the_hold_does_not_fire_it(self):
        r = rig_for(self.SRC)
        r.scan(0.01, PT1=9)
        r.scan(0.01, PT1=9)
        r.scan(0.01, PT1=0)
        r.run_for(0.2, PT1=0)
        self.assertEqual(r.eng.vars["n"], 0)

    def test_armed_only_rearms_on_disarm(self):
        r = rig_for("n = 0\n@when(PT1 > 5, armed_only=True)\ndef w():\n    global n\n    n += 1\n")
        r.scan(PT1=0)
        r.scan(PT1=9)
        r.run_for(0.1)
        self.assertEqual(r.eng.vars["n"], 1)
        r.stand.set_armed(False, "op", r.clock())
        r.run_for(0.03)
        r.stand.set_armed(True, "op", r.clock())
        r.run_for(0.03)
        self.assertEqual(r.eng.vars["n"], 1, "arming with the condition already true is not an edge")
        r.scan(PT1=0)
        r.scan(PT1=9)
        r.run_for(0.03)
        self.assertEqual(r.eng.vars["n"], 2, "a false-to-true change it has seen after the re-arm fires it")

    def test_a_when_whose_condition_is_already_true_at_activation_does_not_fire(self):
        src = "@when(PT1 > 5)\ndef w():\n    close(VENT)\n"
        r = Rig(make_cfg(), scripts={"t.py": src}, armed=True, readings=dict(READINGS, PT1=9))
        r.run_for(0.2)
        self.assertEqual(r.out("VENT"), "open", "no edge has happened: nothing actuated")
        self.assertEqual(r.eng.frame(r.clock())["rules"]["w"]["fired"], 0)
        r.scan(PT1=0)
        r.scan(PT1=9)
        self.assertEqual(r.out("VENT"), "closed", "the first real false-to-true change fires it")

    def test_a_rule_that_would_energize_a_coil_is_refused_while_disarmed(self):
        r = rig_for("@rule\ndef r():\n    close(VENT)\n", armed=False)
        r.run_for(0.1)
        self.assertEqual(r.out("VENT"), "open", "closing a normally-open vent needs power")
        self.assertTrue(r.has_log("VENT -> closed REFUSED: stand is DISARMED - valve power is off", "error"))

    def test_re_enabling_a_when_only_records_the_state_again(self):
        r = rig_for("n = 0\n@when(PT1 > 5)\ndef w():\n    global n\n    n += 1\n", armed=False)
        r.scan(PT1=0)
        r.scan(PT1=9)
        self.assertEqual(r.eng.vars["n"], 1)
        self.assertTrue(r.op("rule.enable", name="w", enabled=False)[0])
        self.assertTrue(r.op("rule.enable", name="w", enabled=True)[0])
        r.run_for(0.1)
        self.assertEqual(r.eng.vars["n"], 1, "still true after the re-enable: no edge was seen")

    def test_a_dead_sensor_does_not_satisfy_it(self):
        r = rig_for(self.SRC, readings=dict(READINGS, PT1=None))
        r.run_for(0.5)
        self.assertEqual(r.eng.vars["n"], 0)

    def test_it_can_be_disabled_while_disarmed(self):
        r = rig_for(self.SRC, armed=False)
        self.assertTrue(r.op("rule.enable", name="w", enabled=False)[0])
        r.scan(PT1=9)
        r.run_for(0.2)
        self.assertEqual(r.eng.vars["n"], 0)


class TripTests(unittest.TestCase):
    def test_a_trip_latches_a_stand_wide_abort_with_its_message_and_the_readings(self):
        r = rig_for("trip(PT1 > 100, message=f\"PT1 over {PT1:.0f}\")\n")
        r.scan(PT1=99)
        self.assertFalse(r.stand.aborted)
        r.scan(PT1=120)
        self.assertTrue(r.stand.aborted)
        self.assertEqual(r.stand.abort_reason, "PT1 over 120 (PT1=120.0)")
        self.assertTrue(r.has_log("*** ABORT *** PT1 over 120", "abort"))
        r.scan(PT1=0)
        self.assertTrue(r.stand.aborted, "latched: the reading coming back changes nothing")

    def test_hold_requires_the_condition_for_that_long(self):
        r = rig_for("trip(PT1 > 100, hold=0.05, message=\"over\")\n")
        r.scan(PT1=120)
        r.run_for(0.03, PT1=120)
        self.assertFalse(r.stand.aborted)
        r.scan(PT1=0)
        r.run_for(0.04, PT1=120)
        self.assertFalse(r.stand.aborted, "the break reset the hold")
        r.run_for(0.06, PT1=120)
        self.assertTrue(r.stand.aborted)

    def test_when_condition_arms_the_trip(self):
        r = rig_for("trip(PT1 > 100, when=PT2 > 5, message=\"over while PT2\")\n")
        r.run_for(0.05, PT1=500)
        self.assertFalse(r.stand.aborted)
        r.scan(PT2=9)
        self.assertTrue(r.stand.aborted)

    def test_a_trip_can_use_a_sequence_running_state(self):
        r = rig_for("@sequence\ndef burn():\n    wait(5)\ntrip(PT1 > 100, when=burn.running, message=\"over during burn\")\n")
        r.run_for(0.05, PT1=500)
        self.assertFalse(r.stand.aborted)
        r.start("burn")
        r.scan()
        self.assertTrue(r.stand.aborted)

    def test_a_dead_sensor_does_not_fire_a_trip(self):
        r = rig_for("trip(PT1 > 100, message=\"x\")\ntrip(PT1 < 100, message=\"y\")\n", readings=dict(READINGS, PT1=None))
        r.run_for(0.2)
        self.assertFalse(r.stand.aborted)

    def test_trips_are_evaluated_disarmed_too_and_fire_again_after_a_clear_if_still_true(self):
        r = rig_for("trip(PT1 > 100, message=\"over\")\n", armed=False)
        r.scan(PT1=500)
        self.assertTrue(r.stand.aborted)
        r.stand.ops["abort.clear"]({}, "op", r.clock())
        self.assertFalse(r.stand.aborted)
        r.scan()
        self.assertTrue(r.stand.aborted)

    def test_a_trip_that_faults_aborts_and_names_file_and_line(self):
        r = rig_for("trip(1 / (PT1 - PT1) > 1, message=\"x\")\n")
        r.scan()
        self.assertTrue(r.stand.aborted)
        self.assertEqual((r.eng.faults[0]["file"], r.eng.faults[0]["line"]), ("t.py", 1))
        self.assertIn("script fault in trip", r.stand.abort_reason)

    def test_the_trip_runs_in_the_safety_phase_before_the_regulators(self):
        r = rig_for("trip(PT1 > 100, message=\"over\")\n")
        r.readings.update(PT4=100, PT1=0)
        self.assertTrue(r.stand.blocks["bb-ox"].enable("op", r.clock(), r.readings)[0])
        r.scan(PT1=500)      # PT4 is far below the band: the regulator would open BBV in this scan
        self.assertTrue(r.stand.aborted)
        self.assertEqual(r.out("BBV"), "closed", "the abort came first and turned the regulator off")

    def test_the_trip_frame_and_source(self):
        r = rig_for("trip(PT1 > 100, name=\"lox over\", message=\"over\")\n")
        r.scan(PT1=500)
        e = r.eng.frame(r.clock())["rules"]["trip:lox over"]
        self.assertEqual((e["kind"], e["true"], e["fired"]), ("trip", True, 1))
        self.assertTrue(any(src == "trip:lox over" for _lv, _m, src in r.log if "ABORT" in _m))

    def test_a_trip_without_a_message_says_its_condition(self):
        r = rig_for("trip(PT1 > 100)\n")
        r.scan(PT1=500)
        self.assertIn("trip: PT1 > 100", r.stand.abort_reason)


class PermitTests(unittest.TestCase):
    SRC = "permit(V2, to=\"open\", when=V1.is_open, message=\"V2 needs V1 open\")\n"

    def test_a_refused_command_says_the_message_for_every_source(self):
        r = rig_for(self.SRC + "@sequence\ndef s():\n    open(V2)\n@rule(enabled=False)\ndef idle():\n    pass\n")
        ok, err = r.stand.gate("V2", "open", "operator", r.clock())
        self.assertEqual((ok, err), (False, "V2 needs V1 open"))
        r.start("s")
        self.assertEqual(r.out("V2"), "closed")
        self.assertTrue(r.has_log("V2 -> open REFUSED: V2 needs V1 open", "error"))
        ok, err = r.stand.ops["valve.set"]({"valve": "V2", "state": "open"}, "operator@1", r.clock())
        self.assertEqual((ok, err), (False, "V2 needs V1 open"))

    def test_it_allows_the_command_once_the_condition_holds(self):
        r = rig_for(self.SRC)
        self.assertTrue(r.stand.gate("V1", "open", "operator", r.clock())[0])
        self.assertTrue(r.stand.gate("V2", "open", "operator", r.clock())[0])

    def test_it_never_blocks_the_safe_direction(self):
        r = rig_for(self.SRC)
        r.stand.gate("V1", "open", "operator", r.clock())
        r.stand.gate("V2", "open", "operator", r.clock())
        r.stand.gate("V1", "closed", "operator", r.clock())          # the permit's condition is now false
        self.assertTrue(r.stand.gate("V2", "closed", "operator", r.clock())[0])
        r.stand.gate("V1", "open", "operator", r.clock())
        r.stand.gate("V2", "open", "operator", r.clock())
        r.stand.safe_all("op", r.clock())
        self.assertEqual((r.out("V1"), r.out("V2")), ("closed", "closed"))

    def test_a_permit_does_not_stand_in_the_way_of_the_abort_path(self):
        r = rig_for("permit(PURGE, to=\"open\", when=V1.is_open, message=\"no\")\n"
                    "@sequence\ndef ab():\n    open(PURGE)\n", abort_seq="ab")
        self.assertFalse(r.stand.gate("PURGE", "open", "operator", r.clock())[0])
        r.stand.abort("x", r.clock())
        r.scan()
        self.assertEqual(r.out("PURGE"), "open", "the abort sequence's step went through")

    def test_the_default_message_names_the_condition(self):
        r = rig_for("permit(V2, to=\"open\", when=PT1 > 5)\n")
        ok, err = r.stand.gate("V2", "open", "operator", r.clock())
        self.assertFalse(ok)
        self.assertIn("V2 -> open is not permitted: PT1 > 5", err)

    def test_a_permit_on_a_dead_sensor_refuses(self):
        r = rig_for("permit(V2, to=\"open\", when=PT1 > 5)\n", readings=dict(READINGS, PT1=None))
        self.assertFalse(r.stand.gate("V2", "open", "operator", r.clock())[0])

    def test_a_permit_that_cannot_be_evaluated_fails_closed_and_says_so_once(self):
        r = rig_for("permit(V2, to=\"open\", when=1 / (PT1 - PT1) > 1)\n")
        for _ in range(3):
            ok, err = r.stand.gate("V2", "open", "operator", r.clock())
            self.assertFalse(ok)
        self.assertIn("could not be evaluated", err)
        r.drain()
        self.assertEqual(len([m for m in r.messages("error") if "could not be evaluated" in m]), 1)
        self.assertFalse(r.stand.aborted, "a refused command is not an abort")

    def test_a_permit_evaluated_inside_a_rule_does_not_spoil_that_rules_budget(self):
        cfg = make_cfg(scripts={"stepBudget": 60})
        r = rig_for(self.SRC + "@rule\ndef push():\n    for i in range(5):\n        open(V2)\n", cfg=cfg)
        r.scan()
        self.assertFalse(r.stand.aborted)
        self.assertEqual(r.eng.faults, [])

    def test_two_permits_on_one_valve_must_both_pass(self):
        r = rig_for("permit(V3, to=\"open\", when=V1.is_open, message=\"a\")\npermit(V3, to=\"open\", when=V2.is_open, message=\"b\")\n")
        r.stand.gate("V1", "open", "operator", r.clock())
        self.assertEqual(r.stand.gate("V3", "open", "operator", r.clock())[1], "b")
        r.stand.gate("V2", "open", "operator", r.clock())
        self.assertTrue(r.stand.gate("V3", "open", "operator", r.clock())[0])


class ReplayThroughScriptsTests(unittest.TestCase):
    """MIGRATION_PLAN 3.x exit: would this trip have fired during the recorded test, and when?"""

    def test_a_script_trip_fires_at_the_point_in_a_recording_where_it_should(self):
        d = tempfile.mkdtemp(prefix="gc-replay-")
        self.addCleanup(shutil.rmtree, d, True)
        path = os.path.join(d, "rec.csv")
        with open(path, "w", encoding="utf-8") as f:
            f.write("timestamp,elapsed_s,PT4 LOX Tank Downstream (psi),TC3 Dragon (degF),armed,event" + chr(10))
            for row in ("x,0.00,100.0,-290,1,", "x,1.00,700.0,-290,1,", "x,2.00,1100.0,-290,1,", "x,3.00,1300.0,-290,1,"):
                f.write(row + chr(10))
        clock = FakeClock()
        io = ReplayIO(path, clock=clock)
        io.start()
        stand = Stand([], clock, lambda: 1.7e9, io=io)
        script = "".join([
            "trip(PT4 > 1000, hold=0.1, message=f\"LOX tank {PT4:.0f}\")", chr(10),
            "n = 0", chr(10), "@when(PT4 > 600)", chr(10), "def notice():", chr(10),
            "    global n", chr(10), "    n += 1", chr(10)])
        self.assertTrue(stand.configure(make_cfg(), "h" * 64, clock(), {"t.py": script})[0])
        fired = None
        noticed = None
        for _ in range(400):
            clock.t += 0.01
            readings = io.read_inputs().readings
            stand.safety(clock(), readings, 0.0)
            stand.run_scripts(clock(), readings)
            if stand.engine.vars["n"] and noticed is None:
                noticed = clock() - 1000.0
            if stand.aborted and fired is None:
                fired = clock() - 1000.0
        self.assertAlmostEqual(noticed, 1.0, delta=0.02)
        self.assertAlmostEqual(fired, 2.1, delta=0.03, msg="the row where PT4 passes 1000, plus the 0.1 s hold")
        self.assertIn("LOX tank 1100", stand.abort_reason)


if __name__ == "__main__":
    unittest.main()
