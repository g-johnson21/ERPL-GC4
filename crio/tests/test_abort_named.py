"""ABORT drives every valve the abort sequence does NOT name to its abortState,
before the sequence's first step; the valves it names follow its own steps and
timing (Stand.abort, Engine.on_abort, Engine.abort_named_valves)."""
import unittest

from tests.script_helpers import Rig, make_cfg

# BASE_CFG: V1 V2 V3 closed-safe, PURGE closed-safe with abortState open, VENT
# normally open.
TIMELINE_ABORT = {
    "id": "abort", "name": "Abort", "requiresArm": False, "abortConditions": [],
    "steps": [
        {"t": 0, "action": "valve", "target": "V1", "state": "closed"},
        {"t": 0.5, "action": "valve", "target": "V3", "state": "open"},
    ],
}


def abort_rig(autosequences=None, scripts=None, abort_seq="abort"):
    cfg = make_cfg(autosequences=autosequences if autosequences is not None else [TIMELINE_ABORT])
    return Rig(cfg, scripts=scripts, abort_seq=abort_seq)


def away(rig):
    """Every valve moved to the opposite of its abortState (as far as the gate allows)."""
    for v in rig.cfg["valves"]:
        want = "closed" if v.get("abortState", v["safeState"]) == "open" else "open"
        # a normally-open valve is energized to close: all fine while armed
        rig.stand.gate(v["id"], want, "op", rig.clock())


class AbortNamedTests(unittest.TestCase):
    def test_unnamed_valves_go_to_abort_state_at_once_and_named_ones_keep_the_sequence_timing(self):
        rig = abort_rig()
        away(rig)
        self.assertEqual(rig.out("PURGE"), "closed")
        self.assertEqual(rig.out("V2"), "open")
        self.assertEqual(rig.out("V1"), "open")
        rig.stand.abort("test", rig.clock())
        # Before any scan has run the sequence: the un-named valves are already at their abortState.
        self.assertEqual(rig.out("PURGE"), "open")
        self.assertEqual(rig.out("V2"), "closed")
        self.assertEqual(rig.out("BBV"), "closed")
        self.assertEqual(rig.out("VENT"), "open")
        # The named ones have not been touched yet: they wait for the sequence.
        self.assertEqual(rig.out("V1"), "open")
        self.assertEqual(rig.out("V3"), "open")      # V3 was moved away (open) by away(); its step also opens it
        self.assertTrue(rig.running())
        self.assertEqual(rig.active_id(), "abort")
        rig.stand.kick(rig.clock())
        rig.mark()
        rig.scan_at(0.0)
        self.assertEqual(rig.out("V1"), "closed", "its step at t=0")

    def test_a_named_valve_is_not_moved_ahead_of_its_step(self):
        rig = abort_rig()
        self.assertEqual(rig.out("V3"), "closed")
        rig.stand.abort("test", rig.clock())
        rig.stand.kick(rig.clock())
        rig.mark()
        rig.scan_at(0.1)
        self.assertEqual(rig.out("V3"), "closed", "V3 opens at t=0.5, not at the abort")
        rig.scan_at(0.6)
        self.assertEqual(rig.out("V3"), "open")

    def test_the_valves_a_run_step_and_a_fail_valves_list_name_count_as_named(self):
        sub = {"id": "sub", "name": "Sub", "requiresArm": False, "abortConditions": [],
               "steps": [{"t": 0, "action": "valve", "target": "V2", "state": "open"}]}
        ab = {"id": "abort", "name": "Abort", "requiresArm": False, "abortConditions": [],
              "steps": [{"t": 0, "action": "run", "target": "sub"},
                        {"t": 0.2, "action": "gate", "conditions": [{"sensor": "PT1", "op": ">", "value": 1}],
                         "onFail": "setValves", "failValves": [{"valve": "V3", "state": "closed"}]}]}
        rig = abort_rig([ab, sub])
        self.assertEqual(rig.eng.abort_named_valves(), {"V2", "V3"})

    def test_script_abort_sequence_names_what_open_close_pulse_and_run_name(self):
        scripts = {"a.py": "\n".join([
            "from standscript import *",
            "",
            "",
            "@sequence(label='Inner', requires_arm=False)",
            "def inner():",
            "    open(V3)",
            "",
            "",
            "@sequence(label='Abort', requires_arm=False)",
            "def ab():",
            "    close(V1)",
            "    pulse(V2, 0.2)",
            "    run(inner)",
            "",
        ])}
        rig = abort_rig([], scripts=scripts, abort_seq="ab")
        self.assertEqual(rig.eng.abort_named_valves(), {"V1", "V2", "V3"})
        away(rig)
        rig.stand.abort("test", rig.clock())
        self.assertEqual(rig.out("PURGE"), "open")
        self.assertEqual(rig.out("V2"), "open", "named by the script: untouched until its step")

    def test_an_unresolvable_abort_sequence_names_nothing(self):
        rig = abort_rig()
        rig.eng.catalog["abort"].steps.append({"t": 1, "action": "run", "target": "nope"})
        self.assertEqual(rig.eng.abort_named_valves(), set())

    def test_with_no_abort_sequence_every_abort_state_is_applied_as_before(self):
        rig = abort_rig([], abort_seq=None)
        away(rig)
        rig.stand.abort("test", rig.clock())
        self.assertFalse(rig.running())
        self.assertEqual(rig.out("PURGE"), "open")
        self.assertEqual(rig.out("V1"), "closed")
        self.assertEqual(rig.out("V2"), "closed")

    def test_disarmed_the_unpowered_abort_states_are_one_log_line(self):
        rig = abort_rig()
        rig.stand.set_armed(False, "op", rig.clock())
        rig.drain()
        rig.log[:] = []
        rig.stand.abort("test", rig.clock())
        rig.drain()
        lines = [m for lv, m, _ in rig.log if "ABORT while DISARMED" in m]
        self.assertEqual(len(lines), 1)
        self.assertIn("PURGE", lines[0])
        self.assertEqual(rig.out("PURGE"), "closed", "no power, no move")


if __name__ == "__main__":
    unittest.main()
