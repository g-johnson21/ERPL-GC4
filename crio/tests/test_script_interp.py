"""Interpreter semantics: values, built-ins, per-call-site memory, the dead-sensor
rule in every comparison form, budgets and faults."""
import unittest

from tests.script_helpers import Rig, make_cfg, READINGS


def rig_for(src, readings=None, armed=True, cfg=None, **kw):
    r = Rig(cfg or make_cfg(), scripts={"t.py": src}, armed=armed, readings=readings, **kw)
    return r


class ValueTests(unittest.TestCase):
    def test_arithmetic_variables_constants_and_locals(self):
        r = rig_for('''
K = 4
out = 0
@rule
def probe():
    global out
    a = 10
    a += 5
    b = a * K - 1       # 59
    out = b // 2 + b % 7 + (7 / 2) + -(1)
''')
        r.scan()
        self.assertAlmostEqual(r.eng.vars["out"], 59 // 2 + 59 % 7 + 3.5 - 1)

    def test_a_rules_locals_last_one_scan_and_top_level_variables_persist(self):
        r = rig_for('''
count = 0
@rule
def probe():
    global count
    count += 1
''')
        before = r.eng.vars["count"]
        r.run_for(0.05)
        self.assertEqual(r.eng.vars["count"] - before, 5)

    def test_a_sequences_locals_live_as_long_as_the_sequence(self):
        r = rig_for('''
seen = 0
@sequence
def s():
    global seen
    x = 7
    wait(0.05)
    x += 1
    wait(0.05)
    seen = x
''')
        r.start("s")
        r.run_for(0.2)
        self.assertEqual(r.eng.vars["seen"], 8)

    def test_variables_reset_on_activation_but_parameters_are_kept_within_limits(self):
        r = rig_for('''
n = 0
p = param(2.0, min=1, max=10, units="s")
@rule
def probe():
    global n
    n += 1
''')
        r.run_for(0.03)
        self.assertGreater(r.eng.vars["n"], 0)
        self.assertEqual(r.op("param.set", name="p", value=5)[:2], (True, None))
        scripts = {"t.py": "n = 0\np = param(2.0, min=1, max=10, units=\"s\")\n@rule\ndef probe():\n    global n\n    n += 1\n"}
        ok, err = r.stand.configure(r.cfg, "b" * 64, r.clock(), scripts)[:2] if not r.stand.armed else (None, None)
        r.stand.set_armed(False, "op", r.clock())
        self.assertTrue(r.stand.configure(r.cfg, "b" * 64, r.clock(), scripts)[0])
        self.assertEqual(r.eng.vars["n"], 0)
        self.assertEqual(r.eng.params["p"], 5, "the parameter survived the activation")
        # narrower limits that exclude it: back to the default
        narrow = scripts["t.py"].replace("max=10", "max=4")
        self.assertTrue(r.stand.configure(r.cfg, "c" * 64, r.clock(), {"t.py": narrow})[0])
        self.assertEqual(r.eng.params["p"], 2.0)

    def test_param_set_is_checked_logged_and_works_armed_or_running(self):
        r = rig_for("p = param(2.0, min=1, max=10, units=\"s\")\n")
        self.assertFalse(r.op("param.set", name="p", value=11)[0])
        self.assertIn("between 1 and 10 s", r.op("param.set", name="p", value=0)[1])
        self.assertFalse(r.op("param.set", name="p", value="x")[0])
        self.assertFalse(r.op("param.set", name="p", value=True)[0])
        self.assertFalse(r.op("param.set", name="nope", value=3)[0])
        self.assertTrue(r.stand.armed)
        self.assertTrue(r.op("param.set", name="p", value=7.5)[0])
        self.assertEqual(r.eng.frame(r.clock())["params"], {"p": 7.5})
        self.assertTrue(r.has_log("PARAM p: 2 -> 7.5 s"))

    def test_params_survive_a_restart_through_the_state_directory(self):
        import tempfile
        import shutil
        from controller.bundle import BundleStore
        d = tempfile.mkdtemp()
        try:
            src = "p = param(2.0, min=1, max=10)\n"
            r = Rig(make_cfg(), scripts={"t.py": src}, store=BundleStore(d))
            self.assertTrue(r.op("param.set", name="p", value=6)[0])
            r2 = Rig(make_cfg(), scripts={"t.py": src}, store=BundleStore(d))
            self.assertEqual(r2.eng.params["p"], 6)
        finally:
            shutil.rmtree(d)

    def test_messages_are_f_strings_with_formats_and_dead_sensors_print_n_a(self):
        r = rig_for('''
@sequence
def s():
    log(f"PT1={PT1:.1f} flag={armed} n={3} dead={PT2}")
    warn("plain")
''', readings=dict(READINGS, PT1=12.345, PT2=None))
        r.start("s")
        self.assertTrue(r.has_log("T+0.00 PT1=12.3 flag=True n=3 dead=n/a", "sequence"))
        self.assertTrue(r.has_log("T+0.00 plain", "warn"))


class BuiltinTests(unittest.TestCase):
    def probe(self, expr, readings=None):
        r = rig_for("out = 0\n@rule\ndef probe():\n    global out\n    out = %s\n" % expr, readings=readings)
        r.scan()
        self.assertEqual(r.eng.faults, [])
        return r.eng.vars["out"]

    def test_abs_min_max_clamp_round(self):
        self.assertEqual(self.probe("abs(-3)"), 3)
        self.assertEqual(self.probe("min(4, 2, 9)"), 2)
        self.assertEqual(self.probe("max(4, 2, 9)"), 9)
        self.assertEqual(self.probe("clamp(15, 0, 10)"), 10)
        self.assertEqual(self.probe("clamp(-5, 0, 10)"), 0)
        self.assertEqual(self.probe("clamp(5, 0, 10)"), 5)
        self.assertEqual(self.probe("round(2.6)"), 3)
        self.assertEqual(self.probe("round(2.678, 1)"), 2.7)
        self.assertIsNone(self.probe("abs(PT1)", dict(READINGS, PT1=None)))
        self.assertIsNone(self.probe("min(PT1, 3)", dict(READINGS, PT1=None)))
        self.assertIsNone(self.probe("clamp(PT1, 0, 1)", dict(READINGS, PT1=None)))
        self.assertIsNone(self.probe("round(PT1)", dict(READINGS, PT1=None)))

    def test_clamp_with_inverted_limits_is_a_fault(self):
        r = rig_for("@rule\ndef probe():\n    x = clamp(1, 5, 2)\n")
        r.scan()
        self.assertTrue(r.eng.faults)
        self.assertIn("low limit", r.eng.faults[0]["message"])

    def test_valid_and_the_stand_values(self):
        self.assertEqual(self.probe("1 if valid(PT1) else 0"), 1)
        self.assertEqual(self.probe("1 if valid(PT1) else 0", dict(READINGS, PT1=None)), 0)
        self.assertEqual(self.probe("1 if armed else 0"), 1)
        self.assertEqual(self.probe("1 if aborted else 0"), 0)
        self.assertEqual(self.probe("1 if link_ok else 0"), 1, "the rig's heartbeat age is 0")
        self.assertGreaterEqual(self.probe("scan_time"), 0)

    def test_rate_and_avg_over_a_window(self):
        r = rig_for("a = 0\nb = 0\n@rule\ndef probe():\n    global a, b\n    a = rate(PT1, 0.5)\n    b = avg(PT1, 0.1)\n")
        r.run_for(0.7, PT1=100.0)
        for i in range(60):
            r.scan(0.01, PT1=100.0 + 50.0 * i * 0.01)     # 50 per second
        self.assertAlmostEqual(r.eng.vars["a"], 50.0, places=3)
        self.assertAlmostEqual(r.eng.vars["b"], 127.0, places=3)
        r.scan(0.01, PT1=None)
        self.assertIsNone(r.eng.vars["a"])
        self.assertIsNone(r.eng.vars["b"])

    def test_elapsed_is_sequence_time_less_holds(self):
        r = rig_for('''
t1 = 0
t2 = 0
@sequence
def s():
    global t1, t2
    wait(0.5)
    t1 = elapsed()
    wait_until(PT2 > 5, timeout=2)
    t2 = elapsed()
''')
        r.start("s")
        r.run_for(1.0)
        self.assertAlmostEqual(r.eng.vars["t1"], 0.5, places=1)
        r.run_for(1.0, PT2=9)
        self.assertAlmostEqual(r.eng.vars["t2"], r.eng.vars["t1"], places=1, msg="the wait_until held the clock")


class CallSiteMemoryTests(unittest.TestCase):
    def test_ton_needs_the_condition_unbroken_for_its_time(self):
        r = rig_for("out = 0\n@rule\ndef probe():\n    global out\n    out = 1 if ton(PT1 > 5, 0.1) else 0\n")
        r.scan(0.01, PT1=9)
        self.assertEqual(r.eng.vars["out"], 0)
        r.run_for(0.05)
        self.assertEqual(r.eng.vars["out"], 0)
        r.scan(0.01, PT1=1)                    # a break resets it
        r.run_for(0.08)
        self.assertEqual(r.eng.vars["out"], 0)
        r.scan(0.01, PT1=9)
        r.run_for(0.11)
        self.assertEqual(r.eng.vars["out"], 1)

    def test_ton_on_a_dead_sensor_never_runs(self):
        r = rig_for("out = 0\n@rule\ndef probe():\n    global out\n    out = 1 if ton(PT1 > 5, 0.01) else 0\n",
                    readings=dict(READINGS, PT1=None))
        r.run_for(0.2)
        self.assertEqual(r.eng.vars["out"], 0)

    def test_tof_holds_true_after_the_condition_drops(self):
        r = rig_for("out = 0\n@rule\ndef probe():\n    global out\n    out = 1 if tof(PT1 > 5, 0.1) else 0\n")
        r.scan(0.01, PT1=9)
        self.assertEqual(r.eng.vars["out"], 1)
        r.scan(0.01, PT1=0)
        self.assertEqual(r.eng.vars["out"], 1)
        r.run_for(0.05)
        self.assertEqual(r.eng.vars["out"], 1)
        r.run_for(0.08)
        self.assertEqual(r.eng.vars["out"], 0)

    def test_rising_and_falling_are_true_for_one_scan(self):
        r = rig_for("up = 0\ndown = 0\n@rule\ndef probe():\n    global up, down\n"
                    "    if rising(PT1 > 5):\n        up += 1\n    if falling(PT1 > 5):\n        down += 1\n")
        r.scan(PT1=0)
        r.scan(PT1=9)
        r.scan(PT1=9)
        r.scan(PT1=9)
        r.scan(PT1=0)
        r.scan(PT1=0)
        r.scan(PT1=9)
        self.assertEqual((r.eng.vars["up"], r.eng.vars["down"]), (2, 1))

    def test_the_first_evaluation_only_records_so_an_already_true_condition_is_no_edge(self):
        src = ("up = 0\ndown = 0\n@rule\ndef probe():\n    global up, down\n"
               "    if rising(PT1 > 5):\n        up += 1\n    if falling(PT2 > 5):\n        down += 1\n")
        r = rig_for(src, readings=dict(READINGS, PT1=9, PT2=0))
        r.run_for(0.1)
        self.assertEqual((r.eng.vars["up"], r.eng.vars["down"]), (0, 0), "rising: true from the start; falling: false")
        r.scan(PT1=0, PT2=9)
        r.scan(PT1=9, PT2=0)
        self.assertEqual((r.eng.vars["up"], r.eng.vars["down"]), (1, 1))

    def test_each_place_a_timer_is_written_has_its_own_memory(self):
        r = rig_for('''
fast = 0
slow = 0
@rule
def probe():
    global fast, slow
    if ton(PT1 > 5, 0.05):
        fast = 1
    if ton(PT1 > 5, 0.5):
        slow = 1
''')
        r.scan(0.01, PT1=9)
        r.run_for(0.1)
        self.assertEqual((r.eng.vars["fast"], r.eng.vars["slow"]), (1, 0))
        r.run_for(0.5)
        self.assertEqual(r.eng.vars["slow"], 1)

    def test_a_site_evaluated_twice_in_one_scan_gives_the_same_answer(self):
        r = rig_for('''
hits = 0
@rule
def probe():
    global hits
    for i in range(3):
        if rising(PT1 > 5):
            hits += 1
''')
        r.scan(PT1=9)
        self.assertEqual(r.eng.vars["hits"], 3, "the edge is one answer, however many times the site is read")
        r.scan(PT1=9)
        self.assertEqual(r.eng.vars["hits"], 3, "and it is over by the next scan")

    def test_a_timer_not_evaluated_for_a_scan_forgets_its_run(self):
        r = rig_for('''
out = 0
@rule
def probe():
    global out
    if PT2 > 5:
        if ton(PT1 > 5, 0.05):
            out = 1
''')
        r.scan(0.01, PT1=9, PT2=9)
        r.run_for(0.03, PT1=9, PT2=9)
        r.scan(0.01, PT2=0)          # the timer's branch is skipped for a scan
        r.scan(0.01, PT2=9)
        self.assertEqual(r.eng.vars["out"], 0, "started over after the gap")


class DeadSensorTests(unittest.TestCase):
    """A sensor with no reading never satisfies a comparison, in any form."""

    FORMS = [
        "PT1 > 5", "PT1 < 5", "PT1 >= 5", "PT1 <= 5", "PT1 == 5", "PT1 != 5",
        "0 <= PT1 <= 10", "10 > PT1 > 0", "0 < PT1 < 10 < PT2", "PT1 + 1 > 0", "-PT1 < 1",
        "abs(PT1) >= 0", "PT1 * 2 == 0", "PT1 >= 0 and PT1 <= 10", "1 < 2 < PT1",
        "min(PT1, 3) < 100", "clamp(PT1, 0, 10) >= 0", "PT1 // 2 >= 0", "avg(PT1, 0.1) >= 0", "rate(PT1) >= 0",
    ]

    def evaluate(self, form, pt1):
        r = rig_for("out = 0\n@rule\ndef probe():\n    global out\n    out = 1 if %s else 0\n" % form,
                    readings=dict(READINGS, PT1=pt1, PT2=1000.0))
        r.run_for(0.03, PT1=pt1)
        return r.eng.vars["out"], r.eng.faults

    def test_every_comparison_form_is_false_for_a_dead_sensor(self):
        for form in self.FORMS:
            out, faults = self.evaluate(form, None)
            self.assertEqual((out, faults), (0, []), form)

    def test_and_they_do_work_when_the_sensor_is_alive(self):
        for form, pt1, expect in [("PT1 > 5", 9.0, 1), ("PT1 < 5", 9.0, 0), ("PT1 == 5", 5.0, 1), ("PT1 != 5", 6.0, 1),
                                  ("0 <= PT1 <= 10", 7.0, 1), ("0 <= PT1 <= 10", 11.0, 0), ("10 > PT1 > 0", 7.0, 1),
                                  ("0 < PT1 < 10 < PT2", 7.0, 1), ("PT1 >= 0 and PT1 <= 10", 11.0, 0)]:
            self.assertEqual(self.evaluate(form, pt1)[0], expect, form)

    def test_not_of_a_comparison_is_true_for_a_dead_sensor_which_is_why_valid_exists(self):
        out, _ = self.evaluate("not (PT1 > 5)", None)
        self.assertEqual(out, 1)
        out, _ = self.evaluate("valid(PT1) and PT1 > 5", None)
        self.assertEqual(out, 0)

    def test_a_dead_sensor_in_a_guard_trips_it_a_wait_until_does_not_pass_and_a_trip_does_not_fire(self):
        r = rig_for('''
@sequence
def s():
    with guard(PT1 < 900, message="over"):
        wait(1)
''', readings=dict(READINGS, PT1=None))
        r.start("s")
        self.assertTrue(r.stand.aborted, "a guard on a dead sensor fails closed")
        r = rig_for('''
res = 5
@sequence
def s():
    global res
    if wait_until(PT1 > 5, timeout=0.05):
        res = 1
    else:
        res = 0
''', readings=dict(READINGS, PT1=None))
        r.start("s")
        r.run_for(0.2)
        self.assertEqual(r.eng.vars["res"], 0)
        r = rig_for("trip(PT1 > 5, message=\"x\")\n", readings=dict(READINGS, PT1=None))
        r.run_for(0.1)
        self.assertFalse(r.stand.aborted)


class FaultTests(unittest.TestCase):
    def test_a_rule_fault_disables_the_rule_and_aborts_with_file_and_line(self):
        r = rig_for('''
@rule
def bad():
    x = 1 / (PT1 - PT1)
''')
        r.scan()
        self.assertTrue(r.stand.aborted)
        self.assertFalse(r.eng.rule_by_name["bad"].enabled)
        f = r.eng.faults[0]
        self.assertEqual((f["file"], f["line"], f["unit"]), ("t.py", 4, "bad"))
        self.assertIn("division by zero", f["message"])
        self.assertTrue(any(e["ev"] == "fault" and e["line"] == 4 for e in r.events))
        self.assertTrue(r.has_log("t.py:4", "error"))
        self.assertIn("script fault in rule bad", r.stand.abort_reason)
        # still disabled after the abort is cleared, until re-enabled while disarmed
        r.stand.ops["abort.clear"]({}, "op", r.clock())
        r.scan()
        self.assertFalse(r.stand.aborted)
        self.assertTrue(r.op("rule.enable", name="bad", enabled=True)[0])
        r.scan()
        self.assertTrue(r.stand.aborted, "it faults again: nothing silently skipped it")

    def test_a_sequence_fault_follows_its_on_fault(self):
        for on_fault, aborted, safed in [("abort", True, False), ("stop", False, False), ("safe_all", False, True)]:
            r = rig_for('''
@sequence(on_fault="%s")
def s():
    open(V1)
    wait(0.02)
    x = 1 / 0
''' % on_fault)
            r.start("s")
            r.run_for(0.1)
            self.assertEqual(r.stand.aborted, aborted, on_fault)
            self.assertEqual("safeAll" in r.cmds, safed, on_fault)
            self.assertFalse(r.running())
            self.assertEqual(r.eng.faults[-1]["line"], 6)
            self.assertEqual(r.eng.faults[-1]["action"], on_fault)
            self.assertTrue(any(e["ev"] == "sequence" and e["status"] == "fault" for e in r.events))

    def test_the_step_budget_stops_a_unit_that_does_too_much_in_a_scan(self):
        src = '''
@rule
def hog():
    for i in range(1000):
        for j in range(1000):
            x = i * j
'''
        r = rig_for(src)
        r.scan()
        self.assertTrue(r.stand.aborted)
        self.assertIn("step budget exceeded", r.eng.faults[0]["message"])

    def test_the_budget_is_per_unit_per_scan_and_comes_from_the_config(self):
        src = '''
@rule
def a():
    for i in range(100):
        x = i
@rule
def b():
    for i in range(100):
        x = i
'''
        cfg = make_cfg(scripts={"stepBudget": 400})
        r = rig_for(src, cfg=cfg)
        r.run_for(0.1)
        self.assertFalse(r.stand.aborted, "each rule has its own budget every scan")
        self.assertEqual(r.eng.budget, 400)
        cfg = make_cfg(scripts={"stepBudget": 100})
        r = rig_for(src, cfg=cfg)
        r.scan()
        self.assertTrue(r.stand.aborted)

    def test_the_total_budget_covers_all_units_together_and_defaults_are_the_measured_ones(self):
        from controller.script import engine as eng_mod
        self.assertEqual((eng_mod.DEFAULT_BUDGET, eng_mod.DEFAULT_TOTAL_BUDGET), (1000, 2000))
        src = ("@rule\ndef a():\n    for i in range(100):\n        x = i\n"
               "@rule\ndef b():\n    for i in range(100):\n        x = i\n"
               "@rule\ndef c():\n    for i in range(100):\n        x = i\n")
        # each rule needs ~200 steps: fine alone, too much together under a 350 total
        r = rig_for(src, cfg=make_cfg(scripts={"stepBudget": 400, "totalStepBudget": 1000}))
        r.run_for(0.05)
        self.assertFalse(r.stand.aborted)
        self.assertEqual(r.eng.total_budget, 1000)
        r = rig_for(src, cfg=make_cfg(scripts={"stepBudget": 400, "totalStepBudget": 350}))
        r.scan()
        self.assertTrue(r.stand.aborted)
        self.assertIn("total step budget exceeded", r.eng.faults[0]["message"])
        self.assertEqual(r.eng.faults[0]["unit"], "b", "the unit that crossed the total, not the first")

    def test_a_sequence_and_a_rule_share_the_scans_total(self):
        src = ("@rule\ndef a():\n    for i in range(100):\n        x = i\n"
               "@sequence\ndef s():\n    for i in range(100):\n        x = i\n    wait(1)\n")
        r = rig_for(src, cfg=make_cfg(scripts={"stepBudget": 400, "totalStepBudget": 350}))
        r.scan()
        r.start("s")
        self.assertTrue(r.stand.aborted or r.eng.faults)
        self.assertTrue(any("total step budget" in f["message"] for f in r.eng.faults))

    def test_a_while_loop_in_a_sequence_takes_one_scan_per_pass_and_cannot_stall_the_scan(self):
        r = rig_for('''
n = 0
@sequence
def s():
    global n
    while n < 5:
        n += 1
''')
        r.start("s")
        self.assertEqual(r.eng.vars["n"], 1, "one pass in the first scan")
        r.scan()
        self.assertEqual(r.eng.vars["n"], 2)
        r.run_for(0.1)
        self.assertEqual(r.eng.vars["n"], 5)
        self.assertFalse(r.running())
        r2 = rig_for("@sequence\ndef s():\n    while True:\n        pass\n")
        r2.start("s")
        r2.run_for(0.2)
        self.assertTrue(r2.running(), "an endless loop is allowed to run: it does not hold the scan")
        self.assertFalse(r2.stand.aborted)

    def test_break_and_continue_in_loops(self):
        r = rig_for('''
total = 0
@rule
def probe():
    global total
    total = 0
    for i in range(10):
        if i == 2:
            continue
        if i == 5:
            break
        total += i
''')
        r.scan()
        self.assertEqual(r.eng.vars["total"], 0 + 1 + 3 + 4)

    def test_wait_with_a_negative_or_dead_value_is_a_fault(self):
        r = rig_for("@sequence\ndef s():\n    wait(PT1 - 100)\n")
        r.start("s")
        self.assertTrue(r.eng.faults)
        self.assertIn("0 or more", r.eng.faults[0]["message"])
        r = rig_for("@sequence\ndef s():\n    wait(PT1)\n", readings=dict(READINGS, PT1=None))
        r.start("s")
        self.assertIn("no value", r.eng.faults[0]["message"])

    def test_an_unexpected_exception_in_the_engine_becomes_a_fault_not_a_dead_scan(self):
        r = rig_for("@rule\ndef probe():\n    x = PT1 + 1\n")
        import ast
        import traceback
        from unittest import mock

        def boom(node, fr):
            raise RuntimeError("kaput")
        r.eng.interp._ev[ast.BinOp] = boom
        with mock.patch.object(traceback, "print_exc"):
            r.scan()
        self.assertIn("kaput", r.eng.faults[0]["message"])
        self.assertTrue(r.stand.aborted)


class CommandTests(unittest.TestCase):
    def test_open_and_close_return_whether_the_gate_accepted_and_refusals_are_logged(self):
        script = '''
got = 5
@sequence
def s():
    global got
    ok = open(V1)
    got = 1 if ok else 0
'''
        r = rig_for(script)
        r.start("s")
        self.assertEqual(r.eng.vars["got"], 1)
        self.assertEqual(r.out("V1"), "open")
        r2 = rig_for(script, armed=False)
        r2.start("s")
        self.assertEqual(r2.eng.vars["got"], 0, "the stand is disarmed: no valve power")
        self.assertEqual(r2.out("V1"), "closed")

    def test_a_refused_command_does_not_stop_the_script_and_says_why(self):
        r = rig_for('''
@sequence
def s():
    open(V1)
    log("went on")
''', armed=False)
        self.assertTrue(r.start("s", kick=False)[0], "requires_arm defaults to False: it starts, the command is refused")
        r.run_for(0.05)
        self.assertTrue(r.has_log("V1 -> open REFUSED: stand is DISARMED - valve power is off", "error"))
        self.assertTrue(r.has_log("went on"))

    def test_a_rule_that_is_refused_every_scan_is_logged_once_per_interval(self):
        r = rig_for('''
@rule
def push():
    open(V1)
''', armed=False)
        r.run_for(1.0)
        self.assertEqual(len([m for m in r.messages("error") if "REFUSED" in m]), 1)
        r.run_for(5.0)
        self.assertEqual(len([m for m in r.messages("error") if "REFUSED" in m]), 2)

    def test_pulse_opens_then_closes_and_a_later_command_cancels_the_close(self):
        r = rig_for('''
@sequence
def s():
    pulse(V1, 0.1)
    wait(0.3)
''')
        r.start("s")
        self.assertEqual(r.out("V1"), "open")
        r.run_for(0.05)
        self.assertEqual(r.out("V1"), "open")
        r.run_for(0.07)
        self.assertEqual(r.out("V1"), "closed")
        r.run_for(0.3)
        r = rig_for("@sequence\ndef s():\n    pulse(V1, 0.1)\n    wait(0.02)\n    open(V1)\n    wait(0.3)\n")
        r.start("s")
        r.run_for(0.2)
        self.assertEqual(r.out("V1"), "open", "the explicit open replaced the pending close")

    def test_pulse_on_a_valve_whose_safe_state_is_open_closes_it_for_the_time(self):
        r = rig_for("@sequence\ndef s():\n    pulse(VENT, 0.05)\n    wait(0.2)\n")
        r.start("s")
        self.assertEqual(r.out("VENT"), "open")   # open is already its state
        r.run_for(0.1)
        self.assertEqual(r.out("VENT"), "closed", "pulse = open then close, whatever the safe state")

    def test_regulator_calls_map_onto_block_set(self):
        r = rig_for('''
@sequence
def s():
    ok = bb_ox.enable(setpoint=300, deadband=20, max_open_ms=400, min_interval_ms=100)
    wait(0.05)
    bb_ox.set(setpoint=350)
    wait(0.05)
    bb_ox.disable()
''')
        r.readings["PT4"] = 100
        r.start("s")
        b = r.stand.blocks["bb-ox"]
        self.assertTrue(b.enabled)
        self.assertEqual((b.settings["setpoint"], b.settings["deadband"], b.settings["maxOpenMs"]), (300, 20, 400))
        r.run_for(0.07)
        self.assertEqual(b.settings["setpoint"], 350)
        r.run_for(0.07)
        self.assertFalse(b.enabled)

    def test_a_refused_regulator_call_is_logged_and_returns_false(self):
        r = rig_for("got = 5\n@sequence\ndef s():\n    global got\n    got = 1 if bb_ox.enable(setpoint=9999) else 0\n")
        r.start("s")
        self.assertEqual(r.eng.vars["got"], 0)
        self.assertTrue(r.has_log("bb-ox.enable REFUSED", "error"))

    def test_regulator_and_valve_attributes(self):
        r = rig_for('''
a = 0
b = 0
c = 0
d = 0
e = 0
@rule
def probe():
    global a, b, c, d, e
    a = bb_ox.setpoint
    b = 1 if bb_ox.enabled else 0
    c = 1 if V1.is_closed else 0
    d = V1.time_in_state
    e = 1 if VENT.is_open else 0
''')
        r.run_for(0.05)
        v = r.eng.vars
        self.assertEqual((v["a"], v["b"], v["c"], v["e"]), (450, 0, 1, 1))
        self.assertGreater(v["d"], 0)

    def test_a_valve_held_by_a_regulator_or_a_rule_reports_an_owner(self):
        r = rig_for('''
held = 0
@rule
def probe():
    global held
    held = 1 if BBV.owner else 0
''')
        r.readings["PT4"] = 100
        r.scan()
        self.assertEqual(r.eng.vars["held"], 0)
        r.stand.blocks["bb-ox"].enable("op", r.clock(), r.readings)
        r.scan()
        self.assertEqual(r.eng.vars["held"], 1)

    def test_amps_energized_and_fault_come_from_the_feedback_card(self):
        r = rig_for('''
amps = 0
en = 0
fl = 0
@rule
def probe():
    global amps, en, fl
    amps = V1.amps
    en = 1 if V1.energized else 0
    fl = 1 if V1.fault else 0
''')
        r.scan()
        self.assertIsNone(r.eng.vars["amps"])
        self.assertEqual(r.eng.vars["fl"], 0)
        r.feedback = {"V1": 0.4}          # commanded closed, measured energized
        r.scan()
        self.assertEqual((r.eng.vars["amps"], r.eng.vars["en"], r.eng.vars["fl"]), (0.4, 1, 0))
        r.run_for(0.6)
        self.assertEqual(r.eng.vars["fl"], 1, "after the settling time the disagreement is a fault")

    def test_safe_all_and_abort_from_a_script(self):
        r = rig_for("@sequence\ndef s():\n    open(V1)\n    safe_all()\n    log(\"after\")\n")
        r.start("s")
        self.assertEqual(r.out("V1"), "closed")
        r = rig_for("@sequence\ndef s():\n    abort(\"script says so\")\n    open(V1)\n")
        r.start("s")
        self.assertTrue(r.stand.aborted)
        self.assertEqual(r.stand.abort_reason, "script says so")
        self.assertEqual(r.out("V1"), "closed", "nothing runs after abort()")
        r = rig_for("@rule\ndef r():\n    abort(f\"rule abort {PT4:.0f}\")\n    open(V1)\n")
        r.scan()
        self.assertEqual(r.stand.abort_reason, "rule abort 100")
        self.assertEqual(r.out("V1"), "closed")


if __name__ == "__main__":
    unittest.main()
