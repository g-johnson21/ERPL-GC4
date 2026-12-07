"""Shared test scaffolding: a controller stack on a loopback port, and a client."""
import json
import queue
import socket
import threading
import time

from controller.io.base import IOBackend, Inputs
from controller.link import Link
from controller.scan import Scan
from controller.stand import Stand, Valve


class FakeClock(object):
    def __init__(self, t=1000.0):
        self.t = t

    def __call__(self):
        return self.t

    def sleep(self, d):
        self.t += d


class RecordingIO(IOBackend):
    """Backend that records what the scan wrote and serves fixed readings."""
    name = "recording"

    def __init__(self, readings=None, sensors=()):
        self.readings = readings if readings is not None else {}
        self.sensors = list(sensors)
        self.writes = []

    def read_inputs(self):
        return Inputs(readings=dict(self.readings))

    def write_outputs(self, outputs):
        self.writes.append(dict(outputs))


def make_valves():
    return [
        Valve("SV-VENT", "open", requires_arm=False, normally_open=True),
        Valve("SV-PRESS", "closed", requires_arm=True),
        Valve("SV-IGN", "closed", requires_arm=True, momentary=True, momentary_ms=100),
    ]


class Stack(object):
    """A real Link + Scan + Stand on 127.0.0.1, scan running in a thread."""

    def __init__(self, scan_hz=200, telemetry_hz=100, io=None, **link_kwargs):
        self.stand = Stand(make_valves(), time.monotonic, time.time)
        self.inbox = queue.Queue()
        self.io = io or RecordingIO(readings={"PT1": 12.5})
        self.link = Link(self.inbox, "gse", stand_name="Test", caps=list(Stand.caps),
                         port=0, status=lambda: {"armed": self.stand.armed}, **link_kwargs)
        self.scan = Scan(self.io, self.stand, self.inbox, self.link, hz=scan_hz,
                         telemetry_hz=telemetry_hz, link_info=self.link.info)
        self.stop = threading.Event()
        self.port = self.link.start()
        self.thread = threading.Thread(target=self.scan.run, args=(self.stop,), daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        self.thread.join(2)
        self.link.stop()


class Client(object):
    def __init__(self, port, timeout=3.0):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.buf = b""
        self.timeout = timeout

    def send_raw(self, data):
        self.sock.sendall(data)

    def send(self, msg):
        self.sock.sendall((json.dumps(msg) + "\n").encode("utf-8"))

    def recv(self, timeout=None):
        """Next message, or None on timeout / close."""
        deadline = time.monotonic() + (timeout if timeout is not None else self.timeout)
        while b"\n" not in self.buf:
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            self.sock.settimeout(left)
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                return None
            except OSError:
                return None
            if not chunk:
                return None
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line.decode("utf-8"))

    def recv_until(self, pred, timeout=3.0):
        """Skip messages until one satisfies pred; None if none does in time."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            m = self.recv(max(0.05, deadline - time.monotonic()))
            if m is None:
                return None
            if pred(m):
                return m
        return None

    def hello(self, role="commander", proto=1, **extra):
        args = {"proto": proto, "role": role, "client": "test"}
        args.update(extra)
        self.send({"op": "hello", "id": 1, "args": args})
        return self.recv_until(lambda m: m.get("re") == 1)

    def request(self, op, args=None, rid=2, src="test"):
        self.send({"op": op, "id": rid, "src": src, "args": args or {}})
        return self.recv_until(lambda m: m.get("re") == rid)

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass
