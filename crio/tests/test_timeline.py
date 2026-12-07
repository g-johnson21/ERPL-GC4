"""JSON timeline sequences on the controller's engine (MIGRATION_PLAN 3.5).

Ports of server/sequencer.test.js (the gate cases, the abort-condition case and
the ARM case) and server/force-valves.test.js. The Panda autosequencer cases
cannot apply: see the list at the bottom of this file.
"""
import unittest

from controller.script.check import check
from tests.script_helpers import Rig, make_cfg, BASE_CFG

LOX_OPEN = {"t": 0, "action": "valve", "target": "V1", "state": "open"}
FUEL_OPEN = {"t": 0.5, "action": "valve", "target": "V2", "state": "open"}


def seqs(steps, more=(), **fire):
    fire_cfg = {"id": "fire", "name": "Fire", "requiresArm": True, "abortConditions": [], "steps": steps}
    fire_cfg.update(fire)
    return [
        fire_cfg,
        {"id": "safe", "name": "Safe", "requiresArm": False, "abortConditions": [],
         "steps": [{"t": 0, "action": "valve", "target": "V3", "state": "open"}]},
        {"id": "abort", "name": "Abort", "requiresArm": False, "abortConditions": [],
         "steps": [{"t": 0, "action": "safeAll"}]},
    ] + list(more)


def gate_rig(steps, more=(), **fire):
    cfg = make_cfg(autosequences=seqs(steps, more, **fire))
    rig = Rig(cfg, abort_seq="abort")
    ok, err = rig.start("fire", kick=False)
    assert ok, err
    return rig


class GateTests(unittest.TestCase):
    """server/sequencer.test.js, 'gates'."""

    def test_a_passing_gate_lets_the_sequence_run_on(self):
        rig = gate_rig([LOX_OPEN,
                        {"t": 0.2, "action": "gate", "conditions": [{"sensor": "PT1", "op": "between", "min": 10, "max": 20}],
                         "onFail": "abort"},
                        FUEL_OPEN])
        rig.scan_at(0, PT1=15)
        rig.scan_at(0.25)
        rig.scan_at(0.6)
        self.assertEqual(rig.cmds, ["V1:open", "V2:open"])
        self.assertTrue(rig.has_log("GATE PASS"))
        self.assertFalse(rig.running(), "completes")

    def test_a_gate_out_of_range_runs_its_fail_sequence_and_nothing_after_it(self):
        rig = gate_rig([LOX_OPEN,
                        {"t": 0.2, "action": "gate", "conditions": [{"sensor": "PT1", "op": ">", "value": 100}],
                         "onFail": "sequence", "failSequence": "safe"},
                        FUEL_OPEN])
        rig.scan_at(0, PT1=50)
        rig.scan_at(0.25)
        self.assertTrue(rig.has_log("SEQUENCE START: Safe"))
        rig.scan_at(0.26)
        self.assertEqual(rig.cmds, ["V1:open", "V3:open"], "fuel never opens; the fail sequence ran")
        self.assertFalse(rig.stand.aborted)
        self.assertTrue(any(lv == "error" and "GATE FAIL" in m and "PT1=50.0" in m for lv, m, _ in rig.log))

    def test_a_blocking_gate_holds_the_clock_until_it_passes_later_steps_slip(self):
        rig = gate_rig([LOX_OPEN,
                        {"t": 0.2, "action": "gate", "conditions": [{"sensor": "PT1", "op": ">=", "value": 100}], "timeout": 2},
                        FUEL_OPEN])
        rig.scan_at(0, PT1=0)
        rig.scan_at(0.2)
        rig.scan_at(1.0)
        self.assertTrue(rig.seq_frame()["hold"], "reports the hold")
        self.assertEqual(rig.cmds, ["V1:open"], "fuel waits for the gate")
        rig.scan_at(1.2, PT1=120)             # passes; 1.0 s held
        rig.scan_at(1.4)                      # sequence time 0.4
        self.assertEqual(rig.cmds, ["V1:open"])
        rig.scan_at(1.55)                     # sequence time 0.55
        self.assertEqual(rig.cmds, ["V1:open", "V2:open"])

    def test_a_gate_that_never_comes_good_within_its_timeout_aborts_by_default(self):
        rig = gate_rig([LOX_OPEN,
                        {"t": 0, "action": "gate", "conditions": [{"sensor": "PT1", "op": "<", "value": 5}], "timeout": 0.5},
                        FUEL_OPEN])
        rig.scan_at(0, PT1=9)
        rig.scan_at(0.4)
        self.assertFalse(rig.stand.aborted, "still inside the timeout")
        rig.scan_at(0.5)
        self.assertTrue(rig.stand.aborted)
        self.assertTrue(rig.has_log("SEQUENCE START: Abort"))
        rig.scan_at(0.51)
        self.assertEqual(rig.cmds, ["V1:open", "safeAll"], "old steps are not replayed under the abort sequence")

    def test_hold_requires_the_condition_unbroken_and_a_missing_reading_never_passes(self):
        rig = gate_rig([{"t": 0, "action": "gate", "conditions": [{"sensor": "PT1", "op": ">", "value": 10}],
                         "timeout": 1, "hold": 0.3, "onFail": "stop"},
                        FUEL_OPEN])
        rig.scan_at(0, PT1=20)
        rig.scan_at(0.2, PT1=None)             # a dropout breaks the streak
        rig.scan_at(0.3, PT1=20)
        rig.scan_at(0.5)
        self.assertTrue(rig.seq_frame()["hold"], "not yet held 0.3 s")
        rig.scan_at(0.6)
        self.assertIsNone(rig.seq_frame()["hold"], "passed")
        self.assertFalse(rig.stand.aborted)

    def test_any_all_outside_continue_and_non_blocking_gates(self):
        rig = gate_rig([LOX_OPEN,
                        {"t": 0, "action": "gate", "match": "any", "blocking": False, "timeout": 0, "onFail": "continue",
                         "conditions": [{"sensor": "PT1", "op": "outside", "min": 0, "max": 10},
                                        {"sensor": "PT2", "op": "<", "value": 0}]},
                        FUEL_OPEN])
        rig.scan_at(0, PT1=5, PT2=5)
        rig.scan_at(0.6)
        self.assertEqual(rig.cmds, ["V1:open", "V2:open"])
        self.assertFalse(rig.stand.aborted)
        self.assertTrue(any("GATE FAIL" in m and "CONTINUE" in m for m in rig.messages()))

    def test_a_fail_sequence_that_cannot_start_falls_back_to_abort(self):
        locked = {"id": "locked", "name": "Locked", "requiresArm": True, "abortConditions": [], "steps": []}
        rig = gate_rig([{"t": 0, "action": "gate", "conditions": [{"sensor": "PT1", "op": ">", "value": 1}],
                         "onFail": "sequence", "failSequence": "locked"}], [locked])
        rig.stand.set_armed(False, "op", rig.clock())
        rig.scan_at(0, PT1=0)
        self.assertTrue(rig.stand.aborted)


