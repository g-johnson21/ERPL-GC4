"""The benchmark's statistics, on timings made up to have known answers."""
import io
import unittest

from controller import bench


class StatisticsTests(unittest.TestCase):
    def test_percentile_is_nearest_rank(self):
        v = list(range(1, 101))
        self.assertEqual(bench.percentile(v, 50), 50)
        self.assertEqual(bench.percentile(v, 99), 99)
        self.assertEqual(bench.percentile(v, 99.9), 100)
        self.assertEqual(bench.percentile(v, 100), 100)
        self.assertEqual(bench.percentile([7], 99.9), 7)
        self.assertEqual(bench.percentile([], 50), 0.0)

    def synthetic(self, n=2000, hz=100.0, late_at=None, late_by=0.0, work=0.0005, slow_work_at=None):
        nominal = 1.0 / hz
        starts, works, sched = [], [], []
        t = 0.0
        for i in range(n):
            s = t + (late_by if i == late_at else 0.0)
            starts.append(s)
            sched.append(t)
            works.append(0.02 if i == slow_work_at else work)
            t += nominal
        return starts, works, sched, nominal

    def test_a_perfect_run_passes_with_zero_jitter(self):
        starts, works, sched, nominal = self.synthetic()
        r = bench.analyze(starts, works, sched, nominal)
        self.assertTrue(r["pass"])
        self.assertAlmostEqual(r["period"]["p50"], 10.0, places=6)
        self.assertAlmostEqual(r["jitter"]["max"], 0.0, places=6)
        self.assertEqual(r["overruns"], 0)
        self.assertAlmostEqual(r["work"]["p50"], 0.5, places=6)

    def test_one_late_start_in_five_thousand_is_inside_p999_but_in_the_max(self):
        # One late start bends two periods (0.04 % of 5000): inside p99.9, in the max.
        starts, works, sched, nominal = self.synthetic(n=5000, late_at=1000, late_by=0.0075)
        r = bench.analyze(starts, works, sched, nominal)
        self.assertGreater(r["jitter"]["max"], 7.0)
        self.assertLess(r["jitter"]["p999"], 2.0)
        self.assertAlmostEqual(r["late"]["max"], 7.5, places=6)
        self.assertTrue(r["pass"])

    def test_ten_late_starts_in_two_thousand_fail_the_999th_percentile(self):
        starts, works, sched, nominal = self.synthetic()
        # Ten starts 5 ms late: twenty periods (one long, one short) off by 5 ms.
        late = set(range(100, 2000, 190))
        starts = [s + (0.005 if i in late else 0.0) for i, s in enumerate(starts)]
        r = bench.analyze(starts, works, sched, nominal)
        self.assertGreaterEqual(r["jitter"]["p999"], 2.0)
        self.assertFalse(r["pass"])

    def test_any_overrun_fails_even_with_no_jitter(self):
        starts, works, sched, nominal = self.synthetic(slow_work_at=500)
        r = bench.analyze(starts, works, sched, nominal)
        self.assertEqual(r["overruns"], 1)
        self.assertFalse(r["pass"])

    def test_gc_pauses_are_summarised_and_the_report_says_pass_or_fail(self):
        starts, works, sched, nominal = self.synthetic()
        r = bench.analyze(starts, works, sched, nominal, gc_pauses_ms=[0.4, 2.5, 0.1])
        self.assertEqual(r["gc"]["count"], 3)
        self.assertEqual(r["gc"]["max"], 2.5)
        text = bench.report(r, nominal * 1000.0)
        self.assertIn("PASS", text)
        self.assertIn("p99.9", text)
        self.assertIn("2.500 ms", text)

    def test_a_short_real_run_reports_and_writes_a_csv(self):
        import os
        import tempfile
        fd, path = tempfile.mkstemp(suffix=".csv")
        os.close(fd)
        try:
            args = bench.parse_args(["--hz", "100", "--seconds", "0.6", "--comms", "none", "--csv", path])
            out = io.StringIO()
            res = bench.run(args, out=out)
            self.assertGreater(res["scans"], 40)
            self.assertIn("scans", out.getvalue())
            with open(path) as f:
                lines = f.read().splitlines()
            self.assertEqual(lines[0], "scan,t_s,period_ms,work_ms,late_ms")
            self.assertEqual(len(lines) - 1, res["scans"])
        finally:
            os.remove(path)


if __name__ == "__main__":
    unittest.main()
