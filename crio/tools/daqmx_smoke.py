"""Hardware smoke test for the DAQmx binding. Run ON the cRIO, from a copy of crio/:

    python3 -m tools.daqmx_smoke
    python3 -m tools.daqmx_smoke --only Mod3,Mod7
    python3 -m tools.daqmx_smoke --do-line Mod1/port0/line0 --pulse-ms 500

READ-ONLY BY DEFAULT. Without --do-line it never creates a digital-output task
and never writes anything. With --do-line LINE --pulse-ms N (both required) it
writes that one line high for N ms, then low, then clears the task, and writes
the line low again in a `finally` block. Whatever that line is wired to will
move: a valve relay only actuates while the stand's ARM relay is closed, so
leave the stand disarmed unless you mean it.

What it does, through controller/io/daqmx_c.py (the same binding the controller
uses, so a pass here is a pass for the controller):

  1. enumerate devices: name, product type, cRIO slot, input / output counts
  2. per input module, channel 0:
       NI 9208  on-demand read, then a continuous read on the sample clock
                (HIGH_SPEED ADC timing, filter off, best effort) with a drain
       NI 9205  on-demand differential read (+-1 V), then a continuous read
       NI 9211  on-demand thermocouple read (K, degF, built-in CJC; ~1 s)
       NI 9237  bridge channel started with a sample clock (it refuses
                on-demand, -201087), coerced rate, then a drain
  3. optionally the digital-output pulse above

Prints one PASS / FAIL / SKIP line per step and a summary; exits 1 if any step
failed. A step that fails does not stop the others.
"""
import argparse
import re
import sys
import time

from controller import wiring as W
from controller.io import daqmx_c

CLOCK_RATE_HZ = {"NI-9208": 100.0, "NI-9205": 200.0, "NI-9237": 1000.0}
CLOCK_SETTLE_S = 0.5
LINE_RE = re.compile(r"^[A-Za-z0-9_]+/port\d+/line\d+$")
MAX_PULSE_MS = 10000


class Report(object):
    def __init__(self, out):
        self.out = out
        self.failed = 0
        self.passed = 0
        self.skipped = 0

    def say(self, text=""):
        self.out.write(text + "\n")
        self.out.flush()

    def step(self, label, fn):
        """Run fn() -> detail string; print PASS/FAIL. Never raises."""
        t = time.time()
        try:
            detail = fn()
        except daqmx_c.DaqmxError as exc:
            self.failed += 1
            self.say("  FAIL  %s: DAQmx error %d: %s" % (label, exc.code, exc.message.splitlines()[0] if exc.message else ""))
            return False
        except Exception as exc:
            self.failed += 1
            self.say("  FAIL  %s: %s: %s" % (label, type(exc).__name__, exc))
            return False
        self.passed += 1
        self.say("  PASS  %s (%.2f s)%s" % (label, time.time() - t, ": " + detail if detail else ""))
        return True

    def skip(self, label, why):
        self.skipped += 1
        self.say("  SKIP  %s: %s" % (label, why))


def _close(task):
    try:
        task.close()
    except Exception:
        pass


def _fmt(values):
    return "[" + ", ".join("%.6g" % v for v in values[:5]) + (", ..." if len(values) > 5 else "") + "]"


def _on_demand(api, add, channel, label, timeout=5.0):
    task = api.create_task("")
    try:
        add(task, channel)
        task.start()
        rows = task.read(1, timeout)
        return "%s = %.6g" % (label, rows[0][0])
    finally:
        _close(task)


