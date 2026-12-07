"""Script sequences: timing, holds, guards, the abort sequence, the GOX
interlock, link loss with a running sequence, and activating bundles."""
import hashlib
import json
import os
import queue
import shutil
import tempfile
import unittest

from controller.bundle import BundleStore
from controller.scan import Scan
from controller.stand import Stand
from tests.helpers import FakeClock, RecordingIO
from tests.script_helpers import Rig, make_cfg, bundle_text, READINGS


def rig_for(src, readings=None, armed=True, cfg=None, **kw):
    return Rig(cfg or make_cfg(), scripts={"t.py": src}, armed=armed, readings=readings, **kw)


def stamps(rig, text):
    """Sequence times in the sequence log lines that contain `text`."""
    out = []
    for m in rig.messages("sequence"):
        if text in m and m.startswith("T+"):
            out.append(float(m.split()[0][2:]))
    return out


class TimingTests(unittest.TestCase):
    def test_wait_continues_after_that_long(self):
        r = rig_for("@sequence\ndef s():\n    open(V1)\n    wait(0.5)\n    open(V2)\n    wait(0.5)\n    open(V3)\n")
        r.start("s")
        self.assertEqual(r.cmds, ["V1:open"])
        r.run_for(0.45)
        self.assertEqual(r.cmds, ["V1:open"])
        r.run_for(0.1)
        self.assertEqual(r.cmds, ["V1:open", "V2:open"])
        r.run_for(0.5)
        self.assertEqual(r.cmds, ["V1:open", "V2:open", "V3:open"])
        self.assertFalse(r.running())
        self.assertTrue(r.has_log("SEQUENCE COMPLETE: s"))

    def test_waits_chain_without_drifting_even_when_scans_are_uneven(self):
        r = rig_for("@sequence\ndef s():\n    for i in range(5):\n        wait(0.1)\n        log(f\"tick {i}\")\n")
        r.start("s")
        for _ in range(60):
            r.scan(0.013)
        # the 5th tick is due at 0.5 s of sequence time, not 0.5 s + 5 late scans
        times = stamps(r, "tick")
        self.assertEqual(len(times), 5)
        for i, t in enumerate(times):
            self.assertGreaterEqual(t, 0.1 * (i + 1) - 1e-9)
            self.assertLess(t, 0.1 * (i + 1) + 0.013 + 1e-9)

    def test_at_writes_a_timeline_and_late_steps_fire_in_order_on_the_next_scan(self):
        r = rig_for("@sequence\ndef s():\n    at(0.1)\n    open(V1)\n    at(0.2)\n    open(V2)\n    at(0.3)\n    open(V3)\n")
        r.start("s")
        r.scan(0.05)
        self.assertEqual(r.cmds, [])
        r.scan(2.0)                 # one very late scan
        self.assertEqual(r.cmds, ["V1:open", "V2:open", "V3:open"], "in order, none skipped")

    def test_at_times_after_a_blocking_wait_slip_by_the_time_waited(self):
        r = rig_for('''
@sequence
def s():
    at(0.1)
    open(V1)
    wait_until(PT2 > 5, timeout=5)
    at(0.3)
    open(V2)
''')
        r.start("s")
        r.run_for(0.2)
        self.assertEqual(r.cmds, ["V1:open"])
        self.assertEqual(r.seq_frame()["hold"]["kind"], "gate")
        r.run_for(1.0)                 # held for a second: sequence time stands still at 0.1
        self.assertEqual(r.cmds, ["V1:open"])
        r.scan(0.01, PT2=9)            # released
        r.run_for(0.15)
        self.assertEqual(r.cmds, ["V1:open"], "sequence time is only ~0.25: V2 (at 0.3) is not due yet")
        r.run_for(0.1)
        self.assertEqual(r.cmds, ["V1:open", "V2:open"])

    def test_wait_until_returns_true_on_hold_and_false_on_timeout(self):
        src = '''
res = 0
@sequence
def s():
    global res
    if wait_until(PT2 > 5, timeout=0.5, hold=0.1):
        res = 1
    else:
        res = 2
'''
        r = rig_for(src)
        r.start("s")
        r.run_for(0.3, PT2=9)
        self.assertEqual(r.eng.vars["res"], 1)
        r = rig_for(src)
        r.start("s")
        r.run_for(0.4)
        self.assertEqual(r.eng.vars["res"], 0)
        r.run_for(0.2)
        self.assertEqual(r.eng.vars["res"], 2)

    def test_wait_until_hold_needs_the_condition_unbroken(self):
        r = rig_for("res = 0\n@sequence\ndef s():\n    global res\n    wait_until(PT2 > 5, hold=0.2)\n    res = 1\n")
        r.start("s")
        r.run_for(0.15, PT2=9)
        r.scan(0.01, PT2=0)
        r.run_for(0.15, PT2=9)
        self.assertEqual(r.eng.vars["res"], 0)
        r.run_for(0.1, PT2=9)
        self.assertEqual(r.eng.vars["res"], 1)

    def test_return_ends_the_sequence_and_a_failed_wait_can_run_another(self):
        r = rig_for('''
@sequence
def main():
    open(V1)
    if not wait_until(PT2 > 250, timeout=0.1):
        run(safe)
        return
    open(V2)

@sequence
def safe():
    close(V1)
    log("safed")
''')
        r.start("main")
        r.run_for(0.3)
        self.assertEqual(r.out("V1"), "closed")
        self.assertEqual(r.out("V2"), "closed")
        self.assertTrue(r.has_log("safed"))
        self.assertFalse(r.running())

    def test_one_operator_started_sequence_at_a_time(self):
        r = rig_for("@sequence\ndef a():\n    wait(1)\n@sequence\ndef b():\n    wait(1)\n")
        self.assertTrue(r.start("a")[0])
        ok, err = r.start("b")
        self.assertFalse(ok)
        self.assertIn('"a" is already running', err)
        self.assertEqual(r.op("seq.start", id="b")[1], '"a" is already running - stop it first')
        r.op("seq.stop")
        self.assertTrue(r.start("b")[0])

    def test_the_sequence_frame_reports_what_it_waits_for(self):
        r = rig_for('''
@sequence(label="Fire", style="danger")
def s():
    wait(0.5)
    wait_until(PT2 > 250 and PT1 < 5, timeout=2)
    hold_point("Go?")
''')
        r.start("s")
        f = r.seq_frame()
        self.assertEqual((f["id"], f["name"], f["style"], f["source"]), ("s", "Fire", "danger", "script"))
        self.assertEqual(f["waiting"], "wait 0.5 s")
        self.assertIsNone(f["hold"])
        self.assertEqual(f["line"], 4)
        r.run_for(0.6)
        f = r.seq_frame()
        self.assertEqual(f["waiting"], "wait_until PT2 > 250 and PT1 < 5")
        self.assertEqual(f["hold"]["kind"], "gate")
        self.assertEqual(f["hold"]["timeout"], 2.0)
        self.assertGreater(f["hold"]["waited"], 0)
        self.assertEqual(f["line"], 5)
        r.run_for(0.1, PT2=300)
        f = r.seq_frame()
        self.assertEqual(f["hold"]["kind"], "point")
        self.assertEqual(f["hold"]["label"], "Go?")
        self.assertTrue(f["hold"]["token"])
        self.assertEqual(f["stack"], ["s"])
        self.assertIsNone(r.eng.frame(r.clock())["sequence"]["nextAt"])
        r.op("seq.stop")
        self.assertIsNone(r.eng.frame(r.clock())["sequence"])

    def test_state_changes_are_flagged_for_an_immediate_state_event(self):
        r = rig_for("@sequence\ndef s():\n    wait(1)\n")
        r.stand.changed = False
        r.start("s")
        self.assertTrue(r.stand.changed)
        starts = [e for e in r.events if e["ev"] == "sequence"]
        self.assertEqual(starts[-1]["status"], "start")
        r.stand.changed = False
        r.op("seq.stop")
        self.assertTrue(r.stand.changed)
        self.assertEqual([e for e in r.events if e["ev"] == "sequence"][-1]["status"], "halted")

    def test_seq_list_gives_the_sidebar_everything_for_both_kinds(self):
        cfg = make_cfg(autosequences=[{"id": "seq-t", "name": "Timeline", "abbrev": "TL", "style": "safe",
                                       "requiresArm": False, "hidden": True, "keybind": "KeyT", "steps": []}])
        r = rig_for("@sequence(label=\"Scripted\", requires_arm=True, confirm=True, keybind=\"KeyS\")\ndef s():\n    wait(1)\n", cfg=cfg)
        res = r.op("seq.list")
        self.assertTrue(res[0])
        by_id = dict((x["id"], x) for x in res[2]["sequences"])
        self.assertEqual(by_id["s"]["source"], "script")
        self.assertEqual((by_id["s"]["label"], by_id["s"]["requiresArm"], by_id["s"]["confirm"], by_id["s"]["keybind"]),
                         ("Scripted", True, True, "KeyS"))
        self.assertEqual((by_id["seq-t"]["source"], by_id["seq-t"]["abbrev"], by_id["seq-t"]["hidden"]), ("timeline", "TL", True))

    def test_requires_arm_stops_an_unarmed_start_but_not_a_running_sequence(self):
        r = rig_for("@sequence(requires_arm=True)\ndef s():\n    wait(1)\n", armed=False)
        self.assertIn("ARMED", r.start("s")[1])
        r.stand.set_armed(True, "op", r.clock())
        self.assertTrue(r.start("s")[0])
        r.stand.set_armed(False, "op", r.clock())
        r.run_for(0.1)
        self.assertTrue(r.running(), "disarming does not stop a sequence; its commands are refused by the gate")


