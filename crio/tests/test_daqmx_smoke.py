"""tools/daqmx_smoke.py against the fake binding: read-only by default, and the
one digital-output mode writes high, low, low."""
import io
import unittest
from unittest import mock

from tools import daqmx_smoke

from .fake_daqmx import DaqError, Fake


def chassis():
    fake = Fake()
    fake.add_device("cRIO1", "cRIO-9047")
    for slot, product in enumerate(["NI 9476", "NI 9205 (DSUB)", "NI 9208", "NI 9208", "NI 9211", "NI 9211",
                                    "NI 9237 (DSUB)"], 1):
        fake.add_device("Mod%d" % slot, product, slot)
    for dev in ("Mod2", "Mod3", "Mod4", "Mod5", "Mod6", "Mod7"):
        fake.set_value(dev, 0, 0.001)
    return fake


def run(fake, *argv):
    out = io.StringIO()
    with fake.installed(), mock.patch.object(daqmx_smoke, "CLOCK_SETTLE_S", 0.0):
        code = daqmx_smoke.run(daqmx_smoke.parse_args(list(argv)), api=fake, out=out)
    return code, out.getvalue()


class SmokeCase(unittest.TestCase):
    def test_the_default_run_reads_every_input_module_and_writes_nothing(self):
        fake = chassis()
        code, text = run(fake)
        self.assertEqual(code, 0, text)
        self.assertEqual(fake.write_log, [])
        self.assertEqual(fake.lines, {})
        self.assertFalse([t for t in fake.tasks if t.kind == "do"])           # not even a DO task
        self.assertNotIn("Digital output", text)
        for dev in ("Mod2", "Mod3", "Mod4", "Mod5", "Mod6", "Mod7"):
            self.assertTrue(fake.tasks_of(dev), dev)
        self.assertFalse(fake.tasks_of("Mod1"))
        # The 9237 got a sample clock; the 9211 never did.
        self.assertIn("Mod7", [d for d, _r in fake.timing_calls])
        self.assertNotIn("Mod5", [d for d, _r in fake.timing_calls])
        self.assertTrue(all(t.closed for t in fake.tasks))
        self.assertIn("NI 9237 (DSUB)", text)

    def test_a_failing_step_is_reported_and_does_not_stop_the_others(self):
        fake = chassis()
        fake.read_errors["Mod3"] = DaqError("boom", -200278)
        code, text = run(fake)
        self.assertEqual(code, 1)
        self.assertIn("FAIL", text)
        self.assertIn("-200278", text)
        self.assertIn("PASS  sample-clocked bridge read", text)

    def test_do_line_and_pulse_ms_go_together(self):
        for argv in (["--do-line", "Mod1/port0/line0"], ["--pulse-ms", "100"]):
            with self.assertRaises(SystemExit):
                daqmx_smoke.parse_args(argv)
        with self.assertRaises(SystemExit):
            daqmx_smoke.parse_args(["--do-line", "not-a-line", "--pulse-ms", "100"])
        with self.assertRaises(SystemExit):
            daqmx_smoke.parse_args(["--do-line", "Mod1/port0/line0", "--pulse-ms", "0"])

    def test_the_pulse_writes_high_then_low_then_low_again(self):
        fake = chassis()
        code, text = run(fake, "--only", "none", "--do-line", "Mod1/port0/line4", "--pulse-ms", "20")
        self.assertEqual(code, 0, text)
        history = [w[("Mod1", 4)] for w in fake.write_log]
        self.assertEqual(history, [True, False, False])
        self.assertEqual(fake.line("Mod1", 4), False)
        self.assertEqual(set(l for (_d, l) in fake.lines), {4})                 # only the named line, ever
        self.assertTrue(all(t.closed for t in fake.tasks))

    def test_the_line_is_driven_low_even_when_the_pulse_fails_midway(self):
        fake = chassis()
        calls = []
        # Make the second write (the "low" of the pulse) fail once.
        from tests.fake_daqmx import Task
        original = Task.write_lines

        def flaky(task, values, timeout=1.0):
            calls.append(list(values))
            if len(calls) == 2:
                raise DaqError("write failed")
            return original(task, values, timeout)
        Task.write_lines = flaky
        try:
            code, text = run(fake, "--only", "none", "--do-line", "Mod1/port0/line4", "--pulse-ms", "10")
        finally:
            Task.write_lines = original
        self.assertEqual(code, 1)
        self.assertEqual(calls, [[True], [False], [False]])
        self.assertEqual(fake.line("Mod1", 4), False)
        self.assertTrue(all(t.closed for t in fake.tasks))


if __name__ == "__main__":
    unittest.main()
