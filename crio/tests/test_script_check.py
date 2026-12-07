"""The StandScript checker: what it accepts, and what it refuses with which line."""
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest

from controller.script.check import check
from controller.script import __main__ as cli
from tests.script_helpers import make_cfg


def run(src, cfg=None, **files):
    files = dict(files)
    if src is not None:
        files["t.py"] = src
    return check(files, cfg if cfg is not None else make_cfg())


def errors(src, cfg=None, **files):
    return [(d.file, d.line, d.message) for d in run(src, cfg, **files).diagnostics if d.severity == "error"]


class AcceptTests(unittest.TestCase):
    def test_the_specs_own_example_shape_is_accepted(self):
        src = '''
from standscript import *

IGNITION = 150
burn_time = param(8.0, min=1, max=15, units="s")
count = 0

@sequence(label="HOT FIRE", requires_arm=True, style="danger")
def hot_fire():
    global count
    with guard(PT4 < 900 and PT5 < 900, message="Tank overpressure"):
        log("start")
        bb_ox.enable(setpoint=470)
        wait(2.0)
        open(V1)
        if not wait_until(PT2 > 250, timeout=0.3, hold=0.1):
            run(safe_shutdown)
            return
        pulse(V2, 1.0)
        count += 1
        wait(burn_time)
        run(safe_shutdown)

@sequence(label="Safe shutdown")
def safe_shutdown():
    close(V1)
    bb_ox.disable()
    wait(5.0)

@rule
def relief():
    if ton(PT4 > 1050, 0.2):
        open(VENT)

@when(PT1 > -150, hold=1.0, armed_only=True)
def warm():
    warn(f"warm {PT1:.1f}")

trip(PT4 > 1200, hold=0.05, message="over")
permit(V2, to="open", when=V1.is_open, message="needs V1")
'''
        res = run(src)
        self.assertTrue(res.ok, [str(d) for d in res.diagnostics])
        s = res.summary()
        self.assertEqual([u["id"] for u in s["sequences"] if u["source"] == "script"], ["hot_fire", "safe_shutdown"])
        self.assertEqual(s["params"][0]["max"], 15)
        self.assertEqual(s["vars"], [{"name": "count", "initial": 0}])
        self.assertEqual(s["rules"][0]["name"], "relief")
        self.assertEqual(s["permits"][0]["valve"], "V2")
        self.assertEqual(s["names"]["SV_HYPHEN"], "SV-HYPHEN")
        self.assertEqual(s["names"]["GN2_PT"], "GN2-PT")

    def test_hyphenated_tags_are_underscored_and_regulators_are_names(self):
        res = run("@rule\ndef r():\n    if GN2_PT > 5 and SV_HYPHEN.is_closed and bb_fuel.enabled:\n        close(SV_HYPHEN)\n")
        self.assertTrue(res.ok, [str(d) for d in res.diagnostics])

    def test_f_strings_chained_comparisons_and_loops_in_sequences(self):
        src = '''
LIMIT = 3 * 2
@sequence
def s():
    for i in range(3):
        log(f"pass {i} PT1={PT1:.0f}")
    for v in [1, 2, LIMIT]:
        wait(v)
    while PT1 < 5:
        pass
    x = 10 <= PT1 <= 20
    if x and not valid(PT2):
        return
'''
        res = run(src)
        self.assertTrue(res.ok, [str(d) for d in res.diagnostics])

    def test_empty_bundle_and_comment_only_files_check(self):
        self.assertTrue(run(None).ok)
        self.assertTrue(run("# nothing\n").ok)
        self.assertTrue(run('"""docstring only"""\n').ok)

    def test_every_tag_of_the_real_configs_is_nameable(self):
        root = os.path.join(os.path.dirname(__file__), "..", "..", "config")
        for name in ("stand.json", "moe.json"):
            with open(os.path.join(root, name), encoding="utf-8") as f:
                cfg = json.load(f)
            res = check({}, cfg)
            names = res.summary()["names"]
            for v in cfg["valves"]:
                self.assertIn(v["id"].replace("-", "_"), names)
            for s in cfg["sensors"]:
                self.assertIn(s["id"].replace("-", "_"), names)
            self.assertEqual([d for d in res.diagnostics if d.severity == "warning"], [], name)


