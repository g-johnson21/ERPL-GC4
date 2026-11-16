"""The worked example scripts shipped in scripts/<stand>/ check against that stand's config."""
import glob
import json
import os
import unittest

from controller.script.check import check

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


def load(stand, config):
    with open(os.path.join(ROOT, "config", config), encoding="utf-8") as f:
        cfg = json.load(f)
    files = {}
    for path in sorted(glob.glob(os.path.join(ROOT, "scripts", stand, "*.py"))):
        with open(path, encoding="utf-8") as f:
            files[os.path.basename(path)] = f.read()
    return files, cfg


class ExampleScriptTests(unittest.TestCase):
    def check(self, stand, config):
        files, cfg = load(stand, config)
        self.assertTrue(files, "no scripts in scripts/%s" % stand)
        res = check(files, cfg)
        self.assertEqual([str(d) for d in res.diagnostics], [])
        return res

    def test_draco_scripts_check_against_stand_json(self):
        res = self.check("draco", "stand.json")
        s = res.summary()
        self.assertTrue(s["trips"])
        self.assertTrue(s["permits"])
        self.assertTrue(s["rules"])
        self.assertIn("ox_lead_check", [x["id"] for x in s["sequences"]])

    def test_moe_scripts_check_against_moe_json(self):
        res = self.check("moe", "moe.json")
        s = res.summary()
        self.assertTrue(s["trips"])
        self.assertTrue(s["permits"])
        self.assertIn("copv_press", [x["id"] for x in s["sequences"]])

    def test_each_stands_scripts_are_not_valid_for_the_other_stand(self):
        files, cfg = load("draco", "moe.json")
        self.assertFalse(check(files, cfg).ok, "Draco's tags do not exist on MOE")

    def test_a_script_set_activates_and_runs_on_a_controller(self):
        from controller.stand import Stand
        from tests.helpers import FakeClock
        files, cfg = load("moe", "moe.json")
        stand_cfg = dict((k, cfg[k]) for k in ("safety", "valves", "sensors", "bangbang", "gn2Press", "autosequences"))
        clock = FakeClock()
        stand = Stand([], clock, lambda: 0)
        res = stand.configure(stand_cfg, "e" * 64, clock(), files)
        self.assertTrue(res[0], res)
        self.assertIn("copv_press", stand.engine.catalog)
        self.assertIn("fuel_tank_relief", stand.engine.rule_by_name)

    def test_the_moe_copv_press_example_runs_with_hold_points_and_the_gn2_regulator(self):
        from controller.stand import Stand
        from tests.helpers import FakeClock
        files, cfg = load("moe", "moe.json")
        stand_cfg = dict((k, cfg[k]) for k in ("safety", "valves", "sensors", "bangbang", "gn2Press", "autosequences"))
        clock = FakeClock()
        stand = Stand([], clock, lambda: 0)
        self.assertTrue(stand.configure(stand_cfg, "e" * 64, clock(), files)[0])
        readings = dict((s["id"], 0.0) for s in cfg["sensors"])
        readings["GN2-BUS-PT"] = 100.0

        def scan(n=1):
            for _ in range(n):
                clock.t += 0.01
                stand.safety(clock(), readings, 0.0)
                stand.run_blocks(clock(), readings)
                stand.run_scripts(clock(), readings)
                stand.update(clock())
        scan()
        stand.set_armed(True, "op", clock())
        self.assertTrue(stand.engine.start("copv_press", "op")[0])
        stand.kick(clock())
        frame = stand.engine.sequence_frame(clock())
        self.assertEqual(frame["hold"]["label"], "Proceed to 500 psi?")
        self.assertEqual(stand.outputs["GND-GN2-PRESS"], "open")
        self.assertFalse(stand.blocks["gn2Press"].enabled)
        self.assertTrue(stand.engine.proceed(frame["hold"]["token"])[0])
        stand.kick(clock())
        scan()
        self.assertTrue(stand.blocks["gn2Press"].enabled)
        self.assertEqual(stand.blocks["gn2Press"].settings["setpoint"], 500)
        self.assertEqual(stand.engine.sequence_frame(clock())["waiting"][:10], "wait_until")
        readings["GN2-BUS-PT"] = 480.0                      # above 500 - deadband(25)
        scan(3)
        frame = stand.engine.sequence_frame(clock())
        self.assertEqual(frame["hold"]["label"], "Proceed to 1500 psi?")
        stand.engine.proceed(frame["hold"]["token"])
        stand.kick(clock())
        scan()
        self.assertEqual(stand.blocks["gn2Press"].settings["setpoint"], 1500)
        # The tool's window reads the step and target the script publishes.
        self.assertEqual((stand.engine.vars["copv_step"], stand.engine.vars["copv_target"]), (2, 1500))
        readings["GN2-BUS-PT"] = 1490.0
        scan(3)
        frame = stand.engine.sequence_frame(clock())
        self.assertEqual(frame["hold"]["label"], "Proceed to 3000 psi?")
        stand.engine.proceed(frame["hold"]["token"])
        stand.kick(clock())
        scan()
        self.assertEqual(stand.blocks["gn2Press"].settings["setpoint"], 3000)
        readings["GN2-BUS-PT"] = 2990.0
        scan(3)
        # After the last target the loop keeps holding until the operator answers the final hold point.
        frame = stand.engine.sequence_frame(clock())
        self.assertEqual(frame["hold"]["kind"], "point")
        self.assertTrue(stand.blocks["gn2Press"].enabled)
        stand.engine.proceed(frame["hold"]["token"])
        stand.kick(clock())
        scan(3)
        self.assertFalse(stand.engine.running)
        self.assertFalse(stand.blocks["gn2Press"].enabled)
        self.assertEqual(stand.outputs["GND-GN2-PRESS"], "closed")
        self.assertEqual(stand.engine.vars["copv_step"], 0)

    def test_the_copv_targets_are_parameters_so_the_tool_needs_no_upload_to_retarget(self):
        from controller.stand import Stand
        from tests.helpers import FakeClock
        files, cfg = load("moe", "moe.json")
        stand_cfg = dict((k, cfg[k]) for k in ("safety", "valves", "sensors", "bangbang", "gn2Press", "autosequences"))
        clock = FakeClock()
        stand = Stand([], clock, lambda: 0)
        self.assertTrue(stand.configure(stand_cfg, "e" * 64, clock(), files)[0])
        self.assertTrue(stand.engine.set_param("copv_target_1", 250, "op")[0])
        self.assertFalse(stand.engine.set_param("copv_target_1", 99999, "op")[0])


if __name__ == "__main__":
    unittest.main()
