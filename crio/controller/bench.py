"""The scan benchmark (MIGRATION_PLAN Phase 0.6).

    python -m controller.bench --hz 200 --seconds 3600 [--io null|daqmx]
        [--hardware FILE] [--comms none|thread|process] [--rt-priority N]
        [--no-rt] [--gc auto|manual|keep] [--clients N] [--csv FILE]
    python -m controller.bench --codec        pickle vs JSON cost of a frame

Run from the crio/ directory. It runs the real scan loop (Scan, Stand, the
real comms side if asked) and times every scan, then reports:

    period   start-to-start interval, and its deviation from 1000/hz (the
             plan's "scan jitter", defined as ScanTimer defines it)
    late     how late each scan started against its own schedule
    work     how long each scan's phases took
    gc       every collection's pause, as the interpreter's own callbacks
             saw it (automatic ones and the policy's explicit ones)

PASS means what the plan says: the 99.9th percentile of the period deviation
under 2 ms AND no overruns (a scan whose work exceeded the period).

--io null serves --sensors synthetic readings and --valves valves with no
hardware behind them. --io daqmx drives the real modules (--hardware names the
file with a `crio` section). --clients N spawns N load generators
(controller.loadgen) once the controller listens: the first is a commander
sending heartbeats, the rest monitors, and all of them read and decode
telemetry as GC does.

Numbers from a laptop say nothing about the cRIO. Task 0.6 is run there.
"""
import argparse
import array
import gc
import json
import os
import pickle
import platform
import queue
import subprocess
import sys
import threading
import time

from . import rt
from .comms import make_comms
from .io.base import NullIO, Inputs
from .link import encode
from .scan import Scan
from .stand import Stand, Valve

# The plan's acceptance numbers (Phase 0.6).
LIMIT_P999_MS = 2.0
LIMIT_OVERRUNS = 0


