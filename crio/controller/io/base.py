"""The I/O interface the scan talks to.

Everything between the controller and the world goes through this one shape,
so the scan, the gate and the link do not know whether the other side is a
rack of C Series modules, GC's physics simulators or a recorded CSV.

The contract that matters for the scan: nothing here may block it. A backend
that has to wait for something (a slow module, a socket) does the waiting on
its own thread and publishes the latest value; read_inputs() and
write_outputs() only exchange what is already there.
"""


class Inputs(object):
    """One scan's input image.

    readings  sensor id -> engineering value, for channels with a fresh sample
    invalid   sensor id -> why there is no value (open circuit, link down, ...)
    extra     optional backend-specific data to attach to telemetry (the plant
              backend puts the simulator's hand-valve block here)
    feedback  valve id -> measured coil current in amps, or None when the
              backend does not measure it
    """

    __slots__ = ("readings", "invalid", "extra", "feedback")

    def __init__(self, readings=None, invalid=None, extra=None, feedback=None):
        self.readings = readings if readings is not None else {}
        self.invalid = invalid if invalid is not None else {}
        self.extra = extra if extra is not None else {}
        self.feedback = feedback


class Tares(object):
    """Zero offsets in engineering units, for a backend with nothing better.

    The real modules zero in the card's own units, before conversion, so the
    raw trace and the converted one agree (that backend overrides tare()).
    This is the plain version: remember the raw reading at the moment of the
    tare and subtract it from then on.
    """

    def __init__(self):
        self.offsets = {}

    def apply(self, raw):
        if not self.offsets:
            return raw
        out = dict(raw)
        for sid, off in self.offsets.items():
            if sid in out:
                out[sid] = out[sid] - off
        return out

    def tare(self, ids, clear, raw):
        """Returns (tared, skipped). A channel with no reading keeps whatever
        zero it had and is named in `skipped`, rather than being zeroed to nothing."""
        tared, skipped = [], []
        for sid in ids:
            if clear:
                self.offsets.pop(sid, None)
                tared.append(sid)
            elif isinstance(raw.get(sid), (int, float)) and not isinstance(raw.get(sid), bool):
                self.offsets[sid] = float(raw[sid])
                tared.append(sid)
            else:
                skipped.append(sid)
        return tared, skipped


class IOBackend(object):
    name = "base"
    # Whether tare() works, and whether read_inputs() carries coil currents.
    can_tare = False
    has_feedback = False

    def tare(self, ids, clear):
        """Zero (or un-zero) sensors. Returns (tared ids, skipped ids)."""
        return [], list(ids)

    def tare_status(self):
        """sensor id -> the offset being subtracted, for every sensor this
        backend CAN zero (0 included: the key is what offers a TARE button)."""
        return {}

    def describe(self):
        """What this backend wires up, until bundles carry it (Phase 2).

        {"valves": [{"id", "safeState", "requiresArm", "momentary",
                     "momentaryMs"}, ...],
         "sensors": ["PT1", ...]}
        """
        return {"valves": [], "sensors": []}

    # ------------------------------------------------------------ wiring ----
    # Only a backend that drives real channels cares about these; the others
    # (plant, replay, null) inherit the answers that change nothing.

    def valve_wired(self, valve_id):
        """Whether this valve has an output channel at all. The stand's gate
        refuses any command that would ENERGIZE a valve this says False for:
        a coil with no line can never be powered, and a command that claims to
        power it would be a lie. De-energizing is never refused."""
        return True

    def arm_unavailable(self):
        """None, or why this backend cannot drive the ARM relay (the stand then
        refuses to ARM: software 'armed' with no relay behind it is a lie)."""
        return None

    def check_wiring(self, wiring, valve_ids, sensor_ids):
        """Bundle `wiring` (PROTOCOL 6) against this backend, without applying
        it. Returns None if acceptable, else why not (the bundle is refused)."""
        return None

    def apply_wiring(self, wiring, valves, sensors):
        """A bundle was activated. `wiring` is its wiring section (None if it
        had none: keep what you have), `valves` the stand's Valve table
        (id -> Valve, for polarity) and `sensors` its sensor ids. Returns a
        list of plain-language notes for the log (what is unassigned).
        Called on the scan thread: must not block."""
        return []

    def drain_notes(self):
        """[(level, message)] the backend wants in the event log (a module
        went missing, a read failed). Called by the scan, once per pass."""
        return []

    def start(self):
        """Open the backend. May raise if it cannot come up."""

    def stop(self):
        """Release everything. Called once, on the way out."""

    def read_inputs(self):
        """The newest input image. Must not block."""
        return Inputs()

    def write_arm(self, armed):
        """Drive the ARM relay. It is an output, but not a valve, so it has its
        own method rather than a reserved key in the valve image: the image then
        stays a pure valve id -> state map for every consumer (the black box,
        the plant's per-valve diff, the tests), and a backend that has no such
        relay inherits this no-op. Called every scan, before write_outputs().

        While the relay is open no coil has power: a backend that models the
        plant must apply every valve's de-energized state whatever the image
        says, and read zero coil current. Must not block."""
        self.arm_output = bool(armed)

    arm_output = False

    def write_outputs(self, outputs):
        """Apply the output image (valve id -> 'open' | 'closed'). Must not block."""

    def status(self):
        return {"connected": True, "detail": self.name}

    def sim_set(self, args):
        """sim.set, plant backend only. Returns (ok, error_or_None, extra_dict).

        Runs on a comms thread, not the scan, and is allowed to wait.
        """
        return False, "sim.set is only accepted by the plant I/O backend", {}


class NullIO(IOBackend):
    """No channels at all. Lets the link and scan run with nothing behind them."""

    name = "null"
