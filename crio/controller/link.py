"""The GC link: a TCP server speaking docs/crio/PROTOCOL.md (version 1).

Framing is one JSON object per line, UTF-8, `\\n` terminated, TCP_NODELAY on.
The controller listens and GC connects.

WHAT RUNS WHERE
    A thread accepts connections; each connection has a reader thread and a
    writer thread. None of them touches stand state. Requests that need the
    stand go into `inbox` for the scan to take (scan.py); everything the scan
    wants to send arrives through reply() / event() / telemetry(), which only
    append to a bounded in-memory queue and return. So the network cannot slow
    the scan, however slow or dead the peer is.

    In ARCHITECTURE section 4.2 this side is a separate, normal-priority
    PROCESS (comms.py: `--comms process`). With `--comms thread` it is threads
    of the scan's own process. Link is the same code either way; comms.py
    gives it a pipe to the scan process instead of a queue and an outbox.

PER-CONNECTION QUEUES
    Replies, log events and state events go in an unbounded-in-practice
    reliable queue (the connection is dropped if a peer lets it grow past
    MAX_RELIABLE: a peer that far behind is not reading). Telemetry goes in a
    small bounded deque, newest wins: when it is full the OLDEST frame is
    dropped and counted, and the count is reported back in the frame's
    link.droppedFrames. The writer sends reliable messages first.

ROLES
    `commander` or `monitor`. There is one commander. A second one is refused
    while the first one's heartbeat is alive; if the first has gone quiet (a
    half-open connection after a cable pull, say) the new one takes over and
    the old connection is closed. Monitors receive telemetry and events and
    may send nothing but hello and hb.
"""
import collections
import json
import socket
import threading
import time

from . import PROTO, __version__

MAX_LINE = 16 * 1024 * 1024        # bundles will be large; a runaway line is not
MAX_RELIABLE = 5000
TELEMETRY_DEPTH = 4
SEND_TIMEOUT_S = 5.0
# How long a commander's heartbeat counts as alive when deciding whether a
# second commander may displace it. Matches the default linkLoss.afterMs.
HB_ALIVE_S = 2.0


