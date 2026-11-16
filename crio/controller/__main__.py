"""Entry point:  python -m controller   (run from the crio/ directory)

    --listen-host / --listen-port   where GC connects (default 127.0.0.1:7400)
    --node                          this controller's node id (default gse)
    --scan-hz                       scan rate (default 100)
    --telemetry-hz                  telemetry frames per second (default 50)
    --io                            I/O backend: plant | replay | null
    --plant HOST:PORT               the plant server, for --io plant
    --replay FILE                   a GC-4 recording to play back, for --io replay
    --replay-speed N                play it N times faster than real time
    --replay-loop                   start again at the end instead of holding
    --state-dir DIR                 where the activated configuration is kept,
                                    so the controller boots into it without GC
    --log-dir DIR                   where black-box logs are written
    --token                         shared secret GC must present in hello
    --stand-name                    reported in hello
    --exit-on-stdin-eof             exit when stdin closes. Used when GC spawns
                                    this as a child (--driver=crio-sim), so a
                                    GC that dies hard cannot leave it running.
                                    Never set on a real cRIO.

Prints one JSON line on stdout once it is listening:
    {"ready": true, "host": "127.0.0.1", "port": 7400, "node": "gse"}
"""
import argparse
import json
import queue
import signal
import sys
import threading
import time

from . import __version__
from .link import Link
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
    p.add_argument("--io", choices=("plant", "replay", "null"), default="plant")
    p.add_argument("--plant", default=None, help="HOST:PORT of the plant server")
    p.add_argument("--replay", default=None, help="a GC-4 recording (CSV) to play back")
    p.add_argument("--replay-speed", type=float, default=1.0)
    p.add_argument("--replay-loop", action="store_true")
    p.add_argument("--state-dir", default=None)
    p.add_argument("--log-dir", default=None)
    p.add_argument("--token", default=None)
    p.add_argument("--stand-name", default="")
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
    try:
        signal.signal(signal.SIGTERM, request_stop)
    except (ValueError, AttributeError):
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

    inbox = queue.Queue()
    # Ops answered on a comms thread, not the scan: they never touch the stand
    # and may wait on a socket or the disk.
    direct_ops = {}
    caps = list(Stand.caps)
    if io.can_tare:
        caps.append("tare")
    if io.has_feedback:
        caps.append("feedback")
    if blackbox is not None:
        caps.append("blackbox")
        direct_ops["log.list"] = blackbox.op_list
        direct_ops["log.fetch"] = blackbox.op_fetch
    if args.io == "plant":
        caps.append("sim")
        direct_ops["sim.set"] = io.sim_set
        direct_ops["sim.feedback"] = io.sim_feedback
    link = Link(
        inbox, args.node, stand_name=args.stand_name, caps=caps,
        host=args.listen_host, port=args.listen_port, token=args.token,
        status=lambda: {"armed": stand.armed, "aborted": stand.aborted, "bundleHash": stand.bundle_hash,
                        "bundleSource": booted_from, "sequence": stand.engine.hello_info()},
        direct_ops=direct_ops,
    )
    scan = Scan(io, stand, inbox, link, hz=args.scan_hz, telemetry_hz=args.telemetry_hz,
                link_info=link.info, node=args.node, blackbox=blackbox)
    port = link.start()

    if args.exit_on_stdin_eof:
        def watch_stdin():
            try:
                while sys.stdin.buffer.read(4096):
                    pass
            except (OSError, ValueError):
                pass
            stop.set()
        threading.Thread(target=watch_stdin, name="stdin-watch", daemon=True).start()

    stand.log("info", "controller %s up: node %s, %d valves, scan %g Hz, io %s"
              % (__version__, args.node, len(stand.valves), args.scan_hz, io.name))
    print(json.dumps({"ready": True, "host": args.listen_host, "port": port, "node": args.node}), flush=True)

    try:
        scan.run(stop)
    finally:
        # Leaving the scan means nothing is steering the outputs: every valve
        # to its safe state, written once more, before the I/O closes.
        stand.set_armed(False, "shutdown", time.monotonic())
        stand.safe_all("shutdown", time.monotonic())
        io.write_arm(stand.armed)
        io.write_outputs(stand.outputs)
        time.sleep(0.1)
        link.stop()
        io.stop()
        if blackbox is not None:
            blackbox.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
