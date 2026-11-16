"""Simulated I/O: the `plant` backend.

Talks to GC's server/crio/plant-server.js, which wraps the existing JS physics
simulators. The controller sends valve states and receives sensor readings;
the protocol is documented at the top of plant-server.js.

NEVER BLOCKS THE SCAN
    A reader thread keeps the newest readings frame; a writer thread sends the
    newest output image. read_inputs() and write_outputs() only swap those two
    slots, which is the same shape a real module driver has (a slow read runs
    on its own thread and publishes its latest value).

STALENESS
    A reading older than STALE_S is not reported, and `invalid` says why. That
    is what an unplugged module looks like on the real thing, and it keeps a
    dead plant from showing frozen numbers.
"""
import json
import socket
import sys
import threading
import time

from .base import IOBackend, Inputs, Tares

STALE_S = 1.0
# The simulated coil: what the feedback card would read. An energized coil
# draws COIL_A; current builds over COIL_RISE_S rather than instantly, so the
# feedback check's settling time is exercised and not just assumed.
COIL_A = 0.5
COIL_RISE_S = 0.05
RESEND_S = 0.25         # the output image is re-sent this often even if unchanged
CONNECT_TIMEOUT_S = 10.0


class PlantIO(IOBackend):
    name = "plant"
    can_tare = True
    has_feedback = True

    def __init__(self, host, port, node="gse", clock=time.monotonic):
        self.host = host
        self.port = int(port)
        self.node = node
        self.clock = clock

        self._sock = None
        self._desc = None
        self._lock = threading.Lock()
        self._readings = {}
        self._bad = {}
        self._extra = {}
        self._rx_at = None
        self._connected = False
        self._detail = "not started"

        self._arm = False                   # the ARM relay output, as last written
        self._out = None                    # newest output image, until sent
        self._last_image = None             # newest image actually sent
        self._out_event = threading.Event()
        self._pending = {}                  # request id -> [event, reply]
        self._next_id = 1
        self._stop = threading.Event()
        self._threads = []

        self._tares = Tares()
        self._coil = {}                     # valve id -> [energized, since]
        self._normally_open = {}            # valve id -> bool, from the plant's valve table
        self._stuck = {}                    # valve id -> forced amps (sim.feedback), for fault drills

    # ----------------------------------------------------------- lifecycle ----

    def start(self):
        deadline = self.clock() + CONNECT_TIMEOUT_S
        last = None
        while self.clock() < deadline:
            try:
                self._connect()
                break
            except (OSError, ValueError, KeyError) as exc:
                last = exc
                sys.stderr.write("plant connect attempt failed: %r\n" % (exc,))
                sys.stderr.flush()
                time.sleep(0.2)
        else:
            raise RuntimeError("plant server at %s:%d did not answer: %s" % (self.host, self.port, last))
        for target, name in ((self._reader, "plant-rd"), (self._writer, "plant-wr")):
            t = threading.Thread(target=target, name=name, daemon=True)
            t.start()
            self._threads.append(t)

    def _connect(self):
        sock = socket.create_connection((self.host, self.port), timeout=2.0)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        sock.sendall(self._enc({"op": "hello", "id": 0,
                                "args": {"node": self.node, "client": "controller"}}))
        f = sock.makefile("rb")
        try:
            # The reply to hello is the first line with a "re"; anything the
            # plant sent ahead of it is skipped, not mistaken for a refusal.
            reply = None
            for _ in range(50):
                line = f.readline()
                if not line:
                    raise OSError("plant closed during hello")
                msg = json.loads(line.decode("utf-8"))
                if "re" in msg:
                    reply = msg
                    break
            if reply is None:
                raise ValueError("no hello reply from the plant")
            if not reply.get("ok"):
                raise ValueError("plant refused hello: %s" % (reply.get("error"),))
        except Exception:
            # Close the attempt's socket now. Left to the garbage collector it
            # stays open while the exception's traceback is alive, and the
            # plant sees a second controller.
            f.close()
            sock.close()
            raise
        sock.settimeout(None)
        self._sock = sock
        self._file = f
        self._desc = reply["result"]
        self._normally_open = dict((v["id"], bool(v.get("normallyOpen"))) for v in self._desc.get("valves", []))
        with self._lock:
            self._connected = True
            self._detail = "%s plant at %s:%d" % (self._desc.get("plant", "plant"), self.host, self.port)

    def stop(self):
        self._stop.set()
        self._out_event.set()
        try:
            if self._sock is not None:
                self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            if self._sock is not None:
                self._sock.close()
        except OSError:
            pass

    @staticmethod
    def _enc(msg):
        return (json.dumps(msg, separators=(",", ":")) + "\n").encode("utf-8")

    # ------------------------------------------------------------- threads ----

    def _reader(self):
        try:
            for line in self._file:
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                except ValueError:
                    continue
                if msg.get("ev") == "readings":
                    raw = msg.get("readings") or {}
                    # JSON has no NaN: the plant sends null for a channel the
                    # model has no value for, and that is an invalid reading.
                    good = dict((k, v) for k, v in raw.items()
                                if isinstance(v, (int, float)) and not isinstance(v, bool))
                    bad = dict((k, "no value from the plant") for k, v in raw.items() if k not in good)
                    with self._lock:
                        self._readings = good
                        self._bad = bad
                        self._extra = {"sim": msg["sim"]} if msg.get("sim") else {}
                        self._rx_at = self.clock()
                elif "re" in msg:
                    slot = self._pending.get(msg["re"])
                    if slot:
                        slot[1] = msg
                        slot[0].set()
        except (OSError, ValueError):
            pass
        finally:
            with self._lock:
                self._connected = False
                self._detail = "plant link down"
            # Wake any sim.set waiting on a reply that will never come.
            for slot in list(self._pending.values()):
                slot[0].set()

    def _writer(self):
        last_sent = 0.0
        while not self._stop.is_set():
            self._out_event.wait(RESEND_S)
            self._out_event.clear()
            if self._stop.is_set():
                return
            with self._lock:
                image = self._out
                self._out = None
            now = self.clock()
            if image is None:
                if now - last_sent < RESEND_S:
                    continue
                image = self._last_image
                if image is None:
                    continue
            self._last_image = image
            try:
                self._sock.sendall(self._enc({"op": "valves", "args": {"valves": image[0], "arm": image[1]}}))
                last_sent = now
            except OSError:
                return

    # ------------------------------------------------------------ interface ----

    def describe(self):
        return {"valves": self._desc.get("valves", []), "sensors": self._desc.get("sensors", [])}

    def read_inputs(self):
        with self._lock:
            rx, readings, bad = self._rx_at, self._readings, self._bad
            extra, up = self._extra, self._connected
        if not up:
            why = "plant link down"
        elif rx is None:
            why = "no data from the plant yet"
        elif self.clock() - rx > STALE_S:
            why = "no data from the plant for %.1f s" % (self.clock() - rx)
        else:
            return Inputs(readings=self._tares.apply(readings), invalid=dict(bad), extra=dict(extra),
                          feedback=self._feedback())
        sensors = (self._desc or {}).get("sensors", [])
        return Inputs(readings={}, invalid=dict((s, why) for s in sensors), extra=dict(extra),
                      feedback=self._feedback())

    def _feedback(self):
        """Simulated coil currents, from the output image last written."""
        now = self.clock()
        out = {}
        for vid, (on, since) in self._coil.items():
            if vid in self._stuck and self._arm:
                out[vid] = self._stuck[vid]
                continue
            frac = min(1.0, (now - since) / COIL_RISE_S) if COIL_RISE_S > 0 else 1.0
            out[vid] = COIL_A * frac if on else COIL_A * (1.0 - frac)
        return out

    def tare(self, ids, clear):
        with self._lock:
            raw = dict(self._readings)
        return self._tares.tare(ids, clear, raw)

    def tare_status(self):
        offsets = self._tares.offsets
        return dict((s, offsets.get(s, 0.0)) for s in (self._desc or {}).get("sensors", []))

    def sim_feedback(self, args):
        """sim.feedback {valve, amps | null}: force one valve's measured coil
        current, to drill the feedback fault. Plant backend only."""
        vid = args.get("valve")
        if vid not in self._coil and vid not in self._normally_open:
            return False, 'unknown valve "%s"' % (vid,), {}
        amps = args.get("amps")
        if amps is None:
            self._stuck.pop(vid, None)
        elif isinstance(amps, (int, float)) and not isinstance(amps, bool):
            self._stuck[vid] = float(amps)
        else:
            return False, "amps must be a number, or null to release", {}
        return True, None, {"valve": vid, "amps": amps}

    def write_arm(self, armed):
        self._arm = bool(armed)
        self.arm_output = self._arm

    def write_outputs(self, outputs):
        now = self.clock()
        for vid, state in outputs.items():
            # Without the ARM relay there is no power: no coil is energized
            # (zero current), whatever the image says, and the plant is told
            # the same through `arm`.
            on = self._arm and state == ("closed" if self._normally_open.get(vid) else "open")
            cur = self._coil.get(vid)
            if cur is None:
                # First sight of this valve: already settled, not mid-rise.
                self._coil[vid] = [on, now - COIL_RISE_S]
            elif cur[0] != on:
                self._coil[vid] = [on, now]
        for vid in [v for v in self._coil if v not in outputs]:
            del self._coil[vid]
        # A copy: the scan keeps mutating its own image. Sent with the relay state.
        image = (dict(outputs), self._arm)
        with self._lock:
            if image != self._last_image or self._out is not None:
                self._out = image
                self._out_event.set()

    def status(self):
        with self._lock:
            return {"connected": self._connected, "detail": self._detail}

    def sim_set(self, args):
        with self._lock:
            rid = self._next_id
            self._next_id += 1
        slot = [threading.Event(), None]
        self._pending[rid] = slot
        try:
            try:
                self._sock.sendall(self._enc({"op": "sim.set", "id": rid, "args": args}))
            except OSError as exc:
                return False, "plant link down: %s" % exc, {}
            if not slot[0].wait(2.0) or slot[1] is None:
                return False, "the plant did not answer sim.set", {}
            reply = slot[1]
            extra = dict((k, v) for k, v in reply.items() if k not in ("re", "ok", "error"))
            return bool(reply.get("ok")), reply.get("error"), extra
        finally:
            self._pending.pop(rid, None)
