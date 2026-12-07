"""Comms as a separate process (ARCHITECTURE section 4.2), or as threads.

    --comms process   the TCP server runs in a child process, so JSON, sockets
                      and slow peers cannot hold the scan's interpreter lock
    --comms thread    link.py's threads in the scan's own process

Both give the scan the same four things: an `inbox` (queue.Queue of
(conn, request)), an outbox (reply / event / telemetry), info() for the
heartbeat age and a few counters, and drain_notes() for what happened to the
comms side itself. Scan never learns which one it has.

THE PROCESS DESIGN
    Two one-way pipes (multiprocessing, spawn start method, so Windows and
    Linux behave alike). Messages are pickled tuples of plain Python structures:

      scan -> comms   ("reply", cid, msg)   ("event", msg)   ("tel", frame)
                      ("status", dict)   ("caps", list)   ("stop",)
      comms -> scan   ("req", cid, msg)   ("worker", cid, msg)
                      ("info", hbAgeMs, dropped)   ("ready", port, pid)

    `cid` is a connection id; the scan treats it as an opaque `conn`. JSON
    encoding, framing and every socket stay in the child.

    Nothing the scan calls can block:

      * reply() and event() append to a bounded deque (RELIABLE_MAX) and
        return. A thread owned by Outbound pickles and writes. Telemetry goes
        in a one-frame slot, newest wins: a frame the sender has not taken yet
        is replaced and counted in telemetryDropped.
      * The pipe to the child can fill (a stuck child). Then the sender
        thread blocks in the write and only that thread waits.

    THE BOUND ON REPLIES AND EVENTS
    Replies and log events are never dropped to make room, since GC acts on
    them. RELIABLE_MAX messages (2000: at a state event of ~5 kB that is ~10 MB)
    is the most the scan will hold for a child that is not reading. Past it
    the child is declared wedged: it is killed and restarted (below), and the
    message that did not fit is counted in reliableOverflows. Nothing is lost
    that was not already lost with the child, because every connection dies
    with it and GC reconnects and is sent the current state. Memory cannot
    grow without limit and the scan is not delayed.

    The comms side never waits on the scan either, but the other way round is
    allowed: its reader threads block when the inbox (INBOX_MAX) is full,
    which stops reading that peer's socket, which is the right pushback.

WHERE THE DIRECT OPS RUN (ops that must not run in the scan)
    log.list, log.fetch   in the comms process: they read the log directory
                          and nothing else (blackbox.LogFiles). The scan sends
                          the name of the file being written in `status`.
    sim.set, sim.feedback in a worker thread of the scan process: they need
                          the I/O backend's plant connection, which exists only
                          there. The comms process forwards them ("worker").
    The workers are two threads started before the scan thread takes real-time
    priority (threads inherit it), so they stay at normal priority.

HEARTBEATS AND THE COMMANDER
    The child sends ("info", hbAgeMs, dropped) when the commander's heartbeat
    arrives or the commander changes, and once a second. The scan extrapolates
    the age with its own clock from the moment it received it. So when the
    child dies or hangs the age keeps growing and the link-loss policy takes
    over, with no message needed.

IF THE CHILD DIES
    A supervisor thread notices (exit, no message for SILENT_S, pipe broken,
    reliable overflow), notes it (the scan logs the note, so it reaches the
    black box and the event log), kills what is left, waits a back-off
    (0.5 s doubling to 5 s, reset after the child stayed up HEALTHY_S) and
    starts a new child on the same port. The scan never stops: outputs keep
    being written and, with the heartbeats gone, the link-loss policy runs.

IF THE PARENT DIES
    The child exits when its pipe to the parent hits EOF, and also polls
    whether the parent process is alive (the pipe alone is not enough if
    something else inherited the other end).
"""
import collections
import multiprocessing
import os
import pickle
import queue
import signal
import threading
import time

from .link import Link, direct_reply
from .blackbox import LogFiles

RELIABLE_MAX = 2000
INBOX_MAX = 1000
WORKER_QUEUE = 100
TICK_S = 1.0
SILENT_S = 5.0
BACKOFF_S = (0.5, 5.0)
HEALTHY_S = 30.0
READY_TIMEOUT_S = 20.0
STATUS_EVERY_S = 0.1
PICKLE_PROTOCOL = 4


def dumps(obj):
    return pickle.dumps(obj, PICKLE_PROTOCOL)


