"""tools/replay_report.py: a bundle replayed against small synthetic recordings."""
import json
import os
import shutil
import tempfile
import unittest

from tools import replay_report as rr

CFG = {
    "meta": {"standName": "T"},
    "valves": [
        {"id": "VENT", "name": "Tank Vent", "safeState": "open", "normallyOpen": True},
        {"id": "FILL", "name": "Tank Fill", "safeState": "closed"},
        {"id": "MAIN", "name": "Main Valve", "safeState": "closed"},
    ],
    "sensors": [{"id": "PT4", "name": "Tank", "warnHigh": 90, "dangerHigh": 100}, {"id": "PT5", "name": "Manifold"}],
    "safety": {"requireArmToActuate": True},
}

HEADER = "timestamp,elapsed_s,PT4 Tank (psi),PT5 Manifold (psi),DC1 Tank Vent (state),DC2 Tank Fill (state),armed,sequence,event"


class ReplayReportTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="gc-rr-")
        self.addCleanup(shutil.rmtree, self.dir, True)

    def rec(self, name, rows, header=HEADER, meta=None):
        path = os.path.join(self.dir, name)
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(header + "\n")
            for r in rows:
                f.write(r + "\n")
        if meta is not None:
            with open(os.path.splitext(path)[0] + ".meta.json", "w", encoding="utf-8") as f:
                json.dump({"config": meta}, f)
        return path

    def ramp(self, peak_at=5.0, step=0.1, n=100, hi=120.0, vent="1", fill="0", armed="1", extra=None):
        """PT4 climbs 10 psi/s from 0 and is clamped at `hi`; elapsed_s starts at 0.00."""
        rows = []
        for i in range(n):
            t = i * step
            rows.append("x,%.2f,%.1f,%.1f,%s,%s,%s,," % (t, min(hi, 10.0 * t), 5.0, vent, fill, armed))
        return rows

    def replay(self, scripts, path, **kw):
        return rr.replay_recording(CFG, scripts, path, **kw)

    # ---------------------------------------------------------------- trips

    def test_a_trip_reports_when_it_fired_the_readings_and_the_margin_without_latching(self):
        scripts = {"t.py": "\n".join([
            "trip(PT4 > 50, hold=0.2, name=\"low\", message=\"low\")",
            "trip(PT4 > 80, hold=0.2, name=\"high\", message=\"high\")",
            "trip(PT4 > 500, name=\"never\", message=\"never\")", ""])}
        r = self.replay(scripts, self.rec("a.csv", self.ramp()))
        trips = dict((t["name"], t) for t in r["trips"])
        # PT4 passes 50 at 5.0 s; the first row above it is 5.1 s, plus the 0.2 s hold
        self.assertAlmostEqual(trips["low"]["fired_at"], 5.3, delta=0.05)
        self.assertIn("PT4=53.0", trips["low"]["fired_readings"])
        self.assertAlmostEqual(trips["high"]["fired_at"], 8.3, delta=0.05, msg="the first trip aborting did not stop the second")
        self.assertIsNone(trips["never"]["fired_at"])
        term = trips["never"]["terms"][0]
        self.assertAlmostEqual(term["extreme"], 99.0, places=1)           # 9.9 s -> 99 psi (ramp clamps at 120 above 12 s)
        self.assertAlmostEqual(term["margin"], 500 - term["extreme"], places=3)
        self.assertEqual(r["aborts"][0]["src"], "trip:low")
        self.assertEqual(len(r["aborts"]), 2)

    def test_held_value_is_what_a_hold_can_see_not_a_single_sample(self):
        rows = ["x,%.2f,%.1f,5,1,0,1,," % (i * 0.1, 10.0) for i in range(50)]
        rows[20] = "x,2.00,900.0,5,1,0,1,,"                                  # one-row spike
        r = self.replay({"t.py": "trip(PT4 > 100, hold=0.3, name=\"spike\", message=\"s\")\n"}, self.rec("s.csv", rows))
        term = r["trips"][0]["terms"][0]
        self.assertEqual(term["extreme"], 900.0)
        self.assertIsNone(r["trips"][0]["fired_at"])
        self.assertEqual(term["sustained"], 10.0)
        self.assertEqual(term["sustained_margin"], 90.0)

    def test_sustained_helper(self):
        t = [0, 1, 2, 3, 4, 5]
        self.assertEqual(rr._sustained(t, [1, 5, 6, 7, 2, 1], 2.0, True), 5)          # 5,6,7 held for 2 s: min 5
        self.assertEqual(rr._sustained(t, [9, 1, 9, 1, 9, 1], 1.5, True), 1)           # never two rows above 1
        self.assertIsNone(rr._sustained(t, [1, 2, 3, 4, 5, 6], 10.0, True))            # recording shorter than the hold
        self.assertEqual(rr._sustained(t, [9, 8, 7, 3, 2, 1], 2.0, False), 3)           # lows: the last three rows were all at or below 3
        self.assertIsNone(rr._sustained(t, [None] * 6, 1.0, True))

    def test_a_threshold_made_of_a_constant_and_a_param_is_evaluated(self):
        scripts = {"t.py": "LIMIT = 90\nmargin = param(5, min=0, max=50)\ntrip(PT4 > LIMIT + margin, name=\"x\", message=\"x\")\n"}
        r = self.replay(scripts, self.rec("c.csv", self.ramp()))
        self.assertEqual(r["trips"][0]["terms"][0]["threshold"], 95.0)
        r2 = self.replay(scripts, self.rec("c.csv", self.ramp()), params={"margin": 20.0})
        self.assertEqual(r2["trips"][0]["terms"][0]["threshold"], 110.0)
        with self.assertRaises(rr.ReplayError):
            self.replay(scripts, self.rec("c.csv", self.ramp()), params={"margin": 500.0})
        with self.assertRaises(rr.ReplayError):
            self.replay(scripts, self.rec("c.csv", self.ramp()), params={"nosuch": 1.0})

    def test_a_sensor_with_no_data_makes_the_trip_not_evaluable_instead_of_a_margin(self):
        rows = ["x,%.2f,,5,1,0,1,," % (i * 0.1) for i in range(20)]
        r = self.replay({"t.py": "trip(PT4 > 50, name=\"x\", message=\"x\")\n"}, self.rec("d.csv", rows))
        self.assertEqual(r["trips"][0]["missing"], ["PT4"])
        self.assertIsNone(r["trips"][0]["terms"][0]["extreme"])

    # --------------------------------------------------------- rules, whens

    def test_when_fires_once_per_edge_and_a_condition_already_true_at_the_start_never_fires(self):
        rows = []
        for i in range(60):
            t = i * 0.1
            pt = 100.0 if i < 10 else (10.0 if i < 30 else 100.0)           # true, false, true
            rows.append("x,%.2f,%.1f,5,1,0,1,," % (t, pt))
        scripts = {"t.py": "@when(PT4 > 50)\ndef w():\n    warn(\"high\")\n"}
        r = self.replay(scripts, self.rec("w.csv", rows))
        u = r["units"][0]
        self.assertEqual(u["fired"], 1)
        self.assertAlmostEqual(u["first_fired"], 3.0, delta=0.05)
        self.assertEqual(u["logs"]["warn"]["count"], 1)

    def test_rule_commands_are_recorded_not_applied_and_valve_state_comes_from_the_recording(self):
        scripts = {"t.py": "\n".join([
            "@rule(armed_only=True)", "def relief():", "    if PT4 > 60 and MAIN.is_closed:", "        open(VENT)",
            "        warn(f\"vent {PT4:.0f}\")", ""])}
        rows = self.ramp(vent="0")
        r = self.replay(scripts, self.rec("r.csv", rows))
        u = r["units"][0]
        self.assertAlmostEqual(u["first_true"], 6.1, delta=0.05)
        self.assertIn("VENT -> open", u["cmds"])
        # the rule "opened" the vent every scan, but the recording says closed, so it keeps wanting to
        self.assertGreater(u["cmds"]["VENT -> open"]["count"], 10)

    def test_armed_recorded_skips_armed_only_rules_while_the_recording_is_disarmed(self):
        scripts = {"t.py": "@rule(armed_only=True)\ndef r():\n    if PT4 > 60:\n        warn(\"x\")\n"}
        path = self.rec("ar.csv", self.ramp(armed="0"))
        self.assertIsNone(self.replay(scripts, path, armed="recorded")["units"][0]["first_true"])
        self.assertIsNotNone(self.replay(scripts, path, armed="always")["units"][0]["first_true"])

    # --------------------------------------------------------------- permits

    def test_a_permit_is_checked_against_the_recorded_moves(self):
        scripts = {"t.py": "permit(FILL, to=\"open\", when=VENT.is_open, message=\"vent first\")\n"}
        rows = []
        for i in range(40):
            t = i * 0.1
            vent = "1" if i < 20 else "0"
            fill = "0" if i < 10 else "1"                  # fill opens at 1.0 s with the vent open: allowed
            if i >= 30:
                fill = "0" if i < 32 else "1"              # closed again, then opens at 3.2 s with the vent shut: refused
            rows.append("x,%.2f,10,5,%s,%s,1,," % (t, vent, fill))
        r = self.replay(scripts, self.rec("p.csv", rows))
        pm = r["permits"][0]
        self.assertTrue(pm["evaluable"])
        self.assertEqual(pm["seen"], 2)
        self.assertEqual(pm["refused"], 1)
        self.assertAlmostEqual(pm["first"], 3.2, delta=0.05)
        self.assertIn("VENT closed", pm["refusals"][0]["readings"])

    def test_a_permit_whose_valve_is_not_in_the_recording_is_not_evaluable(self):
        scripts = {"t.py": "permit(MAIN, to=\"open\", when=VENT.is_open, message=\"m\")\n"}
        r = self.replay(scripts, self.rec("n.csv", self.ramp()))
        self.assertFalse(r["permits"][0]["evaluable"])
        self.assertIn("MAIN", r["permits"][0]["why"])
        self.assertEqual(r["permits"][0]["seen"], 0)

    # ------------------------------------------------------ old recordings

    def test_a_recording_with_no_sensor_in_common_is_skipped_with_the_reason(self):
        header = "timestamp,elapsed_s,PT-101 (psi),PT-102 (psi),armed,sequence,event"
        r = self.replay({}, self.rec("old.csv", ["x,0.0,1,2,0,,", "x,0.1,1,2,0,,"], header=header))
        self.assertFalse(r["used"])
        self.assertIn("PT-101", r["skip"])

    def test_a_sensor_whose_name_moved_to_another_tag_is_mapped_by_name(self):
        meta = {"sensors": [{"id": "PT5", "name": "Tank"}, {"id": "PT4", "name": "Manifold"}], "valves": []}
        header = "timestamp,elapsed_s,PT5 Tank (psi),PT4 Manifold (psi),armed,sequence,event"
        rows = ["x,%.2f,%.1f,3.0,1,," % (i * 0.1, 10.0 * i * 0.1) for i in range(100)]
        r = self.replay({"t.py": "trip(PT4 > 50, name=\"x\", message=\"x\")\n"}, self.rec("m.csv", rows, header=header, meta=meta))
        self.assertTrue(r["used"])
        self.assertTrue(any("PT5" in n and "PT4" in n for n in r["notes"]))
        self.assertIsNotNone(r["trips"][0]["fired_at"], "the recording's PT5 column is this config's PT4")

    def test_valve_columns_map_by_name_and_by_alias(self):
        header = "timestamp,elapsed_s,PT4 Tank (psi),SV-OLD (state),DC9 Tank Fill (state),DC3 Gone (state)"
        cols, unmapped = rr.resolve_valve_columns(header.split(","), CFG, {"SV-OLD": "VENT"}, None)
        self.assertEqual(sorted(cols.values()), ["FILL", "VENT"])
        self.assertEqual(unmapped, ["DC3 Gone"])

    # ------------------------------------------------------------ the report

    def test_command_line_writes_markdown_and_json_and_skips_what_it_is_told_to(self):
        cfg_path = os.path.join(self.dir, "stand.json")
        with open(cfg_path, "w", encoding="utf-8") as f:
            json.dump(CFG, f)
        sdir = os.path.join(self.dir, "scripts")
        os.makedirs(sdir)
        with open(os.path.join(sdir, "t.py"), "w", encoding="utf-8") as f:
            f.write("trip(PT4 > 50, hold=0.1, name=\"tank\", message=\"tank\")\n")
        self.rec("one.csv", self.ramp())
        self.rec("Copy_two.csv", self.ramp())
        out = os.path.join(self.dir, "out.md")
        js = os.path.join(self.dir, "out.json")
        code = rr.main(["--config", cfg_path, "--scripts", sdir, os.path.join(self.dir, "*.csv"),
                        "--exclude", "Copy_*=duplicate export", "--out", out, "--json", js])
        self.assertEqual(code, 0)
        with open(out, encoding="utf-8") as f:
            text = f.read()
        self.assertIn("python -m tools.replay_report", text)
        self.assertIn("`tank`", text)
        self.assertIn("duplicate export", text)
        self.assertIn("1 used", text)
        with open(js, encoding="utf-8") as f:
            data = json.load(f)
        self.assertEqual(len(data["results"]), 1)

    def test_script_folders_are_merged_in_name_order_and_a_repeated_name_is_refused(self):
        a, b = os.path.join(self.dir, "a"), os.path.join(self.dir, "b", "drafts")
        os.makedirs(a)
        os.makedirs(b)
        for folder, name, text in ((a, "z_example.py", "# z\n"), (b, "a_draft.py", "# a\n"), (b, "readme.md", "x")):
            with open(os.path.join(folder, name), "w", encoding="utf-8") as f:
                f.write(text)
        files = rr.load_scripts([a, b])
        self.assertEqual(list(files), ["a_draft.py", "z_example.py"])
        with open(os.path.join(b, "z_example.py"), "w", encoding="utf-8") as f:
            f.write("# dup\n")
        with self.assertRaises(rr.ReplayError):
            rr.load_scripts([a, b])

    def test_check_only_checks_the_merged_folders_and_needs_no_recording(self):
        cfg_path = os.path.join(self.dir, "stand.json")
        with open(cfg_path, "w", encoding="utf-8") as f:
            json.dump(CFG, f)
        a, b = os.path.join(self.dir, "a2"), os.path.join(self.dir, "a2", "drafts")
        os.makedirs(b)
        with open(os.path.join(a, "base.py"), "w", encoding="utf-8") as f:
            f.write("LIMIT = 90\n")
        with open(os.path.join(b, "draft.py"), "w", encoding="utf-8") as f:
            f.write("trip(PT4 > LIMIT, message=\"x\")\n")      # needs the constant from the other folder
        self.assertEqual(rr.main(["--check-only", "--config", cfg_path, "--scripts", a, "--scripts", b]), 0)
        self.assertEqual(rr.main(["--check-only", "--config", cfg_path, "--scripts", b]), 1)

    def test_a_bad_bundle_is_an_error_not_a_report(self):
        with self.assertRaises(rr.ReplayError):
            self.replay({"t.py": "trip(NOPE > 1, message=\"x\")\n"}, self.rec("b.csv", self.ramp()))


if __name__ == "__main__":
    unittest.main()