def _clocked(api, add, channel, rate, tune=None):
    """Start on the sample clock, wait, drain what is available, stop."""
    task = api.create_task("")
    try:
        add(task, channel)
        task.cfg_samp_clk(rate, int(rate * 10))
        try:
            task.set_input_buf_size(int(rate * 60))
        except daqmx_c.DaqmxError as exc:
            sys.stderr.write("  (host buffer size not set: %s)\n" % exc)
        if tune is not None:
            tune(task)
        task.start()
        coerced = task.samp_clk_rate
        time.sleep(CLOCK_SETTLE_S)
        avail = task.avail_samp_per_chan
        if avail <= 0:
            raise RuntimeError("no samples available after %.1f s on the clock" % CLOCK_SETTLE_S)
        n = min(avail, 2000)
        rows = task.read(n, 2.0)
        return "asked %.0f Hz, coerced %.1f Hz, %d available, drained %d: %s" % (rate, coerced, avail, n, _fmt(rows[0]))
    finally:
        _close(task)


def _tune_9208(task):
    for label, fn, arg in (("ADC timing HIGH_SPEED", task.set_adc_timing_mode, daqmx_c.ADC_HIGH_SPEED),
                           ("filter off", task.set_filter_enable, False)):
        try:
            fn(arg)
        except daqmx_c.DaqmxError as exc:
            sys.stderr.write("  (%s not set: %s)\n" % (label, exc))


def _tune_9237(task):
    for label, fn, arg in (("ADC timing HIGH_RESOLUTION", task.set_adc_timing_mode, daqmx_c.ADC_HIGH_RESOLUTION),):
        try:
            fn(arg)
        except daqmx_c.DaqmxError as exc:
            sys.stderr.write("  (%s not set: %s)\n" % (label, exc))
    for name in list(task.channel_names):
        try:
            task.set_auto_zero_none(name)
        except daqmx_c.DaqmxError as exc:
            sys.stderr.write("  (auto-zero off not set: %s)\n" % exc)


def check_module(api, rep, dev):
    key = dev["model"]
    phys = lambda ch: "%s/ai%d" % (dev["name"], ch)
    name = "%s %s (%s, slot %s)" % (dev["name"], dev["product"], key, dev["slot"])
    rep.say("%s" % name)
    chans = dev["ai"]
    if not chans:
        rep.skip(name, "no analog input channels reported")
        return
    ch = int(chans[0].rsplit("ai", 1)[1])
    if key == "NI-9208":
        add = lambda t, c: t.add_ai_current(phys(c), -0.022, 0.022)
        rep.step("on-demand read ai%d (mA input, internal shunt)" % ch, lambda: _on_demand(api, add, ch, "amps"))
        rep.step("continuous read ai%d on the sample clock" % ch,
                 lambda: _clocked(api, add, ch, CLOCK_RATE_HZ[key], _tune_9208))
    elif key == "NI-9205":
        add = lambda t, c: t.add_ai_voltage_diff(phys(c), -1.0, 1.0)
        rep.step("on-demand differential read ai%d (+-1 V)" % ch, lambda: _on_demand(api, add, ch, "volts"))
        rep.step("continuous read ai%d on the sample clock" % ch, lambda: _clocked(api, add, ch, CLOCK_RATE_HZ[key]))
    elif key == "NI-9211":
        add = lambda t, c: t.add_ai_thrmcpl(phys(c), -100.0, 500.0, "K", 25.0)
        rep.step("on-demand thermocouple read ai%d (K, degF, built-in CJC; about 1 s)" % ch,
                 lambda: _on_demand(api, add, ch, "degF", timeout=10.0))
    elif key == "NI-9237":
        add = lambda t, c: t.add_ai_bridge(phys(c), -0.025, 0.025, 10.0, 350.0)
        rep.step("sample-clocked bridge read ai%d (10 V excitation, 350 ohm full bridge)" % ch,
                 lambda: _clocked(api, add, ch, CLOCK_RATE_HZ[key], _tune_9237))


