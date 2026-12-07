"""A load generator standing in for GC: connects, says hello, sends heartbeats
at 5 Hz (PROTOCOL section 5), reads every telemetry frame and decodes it.

    python -m controller.loadgen --port 7400 --seconds 60 [--role monitor]

Prints one JSON line when done: frames received, frames missed (gaps in
`seq`), the longest gap between frames and the bytes read. Used by
controller.bench --clients; it is a separate process so that its own work does
not compete with the scan for the interpreter lock.
"""
import argparse
import json
import socket
import sys
import time


def run(host, port, seconds, role="commander", hb_hz=5.0):
    sock = socket.create_connection((host, port), timeout=5.0)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def send(msg):
        sock.sendall((json.dumps(msg) + "\n").encode("utf-8"))

    send({"op": "hello", "id": 1, "args": {"proto": 1, "role": role, "client": "loadgen"}})
    t_end = time.monotonic() + seconds
    next_hb = time.monotonic()
    buf = b""
    frames = missed = nbytes = 0
    last_seq = None
    last_frame = None
    longest_gap = 0.0
    while True:
        now = time.monotonic()
        if now >= t_end:
            break
        if role == "commander" and now >= next_hb:
            send({"op": "hb"})
            next_hb += 1.0 / hb_hz
        sock.settimeout(max(0.001, min(next_hb, t_end) - time.monotonic()))
        try:
            chunk = sock.recv(65536)
        except socket.timeout:
            continue
        except OSError:
            break
        if not chunk:
            break
        nbytes += len(chunk)
        buf += chunk
        while True:
            nl = buf.find(b"\n")
            if nl < 0:
                break
            line, buf = buf[:nl], buf[nl + 1:]
            msg = json.loads(line.decode("utf-8"))
            if msg.get("ev") == "telemetry":
                frames += 1
                t = time.monotonic()
                if last_frame is not None:
                    longest_gap = max(longest_gap, t - last_frame)
                last_frame = t
                seq = msg.get("seq")
                if last_seq is not None and seq is not None and seq > last_seq + 1:
                    missed += seq - last_seq - 1
                last_seq = seq
    sock.close()
    return {"role": role, "frames": frames, "missed": missed,
            "longestGapMs": round(longest_gap * 1000.0, 1), "bytes": nbytes}


def drop_realtime():
    """Back to the ordinary scheduler. The benchmark starts these clients after
    it has made itself SCHED_FIFO, and a child inherits that; the real GC
    clients are on another machine and compete with nothing."""
    import os
    try:
        os.sched_setscheduler(0, os.SCHED_OTHER, os.sched_param(0))
    except (AttributeError, OSError, ValueError):
        pass                    # not Linux, or already ordinary: nothing to undo


def main(argv=None):
    drop_realtime()
    p = argparse.ArgumentParser(prog="controller.loadgen")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, required=True)
    p.add_argument("--seconds", type=float, default=10.0)
    p.add_argument("--role", choices=("commander", "monitor"), default="commander")
    p.add_argument("--hb-hz", type=float, default=5.0)
    a = p.parse_args(sys.argv[1:] if argv is None else argv)
    print(json.dumps(run(a.host, a.port, a.seconds, a.role, a.hb_hz)), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
