"""BangBang: a hysteresis regulator on one sensor, pulsing one valve.

    reading >= setpoint + deadband   valve CLOSED
    reading <  setpoint - deadband   valve OPEN (once the dwell has passed)
    in between                       no change

One opening lasts at most `maxOpenMs` (0 = no limit). Every close is followed
by at least `minIntervalMs` closed. A pulse cut short by the cap does not
reopen until the reading is below the bottom of the band again.

This is the loop that ran in three places before the cRIO: on the PANDA for
the LOX and fuel tanks, and in server/gn2-press.js for the GN2 COPV fill. It
is a port of gn2-press.js, which is the one whose behaviour is written down
and tested; the tank regulators are the same block with other parameters.

WHAT A BLOCK MAY DO
    Open and close ITS valve, through the stand's command gate like every
    other source. Everything else it does is toward safe: stop itself, close
    its guarded valves on overpressure, or latch a stand-wide ABORT.

THE TWO TRIPS (evaluated in the scan's SAFETY phase, loop on or not)
    abortAbove     reading at or above it latches a stand-wide ABORT. Set in
                   the stand config and nowhere else: block.set refuses it.
    overpressure   reading at or above it closes every guarded valve and turns
                   the loop off, and while it holds none of them can be opened
                   by anyone. Must sit above the top of the band.

THE LEAK LIMIT
    `maxOpenSeconds`: the valve open this long in one stretch without the
    reading reaching the top of the band stops the loop (a leak, or a dead
    transducer). 0 = no limit.

The loop also goes off on DISARM (if it requires ARM), on ABORT, when its
sensor loses its reading (it cannot regulate blind), and when its valve is
commanded closed by anyone else.
"""

MAX_PULSE_MS = 60000
MAX_DWELL_MS = 60000
MAX_LEAK_S = 3600

# Settings an operator (or, later, a script) may change at run time.
SETTINGS = ("setpoint", "deadband", "maxOpenMs", "minIntervalMs", "maxOpenSeconds", "sensor", "overpressure")