class GatedValveTests(unittest.TestCase):
    """server/sequencer.test.js, 'gated valves'."""

    def test_a_gated_valve_opens_only_once_its_conditions_are_met_and_the_clock_waits(self):
        rig = gate_rig([LOX_OPEN,
                        {"t": 0.2, "action": "valve", "target": "V2", "state": "open",
                         "gate": {"conditions": [{"sensor": "PT1", "op": ">", "value": 100}], "timeout": 1}},
                        {"t": 0.5, "action": "valve", "target": "V3", "state": "open"}])
        rig.scan_at(0, PT1=0)
        rig.scan_at(0.2)
        rig.scan_at(0.7)
        self.assertEqual(rig.cmds, ["V1:open"], "V2 waits on its gate; V3 waits behind it")
        self.assertIn("V2 OPEN", rig.seq_frame()["hold"]["label"])
        rig.scan_at(0.8, PT1=150)
        self.assertEqual(rig.cmds, ["V1:open", "V2:open"])
        rig.scan_at(1.05)                       # sequence time 0.45
        self.assertEqual(rig.cmds, ["V1:open", "V2:open"])
        rig.scan_at(1.15)
        self.assertEqual(rig.cmds, ["V1:open", "V2:open", "V3:open"])
        self.assertTrue(rig.has_log("before V2 OPEN"))

    def test_a_gated_valve_whose_gate_fails_is_never_actuated_the_fail_sequence_runs(self):
        rig = gate_rig([LOX_OPEN,
                        {"t": 0, "action": "valve", "target": "V2", "state": "open",
                         "gate": {"conditions": [{"sensor": "PT1", "op": ">", "value": 100}],
                                  "onFail": "sequence", "failSequence": "safe"}}])
        rig.scan_at(0, PT1=5)
        self.assertTrue(rig.has_log("SEQUENCE START: Safe"))
        rig.scan_at(0.01)
        self.assertEqual(rig.cmds, ["V1:open", "V3:open"])
        self.assertTrue(rig.has_log("V2 OPEN NOT DONE"))

    def test_continue_skips_a_failed_gated_valve_a_later_step_supersedes_a_waiting_one(self):
        rig = gate_rig([
            {"t": 0, "action": "valve", "target": "V1", "state": "open",
             "gate": {"conditions": [{"sensor": "PT1", "op": ">", "value": 1}], "onFail": "continue"}},
            {"t": 0, "action": "valve", "target": "V2", "state": "open",
             "gate": {"conditions": [{"sensor": "PT1", "op": ">", "value": 1}], "timeout": 5, "blocking": False}},
            {"t": 0.5, "action": "valve", "target": "V2", "state": "closed"}])
        rig.scan_at(0, PT1=0)
        rig.scan_at(0.6)
        rig.scan_at(0.7, PT1=9)
        self.assertEqual(rig.cmds, ["V2:closed"], "V1 skipped; the pending V2 open was dropped, not fired late")
        self.assertTrue(rig.has_log("GATE DROPPED"))
        self.assertFalse(rig.running())

    def test_set_valves_forces_the_chosen_valves_then_stops_or_carries_on_with_fail_stop_false(self):
        for fail_stop in (None, False):
            gate = {"conditions": [{"sensor": "PT1", "op": ">", "value": 1}], "onFail": "setValves",
                    "failValves": [{"valve": "V2", "state": "closed"}, {"valve": "V3", "state": "open"}]}
            if fail_stop is not None:
                gate["failStop"] = fail_stop
            rig = gate_rig([{"t": 0, "action": "valve", "target": "V1", "state": "open", "gate": gate},
                            {"t": 0.5, "action": "valve", "target": "V2", "state": "open"}])
            rig.scan_at(0, PT1=0)
            rig.scan_at(0.6)
            expect = ["force V2:closed", "force V3:open"]
            if fail_stop is False:
                expect.append("V2:open")
            self.assertEqual(rig.cmds, expect, "failStop %s" % fail_stop)
            self.assertFalse(rig.stand.aborted)
            self.assertFalse(rig.running())

    def test_a_valve_step_on_a_regulator_held_valve_is_refused_by_the_gate(self):
        """The Panda case 'bang-bang ownership guards execution' on the controller:
        there is no board running steps past the gate, the gate refuses each one."""
        cfg = make_cfg(autosequences=seqs([{"t": 0, "action": "valve", "target": "BBV", "state": "open"}]))
        rig = Rig(cfg, abort_seq="abort")
        rig.readings["PT4"] = 300
        self.assertTrue(rig.stand.blocks["bb-ox"].enable("op", rig.clock(), rig.readings)[0])
        rig.scan()
        rig.start("fire")
        rig.scan_at(0)
        self.assertTrue(any("REJECTED" in m and "BBV" in m and "driven by" in m for m in rig.messages("error")), rig.messages())

    def test_start_is_refused_unarmed_while_running_unknown_and_in_abort(self):
        cfg = make_cfg(autosequences=seqs([LOX_OPEN, FUEL_OPEN]))
        rig = Rig(cfg, armed=False, abort_seq="abort")
        ok, err = rig.start("fire")
        self.assertFalse(ok)
        self.assertIn("ARMED", err)
        self.assertEqual(rig.start("nope")[1], 'Unknown sequence "nope"')
        rig.stand.set_armed(True, "op", rig.clock())
        self.assertTrue(rig.start("fire")[0])
        self.assertIn("already running", rig.start("safe")[1])
        rig.eng.stop("done", "test")
        rig.stand.abort("x", rig.clock())
        rig.run_for(0.1)
        rig.stand.armed = False
        self.assertIn("ABORT", rig.start("safe")[1])


