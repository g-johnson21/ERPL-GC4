"""Phase 2: ABORT, the full gate, regulators, link loss and config activation.

Many of these are the cases of server/gn2-press.test.js, server/bangbang.test.js
and the abort / interlock behaviour of server/state.js, carried across.
"""
import hashlib
import json
import unittest

from controller.stand import Stand
from tests.helpers import FakeClock

CFG = {
    "valves": [
        {"id": "SV-VENT", "name": "Tank vent", "safeState": "open", "abortState": "open", "requiresArm": False, "normallyOpen": True},
        {"id": "SV-PRESS", "name": "Tank press", "safeState": "closed", "abortState": "closed"},
        {"id": "SV-PURGE", "name": "Purge", "safeState": "closed", "abortState": "open"},
        {"id": "GN2-BB", "name": "GN2 BB press", "safeState": "closed"},
        {"id": "GN2-ISO", "name": "Ground GN2 press", "safeState": "closed"},
    ],
    "sensors": ["PT4", "PT9", "GN2-PT"],
    "safety": {"requireArmToActuate": True, "autoDisarmAfterSeconds": 0},
    "bangbang": [{
        "id": "bb-ox", "name": "Ox tank press", "sensor": "PT4", "valve": "SV-PRESS",
        "setpoint": 450, "deadband": 15, "setpointMin": 0, "setpointMax": 1000,
        "deadbandMin": 1, "deadbandMax": 100, "requiresArm": True,
        "maxOpenMs": 500, "minIntervalMs": 250, "maxOpenSeconds": 30, "abortAbove": 1200,
    }],
    "gn2Press": {
        "name": "GN2 COPV press", "valve": "GN2-BB", "isolationValve": "GN2-ISO", "sensor": "GN2-PT",
        "setpoint": 500, "deadband": 25, "setpointMin": 0, "setpointMax": 4500,
        "maxOpenMs": 0, "minIntervalMs": 0, "overpressure": 4600, "requiresArm": True,
    },
}


def copy_cfg():
    return json.loads(json.dumps(CFG))


def make(cfg=None):
    clock = FakeClock()
    stand = Stand([], clock, lambda: 1.7e9)
    ok, err = stand.configure(cfg or copy_cfg(), "abc12345", clock())
    assert ok, err
    stand.drain_events()
    return stand, clock


def scan(stand, clock, readings, dt=0.01, hb=0.0):
    """One scan's worth of the phases that matter here, in scan order."""
    clock.t += dt
    stand.safety(clock(), readings, hb)
    stand.run_blocks(clock(), readings)
    stand.update(clock())


def messages(stand):
    return [e["message"] for e in stand.drain_events()]


