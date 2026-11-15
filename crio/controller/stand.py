"""Stand state: ARM / ABORT, the valve output image and the one command gate.

This is the controller's port of server/state.js: the part of GC-4 that used
to be the authority and is now a view (ARCHITECTURE sections 4.3 and 6).

    DISARMED  `requiresArm` valves cannot leave their safe state. Regulators
              that require ARM are off.
    ARMED     full control.
    ABORT     latched. Every regulator is off and every valve is driven to its
              `abortState`. Only safe-direction commands are accepted until it
              is cleared, and clearing leaves the stand DISARMED.

The rule that makes that workable: a command toward a valve's `safeState` is
always accepted. The stand can always be made safer, never less safe.

THE GATE
    Every valve command from every source ends in Stand.gate(): operator
    requests, SAFE ALL, ABORT, the momentary timeout, regulators and, later,
    scripts. There is one place that can refuse a command and nothing that
    reaches the output image around it.

WHERE THE CONFIGURATION COMES FROM
    A bundle from GC (`bundle.activate`, PROTOCOL section 6). Until one
    arrives the stand runs on the valve table its I/O backend describes, with
    no regulators: enough to move valves, nothing more.

Threading: a Stand belongs to the scan thread. The link thread never touches
it; it hands requests over through a queue (see scan.py).
"""
import hashlib
import json

from .blocks.bangbang import BangBang
from .blocks.goxpurge import GoxPurge

OPEN = "open"
CLOSED = "closed"

# What the controller does when GC goes quiet (ARCHITECTURE 6.2). Overridden by
# `safety.linkLoss` in the stand config.
#   afterMs        heartbeat silence that counts as a lost link
#   then           "safe": stop the regulators at afterMs, then SAFE ALL and
#                  DISARM at disarmAfterMs.  "hold": log it and do nothing.
#   disarmAfterMs  silence after which the stand is driven safe and disarmed
DEFAULT_LINK_LOSS = {"afterMs": 2000, "then": "safe", "disarmAfterMs": 10000}

# Coil current feedback (ARCHITECTURE 3.2). Overridden by `feedback` in the
# stand config.
#   thresholdA  a coil counts as energized above this current
#   settleMs    how long measured and commanded may disagree before it is a
#               fault: a relay takes time to pull in and a coil to build current
#   trip        whether a feedback fault latches a stand-wide ABORT. Off by
#               default: it is an alert unless the team decides otherwise.
DEFAULT_FEEDBACK = {"thresholdA": 0.1, "settleMs": 500, "trip": False}


class Valve(object):
    __slots__ = ("id", "name", "safe_state", "abort_state", "requires_arm", "momentary", "momentary_ms",
                 "normally_open")

    def __init__(self, id, safe_state, requires_arm=True, momentary=False, momentary_ms=1000,
                 abort_state=None, name=None, normally_open=False):
        if safe_state not in (OPEN, CLOSED):
            raise ValueError("valve %s: safeState must be open or closed, got %r" % (id, safe_state))
        if abort_state is None:
            abort_state = safe_state
        if abort_state not in (OPEN, CLOSED):
            raise ValueError("valve %s: abortState must be open or closed, got %r" % (id, abort_state))
        self.id = id
        self.name = name or id
        self.safe_state = safe_state
        self.abort_state = abort_state
        self.requires_arm = bool(requires_arm)
        self.momentary = bool(momentary)
        self.momentary_ms = float(momentary_ms)
        # A normally-open valve is energized to CLOSE.
        self.normally_open = bool(normally_open)

    def energized(self, state):
        """Whether the coil is energized when the valve is commanded to `state`."""
        return state == (CLOSED if self.normally_open else OPEN)

    @classmethod
    def from_wire(cls, d, require_arm=True):
        return cls(
            d["id"],
            d.get("safeState", CLOSED),
            requires_arm=require_arm and d.get("requiresArm", True) is not False,
            momentary=d.get("momentary", False),
            momentary_ms=d.get("momentaryMs", 1000),
            abort_state=d.get("abortState"),
            name=d.get("name"),
            normally_open=d.get("normallyOpen", False),
        )