class RunTests(unittest.TestCase):
    def test_run_runs_another_sequence_to_completion_inline_and_return_ends_only_the_inner(self):
        r = rig_for('''
@sequence
def outer():
    log("outer 1")
    run(inner)
    log("outer 2")
@sequence
def inner():
    log("inner 1")
    wait(0.1)
    return
    log("never")
''')
        r.start("outer")
        self.assertEqual(r.seq_frame()["stack"], ["outer", "inner"])
        self.assertTrue(r.eng.is_running("inner") and r.eng.is_running("outer"))
        r.run_for(0.2)
        msgs = [m.split(" ", 1)[1] for m in r.messages("sequence") if m.startswith("T+")]
        self.assertEqual(msgs, ["outer 1", "RUN inner", "inner 1", "outer 2"])
        self.assertFalse(r.running())

    def test_an_inner_sequence_has_its_own_time_base_for_at(self):
        r = rig_for('''
@sequence
def outer():
    wait(0.5)
    run(inner)
@sequence
def inner():
    at(0.1)
    log("inner at 0.1")
''')
        r.start("outer")
        r.run_for(0.55)
        self.assertEqual(stamps(r, "inner at"), [])
        r.run_for(0.1)
        times = stamps(r, "inner at")
        self.assertEqual(len(times), 1)
        self.assertAlmostEqual(times[0], 0.6, delta=0.02)

    def test_run_a_timeline_sequence_and_a_timeline_step_that_runs_a_script(self):
        cfg = make_cfg(autosequences=[
            {"id": "seq-t", "name": "T", "steps": [{"t": 0, "action": "valve", "target": "V2", "state": "open"},
                                                   {"t": 0.1, "action": "run", "target": "tail"}]}])
        r = rig_for("@sequence\ndef main():\n    run(seq_t)\n    log(\"back\")\n@sequence\ndef tail():\n    open(V3)\n", cfg=cfg)
        r.start("main")
        r.run_for(0.3)
        self.assertEqual(r.cmds, ["V2:open", "V3:open"])
        self.assertTrue(r.has_log("back"))
        self.assertFalse(r.running())

    def test_nesting_is_bounded(self):
        # a chain of sequences, each calling the next: past the depth limit it is a fault, not a stack overflow
        n = 12
        src = "".join("@sequence\ndef s%d():\n    run(s%d)\n" % (i, i + 1) for i in range(n)) + "@sequence\ndef s%d():\n    wait(1)\n" % n
        r = rig_for(src)
        r.start("s0")
        self.assertTrue(r.stand.aborted)
        self.assertIn("nested", r.eng.faults[0]["message"])