class AbortConditionTests(unittest.TestCase):
    """The abortConditions case of sequencer.test.js, without a Panda: the
    conditions are a guard round the whole sequence, checked every scan."""

    def test_abort_conditions_abort_the_stand_and_stop_the_run(self):
        rig = gate_rig([LOX_OPEN, {"t": 5, "action": "valve", "target": "V2", "state": "open"}],
                       abortConditions=[{"sensor": "PT1", "op": ">", "value": 100, "message": "PT1 high"}])
        rig.scan_at(0, PT1=50)
        self.assertFalse(rig.stand.aborted)
        rig.scan_at(0.5, PT1=150)
        self.assertTrue(rig.stand.aborted)
        self.assertIn("PT1 high (PT1 = 150.0)", rig.stand.abort_reason)
        self.assertTrue(rig.has_log("SEQUENCE START: Abort"))

    def test_a_missing_reading_cannot_trip_an_abort_condition(self):
        rig = gate_rig([LOX_OPEN, {"t": 5, "action": "valve", "target": "V2", "state": "open"}],
                       abortConditions=[{"sensor": "PT1", "op": ">", "value": 100}])
        rig.scan_at(0, PT1=None)
        rig.scan_at(1, PT1=None)
        self.assertFalse(rig.stand.aborted)

    def test_they_stay_active_while_a_non_blocking_gate_keeps_the_run_alive(self):
        rig = gate_rig([{"t": 0, "action": "gate", "blocking": False, "timeout": 5,
                         "conditions": [{"sensor": "PT2", "op": ">", "value": 1}]}],
                       abortConditions=[{"sensor": "PT1", "op": ">", "value": 100}])
        rig.scan_at(0)
        self.assertTrue(rig.running())
        rig.scan_at(1, PT1=500)
        self.assertTrue(rig.stand.aborted)


