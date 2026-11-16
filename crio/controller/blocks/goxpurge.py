"""GoxPurge: hold a purge valve on a temperature band.

In the seconds before a hot fire, LOX in the run line boils and the gas
collects at the main valve. A thermocouple there reads it: a pocket of GOX
reads warm, liquid back at the valve reads cold. This loop bleeds the gas off:

    reading >= openAt    valve OPEN    gas at the valve, bleed it
    reading <= closeAt   valve CLOSED  liquid is back
    in between           no change

The valve never stays open longer than `maxOpenMs` at a stretch; reaching that
closes it and the loop stays ON. Every close the loop makes is followed by at
least `dwellMs` closed, which stops a max-open close from reopening on the
next scan and keeps a ball valve from being cycled faster than it travels.
The first opening after the loop is turned on does not wait.

A port of server/gox-purge.js. It has the same interface the stand expects of
any regulator (see BangBang), with its own settings: there is no band until an
operator sets one, so the config only names the valve and the sensor.

It goes off on DISARM, on ABORT, if the sensor loses its reading, and when its
valve is commanded closed by anyone else. Starting any sequence turns it off
first (Stand.before_sequence), it cannot be turned on while a sequence runs, and
it goes off if one starts some other way.
"""

MAX_OPEN_LIMIT_MS = 60000
MAX_DWELL_MS = 60000
SETTINGS = ("openAt", "closeAt", "maxOpenMs", "dwellMs")


def _num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if f == f and f not in (float("inf"), float("-inf")) else None


