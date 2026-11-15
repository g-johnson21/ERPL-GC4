"""Stand state: the valve output image and the one command gate.

PHASE 1 SCOPE
    Valve outputs, valve.set, safe_all, who commanded what and when, and an
    ARM latch with the single interlock it exists for. ABORT, regulators,
    sequences, scripts and trips are Phase 2 and 3.

The ARM latch is here because the operator pages refuse to send a
non-safe-direction command to a `requiresArm` valve while the stand reports
disarmed, so a Phase 1 walking skeleton with no ARM could never open a valve
from the browser. It is the smallest piece of ARCHITECTURE section 4.3 that
makes the skeleton usable, and `caps` advertises it ("arm") so GC offers it.

THE GATE
    Every valve command from every source ends in Stand.gate(). Operator
    requests, SAFE ALL, the momentary-actuator timeout and, later, blocks,
    scripts and trips all call the same function, so there is one place that
    can refuse a command and nothing that can reach the output image around
    it. Phase 2 adds its rules (ABORT, ownership, script permits) inside it.

Threading: a Stand belongs to the scan thread. The link thread never touches
it; it hands requests over through a queue (see scan.py).
"""

OPEN = "open"
CLOSED = "closed"


class Valve(object):
    __slots__ = ("id", "safe_state", "requires_arm", "momentary", "momentary_ms")

    def __init__(self, id, safe_state, requires_arm=True, momentary=False, momentary_ms=1000):
        if safe_state not in (OPEN, CLOSED):
            raise ValueError("valve %s: safeState must be open or closed, got %r" % (id, safe_state))
        self.id = id
        self.safe_state = safe_state
        self.requires_arm = bool(requires_arm)
        self.momentary = bool(momentary)
        self.momentary_ms = float(momentary_ms)

    @classmethod
    def from_wire(cls, d):
        return cls(
            d["id"],
            d.get("safeState", CLOSED),
            requires_arm=d.get("requiresArm", True),
            momentary=d.get("momentary", False),
            momentary_ms=d.get("momentaryMs", 1000),
        )


class Stand(object):
    # What this stand implements, advertised in `hello`. Only what is real now.
    caps = ("valves", "arm")

    def __init__(self, valves, clock, wall):
        """valves: iterable of Valve. clock: monotonic seconds. wall: epoch seconds."""
        self.clock = clock
        self.wall = wall
        self.valves = {}
        for v in valves:
            self.valves[v.id] = v

        self.armed = False
        self.armed_at = None
        # The output image: what the coils are being told. Starts at every
        # valve's safe state, which is its de-energized state (ARCHITECTURE 3.3).
        self.outputs = dict((v.id, v.safe_state) for v in self.valves.values())
        now = clock()
        # id -> {"at": monotonic s the valve entered its state, "src": who asked last}
        self.last = dict((v.id, {"at": now, "src": "init"}) for v in self.valves.values())
        self._momentary_due = {}     # id -> monotonic s at which to revert
        self._events = []

        # Operations a commander may request, name -> handler(args, src, now)
        # returning (ok, error). Replies are built by the scan, which adds the
        # fresh state snapshot that PROTOCOL section 3 promises.
        self.ops = {
            "valve.set": self._op_valve_set,
            "safe_all": self._op_safe_all,
            "arm": self._op_arm,
        }

    # ------------------------------------------------------------ events ----

    def log(self, level, message, src="controller"):
        self._events.append({
            "ev": "log",
            "t": self.clock(),
            "time": self.wall(),
            "level": level,
            "message": message,
            "src": src,
        })

    def drain_events(self):
        out, self._events = self._events, []
        return out

    # -------------------------------------------------------------- gate ----

    def gate(self, valve_id, state, src, now, internal=False):
        """The one command gate. Returns (ok, error_or_None).

        A command toward a valve's safe state is always accepted. A
        `requiresArm` valve cannot leave its safe state while disarmed.
        `internal` marks SAFE ALL and other stand-initiated commands; no rule
        in Phase 1 treats them differently, but Phase 2's do (a regulator may
        not command a valve another source owns), so the flag is carried now.
        """
        valve = self.valves.get(valve_id)
        if valve is None:
            return False, 'unknown valve "%s"' % (valve_id,)
        if state != OPEN and state != CLOSED:
            return False, 'state must be "open" or "closed"'

        if state != valve.safe_state:
            if valve.requires_arm and not self.armed:
                return False, "%s requires the stand to be ARMED" % valve.id

        previous = self.outputs[valve_id]
        self.outputs[valve_id] = state
        if previous != state:
            # `at` is when the valve entered the position it is in, as the UI's
            # "open for 2m 14s". Re-commanding a position it holds is not a move.
            self.last[valve_id] = {"at": now, "src": src}
            self.log("control" if internal else "command",
                     "%s -> %s" % (valve_id, state.upper()), src)
        else:
            self.last[valve_id]["src"] = src

        # Momentary actuators (igniters) revert on their own. The timer lives
        # in the controller so that it still fires if GC goes away.
        self._momentary_due.pop(valve_id, None)
        if valve.momentary and state == OPEN:
            self._momentary_due[valve_id] = now + valve.momentary_ms / 1000.0
        return True, None

    def update(self, now):
        """Per-scan housekeeping that issues commands: momentary reverts."""
        if not self._momentary_due:
            return
        for vid in [v for v, due in self._momentary_due.items() if now >= due]:
            self.gate(vid, self.valves[vid].safe_state, "momentary-timeout", now, internal=True)

    # --------------------------------------------------------------- ops ----

    def _op_valve_set(self, args, src, now):
        return self.gate(args.get("valve"), args.get("state"), src, now)

    def _op_safe_all(self, args, src, now):
        self.safe_all(src, now)
        return True, None

    def safe_all(self, src, now):
        """Every valve to its safe state. Always accepted; through the gate."""
        failures = []
        for v in self.valves.values():
            ok, err = self.gate(v.id, v.safe_state, src, now, internal=True)
            if not ok:
                failures.append("%s: %s" % (v.id, err))
        if failures:
            self.log("error", "SAFE STATE incomplete: " + "; ".join(failures), src)
        else:
            self.log("command", "ALL ACTUATORS -> SAFE STATE", src)

    def _op_arm(self, args, src, now):
        armed = bool(args.get("armed"))
        if armed == self.armed:
            return True, None
        self.armed = armed
        self.armed_at = now if armed else None
        if armed:
            self.log("arm", "*** STAND ARMED *** - actuators are live", src)
        else:
            # Disarming drops permission to actuate; it does not move valves.
            self.log("arm", "STAND DISARMED", src)
        return True, None

    # ---------------------------------------------------------- snapshot ----

    def valves_frame(self):
        """The `valves` object of a telemetry frame (fresh dicts every call:
        the comms thread encodes them after the scan has moved on)."""
        out = {}
        for vid in self.valves:
            last = self.last[vid]
            out[vid] = {
                "state": self.outputs[vid],
                # No owner until regulators and sequences exist (Phase 2).
                "owner": None,
                "at": last["at"],
                "src": last["src"],
            }
        return out
