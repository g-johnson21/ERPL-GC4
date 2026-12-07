"""The scan loop: one fixed-period cycle, the same order every time.

    1. INPUTS    take the newest sample of every channel into the input image
    2. SAFETY    the link watchdog and stand-wide trips; toward safe only
    3. BLOCKS    bang-bang regulators
    4. SCRIPTS   cyclic rules and sequences (script/engine.py)
    5. GATE      requests from GC and housekeeping commands, each through
                 Stand.gate()
    6. OUTPUTS   write the output image
    7. PUBLISH   hand events and the telemetry frame to the comms side

(ARCHITECTURE section 4.1.)

THE BOUNDARY WITH COMMS
    The scan never touches a socket. It reads requests from `inbox`, a
    queue.Queue the comms side fills, and writes through an `outbox` object
    with three non-blocking methods: reply(conn, msg), event(msg) and
    telemetry(frame). The comms side is a separate process (`--comms process`)
    or threads of this one (`--comms thread`); this is the whole interface
    between the two (comms.py), and `conn` is opaque to the scan. What goes
    through it is plain Python structures: encoding is the comms side's job.

THE SCAN MEASURES ITSELF
    Period, jitter, the longest scan and the number of overruns go in every
    telemetry frame (ScanTimer).
"""
import queue
import time
from collections import deque

PHASES = ("INPUTS", "SAFETY", "BLOCKS", "SCRIPTS", "GATE", "OUTPUTS", "PUBLISH")


class ScanTimer(object):
    """Self-timing bookkeeping, kept apart from the loop so it can be tested
    with made-up timestamps.

    Definitions (PROTOCOL leaves them open, so these are the ones used):
      hz         the configured rate
      periodMs   mean start-to-start interval over the last `window` scans
      jitterMs   mean absolute deviation of that interval from the nominal
                 period over the window
      jitterMaxMs  the largest single deviation in the window
      maxMs      the longest scan's work time (start to end) in the window
      overruns   scans, since start, whose work took longer than the period

    Windowed rather than since-start so that a stall at boot does not pin the
    numbers for the whole run.
    """

    def __init__(self, hz, window=None):
        self.hz = float(hz)
        self.nominal = 1.0 / self.hz
        if window is None:
            window = max(100, int(self.hz * 2))
        self._periods = deque(maxlen=window)
        self._works = deque(maxlen=window)
        self._last_start = None
        self.overruns = 0
        self.scans = 0

    def begin(self, t):
        if self._last_start is not None:
            self._periods.append(t - self._last_start)
        self._last_start = t
        self.scans += 1

    def end(self, t):
        work = t - self._last_start
        self._works.append(work)
        if work > self.nominal:
            self.overruns += 1
        return work

    def stats(self):
        if self._periods:
            n = len(self._periods)
            mean = sum(self._periods) / n
            devs = [abs(p - self.nominal) for p in self._periods]
            jitter = sum(devs) / n
            jitter_max = max(devs)
        else:
            mean = self.nominal
            jitter = 0.0
            jitter_max = 0.0
        return {
            "hz": self.hz,
            "periodMs": round(mean * 1000.0, 3),
            "jitterMs": round(jitter * 1000.0, 3),
            "jitterMaxMs": round(jitter_max * 1000.0, 3),
            "maxMs": round((max(self._works) if self._works else 0.0) * 1000.0, 3),
            "overruns": self.overruns,
        }