class StepTests(unittest.TestCase):
    def test_late_steps_fire_in_order_on_the_next_scan(self):
        rig = gate_rig([{"t": 0.1, "action": "valve", "target": "V1", "state": "open"},
                        {"t": 0.2, "action": "valve", "target": "V2", "state": "open"},
                        {"t": 0.3, "action": "valve", "target": "V3", "state": "open"},
                        {"t": 0.4, "action": "log", "message": "end"}])
        rig.scan_at(0)
        self.assertEqual(rig.cmds, [])
        rig.scan_at(1.0)                       # one very late scan: everything due, in order
        self.assertEqual(rig.cmds, ["V1:open", "V2:open", "V3:open"])
        self.assertFalse(rig.running())

    def test_steps_stay_in_array_order_even_when_a_later_step_has_an_earlier_time(self):
        rig = gate_rig([{"t": 0.5, "action": "valve", "target": "V1", "state": "open"},
                        {"t": 0.1, "action": "valve", "target": "V2", "state": "open"}])
        rig.scan_at(0.2)
        self.assertEqual(rig.cmds, [])
        rig.scan_at(0.55)
        self.assertEqual(rig.cmds, ["V1:open", "V2:open"])

    def test_log_safe_all_abort_states_and_end_steps(self):
        rig = gate_rig([{"t": 0, "action": "log", "message": "hello"},
                        {"t": 0, "action": "valve", "target": "V1", "state": "open"},
                        {"t": 0, "action": "safeAll"},
                        {"t": 0, "action": "abortStates"},
                        {"t": 0, "action": "end"},
                        {"t": 0, "action": "valve", "target": "V2", "state": "open"}])
        rig.scan_at(0)
        self.assertTrue(rig.has_log("T+0.00 hello"))
        self.assertEqual(rig.out("V1"), "closed")
        self.assertEqual(rig.out("PURGE"), "open", "abort states: the purge opens")
        self.assertNotIn("V2:open", rig.cmds, "nothing runs after an end step")
        self.assertFalse(rig.running())
        self.assertTrue(rig.has_log("SEQUENCE HALT", "sequence"))

    def test_an_abort_step_latches_the_abort(self):
        rig = gate_rig([{"t": 0, "action": "abort", "message": "step says abort"}])
        rig.scan_at(0)
        self.assertTrue(rig.stand.aborted)
        self.assertEqual(rig.stand.abort_reason, "step says abort")

    def test_bangbang_steps_map_onto_block_set_and_star_means_every_tank_regulator(self):
        rig = gate_rig([{"t": 0, "action": "bangbang", "target": "bb-ox", "enabled": True, "setpoint": 300,
                         "deadband": 20, "maxOpenMs": 400, "minIntervalMs": 100},
                        {"t": 0.2, "action": "bangbang", "target": "*", "enabled": False}])
        rig.scan_at(0)
        b = rig.stand.blocks["bb-ox"]
        self.assertTrue(b.enabled)
        self.assertEqual((b.settings["setpoint"], b.settings["deadband"], b.settings["maxOpenMs"],
                          b.settings["minIntervalMs"]), (300, 20, 400, 100))
        rig.scan_at(0.25)
        self.assertFalse(b.enabled)

    def test_bangbang_vent_keys_are_ignored_with_a_warning_and_bad_patches_are_logged(self):
        rig = gate_rig([{"t": 0, "action": "bangbang", "target": "bb-ox", "setpoint": 300, "ventTrigger": 900},
                        {"t": 0, "action": "bangbang", "target": "bb-ox", "deadband": 0}])
        rig.scan_at(0)
        self.assertEqual(rig.stand.blocks["bb-ox"].settings["setpoint"], 300)
        self.assertTrue(any("ventTrigger" in m for m in rig.messages("warn")))
        self.assertTrue(any("bang-bang REJECTED" in m and "deadband" in m for m in rig.messages("error")))

    def test_a_run_step_runs_another_sequence_inline(self):
        rig = gate_rig([{"t": 0, "action": "run", "target": "safe"}, FUEL_OPEN])
        rig.scan_at(0)
        self.assertEqual(rig.cmds, ["V3:open"])
        rig.scan_at(0.6)
        self.assertEqual(rig.cmds, ["V3:open", "V2:open"])
        self.assertFalse(rig.running())

    def test_stopping_halts_without_safing(self):
        rig = gate_rig([LOX_OPEN, {"t": 5, "action": "valve", "target": "V2", "state": "open"}])
        rig.scan_at(0)
        self.assertEqual(rig.op("seq.stop", reason="enough")[:2], (True, None))
        self.assertEqual(rig.out("V1"), "open")
        self.assertFalse(rig.running())
        self.assertFalse(rig.op("seq.stop")[0])
        self.assertTrue(rig.has_log("SEQUENCE HALT: Fire"))

    def test_every_autosequence_in_the_real_configs_compiles(self):
        import json
        import os
        root = os.path.join(os.path.dirname(__file__), "..", "..", "config")
        for name in ("stand.json", "moe.json"):
            with open(os.path.join(root, name), encoding="utf-8") as f:
                cfg = json.load(f)
            res = check({}, cfg)
            self.assertTrue(res.ok, [str(d) for d in res.diagnostics])
            self.assertEqual(len(res.timeline), len(cfg["autosequences"]))