# ------------------------------------------------------------- scan side ----


class Outbound(object):
    """The scan's end of the pipe to comms: never blocks its caller.

    `send` takes bytes and may block (it is only ever called from this
    object's thread). Tests give it a send that blocks.
    """

    def __init__(self, send, max_reliable=RELIABLE_MAX, name="comms-send"):
        self._send = send
        self.max_reliable = max_reliable
        self._cond = threading.Condition()
        self._reliable = collections.deque()
        self._slot = None
        self._closed = False
        self.telemetry_dropped = 0
        self.reliable_overflows = 0
        self.encode_errors = 0
        self.sent = 0
        self.overflowed = False
        self.failed = False
        self._thread = threading.Thread(target=self._run, name=name, daemon=True)

    def start(self):
        self._thread.start()

    def put_reliable(self, item):
        """Queue a reply or event. False (and the child is to be replaced) if
        the bound is hit."""
        with self._cond:
            if self._closed:
                return False
            if len(self._reliable) >= self.max_reliable:
                self.reliable_overflows += 1
                self.overflowed = True
                return False
            self._reliable.append(item)
            self._cond.notify()
            return True

    def put_telemetry(self, frame):
        with self._cond:
            if self._closed:
                return
            if self._slot is not None:
                self.telemetry_dropped += 1
            self._slot = ("tel", frame)
            self._cond.notify()

    def pending(self):
        with self._cond:
            return len(self._reliable) + (1 if self._slot is not None else 0)

    def close(self):
        with self._cond:
            self._closed = True
            self._cond.notify_all()

    def _run(self):
        while True:
            with self._cond:
                while not self._closed and not self._reliable and self._slot is None:
                    self._cond.wait()
                if self._closed:
                    return
                if self._reliable:
                    item = self._reliable.popleft()
                else:
                    item, self._slot = self._slot, None
            try:
                data = dumps(item)
            except Exception:
                self.encode_errors += 1          # unpicklable: drop it, keep going
                continue
            try:
                self._send(data)
            except (OSError, ValueError, EOFError):
                self.failed = True
                return
            self.sent += 1


class _Gen(object):
    """One incarnation of the comms process, with its pipes and threads."""

    def __init__(self, number):
        self.number = number
        self.proc = None
        self.out = None
        self.rx = None
        self.thread = None
        self.ready = threading.Event()
        self.port = None
        self.pid = None
        self.fatal = None
        self.last_rx = None
        self.started = None
        self.eof = False