class HoldPointTests(unittest.TestCase):
    SRC = '''
n = 0
@sequence
def copv():
    global n
    for target in [500, 1500]:
        hold_point(f"Proceed to {target} psi?")
        n += 1
'''

    def test_it_waits_for_proceed_with_that_holds_token(self):
        r = rig_for(self.SRC)
        r.start("copv")
        r.run_for(1.0)
        self.assertEqual(r.eng.vars["n"], 0)
        holds = [e for e in r.events if e["ev"] == "hold"]
        self.assertEqual(len(holds), 1)
        self.assertEqual((holds[0]["message"], holds[0]["sequence"]), ("Proceed to 500 psi?", "copv"))
        tok = holds[0]["token"]
        self.assertEqual(r.seq_frame()["hold"]["token"], tok)
        self.assertEqual(r.op("seq.proceed", token=tok)[:2], (True, None))
        r.scan()
        self.assertEqual(r.eng.vars["n"], 1)
        holds = [e for e in r.events if e["ev"] == "hold"]
        self.assertEqual(holds[-1]["message"], "Proceed to 1500 psi?")

    def test_a_stale_token_cannot_release_a_later_hold(self):
        r = rig_for(self.SRC)
        r.start("copv")
        first = [e for e in r.events if e["ev"] == "hold"][0]["token"]
        self.assertTrue(r.op("seq.proceed", token=first)[0])
        r.scan()
        second = [e for e in r.events if e["ev"] == "hold"][1]["token"]
        self.assertNotEqual(first, second)
        ok, err = r.op("seq.proceed", token=first)[:2]          # a double click on the first Proceed
        self.assertFalse(ok)
        self.assertIn("stale", err)
        r.run_for(0.3)
        self.assertEqual(r.eng.vars["n"], 1, "still held at the second hold point")
        self.assertTrue(r.op("seq.proceed", token=second)[0])
        r.scan()
        self.assertEqual(r.eng.vars["n"], 2)
        self.assertFalse(r.running())

    def test_proceed_with_nothing_waiting_or_with_a_bad_token(self):
        r = rig_for(self.SRC)
        self.assertEqual(r.op("seq.proceed", token="h1")[:2], (False, "No sequence is running"))
        self.assertFalse(r.op("seq.proceed")[0])
        r2 = rig_for("@sequence\ndef s():\n    wait(5)\n")
        r2.start("s")
        self.assertEqual(r2.op("seq.proceed", token="h1")[1], "Nothing is waiting for Proceed")

    def test_a_hold_point_holds_the_sequence_clock(self):
        r = rig_for("@sequence\ndef s():\n    hold_point(\"go\")\n    at(0.2)\n    open(V1)\n")
        r.start("s")
        r.run_for(2.0)
        tok = r.seq_frame()["hold"]["token"]
        self.assertEqual(r.cmds, [])
        r.op("seq.proceed", token=tok)
        r.run_for(0.15)
        self.assertEqual(r.cmds, [], "sequence time did not advance while it waited for the operator")
        r.run_for(0.1)
        self.assertEqual(r.cmds, ["V1:open"])

    def test_stopping_a_held_sequence_makes_its_token_stale(self):
        r = rig_for(self.SRC)
        r.start("copv")
        tok = r.seq_frame()["hold"]["token"]
        r.op("seq.stop")
        r.start("copv")
        ok, err = r.op("seq.proceed", token=tok)[:2]
        self.assertFalse(ok)

    def test_the_proceed_takes_effect_in_the_same_scan(self):
        r = rig_for("@sequence\ndef s():\n    hold_point(\"go\")\n    open(V1)\n")
        r.start("s")
        r.op("seq.proceed", token=r.seq_frame()["hold"]["token"])
        self.assertEqual(r.out("V1"), "open", "no scan was run between the click and the valve")


class GuardTests(unittest.TestCase):
    def test_a_passing_guard_is_invisible(self):
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, message=\"hi\"):\n        open(V1)\n        wait(0.1)\n        open(V2)\n")
        r.start("s")
        r.run_for(0.3)
        self.assertEqual(r.cmds, ["V1:open", "V2:open"])
        self.assertFalse(r.stand.aborted)

    def test_a_failed_guard_aborts_by_default_with_its_message_and_the_readings(self):
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, message=\"Tank overpressure\"):\n        wait(1)\n        open(V2)\n")
        r.start("s")
        r.run_for(0.1)
        self.assertFalse(r.stand.aborted)
        r.scan(0.01, PT1=950)
        self.assertTrue(r.stand.aborted)
        self.assertEqual(r.stand.abort_reason, "Tank overpressure [PT1=950.0]")
        self.assertFalse(r.running())
        r.run_for(2.0)
        self.assertNotIn("V2:open", r.cmds)

    def test_on_fail_stop_safe_all_and_continue(self):
        def build(on_fail):
            return rig_for("@sequence\ndef s():\n    open(V1)\n    with guard(PT1 < 900, message=\"g\", on_fail=\"%s\"):\n"
                           "        wait(1)\n        log(\"inside done\")\n    log(\"after block\")\n" % on_fail)
        r = build("stop")
        r.start("s")
        r.scan(0.01, PT1=950)
        self.assertFalse(r.stand.aborted)
        self.assertFalse(r.running())
        self.assertEqual(r.out("V1"), "open", "stop leaves the valves where they are")
        r = build("safe_all")
        r.start("s")
        r.scan(0.01, PT1=950)
        self.assertEqual(r.out("V1"), "closed")
        self.assertFalse(r.stand.aborted)
        self.assertFalse(r.running())
        r = build("continue")
        r.start("s")
        r.scan(0.01, PT1=950)
        self.assertTrue(r.has_log("after block"))
        self.assertFalse(r.has_log("inside done"))
        self.assertFalse(r.running())
        self.assertFalse(r.stand.aborted)

    def test_on_fail_a_sequence_stops_this_one_and_starts_that_in_its_place(self):
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, message=\"g\", on_fail=recover):\n        wait(1)\n"
                    "@sequence\ndef recover():\n    open(V3)\n")
        r.start("s")
        r.scan(0.01, PT1=950)
        self.assertEqual(r.out("V3"), "open")
        self.assertFalse(r.stand.aborted)
        self.assertTrue(r.has_log("SEQUENCE START: recover"))

    def test_a_fail_sequence_that_cannot_start_aborts(self):
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, message=\"g\", on_fail=locked):\n        wait(1)\n"
                    "@sequence(requires_arm=True)\ndef locked():\n    pass\n")
        r.start("s")
        r.stand.set_armed(False, "op", r.clock())
        r.scan(0.01, PT1=950)
        self.assertTrue(r.stand.aborted)
        self.assertIn("fail sequence did not start", r.stand.abort_reason)

    def test_a_guard_false_on_entry_fails_before_the_body_runs(self):
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, message=\"g\", on_fail=\"stop\"):\n        open(V1)\n",
                    readings=dict(READINGS, PT1=950))
        r.start("s")
        self.assertEqual(r.out("V1"), "closed")
        self.assertFalse(r.running())

    def test_guards_nest_and_the_outer_one_stays_when_the_inner_block_ends(self):
        r = rig_for('''
@sequence
def s():
    with guard(PT1 < 900, message="outer", on_fail="stop"):
        with guard(PT2 < 900, message="inner", on_fail="continue"):
            wait(0.1)
        log("between")
        wait(0.3)
        log("end of outer")
''')
        r.start("s")
        r.run_for(0.2)                       # inner block is over
        r.scan(0.01, PT2=950)                # inner guard is gone: nothing happens
        self.assertTrue(r.running())
        self.assertFalse(r.has_log("GUARD FAIL"))
        r.scan(0.01, PT1=950)                # the outer guard still holds
        self.assertTrue(r.has_log("GUARD FAIL: outer"))
        self.assertFalse(r.running())

    def test_the_inner_guard_fails_alone_and_continue_leaves_only_its_block(self):
        r = rig_for('''
@sequence
def s():
    with guard(PT1 < 900, message="outer", on_fail="stop"):
        with guard(PT2 < 900, message="inner", on_fail="continue"):
            wait(1)
            log("not reached")
        log("after inner")
        wait(0.1)
        log("end")
''')
        r.start("s")
        r.scan(0.01, PT2=950)
        self.assertTrue(r.has_log("after inner"))
        r.run_for(0.2, PT2=0)
        self.assertTrue(r.has_log("end"))

    def test_a_guard_is_checked_while_a_run_sequence_inside_the_block_waits(self):
        r = rig_for('''
@sequence
def outer():
    with guard(PT1 < 900, message="outer guard", on_fail="stop"):
        run(inner)
@sequence
def inner():
    wait(5)
''')
        r.start("outer")
        r.run_for(0.2)
        r.scan(0.01, PT1=950)
        self.assertFalse(r.running())
        self.assertTrue(r.has_log("GUARD FAIL: outer guard"))

    def test_a_guard_interrupting_a_blocking_wait_settles_the_hold(self):
        r = rig_for('''
@sequence
def s():
    with guard(PT1 < 900, message="g", on_fail="continue"):
        wait_until(PT2 > 250)
    log("after")
    at(0.5)
    log("at half")
''')
        r.start("s")
        r.run_for(1.0)
        r.scan(0.01, PT1=950)
        self.assertTrue(r.has_log("after"))
        # sequence time did not run while it was held for ~1 s, so `at(0.5)` is still ~0.5 s away
        r.run_for(0.3, PT1=0)
        self.assertEqual(stamps(r, "at half"), [])
        r.run_for(0.3)
        self.assertEqual(len(stamps(r, "at half")), 1)

    def test_guards_are_in_the_sequence_frame(self):
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, message=\"watch PT1\"):\n        wait(1)\n")
        r.start("s")
        g = r.seq_frame()["guards"]
        self.assertEqual([(x["message"], x["ok"]) for x in g], [("watch PT1", True)])

    def test_a_guard_message_can_be_an_f_string_and_the_default_names_the_condition(self):
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, message=f\"PT1 {PT1:.0f}\", on_fail=\"stop\"):\n        wait(1)\n")
        r.start("s")
        r.scan(0.01, PT1=950)
        self.assertTrue(r.has_log("GUARD FAIL: PT1 950 [PT1=950.0]", "error"))
        r = rig_for("@sequence\ndef s():\n    with guard(PT1 < 900, on_fail=\"stop\"):\n        wait(1)\n")
        r.start("s")
        r.scan(0.01, PT1=950)
        self.assertTrue(r.has_log("guard failed: PT1 < 900", "error"))