def _num(v):
    """A finite float, or None."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if f == f and f not in (float("inf"), float("-inf")) else None


class BangBang(object):
    def __init__(self, stand, cfg, sensor_selectable=False):
        """cfg: one `bangbang[]` entry, or the `gn2Press` section, of the stand
        config. `sensor_selectable` is the GN2 loop's: its transducer may be
        changed at run time; a tank regulator's may not."""
        self.stand = stand
        self.id = cfg["id"]
        self.name = cfg.get("name") or self.id
        self.valve = cfg.get("valve")
        self.requires_arm = cfg.get("requiresArm", True) is not False
        self.abort_above = _num(cfg.get("abortAbove"))
        self.sensor_selectable = sensor_selectable
        # Valves the overpressure close shuts: the loop's own, plus an
        # isolation valve where the config names one.
        self.guarded = [v for v in (self.valve, cfg.get("isolationValve")) if v]
        self.limits = {
            "setpointMin": _num(cfg.get("setpointMin")),
            "setpointMax": _num(cfg.get("setpointMax")),
            "deadbandMin": _num(cfg.get("deadbandMin")),
            "deadbandMax": _num(cfg.get("deadbandMax")),
        }
        self.settings = {
            "sensor": cfg.get("sensor"),
            "setpoint": _num(cfg.get("setpoint")) or 0.0,
            "deadband": _num(cfg.get("deadband")) or 0.0,
            "maxOpenMs": _num(cfg.get("maxOpenMs")) or 0.0,
            "minIntervalMs": _num(cfg.get("minIntervalMs")) or 0.0,
            "maxOpenSeconds": _num(cfg.get("maxOpenSeconds")) or 0.0,
            "overpressure": _num(cfg.get("overpressure")),
        }
        self.enabled = False
        self.enabled_at = None
        self.opened_at = None      # when this loop's valve last opened, None while closed
        self.closed_at = None      # when the loop last closed it; the dwell runs from here
        self.cycles = 0
        self.fault = None
        self.trip = None           # the last overpressure close: {at, value, sensor, limit}
        self.value = None          # the reading it last saw

    @property
    def sensor(self):
        """The sensor it is steering on right now."""
        return self.settings["sensor"]

    # --------------------------------------------------------- settings ----

    def adopt(self, previous):
        """Carry run-time settings across a config activation, as the legacy
        controllers did: the file holds the STARTING values."""
        for key in SETTINGS:
            if key == "sensor" and not self.sensor_selectable:
                continue
            if previous.settings.get(key) is not None:
                self.settings[key] = previous.settings[key]
        if self.settings["sensor"] not in self.stand.sensors:
            self.settings["sensor"] = previous.settings["sensor"]

    def check(self, s):
        """Whether a full settings dict is acceptable. Returns error or None."""
        if s["sensor"] not in self.stand.sensors:
            return 'unknown sensor "%s"' % (s["sensor"],)
        for key in ("setpoint", "deadband", "maxOpenMs", "minIntervalMs", "maxOpenSeconds"):
            if _num(s[key]) is None:
                return "%s must be a number" % key
        lim = self.limits
        if (lim["setpointMin"] is not None and s["setpoint"] < lim["setpointMin"]) or \
           (lim["setpointMax"] is not None and s["setpoint"] > lim["setpointMax"]):
            return "setpoint must be between %g and %g" % (lim["setpointMin"] or 0, lim["setpointMax"])
        if s["deadband"] <= 0 or \
           (lim["deadbandMin"] is not None and s["deadband"] < lim["deadbandMin"]) or \
           (lim["deadbandMax"] is not None and s["deadband"] > lim["deadbandMax"]):
            return "deadband must be above 0 and within its configured limits"
        if not 0 <= s["maxOpenMs"] <= MAX_PULSE_MS:
            return "max pulse must be between 0 and %d ms (0 = no limit)" % MAX_PULSE_MS
        if not 0 <= s["minIntervalMs"] <= MAX_DWELL_MS:
            return "dwell must be between 0 and %d ms" % MAX_DWELL_MS
        if not 0 <= s["maxOpenSeconds"] <= MAX_LEAK_S:
            return "leak limit must be between 0 and %d s (0 = none)" % MAX_LEAK_S
        # Otherwise the leak limit fires first and drops the loop instead of
        # the pulse cap limiting the pulse.
        if s["maxOpenMs"] > 0 and s["maxOpenSeconds"] > 0 and s["maxOpenMs"] >= s["maxOpenSeconds"] * 1000:
            return "max pulse (%g ms) must be shorter than the leak limit (%g s)" % (s["maxOpenMs"], s["maxOpenSeconds"])
        if s["overpressure"] is not None:
            if _num(s["overpressure"]) is None:
                return "overpressure must be a number"
            # The point of the overpressure close is that regulation never reaches it.
            if s["overpressure"] <= s["setpoint"] + s["deadband"]:
                return ("overpressure close (%g) must be above the top of the band (%g)"
                        % (s["overpressure"], s["setpoint"] + s["deadband"]))
        return None

    def set(self, patch, src, now, readings):
        """block.set. Returns (ok, error). A refused patch changes nothing."""
        if "abortAbove" in patch:
            return False, "abortAbove is set in the stand config, not at run time"
        if patch.get("enabled") is False:
            self.disable("turned off", src, now)
            patch = dict((k, v) for k, v in patch.items() if k != "enabled")

        changed = [k for k in SETTINGS if k in patch]
        if changed:
            merged = dict(self.settings)
            for key in changed:
                if key == "sensor":
                    if not self.sensor_selectable and patch[key] != self.settings["sensor"]:
                        return False, "%s regulates on %s; its sensor is set in the stand config" % (self.name, self.settings["sensor"])
                    merged[key] = patch[key]
                elif key == "overpressure" and self.settings["overpressure"] is None:
                    return False, "%s has no overpressure close" % self.name
                else:
                    merged[key] = _num(patch[key])
                    if merged[key] is None:
                        return False, "%s must be a number" % key
            err = self.check(merged)
            if err:
                return False, err
            sensor_changed = merged["sensor"] != self.settings["sensor"]
            if sensor_changed and _num(readings.get(merged["sensor"])) is None:
                return False, "%s has no reading; the loop cannot switch to it" % merged["sensor"]
            notes = ["%s %s -> %s" % (k, self.settings[k], merged[k]) for k in changed if merged[k] != self.settings[k]]
            # Switching transducers mid-regulation: close first, so a pulse
            # that started on the old reading is not finished on the new one.
            if sensor_changed and self.enabled and self.is_open():
                self._command("closed", now)
            self.settings = merged
            if notes:
                self.stand.log("command", "%s: %s" % (self.name, ", ".join(notes)), src)

        if patch.get("enabled") is True:
            return self.enable(src, now, readings)
        return True, None

    # ------------------------------------------------------ on and off ----

    def enable(self, src, now, readings):
        if self.enabled:
            return True, None
        stand = self.stand
        if self.valve not in stand.valves:
            return False, "this stand has no %s valve" % (self.valve,)
        if stand.aborted:
            return False, "stand is in ABORT"
        if self.requires_arm and not stand.armed:
            return False, "%s requires the stand to be ARMED" % self.name
        other = stand.owner_of(self.valve)
        if other is not None:
            return False, "%s is already driven by %s" % (self.valve, other.name)
        s = self.settings
        p = _num(readings.get(s["sensor"]))
        if p is None:
            return False, "%s has no reading; cannot regulate blind" % s["sensor"]
        if s["overpressure"] is not None and p >= s["overpressure"]:
            return False, "%s reads %.0f, at or above the %g overpressure close" % (s["sensor"], p, s["overpressure"])

        self.enabled = True
        self.enabled_at = now
        self.fault = None
        self.cycles = 0
        # A valve already open was opened by hand; its pulse clock starts now.
        self.opened_at = now if self.is_open() else None
        self.closed_at = None
        stand.log("control", "%s ON: %s to %g +/-%g, pulse %s ms, dwell %g ms" % (
            self.name, s["sensor"], s["setpoint"], s["deadband"],
            ("%g" % s["maxOpenMs"]) if s["maxOpenMs"] else "unlimited", s["minIntervalMs"]), src)
        stand.changed = True
        return True, None

    def disable(self, reason, src, now, fault=None):
        """Turn off and command the valve closed: off means closed, not
        "closed if we remember opening it". A loop that was already off leaves
        its valve alone."""
        was_on = self.enabled
        self.enabled = False
        self.enabled_at = None
        self.opened_at = None
        if fault:
            self.fault = fault
        if not was_on:
            return
        ok, err = True, None
        if self.valve in self.stand.valves:
            # `from_abort`: nothing, ABORT included, may hold this close back.
            ok, err = self.stand.gate(self.valve, "closed", src, now, internal=True, from_abort=True, by=self)
        self.stand.log("error" if not ok else ("warn" if fault else "control"),
                       "%s OFF (%s)%s" % (self.name, reason,
                                          "" if ok else " - %s FAILED TO CLOSE: %s" % (self.valve, err)), src)
        self.stand.changed = True

    def owns(self, valve_id):
        return self.enabled and valve_id == self.valve

    def is_open(self):
        return self.stand.outputs.get(self.valve) == "open"

    def over(self, readings):
        """Whether the overpressure close is holding (its reading at or above the limit)."""
        limit = self.settings["overpressure"]
        if limit is None:
            return None
        p = _num(readings.get(self.settings["sensor"]))
        return p if (p is not None and p >= limit) else None

    # ------------------------------------------------------------ scan ----

    def check_trips(self, now, readings):
        """SAFETY phase: the two trips. Runs whether the loop is on or not."""
        stand = self.stand
        s = self.settings
        p = _num(readings.get(s["sensor"]))
        self.value = p
        if p is None:
            return

        if self.abort_above is not None and p >= self.abort_above and not stand.aborted:
            self.fault = "Abort threshold"
            stand.abort("%s: %s = %.1f, at or above the %g abort threshold"
                        % (self.name, s["sensor"], p, self.abort_above), now)
            return

        if s["overpressure"] is not None and p >= s["overpressure"]:
            still_open = [v for v in self.guarded if stand.outputs.get(v) == "open"]
            if self.enabled or still_open:
                message = "%s OVERPRESSURE: %s %.0f >= %g" % (self.name, s["sensor"], p, s["overpressure"])
                self.trip = {"at": now, "value": p, "sensor": s["sensor"], "limit": s["overpressure"]}
                self.disable(message, "overpressure", now, fault=message)
                for v in self.guarded:
                    if v in stand.valves:
                        stand.gate(v, "closed", "overpressure", now, internal=True, from_abort=True, by=self)
                stand.log("error", "*** %s *** - %s commanded CLOSED" % (message, " and ".join(self.guarded)), "overpressure")

    def update(self, now, readings):
        """BLOCKS phase: regulate."""
        if not self.enabled:
            return
        stand = self.stand
        s = self.settings
        if stand.aborted:
            return self.disable("abort", "abort", now)
        if self.requires_arm and not stand.armed:
            return self.disable("stand disarmed", "disarm", now)
        p = _num(readings.get(s["sensor"]))
        if p is None:
            return self.disable("%s lost its reading" % s["sensor"], "block:%s" % self.id, now,
                                fault="%s lost" % s["sensor"])

        hi = s["setpoint"] + s["deadband"]
        lo = s["setpoint"] - s["deadband"]
        if self.is_open():
            if self.opened_at is None:
                self.opened_at = now
            open_for = now - self.opened_at
            if p >= hi or (s["maxOpenMs"] > 0 and open_for * 1000.0 >= s["maxOpenMs"]):
                self._command("closed", now)
            elif s["maxOpenSeconds"] > 0 and open_for > s["maxOpenSeconds"]:
                self.disable("%s open %.0f s without reaching setpoint (leak? failed PT?)" % (self.valve, open_for),
                             "block:%s" % self.id, now, fault="Valve open > %gs" % s["maxOpenSeconds"])
        else:
            self.opened_at = None
            if p < lo and self.dwell_left(now) <= 0:
                self._command("open", now)

    def dwell_left(self, now):
        """Seconds before the valve may open again; 0 when it may."""
        if self.closed_at is None:
            return 0.0
        return max(0.0, self.settings["minIntervalMs"] / 1000.0 - (now - self.closed_at))

    def _command(self, state, now):
        ok, err = self.stand.gate(self.valve, state, "block:%s" % self.id, now, internal=True, by=self, quiet=True)
        if not ok:
            return self.disable("%s would not %s: %s" % (self.valve, state, err), "block:%s" % self.id, now, fault=err)
        if state == "open":
            self.opened_at = now
            self.cycles += 1
        else:
            self.opened_at = None
            self.closed_at = now

    # ----------------------------------------------------------- frame ----

    def frame(self, now):
        s = self.settings
        if not self.enabled:
            phase = "off"
        elif self.is_open():
            phase = "filling"
        elif self.dwell_left(now) > 0:
            phase = "dwell"
        else:
            phase = "holding"
        out = {
            "kind": "bangbang",
            "enabled": self.enabled,
            "active": self.enabled and self.is_open(),
            "phase": phase,
            "valve": self.valve,
            "value": self.value,
            "enabledAt": self.enabled_at,
            "openedAt": self.opened_at,
            "dwellLeftMs": round(self.dwell_left(now) * 1000.0) if self.enabled else 0,
            "cycles": self.cycles,
            "fault": self.fault,
            "abortAbove": self.abort_above,
            "trip": dict(self.trip) if self.trip else None,
        }
        out.update(s)
        return out