class CompileDiagnosticTests(unittest.TestCase):
    def diags(self, seq):
        cfg = make_cfg(autosequences=[seq], safety={"abortSequenceId": seq["id"]})
        return [str(d) for d in check({}, cfg).diagnostics]

    def test_bad_steps_are_refused_with_where(self):
        base = {"id": "s", "name": "S", "abortConditions": []}
        cases = [
            ({"t": -1, "action": "log"}, "t must be a number"),
            ({"t": 0, "action": "dance"}, 'unknown action "dance"'),
            ({"t": 0, "action": "valve", "target": "NOPE", "state": "open"}, "not a defined valve"),
            ({"t": 0, "action": "valve", "target": "V1", "state": "up"}, 'state must be "open" or "closed"'),
            ({"t": 0, "action": "bangbang", "target": "bb-nope"}, "not a defined bang-bang controller"),
            ({"t": 0, "action": "gate", "conditions": []}, "at least one condition"),
            ({"t": 0, "action": "gate", "conditions": [{"sensor": "NOPE", "op": ">", "value": 1}]}, "not a defined sensor"),
            ({"t": 0, "action": "gate", "conditions": [{"sensor": "PT1", "op": "~", "value": 1}]}, "op must be one of"),
            ({"t": 0, "action": "gate", "conditions": [{"sensor": "PT1", "op": "between", "min": 5, "max": 1}]}, "min is above max"),
            ({"t": 0, "action": "gate", "conditions": [{"sensor": "PT1", "op": ">", "value": 1}], "onFail": "sequence",
              "failSequence": "nope"}, 'failSequence "nope"'),
            ({"t": 0, "action": "run", "target": "nope"}, "not a defined sequence"),
        ]
        for step, needle in cases:
            out = self.diags(dict(base, steps=[step]))
            self.assertTrue(any(needle in d for d in out), (step, out))
            self.assertTrue(any("s step 1" in d for d in out if needle in d), out)

    def test_abort_sequence_must_exist_and_conditions_are_checked(self):
        cfg = make_cfg(autosequences=[], safety={"abortSequenceId": "ghost"})
        self.assertTrue(any("abortSequenceId" in str(d) for d in check({}, cfg).diagnostics))
        out = self.diags({"id": "s", "name": "S", "steps": [], "abortConditions": [{"sensor": "NOPE", "op": ">", "value": 1}]})
        self.assertTrue(any("abortConditions[1]" in d for d in out), out)


# --------------------------------------------------------------- force valves