class CommsProcess(object):
    mode = "process"

    def __init__(self, cfg, status, worker_ops=None, backoff=BACKOFF_S, max_reliable=RELIABLE_MAX,
                 silent_s=SILENT_S, clock=time.monotonic):
        """
        cfg         node, stand_name, caps, host, port, token, log_dir
        status      callable -> dict for the hello reply (armed, aborted,
                    bundleHash, bundleSource, sequence, rt, blackboxFile);
                    called on the scan thread by tick()
        worker_ops  {op: fn(args) -> (ok, error, extra)} run on a worker
                    thread of THIS process (they need the I/O backend)
        """
        self.cfg = dict(cfg)
        self.port = self.cfg.get("port", 0)
        self.caps = list(self.cfg.get("caps") or [])
        self.status = status
        self.worker_ops = dict(worker_ops or {})
        self.cfg["worker_ops"] = list(self.worker_ops)
        self.backoff = backoff
        self.max_reliable = max_reliable
        self.silent_s = silent_s
        self.clock = clock
        self.inbox = queue.Queue(INBOX_MAX)
        self.restarts = 0
        self._gen = None
        self._gen_no = 0
        self._hb = None                 # (age ms when received, local time received)
        self._child_dropped = 0
        self._tel_dropped_old = 0
        self._overflows_old = 0
        self._notes = collections.deque(maxlen=64)
        self._stopping = threading.Event()
        self._supervisor = None
        self._work = queue.Queue(WORKER_QUEUE)
        self._workers = []
        self._last_status = None
        self._last_tick = 0.0

    # ----------------------------------------------------------- lifecycle ----

    def start(self):
        """Start the child and wait until it listens. Returns the port."""
        for i in range(2):
            t = threading.Thread(target=self._work_loop, name="comms-worker-%d" % i, daemon=True)
            t.start()
            self._workers.append(t)
        gen = self._spawn()
        deadline = self.clock() + READY_TIMEOUT_S
        while not gen.ready.wait(0.05):
            if not gen.proc.is_alive() or self.clock() > deadline:
                if gen.fatal:
                    reason = gen.fatal
                elif not gen.proc.is_alive():
                    reason = "exited with code %s" % (gen.proc.exitcode,)
                else:
                    reason = "did not report ready in %g s" % READY_TIMEOUT_S
                self._teardown(gen)
                raise RuntimeError("comms process failed to start: %s" % reason)
        self.port = gen.port
        self._gen = gen
        self._supervisor = threading.Thread(target=self._supervise, name="comms-supervisor", daemon=True)
        self._supervisor.start()
        return self.port

    def stop(self):
        self._stopping.set()
        if self._supervisor is not None:
            self._supervisor.join(3.0)
        gen, self._gen = self._gen, None
        if gen is not None:
            # Let the last events (the shutdown's own log lines) reach the peers.
            deadline = self.clock() + 0.5
            while gen.out.pending() and not gen.out.failed and self.clock() < deadline:
                time.sleep(0.01)
            gen.out.put_reliable(("stop",))
            time.sleep(0.02)
            if gen.proc is not None:
                gen.proc.join(1.5)
            self._teardown(gen)
        for _ in self._workers:
            try:
                self._work.put_nowait(None)
            except queue.Full:
                pass

    @property
    def pid(self):
        g = self._gen
        return g.pid if g is not None else None

    def _spawn(self):
        ctx = multiprocessing.get_context("spawn")
        self._gen_no += 1
        gen = _Gen(self._gen_no)
        to_child_r, to_child_w = ctx.Pipe(duplex=False)
        from_child_r, from_child_w = ctx.Pipe(duplex=False)
        cfg = dict(self.cfg)
        cfg.update(port=self.port, caps=list(self.caps), first_id=gen.number * 1000000 + 1,
                   bind_retry_s=0.0 if gen.number == 1 else 5.0)
        gen.proc = ctx.Process(target=comms_main, args=(cfg, to_child_r, from_child_w),
                               name="gc-comms", daemon=True)
        gen.proc.start()
        # The child holds its own copies. Closing ours is what makes a dead
        # peer show up as EOF on the other pipe.
        to_child_r.close()
        from_child_w.close()
        gen.rx = from_child_r
        gen.out = Outbound(to_child_w.send_bytes, self.max_reliable)
        gen.out._conn = to_child_w
        gen.out.start()
        gen.started = gen.last_rx = self.clock()
        gen.thread = threading.Thread(target=self._receive, args=(gen,), name="comms-recv", daemon=True)
        gen.thread.start()
        return gen

    def _teardown(self, gen):
        gen.out.close()
        proc = gen.proc
        if proc is not None:
            if proc.is_alive():
                proc.terminate()
                proc.join(1.0)
            if proc.is_alive():
                proc.kill()
                proc.join(1.0)
        for c in (gen.out._conn, gen.rx):
            try:
                c.close()
            except OSError:
                pass
        gen.thread.join(1.0)
        self._tel_dropped_old += gen.out.telemetry_dropped
        self._overflows_old += gen.out.reliable_overflows

    # ----------------------------------------------------------- supervisor ----

    def _note(self, level, message):
        self._notes.append((level, message))

    def drain_notes(self):
        out = []
        while True:
            try:
                out.append(self._notes.popleft())
            except IndexError:
                return out

    def _failure(self, gen):
        if gen.proc is None or not gen.proc.is_alive():
            return "exited with code %s" % (gen.proc.exitcode if gen.proc is not None else None)
        if gen.out.failed or gen.eof:
            return "closed its pipe"
        if gen.out.overflowed:
            return "stopped reading (%d unsent messages)" % self.max_reliable
        if self.clock() - gen.last_rx > self.silent_s:
            return "went silent for %g s" % self.silent_s
        return None

    def _supervise(self):
        delay = self.backoff[0]
        while not self._stopping.is_set():
            gen = self._gen
            why = self._failure(gen) if gen is not None else "has no process"
            if why is None:
                self._stopping.wait(0.1)
                continue
            if gen is not None:
                self._gen = None
                if self.clock() - gen.started >= HEALTHY_S:
                    delay = self.backoff[0]
                self._note("error", "comms process (pid %s) %s: GC cannot connect; restarting in %.1f s"
                           % (gen.pid, why, delay))
                self._teardown(gen)
            if self._stopping.wait(delay):
                return
            delay = min(delay * 2.0, self.backoff[1])
            try:
                new = self._spawn()
                deadline = self.clock() + READY_TIMEOUT_S
                while not new.ready.wait(0.05):
                    if not new.proc.is_alive() or self.clock() > deadline or self._stopping.is_set():
                        raise RuntimeError(new.fatal or "did not become ready")
            except Exception as exc:
                self._note("error", "comms process restart failed: %s" % (exc,))
                try:
                    self._teardown(new)
                except Exception:
                    pass
                continue
            self.restarts += 1
            self._last_status = None            # the new child knows nothing yet
            self._gen = new
            self._note("info", "comms process restarted (pid %s, port %s), restart %d"
                       % (new.pid, new.port, self.restarts))

    # ------------------------------------------------------- from the child ----

    def _receive(self, gen):
        while True:
            try:
                data = gen.rx.recv_bytes()
            except (EOFError, OSError):
                gen.eof = True
                return
            gen.last_rx = self.clock()
            try:
                msg = pickle.loads(data)
            except Exception:
                continue
            kind = msg[0]
            if kind == "req":
                self._put_inbox(gen, (msg[1], msg[2]))
            elif kind == "info":
                if gen is self._gen:
                    self._hb = None if msg[1] is None else (msg[1], self.clock())
                    self._child_dropped = msg[2]
            elif kind == "worker":
                try:
                    self._work.put_nowait((gen, msg[1], msg[2]))
                except queue.Full:
                    gen.out.put_reliable(("reply", msg[1], {"re": msg[2].get("id"), "ok": False,
                                                            "error": "too many simulator requests waiting"}))
            elif kind == "ready":
                gen.port, gen.pid = msg[1], msg[2]
                gen.ready.set()
            elif kind == "fatal":
                gen.fatal = msg[1]

    def _put_inbox(self, gen, item):
        while not gen.out.failed and not gen.eof and not self._stopping.is_set():
            try:
                self.inbox.put(item, timeout=0.25)
                return
            except queue.Full:
                continue

    def _work_loop(self):
        while True:
            job = self._work.get()
            if job is None:
                return
            gen, cid, msg = job
            op = msg.get("op")
            fn = self.worker_ops.get(op)
            if fn is None:
                reply = {"re": msg.get("id"), "ok": False, "error": "unknown op %r" % (op,)}
            else:
                reply = direct_reply(msg.get("id"), op, fn, msg.get("args"))
            gen.out.put_reliable(("reply", cid, reply))

    # ------------------------------------------------- outbox (scan thread) ----

    def reply(self, conn, msg):
        gen = self._gen
        if gen is not None:
            gen.out.put_reliable(("reply", conn, msg))

    def event(self, msg):
        gen = self._gen
        if gen is not None:
            gen.out.put_reliable(("event", msg))

    def telemetry(self, frame):
        gen = self._gen
        if gen is not None:
            gen.out.put_telemetry(frame)

    def set_caps(self, caps):
        self.caps = list(caps)
        gen = self._gen
        if gen is not None:
            gen.out.put_reliable(("caps", self.caps))

    def tick(self):
        """From the scan, each scan: push the hello status when it changed."""
        now = time.monotonic()
        if now - self._last_tick < STATUS_EVERY_S:
            return
        self._last_tick = now
        st = self.status()
        if st != self._last_status:
            gen = self._gen
            if gen is not None and gen.out.put_reliable(("status", st)):
                self._last_status = st

    def info(self):
        hb = self._hb
        age = None if hb is None else round(hb[0] + (self.clock() - hb[1]) * 1000.0, 1)
        gen = self._gen
        tel = self._tel_dropped_old + (gen.out.telemetry_dropped if gen is not None else 0)
        enc = gen.out.encode_errors if gen is not None else 0
        over = self._overflows_old + (gen.out.reliable_overflows if gen is not None else 0)
        return {
            "hbAgeMs": age,
            "droppedFrames": self._child_dropped + tel,
            "comms": {"mode": "process", "pid": self.pid, "restarts": self.restarts,
                      "telemetryDropped": tel, "reliableOverflows": over, "encodeErrors": enc},
        }