class Stand(object):
    # What this stand implements, advertised in `hello`. Only what is real now.
    caps = ("valves", "arm", "abort", "blocks", "bundle")

    def __init__(self, valves, clock, wall, sensors=(), io=None, store=None):
        """valves: iterable of Valve. clock: monotonic seconds. wall: epoch seconds."""
        self.clock = clock
        self.wall = wall
        self.valves = {}
        for v in valves:
            self.valves[v.id] = v
        self.sensors = set(sensors)
        # The I/O backend, for the two things that are its business and not
        # the stand's: zeroing a channel, and whether it measures coil current.
        self.io = io
        # Where an activated bundle is kept across a restart (bundle.BundleStore).
        self.store = store
        self.feedback_cfg = dict(DEFAULT_FEEDBACK)
        self.fb = {}                    # valve id -> {amps, energized, fault, since}
        self.blocks = {}                # id -> regulator, in config order
        self.block_order = []
        self.bundle_hash = None
        self.link_loss = dict(DEFAULT_LINK_LOSS)
        self.auto_disarm_s = 0.0

        self.armed = False
        self.armed_at = None
        self.aborted = False
        self.abort_reason = None
        self.abort_at = None
        self.readings = {}              # the scan's newest input image
        # Set whenever arm, abort or a regulator's on/off changes: the scan
        # sends a `state` event at once rather than waiting for telemetry.
        self.changed = False

        # The output image: what the coils are being told. Starts at every
        # valve's safe state, which is its de-energized state (ARCHITECTURE 3.3).
        self.outputs = dict((v.id, v.safe_state) for v in self.valves.values())
        now = clock()
        # id -> {"at": monotonic s the valve entered its state, "src": who asked last}
        self.last = dict((v.id, {"at": now, "src": "init"}) for v in self.valves.values())
        self._momentary_due = {}     # id -> monotonic s at which to revert
        self._events = []

        # Link watchdog state. `lost` is true from boot: a controller that has
        # never had a commander behaves as link-lost, which for a disarmed,
        # safe stand means nothing happens.
        self._link_lost = True
        self._link_lost_at = now
        self._link_announced = False    # whether this loss was logged (something was live)
        self._link_safed = False

        # Operations a commander may request: name -> handler(args, src, now)
        # returning (ok, error) or (ok, error, extra_reply_fields). Replies are
        # built by the scan, which adds the fresh state snapshot.
        self.ops = {
            "valve.set": self._op_valve_set,
            "safe_all": self._op_safe_all,
            "arm": self._op_arm,
            "abort": self._op_abort,
            "abort.clear": self._op_abort_clear,
            "block.set": self._op_block_set,
            "bundle.activate": self._op_bundle_activate,
            "tare": self._op_tare,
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

    # ------------------------------------------------------------ config ----

    def configure(self, cfg, bundle_hash, now):
        """Take a stand config from a bundle. Returns (ok, error).

        Valves that still exist keep their state; ones that are gone are
        dropped; new ones start safe. Regulators keep their run-time settings
        (the file holds the starting values), and one whose valve or definition
        is gone is turned off first.

        Refused while ARMED or in ABORT. ARCHITECTURE 5.3 allows some armed
        activations; until sequences exist (the case that allowance is for),
        the simple rule is the safe one, and GC shows DIFFERS until a disarm.
        """
        if self.armed:
            return False, "cannot activate a configuration while ARMED - disarm first"
        if self.aborted:
            return False, "cannot activate a configuration during an ABORT - clear it first"
        if not isinstance(cfg, dict) or not isinstance(cfg.get("valves"), list):
            return False, "bundle has no stand.valves list"

        safety = cfg.get("safety") or {}
        require_arm = safety.get("requireArmToActuate", True) is not False
        try:
            valves = [Valve.from_wire(v, require_arm) for v in cfg["valves"]]
        except (KeyError, TypeError, ValueError) as exc:
            return False, "bad valve in bundle: %s" % (exc,)
        ids = [v.id for v in valves]
        if len(set(ids)) != len(ids):
            return False, "bundle has duplicate valve ids"
        sensors = set(s if isinstance(s, str) else s.get("id") for s in (cfg.get("sensors") or []))

        link_loss = dict(DEFAULT_LINK_LOSS)
        for key, value in (safety.get("linkLoss") or {}).items():
            if key in link_loss:
                link_loss[key] = value
        if link_loss["then"] not in ("safe", "hold"):
            return False, 'safety.linkLoss.then must be "safe" or "hold"'
        feedback_cfg = dict(DEFAULT_FEEDBACK)
        for key, value in (cfg.get("feedback") or {}).items():
            if key in feedback_cfg:
                feedback_cfg[key] = value

        # Build the new regulators against the NEW tables before touching the
        # running ones, so a bad bundle leaves the stand exactly as it was.
        old_valves, old_sensors = self.valves, self.sensors
        self.valves = dict((v.id, v) for v in valves)
        self.sensors = sensors
        try:
            blocks = []
            for entry in cfg.get("bangbang") or []:
                blocks.append(BangBang(self, entry))
            if isinstance(cfg.get("gn2Press"), dict):
                gn2 = dict(cfg["gn2Press"])
                gn2.setdefault("id", "gn2Press")
                blocks.append(BangBang(self, gn2, sensor_selectable=True))
            if isinstance(cfg.get("goxPurge"), dict):
                blocks.append(GoxPurge(self, cfg["goxPurge"]))
            for b in blocks:
                if b.id in self.blocks and type(self.blocks[b.id]) is type(b):
                    b.adopt(self.blocks[b.id])
                if b.valve not in self.valves:
                    raise ValueError("regulator %s: unknown valve %r" % (b.id, b.valve))
                err = b.check(b.settings)
                if err:
                    raise ValueError("regulator %s: %s" % (b.id, err))
            if len(set(b.id for b in blocks)) != len(blocks):
                raise ValueError("duplicate regulator ids")
        except (KeyError, TypeError, ValueError) as exc:
            self.valves, self.sensors = old_valves, old_sensors
            return False, "bad regulator in bundle: %s" % (exc,)

        # Commit. Disarmed means no `requiresArm` regulator is on, but one that
        # does not require ARM may be: it goes off with its old definition.
        new_valves, new_sensors = self.valves, self.sensors
        self.valves, self.sensors = old_valves, old_sensors
        for b in self.blocks.values():
            b.disable("configuration changed", "bundle", now)
        self.valves, self.sensors = new_valves, new_sensors
        for vid in list(self.outputs):
            if vid not in self.valves:
                del self.outputs[vid]
                del self.last[vid]
                self._momentary_due.pop(vid, None)
        for v in valves:
            if v.id not in self.outputs:
                self.outputs[v.id] = v.safe_state
                self.last[v.id] = {"at": now, "src": "init"}
        self.blocks = dict((b.id, b) for b in blocks)
        self.block_order = [b.id for b in blocks]
        self.link_loss = link_loss
        self.feedback_cfg = feedback_cfg
        self.fb = dict((vid, st) for vid, st in self.fb.items() if vid in self.valves)
        try:
            self.auto_disarm_s = max(0.0, float(safety.get("autoDisarmAfterSeconds") or 0))
        except (TypeError, ValueError):
            self.auto_disarm_s = 0.0
        self.bundle_hash = bundle_hash
        self.changed = True
        self.log("info", "configuration %s activated: %d valves, %d sensors, %d regulators"
                 % (bundle_hash[:8] if bundle_hash else "?", len(self.valves), len(self.sensors), len(self.blocks)), "bundle")
        return True, None

    def _op_bundle_activate(self, args, src, now):
        """{text, hash}: `text` is the bundle as JSON text and `hash` its
        SHA-256. Hashing the exact text sent sidesteps any disagreement between
        two languages about how to canonicalise numbers."""
        text = args.get("text")
        if not isinstance(text, str):
            return False, "bundle.activate needs args.text (the bundle as JSON text)"
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if args.get("hash") and args["hash"] != digest:
            return False, "bundle hash mismatch: sent %s, computed %s" % (args["hash"], digest)
        try:
            bundle = json.loads(text)
        except ValueError as exc:
            return False, "bundle is not valid JSON: %s" % (exc,)
        if not isinstance(bundle, dict):
            return False, "bundle must be a JSON object"
        ok, err = self.configure(bundle.get("stand"), digest, now)
        if not ok:
            return False, err
        if self.store is not None:
            # Kept so the controller boots into this configuration without GC
            # (ARCHITECTURE 5.3). A failed write is said, not fatal: the stand
            # is running the bundle either way.
            saved = self.store.save(text, digest)
            if saved is not None:
                self.log("error", "configuration is active but could NOT be saved to disk: %s" % saved, "bundle")
        return True, None, {"hash": digest}

    def load_stored(self, now):
        """Boot into the last activated bundle, or the one before it."""
        if self.store is None:
            return None
        for label, text, digest in self.store.candidates():
            try:
                ok, err = self.configure(json.loads(text).get("stand"), digest, now)
            except (ValueError, AttributeError) as exc:
                ok, err = False, str(exc)
            if ok:
                if label != "active":
                    self.log("error", "the active configuration would not load; running the PREVIOUS one (%s)"
                             % digest[:8], "bundle")
                return label
            self.log("error", "stored %s configuration would not load: %s" % (label, err), "bundle")
        return None

    # -------------------------------------------------------------- gate ----

    def owner_of(self, valve_id):
        """The regulator driving this valve right now, or None."""
        for b in self.blocks.values():
            if b.owns(valve_id):
                return b
        return None

    def gate(self, valve_id, state, src, now, internal=False, from_abort=False, by=None, quiet=False):
        """The one command gate. Returns (ok, error_or_None).

        internal    a stand-initiated command (SAFE ALL, abort states, a
                    regulator's own pulses): logged as `control`, not `command`
        from_abort  may move a valve away from safe during an ABORT (the abort
                    states themselves) and past the ARM check
        by          the regulator issuing the command, so it is not refused as
                    a second source on its own valve
        quiet       do not log the move (a regulator's pulses would bury the log)
        """
        valve = self.valves.get(valve_id)
        if valve is None:
            return False, 'unknown valve "%s"' % (valve_id,)
        if state != OPEN and state != CLOSED:
            return False, 'state must be "open" or "closed"'
        safe_direction = state == valve.safe_state

        # One controller per valve. Anyone may always take a regulator's valve
        # toward safe, and doing so turns the regulator off: it is "stop
        # pressurising", not a fight over the coil. Away from safe is refused.
        owner = self.owner_of(valve_id)
        if owner is not None and owner is not by:
            if not safe_direction:
                return False, "%s is driven by %s - turn it off before commanding this valve" % (valve.name, owner.name)
            owner.disable("%s commanded %s" % (valve_id, state), src, now)

        if not safe_direction:
            # While an overpressure close is holding, nobody opens what it shut.
            for b in self.blocks.values():
                p = b.over(self.readings) if valve_id in b.guarded else None
                if p is not None:
                    return False, ("%s reads %.0f, at or above the %g overpressure close - vent it down first"
                                   % (b.settings["sensor"], p, b.settings["overpressure"]))
            if self.aborted and not from_abort:
                return False, "stand is in ABORT - clear the abort to command this valve"
            if valve.requires_arm and not self.armed and not from_abort:
                return False, "%s requires the stand to be ARMED" % valve.name

        previous = self.outputs[valve_id]
        self.outputs[valve_id] = state
        if previous != state:
            # `at` is when the valve entered the position it is in, as the UI's
            # "open for 2m 14s". Re-commanding a position it holds is not a move.
            self.last[valve_id] = {"at": now, "src": src}
            if not quiet:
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

    # ------------------------------------------------------------- scan ----

    def safety(self, now, readings, hb_age_ms, feedback=None):
        """SAFETY phase: the link watchdog, then the stand-wide trips. Runs
        before regulators and scripts and can only move the stand toward safe."""
        self.readings = readings
        self._link_watchdog(now, hb_age_ms)
        self._check_feedback(now, feedback)
        for bid in self.block_order:
            self.blocks[bid].check_trips(now, readings)

    def _check_feedback(self, now, feedback):
        """Compare measured coil current with what each valve is commanded to.

        `feedback` is valve id -> amps from the I/O backend, or None when the
        backend does not measure it. A disagreement that outlasts the settling
        time is a feedback fault on that valve: a relay that did not pull in, a
        welded contact, a broken coil or a wiring fault. It is checked here,
        every scan, so it is caught whether or not GC is connected.
        """
        if not feedback:
            if self.fb:
                self.fb = {}
            return
        cfg = self.feedback_cfg
        for vid, valve in self.valves.items():
            amps = feedback.get(vid)
            if not isinstance(amps, (int, float)) or isinstance(amps, bool) or amps != amps:
                self.fb.pop(vid, None)
                continue
            st = self.fb.get(vid)
            if st is None:
                st = self.fb[vid] = {"amps": amps, "energized": False, "fault": None, "since": None}
            st["amps"] = amps
            st["energized"] = amps >= cfg["thresholdA"]
            expected = valve.energized(self.outputs[vid])
            if st["energized"] == expected:
                if st["fault"]:
                    self.log("info", "%s coil current agrees with its command again (%.2f A)" % (vid, amps), "feedback")
                st["fault"] = None
                st["since"] = None
                continue
            if st["since"] is None:
                st["since"] = now
            # Measured from the later of "began disagreeing" and "last moved":
            # a valve that was just commanded is allowed its settling time.
            start = max(st["since"], self.last[vid]["at"])
            if st["fault"] is None and (now - start) * 1000.0 >= cfg["settleMs"]:
                st["fault"] = "commanded %s, measured %.2f A" % ("ENERGIZED" if expected else "DE-ENERGIZED", amps)
                self.log("error", "*** VALVE FEEDBACK FAULT *** %s (%s): %s" % (vid, valve.name, st["fault"]), "feedback")
                if cfg["trip"] and not self.aborted:
                    self.abort("valve feedback fault on %s: %s" % (vid, st["fault"]), now, "feedback")

    def run_blocks(self, now, readings):
        """BLOCKS phase."""
        for bid in self.block_order:
            self.blocks[bid].update(now, readings)

    def update(self, now):
        """Per-scan housekeeping that issues commands: momentary reverts and
        the auto-disarm timer."""
        if self._momentary_due:
            for vid in [v for v, due in self._momentary_due.items() if now >= due]:
                self.gate(vid, self.valves[vid].safe_state, "momentary-timeout", now, internal=True)
        if self.armed and self.auto_disarm_s > 0 and now - self.armed_at > self.auto_disarm_s:
            self.set_armed(False, "auto-disarm timer", now)

    def live(self):
        """Whether anything is away from rest: armed, a regulator on, or a
        valve off its safe state."""
        if self.armed or any(b.enabled for b in self.blocks.values()):
            return True
        return any(self.outputs[v.id] != v.safe_state for v in self.valves.values())

    def _link_watchdog(self, now, hb_age_ms):
        policy = self.link_loss
        lost = hb_age_ms is None or hb_age_ms > policy["afterMs"]
        if not lost:
            if self._link_lost and self._link_announced:
                self.log("info", "GC link restored. Nothing is re-armed or re-enabled by a reconnect.", "link")
            self._link_lost = False
            self._link_announced = False
            self._link_safed = False
            return

        if not self._link_lost:
            self._link_lost = True
            # The silence began afterMs ago; the disarm deadline counts from there.
            self._link_lost_at = now - policy["afterMs"] / 1000.0
        if policy["then"] == "hold":
            if not self._link_announced and self.live():
                self._link_announced = True
                self.log("error", "*** GC LINK LOST *** - policy is HOLD: nothing is changed", "link")
            return

        if not self._link_announced and self.live():
            self._link_announced = True
            self.log("error", "*** GC LINK LOST *** - regulators stopped; SAFE ALL and DISARM in %.0f s unless it returns"
                     % max(0.0, policy["disarmAfterMs"] / 1000.0 - (now - self._link_lost_at)), "link")
            for b in self.blocks.values():
                b.disable("GC link lost", "link", now)
        if not self._link_safed and now - self._link_lost_at >= policy["disarmAfterMs"] / 1000.0 and self.live():
            self._link_safed = True
            self._link_announced = True
            self.log("error", "*** GC LINK LOST %.0f s *** - driving the stand safe and disarming"
                     % (now - self._link_lost_at), "link")
            self.safe_all("link", now)
            self.set_armed(False, "link", now)

    # --------------------------------------------------------------- ops ----

    def _op_valve_set(self, args, src, now):
        return self.gate(args.get("valve"), args.get("state"), src, now)

    def _op_safe_all(self, args, src, now):
        self.safe_all(src, now)
        return True, None

    def safe_all(self, src, now):
        """Every regulator off and every valve to its safe state. Always accepted."""
        for b in self.blocks.values():
            b.disable("safe all", src, now)
        failures = []
        for v in self.valves.values():
            ok, err = self.gate(v.id, v.safe_state, src, now, internal=True, from_abort=True)
            if not ok:
                failures.append("%s: %s" % (v.id, err))
        if failures:
            self.log("error", "SAFE STATE incomplete: " + "; ".join(failures), src)
        else:
            self.log("command", "ALL ACTUATORS -> SAFE STATE", src)

    def _op_arm(self, args, src, now):
        return self.set_armed(bool(args.get("armed")), src, now)

    def set_armed(self, armed, src, now):
        if armed and self.aborted:
            return False, "cannot ARM while the stand is in ABORT - clear the abort first"
        if armed == self.armed:
            return True, None
        self.armed = armed
        self.armed_at = now if armed else None
        self.changed = True
        if armed:
            self.log("arm", "*** STAND ARMED *** - actuators are live", src)
        else:
            self.log("arm", "STAND DISARMED", src)
            # Disarming drops closed-loop control; it does not move any other valve.
            for b in self.blocks.values():
                if b.requires_arm:
                    b.disable("stand disarmed", "disarm", now)
        return True, None

    def _op_abort(self, args, src, now):
        self.abort(str(args.get("reason") or "Operator abort"), now, src)
        return True, None

    def abort(self, reason, now, src="controller"):
        """Latch a stand-wide ABORT. Always accepted; a second one is a no-op.

        Regulators go off first so that none can drive a valve back, then every
        valve goes to its abort state. (An abort SEQUENCE, where the config
        names one, belongs to the sequence engine in Phase 3; until then the
        abort states are applied directly, which is what the legacy stand does
        when its abort sequence cannot start.)
        """
        if self.aborted:
            return
        self.aborted = True
        self.abort_reason = reason
        self.abort_at = now
        self.changed = True
        self.log("abort", "*** ABORT *** %s" % reason, src)
        for b in self.blocks.values():
            b.disable("abort", "abort", now)
        for v in self.valves.values():
            self.gate(v.id, v.abort_state, "abort", now, internal=True, from_abort=True)

    def _op_abort_clear(self, args, src, now):
        if not self.aborted:
            return False, "no active abort"
        self.aborted = False
        self.abort_reason = None
        self.abort_at = None
        self.armed = False
        self.armed_at = None
        self.changed = True
        self.log("arm", "Abort cleared - stand is DISARMED", src)
        return True, None

    def _op_block_set(self, args, src, now):
        block = self.blocks.get(args.get("id"))
        if block is None:
            return False, 'unknown regulator "%s"' % (args.get("id"),)
        patch = dict((k, v) for k, v in args.items() if k != "id")
        ok, err = block.set(patch, src, now, self.readings)
        self.changed = True
        return ok, err

    def _op_tare(self, args, src, now):
        """{sensors: [...], clear?}. Zero channels against their current reading.

        A tare changes what every later reading MEANS. Zeroing a tank
        transducer sitting at 450 psi tells the stand it is at ambient, and a
        regulator acting on that number would put 450 psi on top of what is
        already there. So it is refused for any sensor a live regulator is
        steering on. ARM alone is not a reason to refuse: with nothing
        regulating, a tare moves a number, not a valve.
        """
        ids = args.get("sensors")
        if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
            return False, "tare needs args.sensors, a list of sensor ids"
        unknown = [i for i in ids if i not in self.sensors]
        if unknown:
            return False, "unknown sensor(s): %s" % ", ".join(unknown)
        steered = [i for i in ids if any(b.enabled and b.sensor == i for b in self.blocks.values())]
        if steered:
            return False, ("%s is under active regulator control - turn the regulator off before taring it"
                           % ", ".join(steered))
        if self.io is None or not getattr(self.io, "can_tare", False):
            return False, "this I/O backend cannot zero sensors"
        clear = bool(args.get("clear"))
        tared, skipped = self.io.tare(ids, clear)
        if skipped:
            self.log("warn", "TARE: no reading to zero against for %s" % ", ".join(skipped), src)
        if not tared:
            return False, "nothing was tared"
        # Loud on purpose: every reading after this line means something
        # different from the ones before it, and the log has to show where.
        self.log("command", "*** %s *** %d channel(s): %s"
                 % ("TARE CLEARED" if clear else "TARE", len(tared), ", ".join(tared)), src)
        return True, None, {"tared": tared, "skipped": skipped}

    # ---------------------------------------------------------- snapshot ----

    def valves_frame(self):
        """The `valves` object of a telemetry frame (fresh dicts every call:
        the comms thread encodes them after the scan has moved on)."""
        out = {}
        for vid in self.valves:
            last = self.last[vid]
            owner = self.owner_of(vid)
            out[vid] = {
                "state": self.outputs[vid],
                "owner": ("block:%s" % owner.id) if owner else None,
                "at": last["at"],
                "src": last["src"],
            }
            st = self.fb.get(vid)
            if st is not None:
                out[vid]["amps"] = st["amps"]
                out[vid]["energized"] = st["energized"]
                out[vid]["fault"] = st["fault"]
        return out

    def blocks_frame(self, now):
        return dict((bid, self.blocks[bid].frame(now)) for bid in self.block_order)