class Scan(object):
    def __init__(self, io, stand, inbox, outbox, hz=100, telemetry_hz=50,
                 link_info=None, clock=time.monotonic, wall=time.time,
                 sleep=time.sleep, node="gse", blackbox=None, gc_policy=None, rt_info=None):
        self.io = io
        self.stand = stand
        self.inbox = inbox
        self.outbox = outbox
        self.hz = float(hz)
        self.period = 1.0 / self.hz
        # One telemetry frame every N scans; at least every scan.
        self.publish_every = max(1, int(round(self.hz / float(telemetry_hz))))
        self.link_info = link_info or (lambda: {"hbAgeMs": None, "droppedFrames": 0})
        self.clock = clock
        self.wall = wall
        self.sleep = sleep
        self.node = node
        self.blackbox = blackbox
        # Real-time setup (rt.py): the cyclic-GC policy, run between scans
        # while the stand is idle, and the static state reported in telemetry.
        self.gc_policy = gc_policy
        self.rt_info = rt_info
        # Callable -> [(level, message)] of what happened to the comms side
        # itself (a restarted process); logged here, on the scan thread.
        self.comms_notes = None
        # Where this scan was scheduled to start (set by run()), for benchmarks.
        self.scheduled = None
        # Optional callable(start, work_s, scheduled) after every scan: the
        # benchmark's recorder. None in service.
        self.observer = None
        self.timer = ScanTimer(self.hz)
        self.inputs = None
        self.seq = 0
        self.now = clock()
        self.started = clock()
        self._scan_no = 0
        # The phases, in order. Tests read this to pin the order down.
        self.phases = (
            ("INPUTS", self.phase_inputs),
            ("SAFETY", self.phase_safety),
            ("BLOCKS", self.phase_blocks),
            ("SCRIPTS", self.phase_scripts),
            ("GATE", self.phase_gate),
            ("OUTPUTS", self.phase_outputs),
            ("PUBLISH", self.phase_publish),
        )

    # ------------------------------------------------------------ phases ----

    def phase_inputs(self):
        self.inputs = self.io.read_inputs()
        notes = getattr(self.io, "drain_notes", None)
        if notes is not None:
            # A real backend's module trouble (missing, read failed, recovered)
            # reaches the event log from here, on the scan thread.
            for level, message in notes():
                self.stand.log(level, message, "io")
        if self.comms_notes is not None:
            for level, message in self.comms_notes():
                self.stand.log(level, message, "comms")

    def phase_safety(self):
        """Link watchdog and stand-wide trips. (The hardware dead-man toggle
        joins it with the real output modules, Phase 4.)"""
        readings = self.inputs.readings if self.inputs else {}
        feedback = self.inputs.feedback if self.inputs else None
        self.stand.safety(self.now, readings, self.link_info().get("hbAgeMs"), feedback)

    def phase_blocks(self):
        """Bang-bang regulators."""
        self.stand.run_blocks(self.now, self.inputs.readings if self.inputs else {})

    def phase_scripts(self):
        """Cyclic rules, then the running sequence."""
        self.stand.run_scripts(self.now, self.inputs.readings if self.inputs else {})

    def phase_gate(self):
        # Housekeeping commands first (momentary reverts), then whatever GC
        # asked for. Everything goes through Stand.gate().
        self.stand.update(self.now)
        while True:
            try:
                conn, msg = self.inbox.get_nowait()
            except queue.Empty:
                break
            self._dispatch(conn, msg)
        # A sequence GC just started (or an ABORT's sequence) takes its first
        # steps in this scan, not the next.
        self.stand.kick(self.now)

    def phase_outputs(self):
        # The ARM relay is an output channel of its own. It goes first, so a
        # backend that applies both in one step sees the relay and the valve
        # image of the same scan together.
        self.io.write_arm(self.stand.armed)
        self.io.write_outputs(self.stand.outputs)

    def phase_publish(self):
        events = self.stand.drain_events()
        for ev in events:
            self.outbox.event(ev)
        if self.blackbox is not None:
            self.blackbox.sample(self.now, self.wall(), self.stand, self.inputs, events)
        # Arm, abort or a regulator changed: say so now, not a frame later.
        if self.stand.changed:
            self.stand.changed = False
            self.outbox.event(self.frame("state"))
        if self._scan_no % self.publish_every == 0:
            self.outbox.telemetry(self.frame())
        tick = getattr(self.outbox, "tick", None)
        if tick is not None:
            tick()          # a comms process is told the hello status when it changes

    # ------------------------------------------------------------- frames ----

    def frame(self, ev="telemetry"):
        """A telemetry frame, or with ev='state' the same body as a state event.

        Built from fresh containers every time: the comms thread encodes it
        after the scan has moved on, and must never see a dict the scan still
        mutates.
        """
        inp = self.inputs
        st = self.stand
        info = self.link_info()
        scan = self.timer.stats()
        if self.rt_info is not None:
            scan["rt"] = self.rt_info()       # additive: real-time setup and GC state
        frame = {
            "ev": ev,
            "seq": self.seq,
            "t": self.now,
            "time": self.wall(),
            "scan": scan,
            "bundleHash": st.bundle_hash,
            "armed": st.armed,
            "abort": {"active": st.aborted, "reason": st.abort_reason},
            "readings": dict(inp.readings) if inp else {},
            "invalid": dict(inp.invalid) if inp else {},
            "tare": self.io.tare_status(),
            "valves": st.valves_frame(),
            "blocks": st.blocks_frame(self.now),
            "link": {"hbAgeMs": info.get("hbAgeMs"), "droppedFrames": info.get("droppedFrames", 0)},
        }
        if "comms" in info:
            frame["link"]["comms"] = info["comms"]      # additive: the comms process's own counters
        frame.update(st.engine.frame(self.now))
        if self.blackbox is not None:
            frame["blackbox"] = self.blackbox.status()
        modules = getattr(self.io, "module_states", None)
        if modules is not None:
            # Per-module state of a real I/O backend (daqmx). Additive.
            frame["io"] = {"modules": modules()}
        if inp and inp.extra:
            # Backend extras (the plant's hand valves and regulators). Not in
            # PROTOCOL.md; additive, and a client that does not know a field
            # ignores it.
            frame.update(inp.extra)
        return frame

    def _dispatch(self, conn, msg):
        rid = msg.get("id")
        op = msg.get("op")
        args = msg.get("args")
        if not isinstance(args, dict):
            args = {}
        src = msg.get("src") or "unknown"

        if op == "_hello":
            # The link finished a hello: give that connection the current
            # state at once rather than after the next telemetry frame.
            self.outbox.reply(conn, self.frame("state"))
            return

        handler = None if (not isinstance(op, str) or op.startswith("_")) else self.stand.ops.get(op)
        if handler is None:
            reply = {"re": rid, "ok": False, "error": "unknown op %r" % (op,)}
        else:
            result = handler(args, src, self.now)
            ok, err = result[0], result[1]
            if ok:
                reply = {"re": rid, "ok": True, "state": self.frame("state")}
                if len(result) > 2 and result[2]:
                    reply.update(result[2])
            else:
                reply = {"re": rid, "ok": False, "error": err}
                if len(result) > 2 and result[2]:
                    reply.update(result[2])      # e.g. a refused bundle's diagnostics
        self.outbox.reply(conn, reply)

    # --------------------------------------------------------------- loop ----

    def scan_once(self):
        start = self.clock()
        self.now = start
        self.timer.begin(start)
        for _name, phase in self.phases:
            phase()
        if self._scan_no % self.publish_every == 0:
            self.seq += 1
        self._scan_no += 1
        work = self.timer.end(self.clock())
        if self.observer is not None:
            self.observer(start, work, self.scheduled)
        if self.gc_policy is not None:
            # Between scans, never during one. Only when nothing can be
            # steered: disarmed and no sequence running.
            self.gc_policy.maybe_collect(not self.stand.armed and self.stand.engine.active is None)

    def run(self, stop):
        """Scan until `stop` (a threading.Event) is set.

        Deadline scheduling: each wake aims at an absolute time, so a late
        wake is paid back by a shorter sleep and the average rate holds. A scan
        that runs past more than a whole period does not try to catch up with a
        burst; it re-anchors and the overrun is counted.
        """
        deadline = self.clock()
        while not stop.is_set():
            self.scheduled = deadline
            self.scan_once()
            deadline += self.period
            now = self.clock()
            if now >= deadline:
                if now - deadline > self.period:
                    deadline = now
            else:
                self.sleep(deadline - now)