class GoxPurge(object):
    requires_arm = True
    guarded = ()

    def __init__(self, stand, cfg):
        self.stand = stand
        self.id = cfg.get("id") or "goxPurge"
        self.name = cfg.get("name") or "GOX purge"
        self.valve = cfg.get("valve")
        self.sensor = cfg.get("sensor")
        self.settings = None            # {openAt, closeAt, maxOpenMs, dwellMs}, once set
        self.enabled = False
        self.enabled_at = None
        self.opened_at = None
        self.closed_at = None
        self.last_off = None            # {reason, at, src}
        self.value = None
        self.fault = None

    # ----------------------------------------- the regulator interface ----

    def adopt(self, previous):
        if isinstance(previous, GoxPurge) and previous.settings:
            self.settings = dict(previous.settings)

    def check(self, s):
        """Whether a settings dict is acceptable (None, "not set yet", is)."""
        if self.sensor not in self.stand.sensors:
            return 'unknown sensor "%s"' % (self.sensor,)
        if s is None:
            return None
        vals = [_num(s.get(k)) for k in SETTINGS]
        if any(v is None for v in vals):
            return "open temperature, close temperature, max open time and dwell time are all required"
        open_at, close_at, max_open, dwell = vals
        if open_at <= close_at:
            return "the open temperature (%g) must be above the close temperature (%g)" % (open_at, close_at)
        if not 0 < max_open <= MAX_OPEN_LIMIT_MS:
            return "max open time must be above 0 and at most %d ms" % MAX_OPEN_LIMIT_MS
        if not 0 <= dwell <= MAX_DWELL_MS:
            return "dwell time must be between 0 and %d ms" % MAX_DWELL_MS
        return None

    def over(self, readings):
        return None

    def owns(self, valve_id):
        return self.enabled and valve_id == self.valve

    def is_open(self):
        return self.stand.outputs.get(self.valve) == "open"

    def check_trips(self, now, readings):
        self.value = _num(readings.get(self.sensor))

    # ------------------------------------------------------------ set ----

    def set(self, patch, src, now, readings):
        if patch.get("enabled") is False:
            self.disable("turned off", src, now)
        if any(k in patch for k in SETTINGS):
            merged = dict(self.settings or {})
            for k in SETTINGS:
                if k in patch:
                    merged[k] = _num(patch[k])
            err = self.check(merged)
            if err:
                return False, err
            if merged != self.settings:
                self.settings = merged
                if self.enabled:
                    self.stand.log("control", "%s retuned: %s" % (self.name, self._describe()), src)
        if patch.get("enabled") is True:
            return self.enable(src, now, readings)
        return True, None

    def enable(self, src, now, readings):
        if self.enabled:
            return True, None
        stand = self.stand
        if self.valve not in stand.valves or self.sensor not in stand.sensors:
            return False, "this stand has no %s and %s" % (self.valve, self.sensor)
        if not self.settings:
            return False, "set the purge band and max open time first"
        if stand.aborted:
            return False, "stand is in ABORT"
        if not stand.armed:
            return False, "%s requires the stand to be ARMED" % self.name
        if stand.engine.running:
            return False, "a sequence is running"
        other = stand.owner_of(self.valve)
        if other is not None:
            return False, "%s is already driven by %s" % (self.valve, other.name)
        if _num(readings.get(self.sensor)) is None:
            return False, "%s has no reading; cannot run the purge loop blind" % self.sensor
        self.enabled = True
        self.enabled_at = now
        self.fault = None
        # A valve already open was opened by hand; its clock starts now.
        self.opened_at = now if self.is_open() else None
        self.closed_at = None
        stand.log("control", "%s ON: %s" % (self.name, self._describe()), src)
        stand.changed = True
        return True, None

    def disable(self, reason, src, now, fault=None):
        was_on = self.enabled
        self.enabled = False
        self.enabled_at = None
        self.opened_at = None
        self.closed_at = None
        if fault:
            self.fault = fault
        if not was_on:
            return
        ok, err = True, None
        if self.valve in self.stand.valves:
            ok, err = self.stand.gate(self.valve, "closed", src, now, internal=True, from_abort=True, by=self)
        self.last_off = {"reason": reason, "at": now, "src": src}
        self.stand.log("error" if not ok else "control",
                       "%s OFF (%s)%s" % (self.name, reason,
                                          "" if ok else " - %s FAILED TO CLOSE: %s" % (self.valve, err)), src)
        self.stand.changed = True

    # ----------------------------------------------------------- scan ----

    def update(self, now, readings):
        if not self.enabled:
            return
        stand = self.stand
        s = self.settings
        if stand.aborted:
            return self.disable("abort", "abort", now)
        if not stand.armed:
            return self.disable("stand disarmed", "disarm", now)
        if stand.engine.running:
            return self.disable("sequence running", "block:%s" % self.id, now)
        t = _num(readings.get(self.sensor))
        if t is None:
            return self.disable("%s lost its reading" % self.sensor, "block:%s" % self.id, now,
                                fault="%s lost" % self.sensor)
        if self.is_open():
            if self.opened_at is None:
                self.opened_at = now
            if (now - self.opened_at) * 1000.0 >= s["maxOpenMs"]:
                stand.log("control", "%s: %s open the max %.1f s with %s at %.1f - closing, %.1f s dwell"
                          % (self.name, self.valve, s["maxOpenMs"] / 1000.0, self.sensor, t, s["dwellMs"] / 1000.0),
                          "block:%s" % self.id)
                self._command("closed", now)
            elif t <= s["closeAt"]:
                self._command("closed", now)
        else:
            self.opened_at = None
            if t >= s["openAt"] and self.dwell_left(now) <= 0:
                self._command("open", now)

    def dwell_left(self, now):
        if self.closed_at is None or not self.settings:
            return 0.0
        return max(0.0, self.settings["dwellMs"] / 1000.0 - (now - self.closed_at))

    def _command(self, state, now):
        ok, err = self.stand.gate(self.valve, state, "block:%s" % self.id, now, internal=True, by=self)
        if not ok:
            return self.disable("%s would not %s: %s" % (self.valve, state, err), "block:%s" % self.id, now, fault=err)
        if state == "open":
            self.opened_at = now
        else:
            self.opened_at = None
            self.closed_at = now

    def _describe(self):
        s = self.settings
        return "open >= %g, close <= %g, max open %.1f s, dwell %.1f s" % (
            s["openAt"], s["closeAt"], s["maxOpenMs"] / 1000.0, s["dwellMs"] / 1000.0)

    def frame(self, now):
        return {
            "kind": "goxPurge",
            "enabled": self.enabled,
            "active": self.enabled and self.is_open(),
            "phase": "off" if not self.enabled else ("purging" if self.is_open() else "holding"),
            "valve": self.valve,
            "sensor": self.sensor,
            "value": self.value,
            "enabledAt": self.enabled_at,
            "openedAt": self.opened_at,
            "closedAt": self.closed_at if self.enabled else None,
            "dwellLeftMs": round(self.dwell_left(now) * 1000.0) if self.enabled else 0,
            "settings": dict(self.settings) if self.settings else None,
            "lastOff": dict(self.last_off) if self.last_off else None,
            "fault": self.fault,
        }