class AbortSequenceTests(unittest.TestCase):
    TIMELINE = [{"id": "seq-abort", "name": "ABORT", "requiresArm": False,
                 "steps": [{"t": 0, "action": "valve", "target": "V1", "state": "closed"},
                           {"t": 0, "action": "valve", "target": "PURGE", "state": "open"},
                           {"t": 0.2, "action": "valve", "target": "PURGE", "state": "closed"}]}]

    def rig(self, **kw):
        cfg = make_cfg(autosequences=self.TIMELINE)
        return Rig(cfg, abort_seq="seq-abort", **kw)

    def test_abort_starts_the_abort_sequence_and_its_steps_may_leave_safe_during_abort(self):
        r = self.rig()
        r.stand.gate("V1", "open", "operator", r.clock())
        r.stand.abort("test", r.clock())
        r.scan()
        self.assertTrue(r.stand.aborted)
        self.assertEqual(r.out("V1"), "closed")
        self.assertEqual(r.out("PURGE"), "open", "the purge is away from safe, which only the abort sequence may do")
        self.assertTrue(r.has_log("SEQUENCE START: ABORT"))
        r.run_for(0.3)
        self.assertEqual(r.out("PURGE"), "closed")
        self.assertFalse(r.running())

    def test_an_operator_command_that_arrives_during_the_abort_sequence_is_still_refused(self):
        r = self.rig()
        r.stand.abort("test", r.clock())
        r.scan()
        ok, err = r.stand.gate("V2", "open", "operator", r.clock())
        self.assertFalse(ok)
        self.assertIn("ABORT", err)

    def test_abort_stops_a_running_sequence_and_does_not_replay_its_steps(self):
        cfg = make_cfg(autosequences=self.TIMELINE + [{"id": "fire", "name": "Fire", "requiresArm": True, "steps": [
            {"t": 0, "action": "valve", "target": "V2", "state": "open"},
            {"t": 0.5, "action": "valve", "target": "V3", "state": "open"}]}])
        r = Rig(cfg, abort_seq="seq-abort")
        r.start("fire")
        r.scan(0.1)
        r.stand.abort("pull", r.clock())
        r.run_for(1.0)
        self.assertNotIn("V3:open", r.cmds)
        self.assertTrue(r.has_log("SEQUENCE HALT: Fire"))

    def test_without_an_abort_sequence_the_abort_states_are_applied_directly(self):
        r = Rig(make_cfg())
        r.stand.abort("test", r.clock())
        self.assertEqual(r.out("PURGE"), "open")
        self.assertFalse(r.running())

    def test_a_configured_abort_sequence_that_cannot_start_falls_back_to_the_abort_states(self):
        cfg = make_cfg(autosequences=[dict(self.TIMELINE[0], requiresArm=True)])
        r = Rig(cfg, abort_seq="seq-abort", armed=False)
        r.stand.abort("test", r.clock())
        self.assertEqual(r.out("PURGE"), "closed", "disarmed: no valve power, so the abort state cannot happen")
        self.assertTrue(r.has_log("Abort sequence failed to start", "error"))
        self.assertEqual(len([m for m in r.messages("error") if "ABORT while DISARMED" in m]), 1)

    def test_abort_sequence_steps_cannot_get_past_a_dead_valve_bus(self):
        r = self.rig(armed=False)
        r.stand.abort("test", r.clock())
        r.scan()
        self.assertEqual(r.out("PURGE"), "closed", "disarmed: the abort sequence's open is refused")
        self.assertTrue(r.has_log("PURGE -> open REJECTED: stand is DISARMED - valve power is off", "error"))
        r.run_for(0.3)
        self.assertEqual(r.out("PURGE"), "closed")
        self.assertTrue(r.stand.aborted)

    def test_the_abort_sequence_can_be_a_script(self):
        r = rig_for("@sequence\ndef abort_seq():\n    close(V1)\n    open(PURGE)\n    wait(0.1)\n    close(PURGE)\n",
                    abort_seq="abort_seq")
        r.stand.gate("V1", "open", "operator", r.clock())
        r.stand.abort("x", r.clock())
        r.scan()
        self.assertEqual((r.out("V1"), r.out("PURGE")), ("closed", "open"))
        r.run_for(0.2)
        self.assertEqual(r.out("PURGE"), "closed")

    def test_no_other_sequence_starts_during_an_abort(self):
        cfg = make_cfg(autosequences=self.TIMELINE + [{"id": "safe", "name": "Safe", "requiresArm": False, "steps": []}])
        r = Rig(cfg, abort_seq="seq-abort")
        r.stand.abort("x", r.clock())
        r.run_for(0.5)
        self.assertIn("ABORT", r.start("safe")[1])

    def test_abort_while_the_abort_sequence_runs_does_not_restart_it(self):
        r = self.rig()
        r.stand.abort("a", r.clock())
        r.scan()
        r.stand.abort("b", r.clock())
        self.assertEqual(len([m for m in r.messages() if "SEQUENCE START: ABORT" in m]), 1)

    def test_a_trip_inside_the_scan_runs_the_abort_sequence_in_that_scan(self):
        cfg = make_cfg(autosequences=self.TIMELINE, scripts={})
        r = Rig(cfg, scripts={"t.py": "trip(PT1 > 100, message=\"over\")\n"}, abort_seq="seq-abort")
        r.stand.gate("V1", "open", "operator", r.clock())
        r.scan(PT1=500)
        self.assertEqual(r.out("V1"), "closed", "closed by the abort sequence in the same scan the trip fired")