def encode(msg):
    return (json.dumps(msg, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")


def direct_reply(rid, op, fn, args):
    """Run a direct op and build its reply. A backend bug must not kill the
    caller: it becomes an ok:false reply."""
    try:
        ok, err, extra = fn(args if isinstance(args, dict) else {})
    except Exception as exc:
        ok, err, extra = False, "%s failed: %s" % (op, exc), {}
    reply = {"re": rid, "ok": bool(ok)}
    if not ok:
        reply["error"] = err
    reply.update(extra or {})
    return reply


def _json_safe(msg):
    """json.dumps with allow_nan=False refuses NaN; a sensor glitch must not
    kill a connection, so non-finite floats become null."""
    if isinstance(msg, float):
        return msg if msg == msg and msg not in (float("inf"), float("-inf")) else None
    if isinstance(msg, dict):
        return dict((k, _json_safe(v)) for k, v in msg.items())
    if isinstance(msg, (list, tuple)):
        return [_json_safe(v) for v in msg]
    return msg


class Conn(object):
    def __init__(self, cid, sock, addr):
        self.id = cid
        self.sock = sock
        self.addr = addr
        self.role = None            # set by hello
        self.client = None
        self.closed = False
        self.cond = threading.Condition()
        self.reliable = collections.deque()
        self.telemetry = collections.deque(maxlen=TELEMETRY_DEPTH)
        self.dropped = 0

    def put_reliable(self, msg):
        with self.cond:
            if self.closed:
                return False
            if len(self.reliable) >= MAX_RELIABLE:
                self.closed = True
                self.cond.notify()
                return False
            self.reliable.append(msg)
            self.cond.notify()
            return True

    def put_telemetry(self, frame):
        with self.cond:
            if self.closed:
                return
            if len(self.telemetry) == self.telemetry.maxlen:
                self.dropped += 1          # deque drops the oldest on append
            self.telemetry.append(frame)
            self.cond.notify()

    def next_out(self):
        """Block for the next message to send, reliable first; None when closed."""
        with self.cond:
            while not self.closed and not self.reliable and not self.telemetry:
                self.cond.wait(0.5)
            if self.closed:
                return None
            if self.reliable:
                return self.reliable.popleft()
            return self.telemetry.popleft()

    def close(self):
        with self.cond:
            self.closed = True
            self.cond.notify_all()
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


class Link(object):
    def __init__(self, inbox, node, stand_name="", caps=(), host="127.0.0.1", port=7400,
                 token=None, status=None, direct_ops=None, clock=time.monotonic, wall=time.time,
                 worker_ops=(), on_change=None, first_id=1, bind_retry_s=0.0):
        """
        inbox       queue.Queue the scan reads (conn, msg) pairs from
        node        this controller's node id, returned in hello
        status      callable -> dict with armed/aborted, for the hello reply
        direct_ops  {op: fn(args) -> (ok, error, extra)} run on the reader
                    thread instead of the scan (sim.set: it never touches the
                    stand and may wait on the plant)
        """
        self.inbox = inbox
        self.node = node
        self.stand_name = stand_name
        self.caps = list(caps)
        self.host = host
        self.port = port
        self.token = token
        self.status = status or (lambda: {})
        self.direct_ops = dict(direct_ops or {})
        self.worker_ops = frozenset(worker_ops)
        self.on_change = on_change
        self.bind_retry_s = bind_retry_s
        self.clock = clock
        self.wall = wall
        self.started = clock()

        self._lock = threading.Lock()
        self._conns = {}
        self._next_id = first_id
        self._commander = None
        self._hb_last = None            # monotonic time of the commander's last hb/hello
        self._dropped_closed = 0        # drops from connections that have since closed
        self._server = None
        self._stopping = False
        self._threads = []

    # ------------------------------------------------------------ server ----

    def start(self):
        deadline = self.clock() + self.bind_retry_s
        while True:
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                srv.bind((self.host, self.port))
                break
            except OSError:
                srv.close()
                if self.clock() >= deadline:
                    raise
                time.sleep(0.1)
        srv.listen(8)
        self._server = srv
        self.port = srv.getsockname()[1]
        t = threading.Thread(target=self._accept_loop, name="link-accept", daemon=True)
        t.start()
        self._threads.append(t)
        return self.port

    def stop(self):
        self._stopping = True
        if self._server is not None:
            try:
                self._server.close()
            except OSError:
                pass
        with self._lock:
            conns = list(self._conns.values())
        for c in conns:
            c.close()

    def _accept_loop(self):
        while not self._stopping:
            try:
                sock, addr = self._server.accept()
            except OSError:
                return
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.settimeout(SEND_TIMEOUT_S)
            with self._lock:
                cid = self._next_id
                self._next_id += 1
                conn = Conn(cid, sock, addr)
                self._conns[cid] = conn
            for target, name in ((self._read_loop, "rd"), (self._write_loop, "wr")):
                t = threading.Thread(target=target, args=(conn,), name="link-%s-%d" % (name, cid), daemon=True)
                t.start()

    def _drop(self, conn):
        conn.close()
        with self._lock:
            if self._conns.pop(conn.id, None) is not None:
                self._dropped_closed += conn.dropped
            was_commander = self._commander is conn
            if was_commander:
                self._commander = None
                self._hb_last = None
        if was_commander:
            self._changed()

    def _changed(self):
        if self.on_change is not None:
            try:
                self.on_change()
            except Exception:
                pass

    def conn(self, cid):
        with self._lock:
            return self._conns.get(cid)

    # ------------------------------------------------------------ writer ----

    def _write_loop(self, conn):
        try:
            while True:
                msg = conn.next_out()
                if msg is None:
                    break
                try:
                    data = encode(msg)
                except ValueError:
                    data = encode(_json_safe(msg))
                # sendall may block on a peer that is not reading. It blocks
                # THIS thread only; the scan keeps filling the bounded queue.
                conn.sock.sendall(data)
        except OSError:
            pass
        finally:
            self._drop(conn)

    # ------------------------------------------------------------ reader ----

    def _read_loop(self, conn):
        buf = b""
        # The reader must not time out waiting for a quiet peer; only sends do.
        conn.sock.settimeout(None)
        try:
            while True:
                chunk = conn.sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while True:
                    nl = buf.find(b"\n")
                    if nl < 0:
                        if len(buf) > MAX_LINE:
                            conn.put_reliable({"re": None, "ok": False, "error": "line too long"})
                            return
                        break
                    line, buf = buf[:nl], buf[nl + 1:]
                    if line.strip():
                        self._handle_line(conn, line)
        except OSError:
            pass
        finally:
            self._drop(conn)

    def _handle_line(self, conn, line):
        try:
            msg = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            conn.put_reliable({"re": None, "ok": False, "error": "invalid JSON"})
            return
        if not isinstance(msg, dict):
            conn.put_reliable({"re": None, "ok": False, "error": "a message must be a JSON object"})
            return
        self.handle(conn, msg)

    # ---------------------------------------------------------- dispatch ----

    def handle(self, conn, msg):
        """One request from one connection. Public so tests can drive it."""
        op = msg.get("op")
        rid = msg.get("id")

        if op == "hello":
            self._hello(conn, rid, msg.get("args"))
            return
        if conn.role is None:
            conn.put_reliable({"re": rid, "ok": False, "error": "send hello first"})
            return
        if op == "hb":
            # No reply. Only the commander's heartbeat feeds the watchdog.
            if conn is self._commander:
                self._hb_last = self.clock()
                self._changed()
            return
        if conn.role != "commander":
            conn.put_reliable({"re": rid, "ok": False,
                               "error": "monitor connections cannot send %r" % (op,)})
            return

        args = msg.get("args")
        if op in self.direct_ops:
            conn.put_reliable(direct_reply(rid, op, self.direct_ops[op], args))
            return
        if op in self.worker_ops:
            self.inbox.put_worker((conn, msg))
            return

        # Everything else is the scan's business, including telling the client
        # an op is unknown: the stand owns the list of what it implements.
        self.inbox.put((conn, msg))

    def _hello(self, conn, rid, args):
        def refuse(error, close=False):
            conn.put_reliable({"re": rid, "ok": False, "error": error})
            if close:
                # Let the writer flush the refusal before the socket goes.
                threading.Timer(0.2, conn.close).start()

        if not isinstance(args, dict):
            return refuse("hello needs args {proto, role, client, token}")
        if args.get("proto") != PROTO:
            return refuse(
                "protocol mismatch: this controller speaks proto %d, the client sent proto %r"
                % (PROTO, args.get("proto")), close=True)
        role = args.get("role", "commander")
        if role not in ("commander", "monitor"):
            return refuse('role must be "commander" or "monitor"')
        if self.token and args.get("token") != self.token:
            return refuse("bad token", close=True)

        stale = None
        with self._lock:
            if role == "commander":
                cur = self._commander
                if cur is not None and cur is not conn:
                    alive = self._hb_last is not None and (self.clock() - self._hb_last) < HB_ALIVE_S
                    if alive:
                        return refuse("a commander is already connected (its heartbeat is alive)")
                    stale = cur
                self._commander = conn
                self._hb_last = self.clock()
            conn.role = role
            conn.client = args.get("client")
        if stale is not None:
            stale.close()
        if role == "commander":
            self._changed()

        st = self.status() or {}
        result = {
            "proto": PROTO,
            "controller": __version__,
            "stand": self.stand_name,
            "node": self.node,
            "caps": list(self.caps),
            "bundleHash": st.get("bundleHash"),
            # "active" or "previous" when it booted from its own disk; null
            # when the configuration (if any) came from GC this session.
            "bundleSource": st.get("bundleSource"),
            "armed": bool(st.get("armed", False)),
            "aborted": bool(st.get("aborted", False)),
            "sequence": st.get("sequence"),
            "uptimeS": round(self.clock() - self.started, 1),
            "time": self.wall(),
            "role": role,
        }
        if st.get("rt") is not None:
            result["rt"] = st["rt"]          # additive: real-time setup state
        conn.put_reliable({"re": rid, "ok": True, "result": result})
        # Ask the scan to send this connection the current state straight away.
        self.inbox.put((conn, {"op": "_hello"}))

    # ------------------------------------------------- outbox (from scan) ----

    def reply(self, conn, msg):
        conn.put_reliable(msg)

    def event(self, msg):
        for c in self._ready_conns():
            c.put_reliable(msg)

    def telemetry(self, frame):
        for c in self._ready_conns():
            c.put_telemetry(frame)

    def _ready_conns(self):
        with self._lock:
            return [c for c in self._conns.values() if c.role is not None]

    # ------------------------------------------------------------- stats ----

    def info(self):
        """For the scan's telemetry frames: heartbeat age and dropped frames."""
        with self._lock:
            hb = self._hb_last
            dropped = self._dropped_closed + sum(c.dropped for c in self._conns.values())
        age = None if hb is None else round((self.clock() - hb) * 1000.0, 1)
        return {"hbAgeMs": age, "droppedFrames": dropped}
