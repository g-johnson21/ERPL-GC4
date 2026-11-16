"""Stand state: ARM / ABORT, the valve output image and the one command gate.

This is the controller's port of server/state.js: the part of GC-4 that used
to be the authority and is now a view (ARCHITECTURE sections 4.3 and 6).

    DISARMED  the ARM relay is open and every valve coil is without power.
              No command that would ENERGIZE a coil is accepted, for any valve,
              whatever `requiresArm` or `requireArmToActuate` say (they are read
              so old configs load, and cannot change the hardware). Disarming
              itself drops power: every valve falls to its de-energized
              position. Every regulator is off.
    ARMED     full control.
    ABORT     latched. Every regulator is off and every valve is driven to its
              `abortState`. Only safe-direction commands are accepted until it
              is cleared, and clearing leaves the stand DISARMED.

The rule that makes that workable: a command toward a valve's `safeState` is
always accepted, provided it does not need valve power (a `safeState` is meant
to be the de-energized state, ARCHITECTURE 3.3). The stand can always be made
safer, never less safe.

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
from .script.check import check as check_scripts
from .script.engine import Engine

OPEN = "open"
CLOSED = "closed"

# What the controller does when GC goes quiet (ARCHITECTURE 6.2). Overridden by
# `safety.linkLoss` in the stand config.
#   afterMs        heartbeat silence that counts as a lost link
#   then           "safe": stop the regulators at afterMs, then SAFE ALL and
#                  DISARM at disarmAfterMs.  "hold": log it and do nothing.
#   disarmAfterMs  silence after which the stand is driven safe and disarmed
#   ifSequenceRunning  what a running sequence means (ARCHITECTURE 6.2):
#                  "finish": let it finish, then apply `then` (the regulators it
#                  started stay on until it ends). A sequence waiting at a
#                  hold_point cannot be answered with the link down, so it is
#                  stopped instead.  "abort": ABORT at afterMs.  "stop": stop
#                  the sequence at afterMs (nothing is safed by that alone).
#   finishMaxMs    how long `finish` may wait, counted from the moment the link
#                  was declared lost (afterMs of silence). Past it the sequence
#                  is stopped and the policy applies: a sequence that never ends
#                  must not keep the stand from being driven safe.
DEFAULT_LINK_LOSS = {"afterMs": 2000, "then": "safe", "disarmAfterMs": 10000, "ifSequenceRunning": "finish",
                     "finishMaxMs": 60000}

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
    caps = ("valves", "arm", "abort", "blocks", "bundle", "sequences", "scripts")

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
        # Called after a bundle changed what the backend wires up (main.py
        # uses it to refresh the capability list advertised in hello).
        self.io_changed = None
        # Where an activated bundle is kept across a restart (bundle.BundleStore).
        self.store = store
        self.feedback_cfg = dict(DEFAULT_FEEDBACK)
        self.fb = {}                    # valve id -> {amps, energized, fault, since}
        self.blocks = {}                # id -> regulator, in config order
        self.block_order = []
        self.bundle_hash = None
        self.link_loss = dict(DEFAULT_LINK_LOSS)
        self.auto_disarm_s = 0.0
        # The StandScript engine: rules, trips, permits and sequences, both
        # script and JSON timeline (script/engine.py). Empty until a bundle.
        self.engine = Engine(self)
        self.script_cfg = None
        # Hash of everything an armed activation may NOT change: the stand
        # config without its sequences, the wiring, and the script program
        # without its @sequence functions (see configure).
        self.nonseq_digest = None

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
        self._pulse_due = {}         # id -> (monotonic s, state, src): a script's pulse() ending
        self._events = []

        # Link watchdog state. `lost` is true from boot: a controller that has
        # never had a commander behaves as link-lost, which for a disarmed,
        # safe stand means nothing happens.
        self._link_lost = True
        self._link_lost_at = now
        self._link_declared_at = now
        self._link_announced = False    # whether this loss was logged (something was live)
        self._link_safed = False
        self._link_regs_stopped = False
        self._link_seq_handled = False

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
            "bundle.check": self._op_bundle_check,
            "tare": self._op_tare,
            "seq.start": self._op_seq_start,
            "seq.stop": self._op_seq_stop,
            "seq.proceed": self._op_seq_proceed,
            "seq.list": self._op_seq_list,
            "param.set": self._op_param_set,
            "rule.enable": self._op_rule_enable,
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

    def emit(self, ev, **fields):
        """A non-log event for GC (`sequence`, `hold`, `fault`; PROTOCOL 4.2)."""
        msg = {"ev": ev, "t": self.clock(), "time": self.wall()}
        msg.update(fields)
        self._events.append(msg)

    def drain_events(self):
        out, self._events = self._events, []
        return out

    # ------------------------------------------------------------ config ----

    def configure(self, cfg, bundle_hash, now, scripts=None, wiring=None):
        """Take a stand config, and its scripts, from a bundle. Returns
        (ok, error) or (False, error, {"diagnostics": [...]}).

        Valves that still exist keep their state; ones that are gone are
        dropped; new ones start safe. Regulators keep their run-time settings
        (the file holds the starting values), and one whose valve or definition
        is gone is turned off first.

        WHEN IT MAY BE ACTIVATED (PROTOCOL 6)
            never while a sequence is running or in ABORT;
            while ARMED only if nothing but sequences changed (the JSON
            autosequences and the script's @sequence functions): rules, trips,
            permits, constants, regulators, valves and wiring need a disarm.
            Everything the scripts say is checked first and a bundle with any
            check error is refused whole, leaving the running program as it was.
        """
        if self.engine.running:
            return False, "cannot activate a configuration while a sequence is running"
        if self.aborted:
            return False, "cannot activate a configuration during an ABORT - clear it first"
        if not isinstance(cfg, dict) or not isinstance(cfg.get("valves"), list):
            return False, "bundle has no stand.valves list"
        if scripts is None:
            scripts = {}
        if not isinstance(scripts, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in scripts.items()):
            return False, "bundle.scripts must be {file name: source text}"

        result = check_scripts(scripts, cfg)
        if not result.ok:
            errors = result.errors
            first = errors[0]
            return (False, "scripts did not check: %d error(s); first: %s" % (len(errors), first),
                    {"diagnostics": [d.to_dict() for d in result.diagnostics]})
        digest = self._nonseq_digest(cfg, wiring, result)
        if self.armed:
            if self.nonseq_digest is None or digest != self.nonseq_digest:
                return False, ("cannot activate a configuration while ARMED - disarm first "
                               "(only changes to sequences may be activated while armed)")
            return self._replace_sequences(cfg, bundle_hash, result, now)

        safety = cfg.get("safety") or {}
        require_arm = safety.get("requireArmToActuate", True) is not False
        try:
            valves = [Valve.from_wire(v, require_arm) for v in cfg["valves"]]
        except (KeyError, TypeError, ValueError) as exc:
            return False, "bad valve in bundle: %s" % (exc,)
        ids = [v.id for v in valves]
        if len(set(ids)) != len(ids):
            return False, "bundle has duplicate valve ids"
        # ARM is a physical relay: every disarm drops every valve to its
        # de-energized position. A safeState that is not that position would go
        # UNSAFE on each disarm and could never be safed without ARM.
        bad, excepted = [], []
        for raw in cfg["valves"]:
            no = bool(raw.get("normallyOpen", False))
            rest = "open" if no else "closed"
            if raw.get("safeState", CLOSED) == rest:
                continue
            if raw.get("safeStateException") is True:
                reason = raw.get("safeStateExceptionReason")
                if isinstance(reason, str) and reason.strip():
                    excepted.append((raw.get("id"), reason.strip()))
                else:
                    bad.append("%s (safeStateException needs a safeStateExceptionReason)" % raw.get("id"))
                continue
            bad.append("%s (safeState %s but %s: de-energized is %s)" % (
                raw.get("id"), raw.get("safeState", CLOSED), "normallyOpen" if no else "not normallyOpen", rest))
        if bad:
            return False, ("safeState must be the de-energized state (ARCHITECTURE 3.3); fix normallyOpen or safeState, "
                           "or mark an accepted exception with safeStateException and safeStateExceptionReason: "
                           + "; ".join(bad))
        sensors = set(s if isinstance(s, str) else s.get("id") for s in (cfg.get("sensors") or []))
        if wiring is not None and self.io is not None:
            why = self.io.check_wiring(wiring, ids, sorted(sensors))
            if why:
                return False, "wiring refused: %s" % why

        link_loss = dict(DEFAULT_LINK_LOSS)
        for key, value in (safety.get("linkLoss") or {}).items():
            if key in link_loss:
                link_loss[key] = value
        if link_loss["then"] not in ("safe", "hold"):
            return False, 'safety.linkLoss.then must be "safe" or "hold"'
        fm = link_loss["finishMaxMs"]
        if isinstance(fm, bool) or not isinstance(fm, (int, float)) or fm <= 0:
            return False, "safety.linkLoss.finishMaxMs must be a number of milliseconds above 0"
        if link_loss["ifSequenceRunning"] not in ("finish", "abort", "stop"):
            return False, 'safety.linkLoss.ifSequenceRunning must be "finish", "abort" or "stop"'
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
        self.script_cfg = cfg.get("scripts") if isinstance(cfg.get("scripts"), dict) else None
        self.nonseq_digest = digest
        self.engine.load(result, self.saved_params())
        self.changed = True
        if self.io is not None:
            # The backend learns the valve table (polarity) and, when the bundle
            # carries one, the wiring. What it says is unassigned is logged ONCE here.
            for note in self.io.apply_wiring(wiring, self.valves, sorted(self.sensors)) or []:
                self.log("warn", "wiring: " + note, "bundle")
            if self.io_changed is not None:
                self.io_changed()
        for vid, reason in excepted:
            self.log("error", "SAFE STATE EXCEPTION: %s safeState is NOT its de-energized state, so every disarm "
                     "drives it away from safe. Accepted because: %s" % (vid, reason), "bundle")
        loose = [v["id"] for v in cfg["valves"] if v.get("requiresArm") is False]
        if not require_arm or loose:
            self.log("warn", "config says %s may move while DISARMED; the hardware will not allow it: the ARM relay "
                     "powers every output channel, so while disarmed no valve or igniter can be energized"
                     % ("EVERY valve (safety.requireArmToActuate is false)" if not require_arm
                        else "%d valve(s) (%s)" % (len(loose), ", ".join(loose))), "bundle")
        self.log("info", "configuration %s activated: %d valves, %d sensors, %d regulators, %d sequences, %d rules/trips"
                 % (bundle_hash[:8] if bundle_hash else "?", len(self.valves), len(self.sensors), len(self.blocks),
                    len(self.engine.catalog), len(self.engine.rule_states) + len(self.engine.trip_states)), "bundle")
        return True, None

    @staticmethod
    def _nonseq_digest(cfg, wiring, result):
        body = dict((k, v) for k, v in cfg.items() if k != "autosequences")
        text = json.dumps([body, wiring, result.nonseq], sort_keys=True, default=str)
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    def _replace_sequences(self, cfg, bundle_hash, result, now):
        """An armed activation that only changes sequences: swap the program
        and touch nothing else (valves, regulators and ARM stay as they are)."""
        self.engine.replace_sequences(result)
        self.bundle_hash = bundle_hash
        self.changed = True
        self.log("warn", "configuration %s activated WHILE ARMED: sequences replaced, nothing else changed"
                 % (bundle_hash[:8] if bundle_hash else "?"), "bundle")
        return True, None

    def saved_params(self):
        return self.store.load_params() if self.store is not None else {}

    def save_params(self, params):
        if self.store is not None:
            err = self.store.save_params(params)
            if err is not None:
                self.log("error", "parameters could NOT be saved to disk: %s" % err, "bundle")

    def _parse_bundle(self, args):
        """{text, hash} -> (bundle dict, digest) or (None, error)."""
        text = args.get("text")
        if not isinstance(text, str):
            return None, "needs args.text (the bundle as JSON text)"
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if args.get("hash") and args["hash"] != digest:
            return None, "bundle hash mismatch: sent %s, computed %s" % (args["hash"], digest)
        try:
            bundle = json.loads(text)
        except ValueError as exc:
            return None, "bundle is not valid JSON: %s" % (exc,)
        if not isinstance(bundle, dict):
            return None, "bundle must be a JSON object"
        return (bundle, digest), None

    def _op_bundle_activate(self, args, src, now):
        """{text, hash}: `text` is the bundle as JSON text and `hash` its
        SHA-256. Hashing the exact text sent sidesteps any disagreement between
        two languages about how to canonicalise numbers. The bundle is
        {"stand": {...}, "scripts": {"name.py": "source"}, "wiring": {...}}.
        A refusal for a script error carries `diagnostics` (file, line, col,
        message, severity) so GC can show them against the source."""
        got, err = self._parse_bundle(args)
        if got is None:
            return False, "bundle.activate " + err
        bundle, digest = got
        res = self.configure(bundle.get("stand"), digest, now, bundle.get("scripts"), bundle.get("wiring"))
        if not res[0]:
            return res
        if self.store is not None:
            # Kept so the controller boots into this configuration without GC
            # (ARCHITECTURE 5.3). A failed write is said, not fatal: the stand
            # is running the bundle either way.
            saved = self.store.save(args["text"], digest)
            if saved is not None:
                self.log("error", "configuration is active but could NOT be saved to disk: %s" % saved, "bundle")
        return True, None, {"hash": digest}

    def _op_bundle_check(self, args, src, now):
        """{text}: validate a bundle without activating it. The reply says
        `valid`, carries every diagnostic, and for a valid bundle the program's
        `summary` (sequences, rules, trips, permits, params). Refusals that
        are not about scripts (a bad regulator, say) come back as `error`."""
        got, err = self._parse_bundle(args)
        if got is None:
            return False, "bundle.check " + err
        bundle, digest = got
        stand_cfg = bundle.get("stand")
        scripts = bundle.get("scripts") or {}
        extra = {"hash": digest, "valid": False, "diagnostics": [], "summary": None, "error": None}
        if not isinstance(stand_cfg, dict) or not isinstance(scripts, dict):
            extra["error"] = "bundle needs stand (an object) and scripts ({file: source})"
            return True, None, extra
        result = check_scripts(scripts, stand_cfg)
        extra["diagnostics"] = [d.to_dict() for d in result.diagnostics]
        if not result.ok:
            extra["error"] = "scripts did not check"
            return True, None, extra
        # Everything else activation would refuse, on a scratch stand.
        scratch = Stand([], self.clock, self.wall)
        res = scratch.configure(stand_cfg, digest, now, scripts, bundle.get("wiring"))
        if not res[0]:
            extra["error"] = res[1]
            return True, None, extra
        if bundle.get("wiring") is not None and self.io is not None:
            why = self.io.check_wiring(bundle["wiring"], [v.get("id") for v in stand_cfg.get("valves") or []],
                                       [s if isinstance(s, str) else s.get("id") for s in stand_cfg.get("sensors") or []])
            if why:
                extra["error"] = "wiring refused: %s" % why
                return True, None, extra
        extra["valid"] = True
        extra["summary"] = result.summary()
        return True, None, extra

    def load_stored(self, now):
        """Boot into the last activated bundle, or the one before it."""
        if self.store is None:
            return None
        for label, text, digest in self.store.candidates():
            try:
                bundle = json.loads(text)
                res = self.configure(bundle.get("stand"), digest, now, bundle.get("scripts"), bundle.get("wiring"))
                ok, err = res[0], res[1]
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
                    states themselves), past ownership and permits. It can
                    NEVER get past a dead valve bus: nothing that energizes a
                    coil is accepted while the stand is DISARMED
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

        # The ARM relay feeds every output channel. Disarmed, no coil can be
        # energized, so no command that would energize one is accepted: not an
        # operator's, a script's, a regulator's, SAFE ALL's or ABORT's. A
        # command that de-energizes is always accepted. This is the only ARM
        # check on the controller; `requiresArm` no longer matters to it.
        if not self.armed and valve.energized(state):
            return False, "stand is DISARMED - valve power is off"

        # A valve with no relay line in the wiring can never be powered. Asking
        # to energize it is refused with the reason, whoever asks; the
        # de-energizing direction is accepted (there is nothing to turn off).
        if valve.energized(state) and self.io is not None and not self.io.valve_wired(valve_id):
            return False, "%s has no relay line assigned in the wiring - it cannot be energized" % valve.name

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
            # A script `permit`. Never reached for a command toward safe, and
            # not applied to the abort path: ABORT must not be talked out of
            # its own states (the checker already refuses a permit on the safe
            # direction).
            if not from_abort:
                ok, why = self.engine.check_permit(valve_id, state, src)
                if not ok:
                    return False, why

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
        self._pulse_due.pop(valve_id, None)
        if valve.momentary and state == OPEN:
            self._momentary_due[valve_id] = now + valve.momentary_ms / 1000.0
        return True, None

    # ------------------------------------------------------------- scan ----

    def safety(self, now, readings, hb_age_ms, feedback=None):
        """SAFETY phase: the link watchdog, then the stand-wide trips. Runs
        before regulators and scripts and can only move the stand toward safe."""
        self.readings = readings
        self.engine.safety(now, readings)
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

    def run_scripts(self, now, readings):
        """SCRIPTS phase: rules, then the running sequence."""
        self.engine.run_scripts(now, readings)

    def kick(self, now):
        """After the requests of the GATE phase: a sequence they started takes
        its first steps now rather than a scan later."""
        self.engine.kick(now)

    def schedule_revert(self, valve_id, due, state, src):
        """A script's pulse(): put the valve to `state` at `due`, unless
        something else commands it first (the gate cancels it)."""
        self._pulse_due[valve_id] = (due, state, src)

    def before_sequence(self, unit, src, is_abort):
        """Starting any sequence but the abort sequence turns the GOX purge
        loop off first and refuses if its valve cannot be closed (the legacy
        interlock: matching "any sequence" rather than the hot fire by name is
        deliberate, because a renamed copy of the hot fire must not slip past)."""
        for b in self.blocks.values():
            if isinstance(b, GoxPurge) and b.enabled:
                b.disable('sequence "%s" starting' % unit.label, src, self.engine.now)
                if self.outputs.get(b.valve) != "closed" and not is_abort:
                    return False, '%s could not be closed - "%s" not started' % (b.valve, unit.label)
        return True, None

    def update(self, now):
        """Per-scan housekeeping that issues commands: momentary and pulse
        reverts and the auto-disarm timer."""
        if self._momentary_due:
            for vid in [v for v, due in self._momentary_due.items() if now >= due]:
                self.gate(vid, self.valves[vid].safe_state, "momentary-timeout", now, internal=True)
        if self._pulse_due:
            for vid in [v for v, p in self._pulse_due.items() if now >= p[0]]:
                _due, state, src = self._pulse_due.pop(vid)
                ok, err = self.gate(vid, state, src, now, internal=True)
                if not ok:
                    self.log("error", "%s pulse could not end (%s -> %s): %s" % (src, vid, state, err), src)
        if self.armed and self.auto_disarm_s > 0 and now - self.armed_at > self.auto_disarm_s:
            self.set_armed(False, "auto-disarm timer", now)

    def live(self):
        """Whether anything is away from rest: armed, a regulator on, or a
        valve off its safe state."""
        if self.armed or self.engine.running or any(b.enabled for b in self.blocks.values()):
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
            self._link_regs_stopped = False
            self._link_seq_handled = False
            return

        if not self._link_lost:
            self._link_lost = True
            # The silence began afterMs ago; the disarm deadline counts from there.
            self._link_lost_at = now - policy["afterMs"] / 1000.0
            self._link_declared_at = now

        run = self.engine.active if self.engine.running else None
        if run is not None:
            self._link_sequence(run, now)
            run = self.engine.active if self.engine.running else None

        if (run is not None and policy["then"] == "safe" and policy["ifSequenceRunning"] == "finish"
                and now - self._link_declared_at >= policy["finishMaxMs"] / 1000.0):
            self.log("error", "*** GC LINK LOST *** \"%s\" did not finish within %g s of losing GC - stopped"
                     % (run.unit.label, policy["finishMaxMs"] / 1000.0), "link")
            self.engine.stop("did not finish within %g s of losing GC" % (policy["finishMaxMs"] / 1000.0), "link")
            run = None

        if policy["then"] == "hold":
            if not self._link_announced and self.live():
                self._link_announced = True
                self.log("error", "*** GC LINK LOST *** - policy is HOLD: nothing is changed", "link")
            return

        if not self._link_announced and self.live():
            self._link_announced = True
            self.log("error", "*** GC LINK LOST *** - regulators stopped; SAFE ALL and DISARM in %.0f s unless it returns"
                     % max(0.0, policy["disarmAfterMs"] / 1000.0 - (now - self._link_lost_at)), "link")
        if not self._link_regs_stopped:
            # A sequence that is allowed to finish keeps the regulators IT started;
            # the others stop now, and the rest when it ends.
            keep = run.enabled_blocks if run is not None else ()
            for b in self.blocks.values():
                if b.id not in keep:
                    b.disable("GC link lost", "link", now)
            if run is None:
                self._link_regs_stopped = True
        if run is not None:
            return          # `finish`: the disarm deadline is judged once the sequence has ended
        if not self._link_safed and now - self._link_lost_at >= policy["disarmAfterMs"] / 1000.0 and self.live():
            self._link_safed = True
            self._link_announced = True
            self.log("error", "*** GC LINK LOST %.0f s *** - driving the stand safe and disarming"
                     % (now - self._link_lost_at), "link")
            self.safe_all("link", now)
            self.set_armed(False, "link", now)

    def _link_sequence(self, run, now):
        """What a running sequence means when the link goes (ifSequenceRunning)."""
        mode = self.link_loss["ifSequenceRunning"]
        name = run.unit.label
        if self._link_seq_handled:
            return
        waiting = run.main.req is not None and run.main.req.kind == "hold"
        if waiting and mode == "finish":
            self._link_seq_handled = True
            self.log("error", "*** GC LINK LOST *** \"%s\" is waiting for an operator at a hold point, which cannot "
                     "be answered with the link down - sequence STOPPED" % name, "link")
            self.engine.stop("GC link lost at a hold point", "link")
            return
        self._link_seq_handled = True
        if mode == "abort":
            if not run.is_abort:
                self.log("error", "*** GC LINK LOST *** while \"%s\" was running - policy is ABORT" % name, "link")
                self.abort("GC link lost while \"%s\" was running" % name, now, "link")
        elif mode == "stop":
            self.log("error", "*** GC LINK LOST *** \"%s\" STOPPED (nothing is safed by that alone)" % name, "link")
            self.engine.stop("GC link lost", "link")
        else:
            self.log("error", "*** GC LINK LOST *** \"%s\" is running and will be allowed to FINISH; "
                     "the link-loss policy applies when it ends" % name, "link")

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
        if armed and self.io is not None:
            why = self.io.arm_unavailable()
            if why:
                return False, why
        self.armed = armed
        self.armed_at = now if armed else None
        self.changed = True
        if armed:
            self.log("arm", "*** STAND ARMED *** - actuators are live", src)
        else:
            self.log("arm", "STAND DISARMED", src)
            self._drop_power(now)
        return True, None

    def _drop_power(self, now):
        """The ARM relay has opened: every regulator off, and every valve falls
        to its de-energized position, as the hardware does. Logged once as a
        consequence of disarming; each valve's `at` and `src` ("disarm") change
        so the screens show what physically happened."""
        for b in self.blocks.values():
            b.disable("stand disarmed", "disarm", now)
        fell = []
        for v in self.valves.values():
            rest = OPEN if v.normally_open else CLOSED
            if self.outputs[v.id] != rest:
                ok, _err = self.gate(v.id, rest, "disarm", now, internal=True, from_abort=True, quiet=True)
                if ok:
                    fell.append("%s -> %s" % (v.id, rest.upper()))
        if fell:
            self.log("control", "DISARMED: valve power is off - %d valve(s) fell to their de-energized position (%s)"
                     % (len(fell), ", ".join(fell)), "disarm")
        self.changed = True

    def _op_abort(self, args, src, now):
        self.abort(str(args.get("reason") or "Operator abort"), now, src)
        return True, None

    def abort(self, reason, now, src="controller"):
        """Latch a stand-wide ABORT. Always accepted; a second one is a no-op.

        Regulators go off first so that none can drive a valve back, then every
        valve goes to its abort state, except that the valves an abort SEQUENCE
        names (Engine.abort_named_valves) are left to that sequence's steps and
        timing.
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
        # Every valve the abort sequence does not name goes to its abortState
        # now (engine.on_abort); the valves it names follow its steps. With no
        # abort sequence, or one that cannot start, every abort state is
        # applied directly.
        if not self.engine.on_abort(now, reason):
            self.apply_abort_states("abort", now)

    def apply_abort_states(self, src, now, skip=()):
        """Drive every valve to its abort state, except those in `skip` (the
        valves an abort sequence names: it moves them itself, on its own
        timing). While DISARMED the valve bus is dead, so an abort state that
        needs power cannot happen; that is logged once, not per valve."""
        unpowered = []
        for v in self.valves.values():
            if v.id in skip:
                continue
            ok, err = self.gate(v.id, v.abort_state, src, now, internal=True, from_abort=True)
            if not ok and not self.armed and v.energized(v.abort_state):
                unpowered.append(v.id)
        if unpowered:
            self.log("error", "ABORT while DISARMED: valve power is off, so these abort states did not happen: %s"
                     % ", ".join(unpowered), src)

    def force_valves(self, items, src, now):
        """A gate's "set valve states" fail action (legacy forceValves): drive
        the listed valves to their states past ARM and ABORT, turning off any
        regulator that holds one, and turn listed regulators on or off.

        items: [{valve, state}] and [{bangbang: id, enabled}]. In order: the
        regulators to turn OFF; any regulator still holding a listed valve is
        turned off so it cannot drive it back; the valves are commanded;
        the regulators to turn ON. Turning off and setting a valve always go
        through; turning ON keeps the regulator's own checks (ARM, ABORT, a
        live reading), because forcing a pressurisation loop on is not a safe
        default. Returns the refusals, each also logged.
        """
        loops = [x for x in items if "bangbang" in x]
        valves = [x for x in items if "bangbang" not in x]
        failures = []
        for x in [l for l in loops if not l.get("enabled")]:
            b = self.blocks.get(x["bangbang"])
            if b is None:
                failures.append("%s: not turned off - no such controller" % x["bangbang"])
                continue
            b.disable("gate fail action", src, now)
        released = set()
        for x in valves:
            owner = self.owner_of(x["valve"])
            if owner is not None and owner.id not in released:
                released.add(owner.id)
                owner.disable("set %s" % x["valve"], src, now)
        for x in valves:
            ok, err = self.gate(x["valve"], x["state"], src, now, internal=True, from_abort=True)
            if not ok:
                failures.append("%s: %s" % (x["valve"], err))
        for x in [l for l in loops if l.get("enabled")]:
            b = self.blocks.get(x["bangbang"])
            if b is None:
                failures.append("%s: not turned on - no such controller" % x["bangbang"])
                continue
            ok, err = b.set({"enabled": True}, src, now, self.readings)
            if not ok:
                failures.append("%s: not turned on - %s" % (x["bangbang"], err))
        if failures:
            self.log("error", "SET VALVE STATES incomplete - %s" % "; ".join(failures), src)
        self.changed = True
        return failures

    def _op_abort_clear(self, args, src, now):
        if not self.aborted:
            return False, "no active abort"
        self.aborted = False
        self.abort_reason = None
        self.abort_at = None
        was_armed = self.armed
        self.armed = False
        self.armed_at = None
        self.changed = True
        self.log("arm", "Abort cleared - stand is DISARMED", src)
        if was_armed:
            self._drop_power(now)
        return True, None

    def _op_block_set(self, args, src, now):
        block = self.blocks.get(args.get("id"))
        if block is None:
            return False, 'unknown regulator "%s"' % (args.get("id"),)
        patch = dict((k, v) for k, v in args.items() if k != "id")
        ok, err = block.set(patch, src, now, self.readings)
        self.changed = True
        return ok, err

    # ---------------------------------------------------- sequences, params ----

    def _op_seq_start(self, args, src, now):
        sid = args.get("id")
        if not isinstance(sid, str):
            return False, "seq.start needs args.id"
        return self.engine.start(sid, src)

    def _op_seq_stop(self, args, src, now):
        return self.engine.stop(str(args.get("reason") or "Stopped by operator"), src)

    def _op_seq_proceed(self, args, src, now):
        token = args.get("token")
        if not isinstance(token, str):
            return False, "seq.proceed needs args.token (the hold's token)"
        return self.engine.proceed(token)

    def _op_seq_list(self, args, src, now):
        return True, None, {"sequences": self.engine.sequence_infos()}

    def _op_param_set(self, args, src, now):
        return self.engine.set_param(args.get("name"), args.get("value"), src)

    def _op_rule_enable(self, args, src, now):
        return self.engine.set_rule_enabled(args.get("name"), bool(args.get("enabled")), src)

    def _op_tare(self, args, src, now):
        """{sensors: [...], clear?}. Zero channels against their current reading.

        A tare changes what every later reading MEANS. Zeroing a tank
        transducer sitting at 450 psi tells the stand it is at ambient, and a
        regulator acting on that number would put 450 psi on top of what is
        already there. So it is refused for any sensor a live regulator is
        steering on. ARM alone is not a reason to refuse: with nothing
        regulating, a tare moves a number, not a valve.
        """
        if self.engine.running:
            return False, "cannot tare while a sequence is running"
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
                "owner": ("block:%s" % owner.id) if owner else self.engine.owner_label(vid),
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