def percentile(sorted_values, q):
    """Nearest-rank percentile of an ascending list, q in 0..100."""
    if not sorted_values:
        return 0.0
    rank = int(-(-q * len(sorted_values) // 100))       # ceil
    return sorted_values[max(0, min(len(sorted_values) - 1, rank - 1))]


def _dist(values):
    v = sorted(values)
    return {"p50": percentile(v, 50), "p99": percentile(v, 99), "p999": percentile(v, 99.9),
            "max": v[-1] if v else 0.0}


def analyze(starts, works, scheduled, nominal, gc_pauses_ms=(), limit_ms=LIMIT_P999_MS,
            limit_overruns=LIMIT_OVERRUNS):
    """Statistics from per-scan timings (seconds in, milliseconds out).

    starts     each scan's start time
    works      each scan's work time
    scheduled  each scan's scheduled start (or None entries)
    """
    periods = [(b - a) * 1000.0 for a, b in zip(starts, starts[1:])]
    dev = [abs(p - nominal * 1000.0) for p in periods]
    late = [(s - c) * 1000.0 for s, c in zip(starts, scheduled) if c is not None]
    work = [w * 1000.0 for w in works]
    overruns = sum(1 for w in works if w > nominal)
    gcp = list(gc_pauses_ms)
    dev_d = _dist(dev)
    ok = dev_d["p999"] < limit_ms and overruns <= limit_overruns
    return {
        "scans": len(starts),
        "period": _dist(periods),
        "jitter": dev_d,                 # |period - nominal|
        "late": _dist(late),
        "work": _dist(work),
        "overruns": overruns,
        "gc": {"count": len(gcp), "max": max(gcp) if gcp else 0.0, "total": sum(gcp)},
        "pass": ok,
        "limits": {"p999Ms": limit_ms, "overruns": limit_overruns},
    }


def report(res, nominal_ms):
    lines = []
    f = lambda d: "p50 %7.3f  p99 %7.3f  p99.9 %7.3f  max %8.3f" % (d["p50"], d["p99"], d["p999"], d["max"])
    lines.append("scans        %d (nominal period %.3f ms)" % (res["scans"], nominal_ms))
    lines.append("period  ms   " + f(res["period"]))
    lines.append("jitter  ms   " + f(res["jitter"]) + "   (|period - nominal|)")
    lines.append("late    ms   " + f(res["late"]) + "   (start vs schedule)")
    lines.append("work    ms   " + f(res["work"]))
    lines.append("overruns     %d" % res["overruns"])
    g = res["gc"]
    lines.append("gc pauses    %d, longest %.3f ms, total %.3f ms" % (g["count"], g["max"], g["total"]))
    lines.append("%s  (limit: jitter p99.9 < %g ms, overruns <= %d)"
                 % ("PASS" if res["pass"] else "FAIL", res["limits"]["p999Ms"], res["limits"]["overruns"]))
    return "\n".join(lines)


def codec_cost(frame, n=20000):
    """Microseconds per call: pickle vs JSON (as link.encode does it), both
    directions, and the size of each, for one telemetry frame."""
    def timeit(fn):
        t0 = time.perf_counter()
        for _ in range(n):
            fn()
        return (time.perf_counter() - t0) / n * 1e6
    pk = pickle.dumps(frame, 4)
    js = encode(frame)
    return {
        "pickleDumpsUs": timeit(lambda: pickle.dumps(frame, 4)),
        "jsonEncodeUs": timeit(lambda: encode(frame)),
        "pickleLoadsUs": timeit(lambda: pickle.loads(pk)),
        "jsonLoadsUs": timeit(lambda: json.loads(js)),
        "pickleBytes": len(pk), "jsonBytes": len(js),
    }


# ------------------------------------------------------------------ rig ----


class BenchIO(NullIO):
    """No hardware: --valves valves and --sensors steady readings."""
    name = "null"

    def __init__(self, valves=8, sensors=32):
        self.sensors = ["PT%d" % i for i in range(sensors)]
        self._valves = [{"id": "SV%d" % i, "safeState": "closed", "requiresArm": True,
                         "momentary": False, "momentaryMs": 0} for i in range(valves)]
        self._readings = dict((s, 100.0 + i) for i, s in enumerate(self.sensors))

    def describe(self):
        return {"valves": self._valves, "sensors": list(self.sensors)}

    def read_inputs(self):
        return Inputs(readings=dict(self._readings))


class NoComms(object):
    """An outbox that discards: the scan with nothing on the other side."""
    mode = "none"
    pid = None
    tick = None

    def __init__(self):
        self.inbox = queue.Queue()

    def reply(self, conn, msg):
        pass

    def event(self, msg):
        pass

    def telemetry(self, frame):
        pass

    def info(self):
        return {"hbAgeMs": None, "droppedFrames": 0}

    def drain_notes(self):
        return []

    def start(self):
        return 0

    def stop(self):
        pass

    def set_caps(self, caps):
        pass


class GcWatch(object):
    """Every collection's pause, in ms, from gc.callbacks."""

    def __init__(self):
        self.pauses = []
        self._t0 = None

    def callback(self, phase, info):
        if phase == "start":
            self._t0 = time.perf_counter()
        elif self._t0 is not None:
            self.pauses.append((time.perf_counter() - self._t0) * 1000.0)
            self._t0 = None


def parse_args(argv):
    p = argparse.ArgumentParser(prog="controller.bench", description="GC-4 controller scan benchmark")
    p.add_argument("--hz", type=float, default=200.0)
    p.add_argument("--seconds", type=float, default=3600.0)
    p.add_argument("--io", choices=("null", "daqmx"), default="null")
    p.add_argument("--hardware", default=None)
    p.add_argument("--comms", choices=("none", "thread", "process"), default="thread")
    p.add_argument("--telemetry-hz", type=float, default=50.0)
    p.add_argument("--sensors", type=int, default=32)
    p.add_argument("--valves", type=int, default=8)
    p.add_argument("--clients", type=int, default=0, help="load generators to attach (needs --comms thread|process)")
    p.add_argument("--rt-priority", type=int, default=rt.DEFAULT_PRIORITY)
    p.add_argument("--no-rt", action="store_true")
    p.add_argument("--gc", choices=("auto", "manual", "keep"), default="auto")
    p.add_argument("--gc-interval", type=float, default=rt.GC_INTERVAL_S)
    p.add_argument("--csv", default=None, help="write per-scan timings here")
    p.add_argument("--json", action="store_true", help="print the result as JSON")
    p.add_argument("--codec", action="store_true", help="measure pickle vs JSON for a telemetry frame and exit")
    return p.parse_args(argv)


def build_io(args):
    if args.io == "daqmx":
        from .io import daqmx
        daqmx.require_daqmx()
        return daqmx.DaqmxIO.from_file(args.hardware) if args.hardware else daqmx.DaqmxIO()
    return BenchIO(args.valves, args.sensors)


def run(args, out=sys.stdout):
    io = build_io(args)
    io.start()
    desc = io.describe()
    stand = Stand([Valve.from_wire(v) for v in desc["valves"]], time.monotonic, time.time,
                  sensors=desc.get("sensors") or (), io=io)
    rt_state = {}
    policy_box = []

    def rt_report():
        r = dict(rt_state)
        if policy_box:
            r.update(policy_box[0].stats())
        return r

    status = lambda: {"armed": stand.armed, "aborted": stand.aborted, "bundleHash": stand.bundle_hash,
                      "sequence": None, "rt": rt_report()}
    if args.comms == "none":
        comms = NoComms()
    else:
        comms = make_comms(args.comms, {"node": "bench", "caps": list(Stand.caps), "host": "127.0.0.1",
                                        "port": 0}, status, {}, {})
    scan = Scan(io, stand, comms.inbox, comms, hz=args.hz, telemetry_hz=args.telemetry_hz,
                link_info=comms.info, rt_info=rt_report)
    scan.comms_notes = comms.drain_notes
    starts, works, sched = array.array("d"), array.array("d"), array.array("d")

    def observe(start, work, scheduled):
        starts.append(start)
        works.append(work)
        sched.append(scheduled if scheduled is not None else start)

    scan.observer = observe
    port = comms.start()
    stop = threading.Event()
    watch = GcWatch()
    clients = []
    try:
        state, policy = rt.setup(args.rt_priority, enabled=not args.no_rt, gc_mode=args.gc,
                                 policy=rt.GcPolicy(args.gc_interval))
        rt_state.update(state)
        if policy is not None:
            policy_box.append(policy)
            scan.gc_policy = policy
        out.write("bench: %s, python %s, %d CPU, comms %s, io %s, %g Hz for %g s\n"
                  % (platform.platform(), platform.python_version(), os.cpu_count() or 0,
                     comms.mode, args.io, args.hz, args.seconds))
        out.write("bench: rt %s\n" % json.dumps(rt_state))
        out.flush()
        for i in range(args.clients):
            clients.append(subprocess.Popen(
                [sys.executable, "-m", "controller.loadgen", "--port", str(port),
                 "--seconds", str(args.seconds), "--role", "commander" if i == 0 else "monitor"],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True))
        if clients:
            time.sleep(1.0)          # let them connect before timing starts
        gc.callbacks.append(watch.callback)
        threading.Timer(args.seconds, stop.set).start()
        try:
            scan.run(stop)
        except KeyboardInterrupt:
            pass
    finally:
        stop.set()
        if watch.callback in gc.callbacks:
            gc.callbacks.remove(watch.callback)
        summaries = []
        for c in clients:
            try:
                text, _ = c.communicate(timeout=10)
                summaries.append(json.loads(text.strip().splitlines()[-1]))
            except Exception:
                c.kill()
        comms.stop()
        io.stop()
    nominal = 1.0 / args.hz
    res = analyze(list(starts), list(works), list(sched), nominal, watch.pauses)
    res["rt"] = rt_report()
    res["comms"] = comms.info().get("comms") if hasattr(comms, "info") else None
    res["clients"] = summaries
    if args.csv:
        with open(args.csv, "w") as f:
            f.write("scan,t_s,period_ms,work_ms,late_ms\n")
            t0 = starts[0] if starts else 0.0
            for i in range(len(starts)):
                period = (starts[i] - starts[i - 1]) * 1000.0 if i else 0.0
                f.write("%d,%.6f,%.4f,%.4f,%.4f\n" % (i, starts[i] - t0, period, works[i] * 1000.0,
                                                      (starts[i] - sched[i]) * 1000.0))
    if args.json:
        out.write(json.dumps(res) + "\n")
    else:
        out.write(report(res, nominal * 1000.0) + "\n")
        for s in summaries:
            out.write("client       %s\n" % json.dumps(s))
        out.write("gc policy     %s\n" % json.dumps(dict((k, v) for k, v in res["rt"].items() if k.startswith("gc"))))
    return res


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.codec:
        io = BenchIO(args.valves, args.sensors)
        stand = Stand([Valve.from_wire(v) for v in io.describe()["valves"]], time.monotonic, time.time,
                      sensors=io.sensors, io=io)
        q = NoComms()
        scan = Scan(io, stand, q.inbox, q, hz=args.hz)
        scan.scan_once()
        frame = scan.frame()
        for k, v in sorted(codec_cost(frame).items()):
            print("%-15s %10.1f" % (k, v))
        return 0
    res = run(args)
    return 0 if res["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
