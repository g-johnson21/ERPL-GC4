"""Entry point:  python -m controller   (run from the crio/ directory)

    --listen-host / --listen-port   where GC connects (default 127.0.0.1:7400)
    --node                          this controller's node id (default gse)
    --scan-hz                       scan rate (default 100)
    --telemetry-hz                  telemetry frames per second (default 50)
    --io                            I/O backend: plant | replay | null | daqmx
    --hardware FILE                 for --io daqmx: a hardware file with a `crio`
                                    section (config/hardware-crio.example.json), used
                                    until GC sends a bundle; the bundle's wiring
                                    then replaces it
    --plant HOST:PORT               the plant server, for --io plant
    --replay FILE                   a GC-4 recording to play back, for --io replay
    --replay-speed N                play it N times faster than real time
    --replay-loop                   start again at the end instead of holding
    --state-dir DIR                 where the activated configuration is kept,
                                    so the controller boots into it without GC
    --log-dir DIR                   where black-box logs are written
    --token                         shared secret GC must present in hello
    --stand-name                    reported in hello
    --comms process|thread          where the TCP server runs: a child process (so
                                    JSON and sockets cannot hold the scan's
                                    interpreter lock) or threads of this one.
                                    Default process; the CRIO_COMMS environment
                                    variable sets the default.
    --rt-priority N                 SCHED_FIFO priority of the scan thread on
                                    Linux (default 40; see controller/rt.py)
    --no-rt                         skip SCHED_FIFO, mlockall and the GC policy
    --gc auto|manual|keep           cyclic GC: auto = manual on Linux with RT on,
                                    manual = force it (to measure it elsewhere),
                                    keep = leave it on
    --gc-interval S                 at most one explicit collection per S seconds,
                                    only while disarmed and idle (default 30)
    --exit-on-stdin-eof             exit when stdin closes. Used when GC spawns
                                    this as a child (--driver=crio-sim), so a
                                    GC that dies hard cannot leave it running.
                                    Never set on a real cRIO.

Prints one JSON line on stdout once it is listening:
    {"ready": true, "host": "127.0.0.1", "port": 7400, "node": "gse",
     "comms": "process", "commsPid": 1234, "rt": {...}}
"""
import argparse
import json
import os
import signal
import sys
import threading
import time

from . import __version__
from . import rt
from .comms import make_comms
from .scan import Scan
from .stand import Stand, Valve
from .io.base import NullIO
from .bundle import BundleStore
from .blackbox import BlackBox


def parse_args(argv):
    p = argparse.ArgumentParser(prog="controller", description="GC-4 cRIO controller")
    p.add_argument("--listen-host", default="127.0.0.1")
    p.add_argument("--listen-port", type=int, default=7400)
    p.add_argument("--node", default="gse")
    p.add_argument("--scan-hz", type=float, default=100.0)
    p.add_argument("--telemetry-hz", type=float, default=50.0)
    p.add_argument("--io", choices=("plant", "replay", "null", "daqmx"), default="plant")
    p.add_argument("--hardware", default=None, help="for --io daqmx: a hardware file with a crio section")
    p.add_argument("--plant", default=None, help="HOST:PORT of the plant server")
    p.add_argument("--replay", default=None, help="a GC-4 recording (CSV) to play back")
    p.add_argument("--replay-speed", type=float, default=1.0)
    p.add_argument("--replay-loop", action="store_true")
    p.add_argument("--state-dir", default=None)
    p.add_argument("--log-dir", default=None)
    p.add_argument("--token", default=None)
    p.add_argument("--stand-name", default="")
    p.add_argument("--comms", choices=("thread", "process"), default=os.environ.get("CRIO_COMMS", "process"))
    p.add_argument("--rt-priority", type=int, default=rt.DEFAULT_PRIORITY)
    p.add_argument("--no-rt", action="store_true")
    p.add_argument("--gc", choices=("auto", "manual", "keep"), default="auto")
    p.add_argument("--gc-interval", type=float, default=rt.GC_INTERVAL_S)
    p.add_argument("--exit-on-stdin-eof", action="store_true")
    return p.parse_args(argv)