class AbortTests(unittest.TestCase):
    def test_abort_latches_stops_regulators_and_applies_abort_states(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.gate("SV-VENT", "closed", "op", clock())
        self.assertTrue(stand.blocks["bb-ox"].enable("op", clock(), {"PT4": 100})[0])
        scan(stand, clock, {"PT4": 100})
        self.assertEqual(stand.outputs["SV-PRESS"], "open")

        stand.abort("test", clock())
        self.assertTrue(stand.aborted)
        self.assertFalse(stand.blocks["bb-ox"].enabled)
        self.assertEqual(stand.outputs, {"SV-VENT": "open", "SV-PRESS": "closed", "SV-PURGE": "open",
                                         "GN2-BB": "closed", "GN2-ISO": "closed"})
        self.assertTrue(any("*** ABORT *** test" in m for m in messages(stand)))

    def test_during_abort_only_safe_direction_commands_are_accepted(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.abort("test", clock())
        ok, err = stand.gate("SV-PRESS", "open", "op", clock())
        self.assertFalse(ok)
        self.assertIn("ABORT", err)
        # A vent's safe state is open, so it can always be opened; the purge
        # the abort opened can always be closed again.
        self.assertTrue(stand.gate("SV-VENT", "open", "op", clock())[0])
        self.assertTrue(stand.gate("SV-PURGE", "closed", "op", clock())[0])
        self.assertFalse(stand.gate("SV-VENT", "closed", "op", clock())[0])

    def test_arm_is_refused_during_abort_and_clearing_leaves_the_stand_disarmed(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.abort("test", clock())
        ok, err = stand.set_armed(True, "op", clock())
        self.assertFalse(ok)
        self.assertIn("ABORT", err)
        self.assertEqual(stand.ops["abort.clear"]({}, "op", clock())[:2], (True, None))
        self.assertFalse(stand.aborted)
        self.assertFalse(stand.armed)
        self.assertFalse(stand.ops["abort.clear"]({}, "op", clock())[0])

    def test_a_second_abort_is_a_no_op_and_keeps_the_first_reason(self):
        stand, clock = make()
        stand.abort("first", clock())
        stand.abort("second", clock())
        self.assertEqual(stand.abort_reason, "first")

    def test_abort_is_accepted_while_disarmed(self):
        stand, clock = make()
        self.assertTrue(stand.ops["abort"]({"reason": "Escape"}, "op", clock())[0])
        # The valve bus is dead while disarmed: the purge's abort state (open,
        # which needs power) cannot happen, and that is said once, not per valve.
        self.assertEqual(stand.outputs["SV-PURGE"], "closed")
        said = [m for m in messages(stand) if "ABORT while DISARMED" in m]
        self.assertEqual(len(said), 1)
        self.assertIn("SV-PURGE", said[0])


class ArmTests(unittest.TestCase):
    def test_disarming_drops_valve_power_so_every_valve_falls_to_its_de_energized_position(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.gate("SV-PURGE", "open", "op", clock())
        stand.gate("SV-VENT", "closed", "op", clock())       # normally open: closed is energized
        stand.blocks["bb-ox"].enable("op", clock(), {"PT4": 100})
        scan(stand, clock, {"PT4": 100})
        self.assertEqual(stand.outputs["SV-PRESS"], "open")
        stand.drain_events()
        clock.t += 5
        stand.set_armed(False, "op", clock())
        self.assertFalse(stand.blocks["bb-ox"].enabled)
        self.assertEqual(stand.outputs, {"SV-VENT": "open", "SV-PRESS": "closed", "SV-PURGE": "closed",
                                         "GN2-BB": "closed", "GN2-ISO": "closed"})
        frame = stand.valves_frame()
        self.assertEqual((frame["SV-PURGE"]["src"], frame["SV-VENT"]["src"]), ("disarm", "disarm"))
        self.assertEqual(frame["SV-PURGE"]["at"], clock(), "the screens show what physically happened, and when")
        said = [m for m in messages(stand) if "valve power is off" in m]
        self.assertEqual(len(said), 1)
        self.assertIn("SV-PURGE -> CLOSED", said[0])

    def test_every_way_of_disarming_drops_power(self):
        for how in ("operator", "auto", "link", "abort_clear", "shutdown"):
            cfg = copy_cfg()
            if how == "auto":
                cfg["safety"]["autoDisarmAfterSeconds"] = 1
            stand, clock = make(cfg)
            stand.set_armed(True, "op", clock())
            stand.gate("SV-PURGE", "open", "op", clock())
            if how == "operator":
                stand.ops["arm"]({"armed": False}, "op", clock())
            elif how == "auto":
                scan(stand, clock, {}, dt=2)
            elif how == "link":
                scan(stand, clock, {}, hb=10)
                scan(stand, clock, {}, hb=11000)
                scan(stand, clock, {}, dt=11, hb=22000)
            elif how == "abort_clear":
                stand.abort("x", clock())
                stand.ops["abort.clear"]({}, "op", clock())
            else:
                stand.set_armed(False, "shutdown", clock())
            self.assertFalse(stand.armed, how)
            self.assertEqual(stand.outputs["SV-PURGE"], "closed", how)

    def test_the_valve_gate_refuses_every_energize_command_disarmed_and_accepts_de_energizing_ones(self):
        stand, clock = make()
        for vid in ("SV-PRESS", "SV-PURGE", "GN2-BB"):
            ok, err = stand.gate(vid, "open", "op", clock())
            self.assertFalse(ok, vid)
            self.assertEqual(err, "stand is DISARMED - valve power is off")
            self.assertTrue(stand.gate(vid, "closed", "op", clock())[0])
        # SV-VENT does not `requireArm` and is normally open: closing it energizes the coil
        ok, err = stand.gate("SV-VENT", "closed", "op", clock())
        self.assertEqual((ok, err), (False, "stand is DISARMED - valve power is off"))
        self.assertTrue(stand.gate("SV-VENT", "open", "op", clock())[0])
        # abort-path commands cannot get past it either
        self.assertFalse(stand.gate("SV-PRESS", "open", "abort", clock(), internal=True, from_abort=True)[0])
        stand.set_armed(True, "op", clock())
        self.assertTrue(stand.gate("SV-PRESS", "open", "op", clock())[0])

    def test_auto_disarm(self):
        cfg = copy_cfg()
        cfg["safety"]["autoDisarmAfterSeconds"] = 5
        stand, clock = make(cfg)
        stand.set_armed(True, "op", clock())
        scan(stand, clock, {}, dt=4)
        self.assertTrue(stand.armed)
        scan(stand, clock, {}, dt=2)
        self.assertFalse(stand.armed)

    def test_require_arm_to_actuate_false_cannot_make_a_valve_move_disarmed_and_says_so_once(self):
        cfg = copy_cfg()
        cfg["safety"]["requireArmToActuate"] = False
        stand = Stand([], FakeClock(), lambda: 1.7e9)
        self.assertTrue(stand.configure(cfg, "abc12345", 0)[0])
        said = [e["message"] for e in stand.drain_events() if "will not allow it" in e["message"]]
        self.assertEqual(len(said), 1)
        self.assertIn("requireArmToActuate", said[0])
        self.assertFalse(stand.gate("SV-PRESS", "open", "op", 0)[0], "the hardware will not allow it")

    def test_a_valve_marked_requires_arm_false_draws_the_same_one_line_warning(self):
        stand = Stand([], FakeClock(), lambda: 1.7e9)
        self.assertTrue(stand.configure(copy_cfg(), "abc12345", 0)[0])
        said = [e["message"] for e in stand.drain_events() if "will not allow it" in e["message"]]
        self.assertEqual(len(said), 1)
        self.assertIn("SV-VENT", said[0])


class BangBangTests(unittest.TestCase):
    def on(self, readings):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        ok, err = stand.ops["block.set"]({"id": "bb-ox", "enabled": True}, "op", clock())[:2]
        self.assertFalse(ok)                       # no reading yet: cannot regulate blind
        self.assertIn("no reading", err)
        stand.readings = readings
        self.assertEqual(stand.ops["block.set"]({"id": "bb-ox", "enabled": True}, "op", clock())[:2], (True, None))
        return stand, clock

    def test_hysteresis_band(self):
        stand, clock = self.on({"PT4": 400})
        scan(stand, clock, {"PT4": 400})
        self.assertEqual(stand.outputs["SV-PRESS"], "open")       # below 435
        scan(stand, clock, {"PT4": 450})
        self.assertEqual(stand.outputs["SV-PRESS"], "open")       # inside the band: no change
        scan(stand, clock, {"PT4": 466})
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")     # at the top
        scan(stand, clock, {"PT4": 450}, dt=1)
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")     # inside the band: no change
        scan(stand, clock, {"PT4": 430}, dt=1)
        self.assertEqual(stand.outputs["SV-PRESS"], "open")

    def test_max_pulse_closes_and_dwell_holds_it_closed(self):
        stand, clock = self.on({"PT4": 100})
        scan(stand, clock, {"PT4": 100})
        self.assertEqual(stand.outputs["SV-PRESS"], "open")
        scan(stand, clock, {"PT4": 100}, dt=0.48)
        self.assertEqual(stand.outputs["SV-PRESS"], "open")
        scan(stand, clock, {"PT4": 100}, dt=0.03)                 # past 500 ms
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")
        scan(stand, clock, {"PT4": 100}, dt=0.2)                  # dwell is 250 ms
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")
        scan(stand, clock, {"PT4": 100}, dt=0.1)
        self.assertEqual(stand.outputs["SV-PRESS"], "open")
        self.assertEqual(stand.blocks["bb-ox"].cycles, 2)

    def test_the_loop_never_commands_while_off(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        scan(stand, clock, {"PT4": 0})
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")

    def test_a_lost_reading_stops_the_loop_and_closes_the_valve(self):
        stand, clock = self.on({"PT4": 100})
        scan(stand, clock, {"PT4": 100})
        scan(stand, clock, {})
        b = stand.blocks["bb-ox"]
        self.assertFalse(b.enabled)
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")
        self.assertEqual(b.fault, "PT4 lost")

    def test_one_controller_per_valve(self):
        stand, clock = self.on({"PT4": 460})
        scan(stand, clock, {"PT4": 460})
        ok, err = stand.gate("SV-PRESS", "open", "op", clock())
        self.assertFalse(ok)
        self.assertIn("driven by Ox tank press", err)
        self.assertEqual(stand.valves_frame()["SV-PRESS"]["owner"], "block:bb-ox")
        # Toward safe is always allowed, and it turns the loop off.
        self.assertTrue(stand.gate("SV-PRESS", "closed", "op", clock())[0])
        self.assertFalse(stand.blocks["bb-ox"].enabled)
        self.assertIsNone(stand.valves_frame()["SV-PRESS"]["owner"])

    def test_abort_above_latches_a_stand_wide_abort_loop_on_or_not(self):
        stand, clock = make()
        scan(stand, clock, {"PT4": 1199})
        self.assertFalse(stand.aborted)
        scan(stand, clock, {"PT4": 1200})
        self.assertTrue(stand.aborted)
        self.assertIn("abort threshold", stand.abort_reason)
        self.assertEqual(stand.outputs["SV-PURGE"], "closed", "disarmed: no valve power, so the abort state did not happen")

    def test_abort_above_cannot_be_changed_at_run_time(self):
        stand, clock = make()
        ok, err = stand.ops["block.set"]({"id": "bb-ox", "abortAbove": 5000}, "op", clock())[:2]
        self.assertFalse(ok)
        self.assertIn("stand config", err)
        self.assertEqual(stand.blocks["bb-ox"].abort_above, 1200)

    def test_a_refused_patch_changes_nothing(self):
        stand, clock = make()
        before = dict(stand.blocks["bb-ox"].settings)
        for patch in ({"setpoint": 5000}, {"deadband": 0}, {"maxOpenMs": -1}, {"setpoint": "x"},
                      {"maxOpenMs": 40000, "setpoint": 400}, {"sensor": "PT9"}):
            args = dict(patch, id="bb-ox")
            self.assertFalse(stand.ops["block.set"](args, "op", clock())[0], patch)
            self.assertEqual(stand.blocks["bb-ox"].settings, before, patch)
        self.assertFalse(stand.ops["block.set"]({"id": "nope", "enabled": True}, "op", clock())[0])

    def test_settings_retune_live_and_are_logged(self):
        stand, clock = self.on({"PT4": 450})
        self.assertTrue(stand.ops["block.set"]({"id": "bb-ox", "setpoint": 600, "deadband": 10}, "op", clock())[0])
        self.assertTrue(any("setpoint 450.0 -> 600.0" in m for m in messages(stand)))
        scan(stand, clock, {"PT4": 450})
        self.assertEqual(stand.outputs["SV-PRESS"], "open")       # now below the new band

    def test_enable_needs_arm_and_no_abort(self):
        stand, clock = make()
        stand.readings = {"PT4": 100}
        ok, err = stand.ops["block.set"]({"id": "bb-ox", "enabled": True}, "op", clock())[:2]
        self.assertFalse(ok)
        self.assertIn("ARMED", err)
        stand.abort("x", clock())
        self.assertIn("ABORT", stand.ops["block.set"]({"id": "bb-ox", "enabled": True}, "op", clock())[1])

    def test_leak_limit_stops_a_loop_whose_valve_stays_open(self):
        cfg = copy_cfg()
        cfg["bangbang"][0].update({"maxOpenMs": 0, "maxOpenSeconds": 5})
        stand, clock = make(cfg)
        stand.set_armed(True, "op", clock())
        stand.readings = {"PT4": 100}
        stand.ops["block.set"]({"id": "bb-ox", "enabled": True}, "op", clock())
        scan(stand, clock, {"PT4": 100})
        scan(stand, clock, {"PT4": 100}, dt=4)
        self.assertTrue(stand.blocks["bb-ox"].enabled)
        scan(stand, clock, {"PT4": 100}, dt=2)
        self.assertFalse(stand.blocks["bb-ox"].enabled)
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")
        self.assertIn("Valve open", stand.blocks["bb-ox"].fault)


class Gn2OverpressureTests(unittest.TestCase):
    def test_overpressure_closes_both_valves_whether_the_loop_is_on_or_not(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.gate("GN2-ISO", "open", "op", clock())
        stand.gate("GN2-BB", "open", "op", clock())               # by hand, loop off
        scan(stand, clock, {"GN2-PT": 4600})
        self.assertEqual((stand.outputs["GN2-BB"], stand.outputs["GN2-ISO"]), ("closed", "closed"))
        self.assertTrue(any("OVERPRESSURE" in m for m in messages(stand)))
        # And neither can be opened while it holds.
        ok, err = stand.gate("GN2-ISO", "open", "op", clock())
        self.assertFalse(ok)
        self.assertIn("overpressure close", err)
        scan(stand, clock, {"GN2-PT": 4000})
        self.assertTrue(stand.gate("GN2-ISO", "open", "op", clock())[0])

    def test_overpressure_turns_the_loop_off(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        stand.readings = {"GN2-PT": 100}
        self.assertTrue(stand.ops["block.set"]({"id": "gn2Press", "enabled": True}, "op", clock())[0])
        scan(stand, clock, {"GN2-PT": 100})
        self.assertEqual(stand.outputs["GN2-BB"], "open")
        scan(stand, clock, {"GN2-PT": 4700})
        self.assertFalse(stand.blocks["gn2Press"].enabled)
        self.assertEqual(stand.outputs["GN2-BB"], "closed")
        self.assertEqual(stand.blocks["gn2Press"].trip["limit"], 4600)

    def test_overpressure_must_sit_above_the_band(self):
        stand, clock = make()
        ok, err = stand.ops["block.set"]({"id": "gn2Press", "setpoint": 4490, "deadband": 150}, "op", clock())[:2]
        self.assertFalse(ok)
        self.assertIn("above the top of the band", err)

    def test_the_gn2_loop_can_change_transducer_but_only_to_one_that_reads(self):
        stand, clock = make()
        stand.readings = {"GN2-PT": 100}
        self.assertFalse(stand.ops["block.set"]({"id": "gn2Press", "sensor": "PT9"}, "op", clock())[0])
        stand.readings = {"GN2-PT": 100, "PT9": 90}
        self.assertTrue(stand.ops["block.set"]({"id": "gn2Press", "sensor": "PT9"}, "op", clock())[0])
        self.assertEqual(stand.blocks["gn2Press"].settings["sensor"], "PT9")


class LinkLossTests(unittest.TestCase):
    def test_a_safe_disarmed_stand_does_nothing_and_says_nothing(self):
        stand, clock = make()
        for _ in range(5):
            scan(stand, clock, {}, dt=5, hb=None)
        self.assertEqual(messages(stand), [])

    def test_silence_stops_regulators_then_safes_and_disarms(self):
        stand, clock = make()
        scan(stand, clock, {"PT4": 100}, hb=10)
        stand.set_armed(True, "op", clock())
        stand.gate("SV-VENT", "closed", "op", clock())
        stand.blocks["bb-ox"].enable("op", clock(), {"PT4": 100})
        scan(stand, clock, {"PT4": 100}, hb=10)
        self.assertEqual(stand.outputs["SV-PRESS"], "open")
        stand.drain_events()

        scan(stand, clock, {"PT4": 100}, hb=2001)                 # past afterMs
        self.assertFalse(stand.blocks["bb-ox"].enabled)
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")
        self.assertTrue(stand.armed)
        self.assertEqual(stand.outputs["SV-VENT"], "closed")      # not yet driven safe
        self.assertTrue(any("GC LINK LOST" in m for m in messages(stand)))

        scan(stand, clock, {"PT4": 100}, dt=7.9, hb=9900)
        self.assertTrue(stand.armed)
        scan(stand, clock, {"PT4": 100}, dt=0.2, hb=10100)        # past disarmAfterMs
        self.assertFalse(stand.armed)
        self.assertEqual(stand.outputs["SV-VENT"], "open")

    def test_a_returning_link_re_arms_nothing(self):
        stand, clock = make()
        scan(stand, clock, {}, hb=10)
        stand.set_armed(True, "op", clock())
        stand.blocks["bb-ox"].enable("op", clock(), {"PT4": 100})
        scan(stand, clock, {"PT4": 100}, hb=3000)
        scan(stand, clock, {"PT4": 100}, hb=10)
        self.assertFalse(stand.blocks["bb-ox"].enabled)
        self.assertTrue(any("restored" in m for m in messages(stand)))

    def test_hold_policy_changes_nothing(self):
        cfg = copy_cfg()
        cfg["safety"]["linkLoss"] = {"then": "hold"}
        stand, clock = make(cfg)
        scan(stand, clock, {}, hb=10)
        stand.set_armed(True, "op", clock())
        stand.gate("SV-VENT", "closed", "op", clock())
        scan(stand, clock, {}, dt=60, hb=60000)
        self.assertTrue(stand.armed)
        self.assertEqual(stand.outputs["SV-VENT"], "closed")
        self.assertTrue(any("HOLD" in m for m in messages(stand)))


class BundleTests(unittest.TestCase):
    def activate(self, stand, clock, cfg):
        text = json.dumps({"stand": cfg})
        return stand.ops["bundle.activate"](
            {"text": text, "hash": hashlib.sha256(text.encode()).hexdigest()}, "gc", clock())

    def test_activation_reports_the_hash_of_the_text_it_was_sent(self):
        stand, clock = make()
        res = self.activate(stand, clock, CFG)
        self.assertTrue(res[0])
        self.assertEqual(res[2]["hash"], stand.bundle_hash)
        self.assertEqual(len(stand.bundle_hash), 64)

    def test_a_wrong_hash_or_bad_bundle_is_refused_and_changes_nothing(self):
        stand, clock = make()
        before = stand.bundle_hash
        self.assertFalse(stand.ops["bundle.activate"]({"text": "{}", "hash": "00"}, "gc", clock())[0])
        self.assertFalse(stand.ops["bundle.activate"]({"text": "not json"}, "gc", clock())[0])
        bad = copy_cfg()
        bad["bangbang"][0]["valve"] = "SV-NOPE"
        self.assertFalse(self.activate(stand, clock, bad)[0])
        self.assertEqual(stand.bundle_hash, before)
        self.assertIn("SV-PRESS", stand.valves)
        self.assertIn("bb-ox", stand.blocks)

    def test_refused_while_armed_unless_only_sequences_changed_and_refused_in_abort(self):
        stand, clock = make()
        stand.set_armed(True, "op", clock())
        changed = copy_cfg()
        changed["bangbang"][0]["setpoint"] = 300
        self.assertIn("ARMED", self.activate(stand, clock, changed)[1])
        stand.abort("x", clock())
        stand.armed = False
        self.assertIn("ABORT", self.activate(stand, clock, CFG)[1])

    def test_existing_valves_keep_state_and_regulators_keep_runtime_settings(self):
        stand, clock = make()
        stand.ops["block.set"]({"id": "bb-ox", "setpoint": 600}, "op", clock())
        cfg = copy_cfg()
        cfg["valves"] = [v for v in cfg["valves"] if v["id"] != "SV-PURGE"]
        cfg["valves"].append({"id": "SV-NEW", "safeState": "open", "normallyOpen": True})
        self.assertTrue(self.activate(stand, clock, cfg)[0])
        self.assertEqual(stand.outputs["SV-VENT"], "open")
        self.assertNotIn("SV-PURGE", stand.outputs)
        self.assertEqual(stand.outputs["SV-NEW"], "open")
        self.assertEqual(stand.blocks["bb-ox"].settings["setpoint"], 600)


if __name__ == "__main__":
    unittest.main()