def pulse_line(api, rep, line, ms):
    """High for ms, low, clear the task. The caller's `finally` drives it low again."""
    state = {}

    def go():
        task = api.create_task("")
        state["task"] = task
        task.add_do_line(line)
        task.reserve()
        task.write_lines([True], 2.0)
        rep.say("        %s HIGH" % line)
        time.sleep(ms / 1000.0)
        task.write_lines([False], 2.0)
        rep.say("        %s LOW" % line)
        task.close()
        state["task"] = None
        return "%s high for %d ms, then low" % (line, ms)
    try:
        return rep.step("digital output pulse %s %d ms" % (line, ms), go)
    finally:
        if state.get("task") is not None:
            _close(state["task"])


def drive_low(api, rep, line):
    """A fresh task, the line low, cleared. Always runs after a pulse."""
    def go():
        task = api.create_task("")
        try:
            task.add_do_line(line)
            task.write_lines([False], 2.0)
        finally:
            _close(task)
        return "%s low" % line
    rep.step("final write low %s" % line, go)


def enumerate_devices(api, rep):
    devices = []
    rep.say("Devices")
    names = api.device_names()
    for name in names:
        row = {"name": name, "product": "", "slot": None, "model": None, "ai": [], "do": []}
        try:
            row["product"] = api.product_type(name)
            row["model"] = W.product_key(row["product"])
            row["slot"] = api.slot_number(name)
        except daqmx_c.DaqmxError as exc:
            rep.say("  %s: %s" % (name, exc))
        for key, fn in (("ai", api.ai_channels), ("do", api.do_lines)):
            try:
                row[key] = fn(name)
            except daqmx_c.DaqmxError:
                pass
        devices.append(row)
        rep.say("  %-8s %-18s slot %-4s AI %-3d DO lines %d" % (
            name, row["product"], row["slot"] if row["slot"] is not None else "-", len(row["ai"]), len(row["do"])))
    return devices


def run(args, api=None, out=None):
    out = out or sys.stdout
    rep = Report(out)
    api = api or daqmx_c.api()
    rep.say("DAQmx smoke test (%s)" % ("with a DO pulse on %s" % args.do_line if args.do_line else "read-only"))
    devices = enumerate_devices(api, rep)
    rep.passed += 1
    only = set(x.strip() for x in args.only.split(",")) if args.only else None
    rep.say()
    rep.say("Input modules")
    for dev in devices:
        if only is not None and dev["name"] not in only:
            continue
        if dev["model"] in ("NI-9208", "NI-9205", "NI-9211", "NI-9237"):
            check_module(api, rep, dev)
    if args.do_line:
        rep.say()
        rep.say("Digital output (explicitly requested)")
        try:
            pulse_line(api, rep, args.do_line, args.pulse_ms)
        finally:
            drive_low(api, rep, args.do_line)
    rep.say()
    rep.say("%d passed, %d failed, %d skipped" % (rep.passed, rep.failed, rep.skipped))
    return 1 if rep.failed else 0


def parse_args(argv):
    p = argparse.ArgumentParser(prog="tools.daqmx_smoke", description=__doc__.split("\n")[0])
    p.add_argument("--only", default=None, help="comma-separated device names to test, e.g. Mod3,Mod7")
    p.add_argument("--do-line", default=None, metavar="Mod1/port0/lineN",
                   help="write this ONE digital output line high, then low (needs --pulse-ms)")
    p.add_argument("--pulse-ms", type=int, default=None, help="how long the line stays high, in ms (needs --do-line)")
    args = p.parse_args(argv)
    if (args.do_line is None) != (args.pulse_ms is None):
        p.error("--do-line and --pulse-ms go together: the smoke test writes nothing unless given both")
    if args.do_line is not None:
        if not LINE_RE.match(args.do_line):
            p.error("--do-line must look like Mod1/port0/line0")
        if not 1 <= args.pulse_ms <= MAX_PULSE_MS:
            p.error("--pulse-ms must be 1 to %d" % MAX_PULSE_MS)
    return args


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        return run(args)
    except daqmx_c.DaqmxUnavailable as exc:
        sys.stderr.write("%s\n" % exc)
        return 2


if __name__ == "__main__":
    sys.exit(main())