def build_io(args):
    if args.io == "null":
        return NullIO()
    if args.io == "replay":
        if not args.replay:
            raise SystemExit("--io replay needs --replay FILE")
        from .io.replay import ReplayIO
        return ReplayIO(args.replay, speed=args.replay_speed, loop=args.replay_loop)
    if args.io == "daqmx":
        # Lazy: nothing but this backend needs the NI-DAQmx C library.
        from .io import daqmx
        daqmx.require_daqmx()
        if args.hardware:
            return daqmx.DaqmxIO.from_file(args.hardware)
        return daqmx.DaqmxIO()
    if not args.plant:
        raise SystemExit("--io plant needs --plant HOST:PORT")
    from .io.plant import PlantIO
    host, _, port = args.plant.rpartition(":")
    return PlantIO(host or "127.0.0.1", int(port), node=args.node)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    stop = threading.Event()

    def request_stop(*_):
        stop.set()

    signal.signal(signal.SIGINT, request_stop)
    for name in ("SIGTERM", "SIGBREAK"):        # SIGBREAK: Ctrl-Break, Windows
        try:
            signal.signal(getattr(signal, name), request_stop)
        except (ValueError, AttributeError, OSError):
            pass

    io = build_io(args)
    io.start()
    desc = io.describe()
    store = BundleStore(args.state_dir) if args.state_dir else None
    stand = Stand([Valve.from_wire(v) for v in desc["valves"]], time.monotonic, time.time,
                  sensors=desc.get("sensors") or (), io=io, store=store)
    # Boot into the last configuration this controller was given, if it kept one.
    booted_from = stand.load_stored(time.monotonic())

    blackbox = None
    if args.log_dir:
        blackbox = BlackBox(args.log_dir)
        blackbox.start()

    # Ops that must not run in the scan. The log files need only the log
    # directory; the simulator ops need the plant backend (comms.py says where
    # each runs in each mode).
    local_ops = {}
    io_ops = {}
    if blackbox is not None:
        local_ops["log.list"] = blackbox.op_list
        local_ops["log.fetch"] = blackbox.op_fetch
    if args.io == "plant":
        io_ops["sim.set"] = io.sim_set
        io_ops["sim.feedback"] = io.sim_feedback

    def capabilities():
        # `feedback` depends on the wiring for a real backend, and a bundle can
        # change that after startup, so this is asked again then (below).
        caps = list(Stand.caps)
        if io.can_tare:
            caps.append("tare")
        if io.has_feedback:
            caps.append("feedback")
        if blackbox is not None:
            caps.append("blackbox")
        if args.io == "plant":
            caps.append("sim")
        return caps

    rt_state = {}
    policy_box = []

    def rt_report():
        report = dict(rt_state)
        if policy_box:
            report.update(policy_box[0].stats())
        return report

    def status():
        return {"armed": stand.armed, "aborted": stand.aborted, "bundleHash": stand.bundle_hash,
                "bundleSource": booted_from, "sequence": stand.engine.hello_info(),
                "rt": rt_report(), "blackboxFile": blackbox.file if blackbox is not None else None}

    comms = make_comms(
        args.comms,
        {"node": args.node, "stand_name": args.stand_name, "caps": capabilities(),
         "host": args.listen_host, "port": args.listen_port, "token": args.token,
         "log_dir": args.log_dir if blackbox is not None else None},
        status, local_ops, io_ops)
    stand.io_changed = lambda: comms.set_caps(capabilities())
    scan = Scan(io, stand, comms.inbox, comms, hz=args.scan_hz, telemetry_hz=args.telemetry_hz,
                link_info=comms.info, node=args.node, blackbox=blackbox, rt_info=rt_report)
    scan.comms_notes = comms.drain_notes
    try:
        port = comms.start()
    except Exception:
        # Nothing may be left behind: the I/O's threads, the black box.
        io.stop()
        if blackbox is not None:
            blackbox.stop()
        raise

    if args.exit_on_stdin_eof:
        def watch_stdin():
            try:
                while sys.stdin.buffer.read(4096):
                    pass
            except (OSError, ValueError):
                pass
            stop.set()
        threading.Thread(target=watch_stdin, name="stdin-watch", daemon=True).start()

    stand.log("info", "controller %s up: node %s, %d valves, scan %g Hz, io %s, comms %s"
              % (__version__, args.node, len(stand.valves), args.scan_hz, io.name, comms.mode))

    try:
        # Real-time setup last, on this thread, which is the one that scans:
        # every thread above exists already, so none inherited the priority.
        state, policy = rt.setup(args.rt_priority, enabled=not args.no_rt, gc_mode=args.gc,
                                 policy=rt.GcPolicy(args.gc_interval))
        rt_state.update(state)
        if policy is not None:
            policy_box.append(policy)
            scan.gc_policy = policy
        for step in ("sched", "mlock", "gc"):
            line = "real-time %s: %s" % (step, state[step])
            stand.log("warn" if state[step].startswith("failed") else "info", line, "rt")
            sys.stderr.write("controller: %s\n" % line)
        sys.stderr.flush()
        print(json.dumps({"ready": True, "host": args.listen_host, "port": port, "node": args.node,
                          "comms": comms.mode, "commsPid": comms.pid, "rt": rt_state}), flush=True)
        scan.run(stop)
    finally:
        # Leaving the scan means nothing is steering the outputs: every valve
        # to its safe state, written once more, before the I/O closes.
        stand.set_armed(False, "shutdown", time.monotonic())
        stand.safe_all("shutdown", time.monotonic())
        io.write_arm(stand.armed)
        io.write_outputs(stand.outputs)
        time.sleep(0.1)
        comms.stop()
        io.stop()
        if blackbox is not None:
            blackbox.stop()
    return 0


if __name__ == "__main__":
    code = main()
    # Leave without interpreter finalization: with --exit-on-stdin-eof a daemon
    # thread sits in a blocking read of stdin, and finalizing under it can abort
    # the process (exit code != 0 on Windows). main() has already stopped
    # everything that needs stopping, comms process included.
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except (OSError, ValueError):
        pass
    os._exit(code)