class GoxInterlockTests(unittest.TestCase):
    def armed_gox(self, src="@sequence\ndef s():\n    wait(1)\n", **kw):
        r = rig_for(src, **kw)
        r.readings["TC3"] = -100.0
        b = r.stand.blocks["goxPurge"]
        self.assertTrue(b.set({"openAt": -150, "closeAt": -250, "maxOpenMs": 2000, "dwellMs": 500}, "op", r.clock(), r.readings)[0])
        self.assertTrue(b.enable("op", r.clock(), r.readings)[0])
        r.scan()
        self.assertEqual(r.out("GOXV"), "open")
        return r, b

    def test_starting_any_sequence_turns_the_purge_loop_off_and_closes_its_valve(self):
        r, b = self.armed_gox()
        self.assertTrue(r.start("s")[0])
        self.assertFalse(b.enabled)
        self.assertEqual(r.out("GOXV"), "closed")
        self.assertTrue(r.has_log('sequence "s" starting'))

    def test_a_valve_that_cannot_be_closed_refuses_the_start(self):
        r, b = self.armed_gox()
        b.disable = lambda *a, **k: setattr(b, "enabled", False)       # it goes off but the valve stays open
        ok, err = r.start("s")
        self.assertFalse(ok)
        self.assertIn("GOXV could not be closed", err)
        self.assertFalse(r.running())

    def test_the_abort_sequence_is_never_refused(self):
        r, b = self.armed_gox("@sequence\ndef ab():\n    close(V1)\n", abort_seq="ab")
        b.disable = lambda *a, **k: setattr(b, "enabled", False)
        r.stand.abort("x", r.clock())
        r.scan()
        self.assertTrue(r.has_log("SEQUENCE COMPLETE: ab") or r.has_log("SEQUENCE START: ab"))

    def test_the_loop_cannot_be_turned_on_while_a_sequence_runs_and_goes_off_if_one_starts(self):
        r = rig_for("@sequence\ndef s():\n    wait(1)\n")
        r.readings["TC3"] = -100.0
        b = r.stand.blocks["goxPurge"]
        b.set({"openAt": -150, "closeAt": -250, "maxOpenMs": 2000, "dwellMs": 500}, "op", r.clock(), r.readings)
        r.start("s")
        ok, err = b.enable("op", r.clock(), r.readings)
        self.assertFalse(ok)
        self.assertIn("sequence is running", err)
        b.enabled = True        # a regulator that is on when the engine starts one by some other route
        r.scan()
        self.assertFalse(b.enabled)


class TareTests(unittest.TestCase):
    def test_tare_is_refused_while_a_sequence_runs(self):
        r = rig_for("@sequence\ndef s():\n    wait(1)\n")
        r.start("s")
        ok, err = r.op("tare", sensors=["PT1"])[:2]
        self.assertFalse(ok)
        self.assertEqual(err, "cannot tare while a sequence is running")
        r.op("seq.stop")
        ok, err = r.op("tare", sensors=["PT1"])[:2]
        self.assertNotIn("sequence", err)


