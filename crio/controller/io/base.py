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
    """

    __slots__ = ("readings", "invalid", "extra")

    def __init__(self, readings=None, invalid=None, extra=None):
        self.readings = readings if readings is not None else {}
        self.invalid = invalid if invalid is not None else {}
        self.extra = extra if extra is not None else {}


class IOBackend(object):
    name = "base"

    def describe(self):
        """What this backend wires up, until bundles carry it (Phase 2).

        {"valves": [{"id", "safeState", "requiresArm", "momentary",
                     "momentaryMs"}, ...],
         "sensors": ["PT1", ...]}
        """
        return {"valves": [], "sensors": []}

    def start(self):
        """Open the backend. May raise if it cannot come up."""

    def stop(self):
        """Release everything. Called once, on the way out."""

    def read_inputs(self):
        """The newest input image. Must not block."""
        return Inputs()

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
