import unittest

from controller.stand import Stand
from tests.helpers import FakeClock, make_valves


def make_stand():
    clock = FakeClock()
    return Stand(make_valves(), clock, lambda: 1.7e9), clock


class GateTests(unittest.TestCase):
    def test_every_valve_starts_in_its_safe_state(self):
        stand, _ = make_stand()
        self.assertEqual(stand.outputs, {"SV-VENT": "open", "SV-PRESS": "closed", "SV-IGN": "closed"})

    def test_unknown_valve_and_bad_state_are_refused(self):
        stand, clock = make_stand()
        ok, err = stand.gate("SV-NOPE", "open", "op", clock())
        self.assertFalse(ok)
        self.assertIn("unknown valve", err)
        ok, err = stand.gate("SV-VENT", "ajar", "op", clock())
        self.assertFalse(ok)
        self.assertIn("open", err)

    def test_a_requires_arm_valve_cannot_leave_its_safe_state_while_disarmed(self):
        stand, clock = make_stand()
        ok, err = stand.gate("SV-PRESS", "open", "op", clock())
        self.assertFalse(ok)
        self.assertIn("ARMED", err)
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")

    def test_the_safe_direction_is_always_accepted(self):
        stand, clock = make_stand()
        stand.armed = True
        self.assertTrue(stand.gate("SV-PRESS", "open", "op", clock())[0])
        stand.armed = False
        self.assertTrue(stand.gate("SV-PRESS", "closed", "op", clock())[0])
        self.assertEqual(stand.outputs["SV-PRESS"], "closed")

    def test_a_valve_that_does_not_require_arm_still_cannot_be_energized_disarmed(self):
        stand, clock = make_stand()
        # SV-VENT is normally open: closing it energizes the coil, and the ARM relay feeds every coil.
        ok, err = stand.gate("SV-VENT", "closed", "op", clock())
        self.assertEqual((ok, err), (False, "stand is DISARMED - valve power is off"))
        self.assertEqual(stand.outputs["SV-VENT"], "open")
        self.assertTrue(stand.gate("SV-VENT", "open", "op", clock())[0], "de-energizing is always accepted")

    def test_arming_permits_the_move_and_records_who_and_when(self):
        stand, clock = make_stand()
        self.assertTrue(stand.ops["arm"]({"armed": True}, "op@a", clock())[0])
        clock.t += 5
        ok, _ = stand.ops["valve.set"]({"valve": "SV-PRESS", "state": "open"}, "op@b", clock())
        self.assertTrue(ok)
        f = stand.valves_frame()["SV-PRESS"]
        self.assertEqual((f["state"], f["src"], f["at"], f["owner"]), ("open", "op@b", clock.t, None))

    def test_re_commanding_a_held_position_does_not_restart_its_clock(self):
        stand, clock = make_stand()
        stand.armed = True
        stand.gate("SV-PRESS", "open", "op", clock())
        at = stand.last["SV-PRESS"]["at"]
        clock.t += 10
        stand.gate("SV-PRESS", "open", "other", clock())
        self.assertEqual(stand.last["SV-PRESS"]["at"], at)
        self.assertEqual(stand.last["SV-PRESS"]["src"], "other")

    def test_disarming_drops_valve_power(self):
        stand, clock = make_stand()
        stand.armed = True
        stand.gate("SV-PRESS", "open", "op", clock())
        stand.ops["arm"]({"armed": False}, "op", clock())
        self.assertFalse(stand.armed)
        self.assertEqual(stand.outputs["SV-PRESS"], "closed", "the relay opened: the valve fell shut")

    def test_safe_all_drives_every_valve_safe_and_needs_no_power(self):
        stand, clock = make_stand()
        stand.armed = True
        stand.gate("SV-PRESS", "open", "op", clock())
        stand.gate("SV-VENT", "closed", "op", clock())
        stand.armed = False
        ok, _ = stand.ops["safe_all"]({}, "op", clock())
        self.assertTrue(ok)
        self.assertEqual(stand.outputs, {"SV-VENT": "open", "SV-PRESS": "closed", "SV-IGN": "closed"})
        self.assertTrue(any("SAFE STATE" in e["message"] for e in stand.drain_events()))

    def test_safe_all_and_momentary_reverts_go_through_the_one_gate(self):
        stand, clock = make_stand()
        calls = []
        real = stand.gate

        def spy(valve_id, state, src, now, internal=False, **kw):
            calls.append((valve_id, state, src, internal))
            return real(valve_id, state, src, now, internal=internal, **kw)

        stand.gate = spy
        stand.safe_all("op", clock())
        self.assertEqual(sorted(c[0] for c in calls), ["SV-IGN", "SV-PRESS", "SV-VENT"])
        calls[:] = []
        stand.armed = True
        real("SV-IGN", "open", "op", clock())
        clock.t += 1
        stand.update(clock())
        self.assertEqual(calls, [("SV-IGN", "closed", "momentary-timeout", True)])

    def test_a_momentary_valve_reverts_after_its_time_without_gc(self):
        stand, clock = make_stand()
        stand.armed = True
        stand.gate("SV-IGN", "open", "op", clock())
        clock.t += 0.05
        stand.update(clock())
        self.assertEqual(stand.outputs["SV-IGN"], "open")
        clock.t += 0.06
        stand.update(clock())
        self.assertEqual(stand.outputs["SV-IGN"], "closed")

    def test_the_frame_is_a_copy_the_scan_cannot_change_under_the_comms_thread(self):
        stand, clock = make_stand()
        frame = stand.valves_frame()
        stand.armed = True
        stand.gate("SV-PRESS", "open", "op", clock())
        self.assertEqual(frame["SV-PRESS"]["state"], "closed")

    def test_caps_list_only_what_is_implemented(self):
        self.assertEqual(Stand.caps, ("valves", "arm", "abort", "blocks", "bundle", "sequences", "scripts"))


if __name__ == "__main__":
    unittest.main()