class LinkLossTests(unittest.TestCase):
    def rig(self, link_loss=None, src=None, regs=True):
        cfg = make_cfg()
        if link_loss:
            cfg["safety"]["linkLoss"] = link_loss
        src = src or ("@sequence\ndef s():\n    open(V1)\n    wait(5)\n    open(V2)\n"
                      "@sequence\ndef pressurise():\n    bb_ox.enable(setpoint=300)\n    wait(5)\n"
                      "@sequence\ndef hold_it():\n    hold_point(\"go?\")\n    open(V1)\n")
        r = rig_for(src, cfg=cfg, readings=dict(READINGS, PT4=100, PT5=100))
        r.hb = 10.0
        r.scan()
        return r

    def lose(self, r, ms=2001):
        r.hb = float(ms)
        r.scan()

    def test_finish_is_the_default_the_sequence_runs_on_and_the_stand_is_not_safed_under_it(self):
        r = self.rig()
        r.start("s")
        self.lose(r)
        self.assertTrue(r.running())
        self.assertTrue(r.has_log("will be allowed to FINISH", "error"))
        r.hb = 20000.0
        r.run_for(1.0)
        self.assertTrue(r.running(), "past disarmAfterMs but the sequence is still running")
        self.assertTrue(r.stand.armed)
        self.assertEqual(r.out("V1"), "open")

    def test_then_the_policy_applies_when_it_ends(self):
        r = self.rig(src="@sequence\ndef s():\n    open(V1)\n    wait(0.3)\n    bb_ox.enable(setpoint=300)\n")
        r.start("s")
        self.lose(r)
        r.hb = 11000.0
        r.run_for(11.0, dt=0.05)               # the sequence ends at 0.3 s; disarmAfterMs is 10 s after the loss
        self.assertFalse(r.running())
        self.assertFalse(r.stand.armed, "disarmed once the sequence ended and the deadline passed")
        self.assertEqual(r.out("V1"), "closed", "safed")
        self.assertFalse(r.stand.blocks["bb-ox"].enabled)

    def test_regulators_the_sequence_did_not_start_are_stopped_at_once_its_own_stay_on(self):
        r = self.rig()
        r.readings["PT5"] = 100
        r.stand.blocks["bb-fuel"].enable("op", r.clock(), r.readings)
        r.start("pressurise")
        self.assertTrue(r.stand.blocks["bb-ox"].enabled)
        self.lose(r)
        self.assertFalse(r.stand.blocks["bb-fuel"].enabled, "a hand-started regulator stops")
        self.assertTrue(r.stand.blocks["bb-ox"].enabled, "the sequence's own regulator keeps regulating")
        r.op("seq.stop")
        r.scan()
        self.assertFalse(r.stand.blocks["bb-ox"].enabled, "and stops when the sequence ends")

    def test_abort_mode_aborts_at_after_ms(self):
        r = self.rig({"ifSequenceRunning": "abort"})
        r.start("s")
        self.lose(r)
        self.assertTrue(r.stand.aborted)
        self.assertIn("link lost", r.stand.abort_reason)
        self.assertEqual(r.out("V1"), "closed")

    def test_stop_mode_halts_the_sequence_and_applies_the_policy(self):
        r = self.rig({"ifSequenceRunning": "stop"})
        r.start("s")
        self.lose(r)
        self.assertFalse(r.running())
        self.assertFalse(r.stand.aborted)
        self.assertTrue(r.has_log("SEQUENCE HALT: s"))
        self.assertTrue(r.stand.armed, "stopping alone does not safe or disarm")
        r.hb = 10100.0
        r.scan(10.5)
        self.assertFalse(r.stand.armed)

    def test_a_sequence_waiting_at_a_hold_point_is_stopped_because_nobody_can_answer(self):
        r = self.rig()
        r.start("hold_it")
        self.lose(r)
        self.assertFalse(r.running())
        self.assertTrue(r.has_log("hold point", "error"))

    def test_hold_policy_with_a_running_sequence_changes_nothing_more(self):
        r = self.rig({"then": "hold"})
        r.start("s")
        self.lose(r)
        r.hb = 60000.0
        r.run_for(0.5)
        self.assertTrue(r.running())
        self.assertTrue(r.stand.armed)

    def test_a_restored_link_resets_it_for_the_next_time(self):
        r = self.rig({"ifSequenceRunning": "stop"})
        r.start("s")
        self.lose(r)
        r.hb = 10.0
        r.scan()
        r.stand.set_armed(True, "op", r.clock())
        r.start("s")
        self.lose(r)
        self.assertFalse(r.running(), "stopped again on the second loss")

    NEVER_ENDS = "@sequence\ndef s():\n    open(V1)\n    while True:\n        wait(0.1)\n"

    def test_a_sequence_that_never_ends_is_stopped_at_the_cap_and_the_stand_ends_safe(self):
        r = self.rig({"finishMaxMs": 5000, "disarmAfterMs": 3000}, src=self.NEVER_ENDS)
        r.start("s")
        self.lose(r)
        r.hb = 30000.0
        r.run_for(4.5, dt=0.05)
        self.assertTrue(r.running(), "still inside the cap")
        self.assertTrue(r.stand.armed)
        r.run_for(1.5, dt=0.05)
        self.assertFalse(r.running())
        self.assertTrue(r.has_log("did not finish within 5 s of losing GC - stopped", "error"))
        self.assertFalse(r.stand.armed, "safe and disarmed: disarmAfterMs had already passed")
        self.assertEqual(r.out("V1"), "closed")
        self.assertFalse(r.stand.aborted)

    def test_a_sequence_that_finishes_inside_the_cap_is_unaffected(self):
        r = self.rig({"finishMaxMs": 5000}, src="@sequence\ndef s():\n    open(V1)\n    wait(1)\n    open(V2)\n")
        r.start("s")
        self.lose(r)
        r.hb = 30000.0
        r.run_for(1.5, dt=0.05)
        self.assertEqual(r.out("V2"), "open", "it ran to its end")
        self.assertFalse(r.has_log("did not finish within"))
        self.assertTrue(r.has_log("SEQUENCE COMPLETE: s"))

    def test_the_cap_defaults_to_60_s_and_is_validated(self):
        from controller.stand import DEFAULT_LINK_LOSS
        self.assertEqual(DEFAULT_LINK_LOSS["finishMaxMs"], 60000)
        r = self.rig(src=self.NEVER_ENDS)
        r.start("s")
        self.lose(r)
        r.hb = 90000.0
        r.run_for(55.0, dt=0.5)
        self.assertTrue(r.running())
        r.run_for(10.0, dt=0.5)
        self.assertFalse(r.running())
        for bad in (0, -5, "x", True):
            cfg = make_cfg()
            cfg["safety"]["linkLoss"] = {"finishMaxMs": bad}
            ok, err = Stand([], FakeClock(), lambda: 0).configure(cfg, "h" * 64, 0)[:2]
            self.assertFalse(ok, bad)
            self.assertIn("finishMaxMs", err)

    def test_a_bad_if_sequence_running_value_is_refused_at_activation(self):
        cfg = make_cfg()
        cfg["safety"]["linkLoss"] = {"ifSequenceRunning": "explode"}
        stand = Stand([], FakeClock(), lambda: 0)
        ok, err = stand.configure(cfg, "h" * 64, 0)[:2]
        self.assertFalse(ok)
        self.assertIn("ifSequenceRunning", err)