class RefuseConstructTests(unittest.TestCase):
    def test_import_class_lambda_try_del_nested_def_and_the_rest(self):
        cases = [
            ("import os\n", 1, "`import` is not allowed"),
            ("from os import path\n", 1, "`import` is not allowed"),
            ("class A:\n    pass\n", 1, "`class` is not part"),
            ("@rule\ndef r():\n    f = lambda: 1\n", 3, "`lambda` is not part"),
            ("@rule\ndef r():\n    try:\n        pass\n    except Exception:\n        pass\n", 3, "`try` is not part"),
            ("@rule\ndef r():\n    x = 1\n    del x\n", 4, "`del` is not part"),
            ("@rule\ndef r():\n    def inner():\n        pass\n", 3, "nested `def`"),
            ("@rule\ndef r():\n    x = [1, 2]\n", 3, "lists are only allowed"),
            ("@rule\ndef r():\n    x = {}\n", 3, "dicts are not part"),
            ("@rule\ndef r():\n    x = PT1[0]\n", 3, "indexing is not part"),
            ("@rule\ndef r():\n    x = (1, 2)\n", 3, "tuples are not part"),
            ("@rule\ndef r():\n    x = [i for i in range(3)]\n", 3, "comprehensions"),
            ("@rule\ndef r():\n    raise ValueError()\n", 3, "`raise` is not part"),
            ("@rule\ndef r():\n    assert PT1 > 1\n", 3, "`assert` is not part"),
            ("@rule\ndef r():\n    x = 2 ** 3\n", 3, "operator is not allowed"),
            ("@rule\ndef r():\n    x = PT1 is None\n", 3, "only < <= > >= == !="),
            ("@rule\ndef r():\n    x = 1 in PT1\n", 3, "only < <= > >= == !="),
            ("@rule\ndef r():\n    with open(V1):\n        pass\n", 3, "only `with guard"),
            ("print(1)\n", 1, "only trip(...), permit(...)"),
            ("x = 1\nx += 1\n", 2, "set once"),
            ("if True:\n    pass\n", 1, "not allowed at the top level"),
        ]
        for src, line, needle in cases:
            out = errors(src)
            self.assertTrue(any(l == line and needle in m for _f, l, m in out), (src, out))

    def test_decorators_other_than_ours_and_bare_functions(self):
        out = errors("@staticmethod\ndef a():\n    pass\n")
        self.assertTrue(any("decorators other than" in m and l == 1 for _f, l, m in out), out)
        out = errors("def a():\n    pass\n")
        self.assertTrue(any("needs @sequence, @rule or @when" in m and l == 1 for _f, l, m in out), out)
        out = errors("@rule\n@sequence\ndef a():\n    pass\n")
        self.assertTrue(any("exactly one decorator" in m for _f, _l, m in out), out)
        out = errors("@rule\ndef a(x):\n    pass\n")
        self.assertTrue(any("takes no arguments" in m for _f, _l, m in out), out)
        out = errors("@when\ndef a():\n    pass\n")
        self.assertTrue(any("@when needs a condition" in m for _f, _l, m in out), out)

    def test_attribute_access_only_on_valves_regulators_and_sequences(self):
        cases = [
            ("PT1.value", "has no attributes"),
            ("V1.bogus", "a valve has"),
            ("bb_ox.bogus", "bang-bang regulator has"),
            ("s.bogus", "only .running"),
            ("(PT1 + 1).real", "attribute access is only allowed"),
            ("V1.is_open.real", "attribute access is only allowed"),
        ]
        for expr, needle in cases:
            src = "@sequence\ndef s():\n    x = %s\n" % expr
            out = errors(src)
            self.assertTrue(any(needle in m for _f, _l, m in out), (expr, out))

    def test_gox_purge_has_no_setpoint(self):
        cfg = make_cfg()
        out = errors("@rule\ndef r():\n    x = goxPurge.setpoint\n", cfg)
        self.assertTrue(any("GOX purge regulator has" in m for _f, _l, m in out), out)
        self.assertEqual(errors("@rule\ndef r():\n    x = goxPurge.enabled\n", cfg), [])

    def test_loops(self):
        out = errors("@rule\ndef r():\n    while PT1 > 1:\n        pass\n")
        self.assertTrue(any(l == 3 and "only allowed in a @sequence" in m for _f, l, m in out), out)
        cases = [
            ("for i in PT1:\n        pass", "literal list like"),
            ("for i in range(PT1):\n        pass", "needs a constant bound"),
            ("for i in range(100000):\n        pass", "limited to 1000"),
            ("for i in range(0, 10, 0):\n        pass", "step cannot be 0"),
            ("for i in range(1.5):\n        pass", "whole numbers"),
            ("for i in [PT1, 2]:\n        pass", "goes over constants"),
            ("for i in [1]:\n        pass\n    else:\n        pass", "`for ... else`"),
        ]
        for body, needle in cases:
            out = errors("@sequence\ndef s():\n    %s\n" % body)
            self.assertTrue(any(needle in m for _f, _l, m in out), (body, out))
        self.assertEqual(errors("@sequence\ndef s():\n    for i in range(0, 10, 2):\n        pass\n"), [])
        out = errors("@sequence\ndef s():\n    break\n")
        self.assertTrue(any("`break` outside a loop" in m for _f, _l, m in out), out)

    def test_blocking_calls_only_in_sequences_and_wait_until_only_in_its_places(self):
        for call in ("wait(1)", "at(1)", "hold_point(\"x\")", "run(s)", "wait_until(PT1 > 1)"):
            out = errors("@sequence\ndef s():\n    pass\n@rule\ndef r():\n    %s\n" % call)
            self.assertTrue(any(l == 6 and "@sequence" in m for _f, l, m in out), (call, out))
        out = errors("@sequence\ndef s():\n    x = 1 + wait_until(PT1 > 1)\n")
        self.assertTrue(any("can only be a statement" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    while wait_until(PT1 > 1):\n        pass\n")
        self.assertTrue(any("can only be a statement" in m for _f, _l, m in out), out)
        self.assertEqual(errors("@sequence\ndef s():\n    ok = wait_until(PT1 > 1, timeout=1)\n    if not wait_until(PT1 > 2, 1, 0.1):\n        return\n"), [])
        out = errors("@sequence\ndef s():\n    open(V1)\n    wait_until(wait(1))\n")
        self.assertTrue(errors("@sequence\ndef s():\n    wait_until(PT1 > 1, 1, 0.1, 5)\n"))

    def test_commands_and_helpers_are_in_the_right_places(self):
        out = errors("@sequence\ndef s():\n    pass\n@sequence\ndef t():\n    start(s)\n")
        self.assertTrue(any("for rules" in m for _f, _l, m in out), out)
        self.assertEqual(errors("@sequence\ndef s():\n    pass\n@rule\ndef r():\n    start(s)\n"), [])
        out = errors("@rule\ndef r():\n    x = elapsed()\n")
        self.assertTrue(any("only be used in a @sequence" in m for _f, _l, m in out), out)
        out = errors("@rule\ndef r():\n    if open(V1):\n        pass\n")
        self.assertEqual(out, [], "a command returns whether it was accepted, and may be tested")
        out = errors("@when(open(V1), hold=1)\ndef w():\n    pass\n")
        self.assertTrue(any("cannot be used inside a condition" in m or "changes the stand" in m for _f, _l, m in out), out)
        out = errors("trip(open(V1), message=\"m\")\n")
        self.assertTrue(any("changes the stand" in m for _f, _l, m in out), out)

    def test_guard_options_and_placement(self):
        out = errors("@rule\ndef r():\n    with guard(PT1 < 1):\n        pass\n")
        self.assertTrue(any("only allowed in a @sequence" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    with guard(PT1 < 1, on_fail=\"explode\"):\n        pass\n")
        self.assertTrue(any("on_fail must be one of" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    with guard(PT1 < 1, bogus=1):\n        pass\n")
        self.assertTrue(any("no option 'bogus'" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    with guard(PT1 < 1) as g:\n        pass\n")
        self.assertTrue(any("write `with guard" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    x = guard(PT1 < 1)\n")
        self.assertTrue(any("only allowed inside `with guard" in m for _f, _l, m in out), out)
        self.assertEqual(errors("@sequence\ndef s():\n    pass\n@sequence\ndef t():\n    with guard(PT1 < 1, on_fail=s):\n        wait(1)\n"), [])
        self.assertEqual(errors("@sequence\ndef t():\n    with guard(PT1 < 1, on_fail=\"continue\"):\n        wait(1)\n"), [])


class NameTests(unittest.TestCase):
    def test_unknown_names_say_where_and_suggest(self):
        out = errors("@sequence\ndef s():\n    open(V1)\n    open(VV1)\n    x = PT9\n")
        lines = dict((l, m) for _f, l, m in out)
        self.assertIn("unknown name VV1", lines[4])
        self.assertIn("unknown name PT9", lines[5])
        out = errors("@sequence\ndef s():\n    open(V1)\n    oppen(V1)\n")
        self.assertTrue(any("unknown function oppen - did you mean open?" in m for _f, _l, m in out), out)
        out = [d for d in run("@rule\ndef r():\n    close(SV_HYPEN)\n").diagnostics]
        self.assertTrue(any("did you mean SV_HYPHEN" in d.message for d in out), out)

    def test_diagnostics_carry_file_line_and_column(self):
        res = run("@sequence\ndef s():\n    open(NOPE)\n")
        d = [d for d in res.diagnostics if d.severity == "error"][0]
        self.assertEqual((d.file, d.line, d.col), ("t.py", 3, 10))
        self.assertEqual(d.to_dict()["severity"], "error")
        self.assertEqual(str(d), "t.py:3:10: error: " + d.message)

    def test_syntax_errors_have_a_line(self):
        out = errors("x = 1\ny = (\n")
        self.assertEqual(out[0][0], "t.py")
        self.assertIn("syntax error", out[0][2])
        self.assertGreaterEqual(out[0][1], 2)

    def test_argument_kinds(self):
        cases = [
            ("open(PT1)", "PT1 is a sensor, but a valve is needed"),
            ("open(1)", "must be a valve name"),
            ("close(bb_ox)", "bb_ox is a regulator, but a valve"),
            ("x = valid(V1)", "V1 is a valve, but a sensor is needed"),
            ("log(PT1)", "must be a message in quotes"),
            ("log(1, 2)", "takes 1 argument"),
            ("open()", "takes 1 argument"),
            ("pulse(V1)", "takes 2 argument"),
            ("wait(\"x\")", "text is only allowed as a message"),
            ("x = V1 + 1", "V1 is a valve, not a number"),
            ("x = bb_ox > 1", "is a regulator, not a number"),
            ("x = None", "None is only allowed"),
            ("x = \"hi\"", "text is only allowed"),
            ("x = f\"{PT1!r}\"", "text is only allowed"),
            ("log(f\"{PT1:badspec}\")", "format like {x:.1f}"),
            ("log(f\"{PT1!r}\")", "conversions are not allowed"),
            ("x = clamp(1, 2)", "takes 3 argument"),
            ("x = rate(PT1, PT2)", "needs a constant"),
            ("x = avg(PT1, -1)", "above 0 seconds"),
            ("bb_ox.enable(bogus=1)", "no setting 'bogus'"),
            ("bb_ox.set()", "needs at least one option"),
            ("bb_ox.disable(setpoint=1)", "takes no options"),
            ("bb_ox.explode()", "a regulator has .enable"),
            ("V1.open()", "has no methods"),
            ("goxPurge.enable(setpoint=1)", "no setting 'setpoint'"),
            ("x = open", "is a function; call it"),
        ]
        for body, needle in cases:
            out = errors("@rule\ndef r():\n    %s\n" % body)
            self.assertTrue(any(needle in m for _f, _l, m in out), (body, out))

    def test_assignment_rules(self):
        src = "count = 0\n@sequence\ndef s():\n    count = 5\n"
        out = errors(src)
        self.assertTrue(any(l == 4 and "hides the top-level variable" in m for _f, l, m in out), out)
        out = errors("count = 0\n@sequence\ndef s():\n    count += 1\n")
        self.assertTrue(any("declare `global count`" in m for _f, _l, m in out), out)
        self.assertEqual(errors("count = 0\n@sequence\ndef s():\n    global count\n    count = 5\n    count += 1\n"), [])
        out = errors("@sequence\ndef s():\n    global nope\n    nope = 1\n")
        self.assertTrue(any("not a top-level variable" in m for _f, _l, m in out), out)
        out = errors("LIMIT = 1\n@sequence\ndef s():\n    LIMIT = 2\n")
        self.assertTrue(any("is a constant and cannot be assigned" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    V1 = 2\n")
        self.assertTrue(any("is a valve and cannot be assigned" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    open = 2\n")
        self.assertTrue(any("StandScript built-in" in m for _f, _l, m in out), out)
        out = errors("@sequence\ndef s():\n    x = y\n    y = 1\n")
        self.assertTrue(any("unknown name y" in m for _f, _l, m in out), out)
        out = errors("p = param(5)\n@sequence\ndef s():\n    p = 2\n")
        self.assertTrue(any("is a parameter and cannot be assigned" in m for _f, _l, m in out), out)

    def test_top_level_values_params_and_collisions(self):
        out = errors("X = PT1\n")
        self.assertTrue(any("must be a number, True/False or param" in m for _f, _l, m in out), out)
        out = errors("X = 1\nX = 2\n")
        self.assertTrue(any(l == 2 and "already a constant" in m for _f, l, m in out), out)
        out = errors("PT1 = 2\n")
        self.assertTrue(any("already a sensor" in m for _f, _l, m in out), out)
        out = errors("open = 2\n")
        self.assertTrue(any("built-in" in m for _f, _l, m in out), out)
        out = errors("a = param(5, min=10)\n")
        self.assertTrue(any("outside its own limits" in m for _f, _l, m in out), out)
        out = errors("a = param(5, min=9, max=1)\n")
        self.assertTrue(any("min (9) is above max (1)" in m for _f, _l, m in out), out)
        out = errors("a = param(5, bogus=1)\n")
        self.assertTrue(any("no option 'bogus'" in m for _f, _l, m in out), out)
        out = errors("a = param()\n")
        self.assertTrue(any("needs a default" in m for _f, _l, m in out), out)
        self.assertEqual(errors("A = 2 * 3\nB = A + 1\nc = param(B, max=100, units=\"s\")\n"), [])
        out = errors("B = A + 1\nA = 1\n")
        self.assertTrue(any("not defined above this line" in m for _f, _l, m in out), out)
        out = errors("X = 1 / 0\n")
        self.assertTrue(any("division by zero" in m for _f, _l, m in out), out)

    def test_two_tags_that_collide_after_the_hyphen_change_are_refused(self):
        cfg = make_cfg()
        cfg["valves"].append({"id": "SV_HYPHEN", "safeState": "closed"})
        res = run(None, cfg)
        self.assertFalse(res.ok)
        self.assertTrue(any("both SV_HYPHEN" in d.message for d in res.diagnostics), res.diagnostics)
        cfg = make_cfg()
        cfg["sensors"].append("V1")
        self.assertFalse(run(None, cfg).ok)

    def test_a_tag_that_is_a_builtin_or_not_an_identifier_is_not_scriptable_but_is_not_an_error(self):
        cfg = make_cfg()
        cfg["sensors"] += ["log", "1BAD", "has space"]
        res = run("@rule\ndef r():\n    pass\n", cfg)
        self.assertTrue(res.ok)
        self.assertTrue(any(d.severity == "warning" and "not available to scripts" in d.message for d in res.diagnostics))
        self.assertNotIn("1BAD", list(res.summary()["names"].values()))
        self.assertNotIn("log", list(res.summary()["names"].values()))

    def test_names_are_shared_across_files_and_collisions_say_which_file(self):
        out = errors(None, a="X = 1\n", b="X = 2\n")
        self.assertEqual([(f, l) for f, l, m in out if "already" in m], [("b", 1)])
        res = check({"a.py": "X = 5\n", "b.py": "@sequence\ndef s():\n    wait(X)\n"}, make_cfg())
        self.assertTrue(res.ok, res.diagnostics)

    def test_units_with_clashing_names(self):
        out = errors("@rule\ndef a():\n    pass\n@sequence\ndef a():\n    pass\n")
        self.assertTrue(any(l == 5 and "already a rule" in m for _f, l, m in out), out)
        out = errors("@sequence\ndef V1():\n    pass\n")
        self.assertTrue(any("already a valve" in m for _f, _l, m in out), out)
        cfg = make_cfg(autosequences=[{"id": "seq-a", "name": "A", "steps": []}])
        out = errors("@sequence\ndef seq_a():\n    pass\n", cfg)
        self.assertTrue(any("already an autosequence" in m for _f, _l, m in out), out)

    def test_options_of_units(self):
        cases = [
            ("@sequence(label=5)", "label must be a text constant"),
            ("@sequence(style=\"loud\")", "style must be one of"),
            ("@sequence(requires_arm=1)", "requires_arm must be True or False"),
            ("@sequence(on_fault=\"explode\")", "on_fault must be one of"),
            ("@sequence(bogus=1)", "unknown option 'bogus'"),
            ("@sequence(\"x\")", "takes options as name=value"),
            ("@rule(armed_only=\"yes\")", "armed_only must be True or False"),
            ("@rule(hold=1)", "unknown option 'hold'"),
        ]
        for deco, needle in cases:
            out = errors("%s\ndef u():\n    pass\n" % deco)
            self.assertTrue(any(needle in m for _f, _l, m in out), (deco, out))
        self.assertEqual(errors("@sequence(label=\"x\", style=\"danger\", requires_arm=True, confirm=True, keybind=\"KeyP\", "
                                "hidden=True, on_fault=\"stop\")\ndef u():\n    pass\n"), [])
        out = errors("@when(PT1 > 1, hold=PT1)\ndef w():\n    pass\n")
        self.assertTrue(any("must be a constant number" in m for _f, _l, m in out), out)
        out = errors("@rule\ndef r():\n    pass\n@rule\ndef e():\n    \"\"\"only a docstring\"\"\"\n")
        self.assertTrue(any("empty body" in m for _f, _l, m in out), out)


class TripPermitTests(unittest.TestCase):
    def test_a_permit_on_the_safe_direction_is_refused(self):
        # VENT is safe when OPEN: a permit on opening it would block a safe-direction command.
        out = errors("permit(VENT, to=\"open\", when=V1.is_open)\n")
        self.assertTrue(any(l == 1 and "safe when open" in m and "may not block" in m for _f, l, m in out), out)
        # V1 is safe when CLOSED.
        out = errors("permit(V1, to=\"closed\", when=VENT.is_open)\n")
        self.assertTrue(any("safe when closed" in m for _f, _l, m in out), out)
        # The other directions are fine.
        self.assertEqual(errors("permit(VENT, to=\"closed\", when=V1.is_open)\npermit(V1, to=\"open\", when=VENT.is_open)\n"), [])

    def test_permit_shape(self):
        cases = [
            ("permit(V1, when=PT1 > 1)", "needs to="),
            ("permit(V1, to=\"open\")", "needs when="),
            ("permit(V1, to=\"up\", when=PT1 > 1)", "to must be \"open\" or \"closed\""),
            ("permit(PT1, to=\"open\", when=PT1 > 1)", "PT1 is a sensor, but a valve"),
            ("permit(V1, to=\"open\", when=PT1 > 1, bogus=1)", "no option 'bogus'"),
            ("permit(V1, \"open\", PT1 > 1)", "takes only 1 positional"),
            ("permit(V1, to=\"open\", when=ton(PT1 > 1, 1))", "cannot be used in a permit"),
            ("permit(V1, to=\"open\", when=rising(PT1 > 1))", "cannot be used in a permit"),
        ]
        for src, needle in cases:
            out = errors(src + "\n")
            self.assertTrue(any(needle in m for _f, _l, m in out), (src, out))

    def test_trip_shape(self):
        cases = [
            ("trip()", "needs 1 positional"),
            ("trip(PT1 > 1, bogus=1)", "no option 'bogus'"),
            ("trip(PT1 > 1, hold=-1)", "0 or more"),
            ("trip(PT1 > 1, hold=PT1)", "constant number of seconds"),
            ("trip(PT1 > 1, message=5)", "must be a message"),
            ("trip(PT1 > 1, name=5)", "name must be a text constant"),
            ("trip(V1 > 1)", "V1 is a valve, not a number"),
            ("trip(NOPE > 1)", "unknown name NOPE"),
        ]
        for src, needle in cases:
            out = errors(src + "\n")
            self.assertTrue(any(needle in m for _f, _l, m in out), (src, out))
        self.assertEqual(errors("trip(PT1 > 1, hold=0.1, message=f\"{PT1}\", when=armed, name=\"a\")\n"
                                "trip(PT2 > 1, name=\"b\")\n"), [])
        out = errors("trip(PT1 > 1, name=\"a\")\ntrip(PT2 > 1, name=\"a\")\n")
        self.assertTrue(any("already a trip called a" in m for _f, _l, m in out), out)


class RecursionTests(unittest.TestCase):
    def test_a_sequence_cannot_reach_itself(self):
        out = errors("@sequence\ndef a():\n    run(a)\n")
        self.assertTrue(any(l == 3 and "circle" in m for _f, l, m in out), out)
        out = errors("@sequence\ndef a():\n    run(b)\n@sequence\ndef b():\n    run(c)\n@sequence\ndef c():\n    run(a)\n")
        self.assertTrue(any("circle" in m and "->" in m for _f, _l, m in out), out)
        self.assertEqual(errors("@sequence\ndef a():\n    run(b)\n@sequence\ndef b():\n    wait(1)\n"), [])

    def test_the_circle_can_run_through_a_json_sequence(self):
        cfg = make_cfg(autosequences=[{"id": "seq-j", "name": "J", "steps": [{"t": 0, "action": "run", "target": "a"}]}])
        out = errors("@sequence\ndef a():\n    run(seq_j)\n", cfg)
        self.assertTrue(any("circle" in m for _f, _l, m in out), out)
        cfg = make_cfg(autosequences=[{"id": "a", "name": "J", "steps": []}])
        self.assertTrue(run("@sequence\ndef s():\n    run(a)\n    log(\"x\")\n", cfg).ok)


class CommandLineTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.cfg = os.path.join(self.dir, "stand.json")
        with open(self.cfg, "w") as f:
            json.dump(make_cfg(), f)

    def tearDown(self):
        for n in os.listdir(self.dir):
            os.remove(os.path.join(self.dir, n))
        os.rmdir(self.dir)

    def put(self, name, text):
        with open(os.path.join(self.dir, name), "w") as f:
            f.write(text)

    def cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        old = sys.stdout, sys.stderr
        sys.stdout, sys.stderr = out, err
        try:
            code = cli.main(list(args))
        finally:
            sys.stdout, sys.stderr = old
        return code, out.getvalue(), err.getvalue()

    def test_exit_codes_and_output(self):
        self.put("good.py", "@sequence\ndef s():\n    open(V1)\n")
        code, out, _ = self.cli("check", self.dir, "--config", self.cfg)
        self.assertEqual(code, 0)
        self.assertIn("0 error(s)", out)
        self.put("bad.py", "@sequence\ndef t():\n    open(NOPE)\n")
        code, out, _ = self.cli("check", self.dir, "--config", self.cfg)
        self.assertEqual(code, 1)
        self.assertIn("bad.py:3:10: error: unknown name NOPE", out)
        code, out, _ = self.cli("check", self.dir, "--config", self.cfg, "--json")
        doc = json.loads(out)
        self.assertFalse(doc["ok"])
        self.assertEqual(doc["diagnostics"][0]["line"], 3)

    def test_usage_problems_are_exit_2_and_a_bundle_file_is_accepted(self):
        self.assertEqual(self.cli("check", os.path.join(self.dir, "nope"), "--config", self.cfg)[0], 2)
        self.assertEqual(self.cli("check", self.dir, "--config", os.path.join(self.dir, "missing.json"))[0], 2)
        bundle = os.path.join(self.dir, "bundle.json")
        with open(bundle, "w") as f:
            json.dump({"stand": make_cfg()}, f)
        self.assertEqual(self.cli("check", self.dir, "--config", bundle)[0], 0)

    def test_it_runs_as_a_module_from_the_crio_directory(self):
        self.put("good.py", "@sequence\ndef s():\n    open(V1)\n")
        crio = os.path.join(os.path.dirname(__file__), "..")
        r = subprocess.run([sys.executable, "-m", "controller.script", "check", self.dir, "--config", self.cfg],
                           cwd=crio, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