class ThreadComms(object):
    """The same interface over Link's threads in this process."""
    mode = "thread"

    def __init__(self, cfg, status, direct_ops):
        self.inbox = queue.Queue()
        self.link = Link(self.inbox, cfg["node"], stand_name=cfg.get("stand_name", ""),
                         caps=cfg.get("caps") or (), host=cfg.get("host", "127.0.0.1"),
                         port=cfg.get("port", 0), token=cfg.get("token"), status=status,
                         direct_ops=direct_ops)
        self.reply = self.link.reply
        self.event = self.link.event
        self.telemetry = self.link.telemetry
        self.pid = None

    def start(self):
        return self.link.start()

    def stop(self):
        self.link.stop()

    def set_caps(self, caps):
        self.link.caps = list(caps)

    def info(self):
        return self.link.info()

    def drain_notes(self):
        return []

    tick = None


def make_comms(mode, cfg, status, local_ops, io_ops):
    """local_ops: ops that touch no backend (the log files). io_ops: ops that
    need the I/O backend. In thread mode all run on link threads; in process
    mode local_ops run in the comms process (from cfg["log_dir"]) and io_ops
    on worker threads of this one."""
    if mode == "process":
        return CommsProcess(cfg, status, worker_ops=io_ops)
    ops = dict(local_ops)
    ops.update(io_ops)
    return ThreadComms(cfg, status, ops)