class ActivationTests(unittest.TestCase):
    SEQ_A = "@sequence\ndef s():\n    wait(1)\n"
    RULES = "n = 0\n@rule\ndef r():\n    global n\n    n += 1\n"

    def activate(self, rig, cfg=None, scripts=None, wiring=None):
        text = bundle_text(cfg if cfg is not None else rig.cfg, scripts, wiring)
        res = rig.stand.ops["bundle.activate"]({"text": text, "hash": hashlib.sha256(text.encode()).hexdigest()}, "gc", rig.clock())
        return res

    def test_the_hash_is_that_of_the_exact_text_and_scripts_are_part_of_it(self):
        r = Rig(make_cfg(), armed=False)
        text = bundle_text(r.cfg, {"a.py": self.SEQ_A})
        res = r.stand.ops["bundle.activate"]({"text": text}, "gc", r.clock())
        self.assertTrue(res[0], res[1:])
        self.assertEqual(res[2]["hash"], hashlib.sha256(text.encode()).hexdigest())
        self.assertEqual(r.stand.bundle_hash, res[2]["hash"])
        self.assertEqual(r.eng.catalog["s"].file, "a.py")
        self.assertFalse(r.stand.ops["bundle.activate"]({"text": text, "hash": "00"}, "gc", r.clock())[0])

    def test_refused_while_a_sequence_is_running(self):
        r = rig_for(self.SEQ_A, armed=False)
        r.stand.set_armed(True, "op", r.clock())
        r.start("s")
        ok, err = self.activate(r, scripts={"t.py": self.SEQ_A})[:2]
        self.assertFalse(ok)
        self.assertIn("sequence is running", err)

    def test_a_check_error_refuses_the_whole_bundle_with_diagnostics_and_leaves_the_program_alone(self):
        r = rig_for(self.RULES, armed=False)
        before = r.stand.bundle_hash
        bad = {"t.py": "@sequence\ndef x():\n    open(NOPE)\n", "u.py": "import os\n"}
        res = self.activate(r, scripts=bad)
        self.assertFalse(res[0])
        self.assertIn("did not check", res[1])
        diags = res[2]["diagnostics"]
        self.assertEqual(sorted((d["file"], d["line"]) for d in diags), [("t.py", 3), ("u.py", 1)])
        self.assertTrue(all({"file", "line", "col", "message", "severity"} <= set(d) for d in diags))
        self.assertEqual(r.stand.bundle_hash, before)
        self.assertIn("r", r.eng.rule_by_name, "the running program is untouched")

    def test_the_error_reply_over_the_wire_carries_the_diagnostics(self):
        clock = FakeClock()
        stand = Stand([], clock, lambda: 1.7e9)
        inbox = queue.Queue()
        sent = []

        class Out(object):
            def reply(self, conn, msg):
                sent.append(msg)

            def event(self, msg):
                pass

            def telemetry(self, frame):
                pass
        scan = Scan(RecordingIO(), stand, inbox, Out(), hz=100, clock=clock, wall=lambda: 1.7e9)
        text = bundle_text(make_cfg(), {"t.py": "x = (\n"})
        inbox.put((object(), {"op": "bundle.activate", "id": 7, "args": {"text": text}}))
        scan.scan_once()
        rep = [m for m in sent if m.get("re") == 7][0]
        self.assertFalse(rep["ok"])
        self.assertEqual(rep["diagnostics"][0]["file"], "t.py")
        self.assertIn("syntax error", rep["diagnostics"][0]["message"])

    def test_sequences_only_changes_activate_while_armed(self):
        cfg = make_cfg(autosequences=[{"id": "a", "name": "A", "steps": []}])
        r = Rig(cfg, scripts={"t.py": self.RULES + self.SEQ_A}, armed=False)
        r.stand.set_armed(True, "op", r.clock())
        r.stand.blocks["bb-ox"].enable("op", r.clock(), r.readings)
        r.stand.gate("V1", "open", "op", r.clock())
        r.run_for(0.05)
        n = r.eng.vars["n"]
        # a timeline sequence added, a script sequence changed and another added; the rule's source reformatted
        cfg2 = json.loads(json.dumps(cfg))
        cfg2["autosequences"].append({"id": "b", "name": "B", "steps": [{"t": 0, "action": "log", "message": "hi"}]})
        scripts = {"t.py": "# a new comment\n" + self.RULES.replace("n += 1", "n += 1  # same") +
                           "@sequence\ndef s():\n    wait(2)\n@sequence\ndef s2():\n    wait(3)\n"}
        res = self.activate(r, cfg2, scripts)
        self.assertTrue(res[0], res[1:])
        self.assertTrue(r.stand.armed, "stays armed")
        self.assertTrue(r.stand.blocks["bb-ox"].enabled, "regulators are untouched")
        self.assertEqual(r.out("V1"), "open", "valves are untouched")
        self.assertIn("s2", r.eng.catalog)
        self.assertIn("b", r.eng.catalog)
        self.assertTrue(r.has_log("WHILE ARMED: sequences replaced", "warn"))
        self.assertEqual(r.stand.bundle_hash, res[2]["hash"])
        r.start("s2")
        self.assertTrue(r.running())

    def test_a_new_file_of_sequences_and_a_docstring_edit_are_still_sequences_only_changes(self):
        """GC's Scripts tab creates a file as a docstring, the standscript import and a sequence. The import
        and a module docstring are inert, so neither makes the change a rule or constant change that
        would need a disarm."""
        header = '"""the first file"""' + chr(10) + "from standscript import *" + chr(10)
        r = Rig(make_cfg(), scripts={"t.py": header + self.RULES + self.SEQ_A}, armed=False)
        r.stand.set_armed(True, "op", r.clock())
        new_file = '"""a second file"""' + chr(10) + "from standscript import *" + chr(10) + chr(10).join(
            ["@sequence", "def extra():", "    wait(1)", ""])
        scripts = {"t.py": header.replace("first", "FIRST, reworded") + self.RULES + self.SEQ_A, "u.py": new_file}
        res = self.activate(r, scripts=scripts)
        self.assertTrue(res[0], res[1:])
        self.assertIn("extra", r.eng.catalog)
        self.assertTrue(r.stand.armed)
        # and a real change in the new file still needs the disarm
        scripts["u.py"] = new_file + "K = 1" + chr(10)
        self.assertIn("ARMED", self.activate(r, scripts=scripts)[1])

    def test_an_armed_sequences_only_activation_leaves_rules_timers_and_variables_alone(self):
        rules = chr(10).join([
            "n = 0", "fired = 0", "p = param(2, min=1, max=9)",
            "@rule", "def r():", "    global n", "    n += 1",
            "@when(PT1 > 5)", "def w():", "    global fired", "    fired += 1", ""])
        r = Rig(make_cfg(), scripts={"t.py": rules + self.SEQ_A}, armed=False)
        self.assertTrue(r.op("rule.enable", name="r", enabled=False)[0])
        n0 = r.eng.vars["n"]
        r.op("param.set", name="p", value=7)
        r.stand.set_armed(True, "op", r.clock())
        r.scan(PT1=9)
        r.run_for(0.05)
        self.assertEqual(r.eng.vars["fired"], 1)
        res = self.activate(r, scripts={"t.py": rules + chr(10).join(["@sequence", "def s():", "    wait(3)", ""])})
        self.assertTrue(res[0], res[1:])
        r.run_for(0.2)
        self.assertEqual(r.eng.vars["fired"], 1, "the @when did not fire again: it is the same edge")
        self.assertEqual(r.eng.vars["n"], n0, "the rule the operator switched off is still off")
        self.assertEqual(r.eng.params["p"], 7)
        self.assertEqual(r.eng.catalog["s"].node.body[0].value.args[0].value, 3, "the new sequence is the running program")

    def test_anything_else_needs_a_disarm(self):
        base = {"t.py": self.RULES + self.SEQ_A}
        cases = {
            "a rule body": (None, {"t.py": self.RULES.replace("n += 1", "n += 2") + self.SEQ_A}),
            "a new rule": (None, {"t.py": self.RULES + self.SEQ_A + "@rule\ndef r2():\n    pass\n"}),
            "a constant": (None, {"t.py": "K = 1\n" + self.RULES + self.SEQ_A}),
            "a trip": (None, {"t.py": self.RULES + self.SEQ_A + "trip(PT1 > 1)\n"}),
            "a permit": (None, {"t.py": self.RULES + self.SEQ_A + "permit(V2, to=\"open\", when=PT1 > 1)\n"}),
            "a param": (None, {"t.py": self.RULES + self.SEQ_A + "p = param(1)\n"}),
            "a regulator": ("bb", base),
            "a valve": ("valve", base),
            "safety": ("safety", base),
        }
        for what, (cfg_change, scripts) in cases.items():
            r = Rig(make_cfg(), scripts=base, armed=True)
            cfg2 = json.loads(json.dumps(r.cfg))
            if cfg_change == "bb":
                cfg2["bangbang"][0]["setpoint"] = 300
            elif cfg_change == "valve":
                cfg2["valves"].append({"id": "V9", "safeState": "closed"})
            elif cfg_change == "safety":
                cfg2["safety"]["autoDisarmAfterSeconds"] = 9
            res = self.activate(r, cfg2, scripts)
            self.assertFalse(res[0], what)
            self.assertIn("ARMED", res[1], what)
            self.assertIn("disarm first", res[1], what)
            r.stand.set_armed(False, "op", r.clock())
            self.assertTrue(self.activate(r, cfg2, scripts)[0], what + " once disarmed")

    def test_wiring_counts_as_a_non_sequence_change(self):
        r = Rig(make_cfg(), armed=False)
        self.assertTrue(self.activate(r, wiring={"a": 1})[0])
        r.stand.set_armed(True, "op", r.clock())
        self.assertFalse(self.activate(r, wiring={"a": 2})[0])
        self.assertTrue(self.activate(r, wiring={"a": 1})[0], "the same wiring is not a change")

    def test_never_during_an_abort(self):
        r = Rig(make_cfg(), armed=False)
        r.stand.abort("x", r.clock())
        self.assertIn("ABORT", self.activate(r)[1])

    def test_check_validates_without_activating(self):
        r = Rig(make_cfg(), armed=True)
        before = r.stand.bundle_hash
        text = bundle_text(r.cfg, {"t.py": self.RULES + self.SEQ_A + "p = param(2, min=1, max=3)\n"})
        res = r.stand.ops["bundle.check"]({"text": text}, "gc", r.clock())
        self.assertTrue(res[0])
        extra = res[2]
        self.assertTrue(extra["valid"], extra)
        self.assertEqual(extra["diagnostics"], [])
        self.assertEqual([s["id"] for s in extra["summary"]["sequences"] if s["source"] == "script"], ["s"])
        self.assertEqual(extra["summary"]["params"][0]["name"], "p")
        self.assertEqual(extra["hash"], hashlib.sha256(text.encode()).hexdigest())
        self.assertEqual(r.stand.bundle_hash, before)
        self.assertNotIn("s", r.eng.catalog)

    def test_check_reports_diagnostics_and_other_refusals(self):
        r = Rig(make_cfg(), armed=False)
        res = r.stand.ops["bundle.check"]({"text": bundle_text(r.cfg, {"t.py": "open(NOPE)\n"})}, "gc", r.clock())
        self.assertTrue(res[0], "the op itself succeeded")
        self.assertFalse(res[2]["valid"])
        self.assertEqual(res[2]["diagnostics"][0]["line"], 1)
        bad = make_cfg()
        bad["bangbang"][0]["valve"] = "NOPE"
        res = r.stand.ops["bundle.check"]({"text": bundle_text(bad)}, "gc", r.clock())
        self.assertFalse(res[2]["valid"])
        self.assertIn("bad regulator", res[2]["error"])
        self.assertFalse(r.stand.ops["bundle.check"]({"text": "nope"}, "gc", r.clock())[0])
        self.assertFalse(r.stand.ops["bundle.check"]({}, "gc", r.clock())[0])

    def test_a_stored_bundle_with_scripts_is_what_the_next_boot_runs(self):
        d = tempfile.mkdtemp()
        try:
            r = Rig(make_cfg(), armed=False, store=BundleStore(d))
            self.assertTrue(self.activate(r, scripts={"t.py": self.RULES + self.SEQ_A})[0])
            stand = Stand([], FakeClock(), lambda: 0, store=BundleStore(d))
            self.assertEqual(stand.load_stored(0), "active")
            self.assertIn("s", stand.engine.catalog)
            self.assertIn("r", stand.engine.rule_by_name)
        finally:
            shutil.rmtree(d)

    def test_scripts_must_be_text_by_file_name(self):
        r = Rig(make_cfg(), armed=False)
        text = json.dumps({"stand": r.cfg, "scripts": {"a.py": 5}})
        self.assertIn("scripts", r.stand.ops["bundle.activate"]({"text": text}, "gc", r.clock())[1])