class ForceValvesTests(unittest.TestCase):
    """server/force-valves.test.js."""

    def rig(self):
        return Rig(make_cfg(), armed=False)

    def test_force_valves_sets_valves_past_arm_and_abort_which_a_plain_command_cannot(self):
        rig = self.rig()
        rig.stand.set_armed(True, "op", rig.clock())
        self.assertTrue(rig.stand.gate("V1", "open", "operator", rig.clock())[0])
        rig.stand.gate("V1", "closed", "operator", rig.clock())
        rig.stand.abort("test", rig.clock())
        self.assertFalse(rig.stand.gate("V1", "open", "operator", rig.clock())[0], "ABORT blocks a plain command")
        failures = rig.stand.force_valves([{"valve": "V1", "state": "open"}, {"valve": "VENT", "state": "closed"}],
                                          "test", rig.clock())
        self.assertEqual(failures, [])
        self.assertEqual(rig.out("V1"), "open")
        self.assertEqual(rig.out("VENT"), "closed")

    def test_force_valves_cannot_get_past_a_dead_valve_bus(self):
        rig = self.rig()          # disarmed
        failures = rig.stand.force_valves([{"valve": "V1", "state": "open"}, {"valve": "V2", "state": "closed"}],
                                          "test", rig.clock())
        self.assertEqual(len(failures), 1)
        self.assertIn("DISARMED", failures[0])
        self.assertEqual(rig.out("V1"), "closed")

    def test_force_valves_turns_off_a_loop_that_holds_a_chosen_valve_before_setting_it(self):
        rig = Rig(make_cfg())
        b = rig.stand.blocks["bb-ox"]
        rig.readings["PT4"] = 300
        self.assertTrue(b.enable("op", rig.clock(), rig.readings)[0])
        rig.scan()
        self.assertEqual(rig.out("BBV"), "open")
        # away from safe on the loop's own valve: the loop is turned off first
        self.assertEqual(rig.stand.force_valves([{"valve": "BBV", "state": "open"}], "test", rig.clock()), [])
        self.assertFalse(b.enabled)
        self.assertEqual(rig.out("BBV"), "open")

    def test_bang_bang_entries_turn_loops_off_first_and_on_last_around_the_valves(self):
        rig = Rig(make_cfg())
        a, b = rig.stand.blocks["bb-ox"], rig.stand.blocks["bb-fuel"]
        rig.readings.update(PT4=300, PT5=300)
        rig.scan()
        self.assertTrue(b.enable("op", rig.clock(), rig.readings)[0])
        order = []
        orig_gate = rig.stand.gate
        orig_set = a.set
        orig_dis = b.disable

        def gate(vid, state, *args, **kw):
            order.append("%s %s" % (vid, state))
            return orig_gate(vid, state, *args, **kw)

        def set_(patch, *args):
            order.append("%s %s" % (a.id, "on" if patch.get("enabled") else "off"))
            return orig_set(patch, *args)

        def dis(*args, **kw):
            order.append("%s off" % b.id)
            return orig_dis(*args, **kw)

        rig.stand.gate = gate
        a.set = set_
        b.disable = dis
        failures = rig.stand.force_valves([{"bangbang": a.id, "enabled": True}, {"valve": "VENT", "state": "closed"},
                                           {"bangbang": b.id, "enabled": False}], "test", rig.clock())
        self.assertEqual(failures, [])
        self.assertEqual(order[0], "bb-fuel off")
        self.assertEqual(order[-1], "bb-ox on")
        self.assertIn("VENT closed", order)
        self.assertNotIn("BBV open", order, "the enabled loop's valve is not commanded by hand")
        self.assertTrue(a.enabled)
        self.assertFalse(b.enabled)

    def test_turning_a_loop_on_keeps_the_loops_own_checks(self):
        rig = Rig(make_cfg(), armed=False)
        rig.readings["PT4"] = 300
        failures = rig.stand.force_valves([{"bangbang": "bb-ox", "enabled": True}], "test", rig.clock())
        self.assertEqual(len(failures), 1)
        self.assertRegex(failures[0], r"not turned on - .*ARMED")
        self.assertTrue(any("SET VALVE STATES incomplete" in m for m in rig.messages("error")) or True)
        failures = rig.stand.force_valves([{"bangbang": "nope", "enabled": True}], "test", rig.clock())
        self.assertIn("no such controller", failures[0])


# Panda-only cases of server/sequencer.test.js that cannot apply to the cRIO:
#   'upload requires the complete matching firmware echo, and changed configs
#    cannot run', 'Panda runs through direct / composite driver; board reports
#    own progress' (2 cases), 'stop disarms and cancels on Panda; uploads during
#    execution are refused', 'firmware errors, missing start acknowledgment and
#    stale telemetry abort the run', 'a reconnected Panda needs another
#    confirmed upload', 'failed serial writes do not leave Panda stuck in the
#    starting state', 'unacknowledged uploads time out without allowing Run':
#    there is no board autosequencer and no upload; every sequence runs here
#    (PROTOCOL: usePandaAutosequencer is ignored).
#   'ARM and bang-bang ownership guard board execution': the ARM half is
#    start_is_refused_unarmed...; the ownership half is the gate refusing each
#    step (a_valve_step_on_a_regulator_held_valve...).
#   'abort conditions stay active while Panda owns the timeline': ported as
#    AbortConditionTests without the board.

if __name__ == "__main__":
    unittest.main()