# ----------------------------------------------------------- child side ----


class _PipeInbox(object):
    def __init__(self, send):
        self._send = send

    def put(self, item):
        conn, msg = item
        self._send(("req", conn.id, msg))

    def put_worker(self, item):
        conn, msg = item
        self._send(("worker", conn.id, msg))


def comms_main(cfg, rx, tx):
    """Entry point of the comms process."""
    try:
        signal.signal(signal.SIGINT, signal.SIG_IGN)   # the parent decides when we stop
    except (ValueError, OSError):
        pass
    send_lock = threading.Lock()
    done = threading.Event()

    def send(obj):
        data = dumps(obj)
        try:
            with send_lock:
                tx.send_bytes(data)
        except (OSError, ValueError):
            done.set()
            raise OSError("pipe to the scan process is closed")

    state = {"status": {}}
    local_ops = {}
    if cfg.get("log_dir"):
        files = LogFiles(cfg["log_dir"], lambda: state["status"].get("blackboxFile"))
        local_ops = {"log.list": files.op_list, "log.fetch": files.op_fetch}

    link = Link(_PipeInbox(send), cfg["node"], stand_name=cfg.get("stand_name", ""),
                caps=cfg.get("caps") or (), host=cfg.get("host", "127.0.0.1"), port=cfg.get("port", 0),
                token=cfg.get("token"), status=lambda: state["status"], direct_ops=local_ops,
                worker_ops=cfg.get("worker_ops", ("sim.set", "sim.feedback")),
                first_id=cfg.get("first_id", 1), bind_retry_s=cfg.get("bind_retry_s", 0.0))

    def send_info():
        i = link.info()
        send(("info", i["hbAgeMs"], i["droppedFrames"]))

    link.on_change = send_info
    try:
        port = link.start()
    except OSError as exc:
        try:
            send(("fatal", "cannot listen on %s:%s: %s" % (link.host, link.port, exc)))
        except OSError:
            pass
        return
    send(("ready", port, os.getpid()))

    def ticker():
        while not done.wait(TICK_S):
            try:
                send_info()
            except OSError:
                return

    def watch_parent():
        parent = multiprocessing.parent_process()
        while not done.wait(0.5):
            if parent is not None and not parent.is_alive():
                os._exit(0)

    for fn, name in ((ticker, "tick"), (watch_parent, "parent-watch")):
        threading.Thread(target=fn, name=name, daemon=True).start()
    send_info()

    try:
        while not done.is_set():
            try:
                msg = pickle.loads(rx.recv_bytes())
            except (EOFError, OSError):
                break                      # the scan process is gone
            kind = msg[0]
            if kind == "reply":
                conn = link.conn(msg[1])
                if conn is not None:
                    link.reply(conn, msg[2])
            elif kind == "event":
                link.event(msg[1])
            elif kind == "tel":
                link.telemetry(msg[1])
            elif kind == "status":
                state["status"] = msg[1]
            elif kind == "caps":
                link.caps = list(msg[1])
            elif kind == "stop":
                time.sleep(0.1)            # let the writers flush the last messages
                break
    finally:
        done.set()
        link.stop()