class ScanIntegrationTests(unittest.TestCase):
    """The engine inside the real Scan: phase order, telemetry and the same-scan kick."""

    def build(self, scripts, cfg=None):
        clock = FakeClock()
        stand = Stand([], clock, lambda: 1.7e9)
        cfg = cfg or make_cfg()
        res = stand.configure(cfg, "a" * 64, clock(), scripts)
        self.assertTrue(res[0], res)
        inbox = queue.Queue()
        frames, events, replies = [], [], []

        class Out(object):
            def reply(self, conn, msg):
                replies.append(msg)

            def event(self, msg):
                events.append(msg)

            def telemetry(self, frame):
                frames.append(frame)
        io = RecordingIO(readings=dict(READINGS))
        scan = Scan(io, stand, inbox, Out(), hz=100, telemetry_hz=100, clock=clock, wall=lambda: 1.7e9,
                    link_info=lambda: {"hbAgeMs": 0, "droppedFrames": 0})
        stand.set_armed(True, "op", clock())
        return scan, stand, inbox, frames, events, replies, clock, io

    def test_the_phases_run_in_scan_order_with_scripts_before_the_gate(self):
        scan, *_ = self.build({})
        self.assertEqual([n for n, _ in scan.phases], ["INPUTS", "SAFETY", "BLOCKS", "SCRIPTS", "GATE", "OUTPUTS", "PUBLISH"])

    def test_telemetry_carries_sequence_rules_vars_and_params(self):
        scan, stand, inbox, frames, events, replies, clock, io = self.build(
            {"t.py": "n = 0\np = param(2, min=1, max=3)\n@rule\ndef r():\n    global n\n    n += 1\n"
                     "@sequence\ndef s():\n    wait(5)\ntrip(PT1 > 999, name=\"hi\")\n"})
        clock.t += 0.01
        scan.scan_once()
        f = frames[-1]
        self.assertIsNone(f["sequence"])
        self.assertEqual(f["params"], {"p": 2})
        self.assertEqual(f["vars"]["n"], 1)
        self.assertTrue(f["rules"]["r"]["enabled"])
        self.assertIn("trip:hi", f["rules"])
        self.assertEqual(f["faults"], [])
        inbox.put((object(), {"op": "seq.start", "id": 3, "src": "gc", "args": {"id": "s"}}))
        clock.t += 0.01
        scan.scan_once()
        f = frames[-1]
        self.assertEqual(f["sequence"]["id"], "s")
        self.assertEqual(f["sequence"]["waiting"], "wait 5 s")
        self.assertTrue([m for m in replies if m.get("re") == 3][0]["ok"])
        self.assertTrue(any(e.get("ev") == "state" for e in events), "a state event on the change")
        self.assertTrue(any(e.get("ev") == "sequence" and e["status"] == "start" for e in events))
        json.dumps(f)           # the whole frame is JSON-able

    def test_a_started_sequence_takes_its_first_steps_in_the_same_scan(self):
        scan, stand, inbox, frames, events, replies, clock, io = self.build(
            {"t.py": "@sequence\ndef s():\n    open(V1)\n    wait(5)\n"})
        clock.t += 0.01
        scan.scan_once()
        inbox.put((object(), {"op": "seq.start", "id": 4, "src": "gc", "args": {"id": "s"}}))
        clock.t += 0.01
        scan.scan_once()
        self.assertEqual(io.writes[-1]["V1"], "open", "written to the outputs in the scan the op arrived")

    def test_hello_info_reports_the_running_sequence(self):
        scan, stand, inbox, *_ = self.build({"t.py": "@sequence\ndef s():\n    wait(5)\n"})
        self.assertIsNone(stand.engine.hello_info())
        stand.engine.start("s", "gc")
        self.assertEqual(stand.engine.hello_info(), {"id": "s", "name": "s"})


if __name__ == "__main__":
    unittest.main()
