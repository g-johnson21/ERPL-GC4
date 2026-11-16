"""The script engine: owns the checked program and runs it inside the scan.

Where it sits in the scan (ARCHITECTURE 4.1):

    SAFETY   safety()       the engine's scan counter and clock, history for
                            rate() / avg(), then every `trip`: its only effect
                            is a latched stand-wide ABORT
    SCRIPTS  run_scripts()  every enabled @rule and @when once, then the one
                            running sequence as far as it can go without waiting
    GATE     (stand.py)     requests from GC: seq.start / seq.stop / seq.proceed,
                            then kick() lets a fresh run take its first steps in
                            the same scan
    anywhere stand.gate()   calls check_permit() for every valve command

Every valve command a unit makes goes through Stand.gate() with the source
`seq:<id>`, `rule:<name>` or `trip:<name>`: a script has an operator's
authority and no more. Nothing here blocks: a sequence is a generator (see
interp.py) that the engine resumes, and the interpreter has a step budget.

ONE OPERATOR-STARTED SEQUENCE AT A TIME
    `active` is that sequence. A sequence started by run() is part of its
    caller (the same Run, a nested generator). A timeline gate that does not
    block runs as a background Task of the same Run.
"""
import ast
import traceback
from collections import deque

from .interp import (Interp, ScriptFault, SeqStop, SeqSwitch, GuardFail, Frame, Req)
from . import timeline as tl
from ..blocks.bangbang import BangBang

# STEP BUDGETS. Measured on a development laptop (CPython 3.13): about 0.4 us per
# step for expression-heavy script, up to about 1.2 us per step where commands
# and log lines dominate. 25% of a 100 Hz scan (2.5 ms) is therefore about 2000
# steps at the pessimistic cost, so the whole scripts phase gets 2000 steps per
# scan and one unit 1000. These MUST be re-measured on the cRIO (MIGRATION_PLAN
# 0.6): its CPU is slower, and the numbers shrink in proportion. Both are
# overridable in the stand config: stand.scripts.stepBudget (per unit per scan)
# and stand.scripts.totalStepBudget (all units together per scan).
DEFAULT_BUDGET = 1000
DEFAULT_TOTAL_BUDGET = 2000
MAX_DEPTH = 8
REFUSAL_REPEAT_S = 5.0
MAX_FAULTS = 50


def _num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if f == f and f not in (float("inf"), float("-inf")) else None


class Ref(object):
    """A tag as a script value: a valve, regulator or sequence (a sensor is just its number)."""
    __slots__ = ("kind", "id")

    def __init__(self, kind, id):
        self.kind = kind
        self.id = id


class Task(object):
    """One generator the engine resumes: a run's main line or a background gate."""
    __slots__ = ("gen", "req", "step", "then")

    def __init__(self, gen=None, step=None, then=None):
        self.gen = gen
        self.req = None
        self.step = step
        self.then = then


class Run(object):
    def __init__(self, sid, unit, src, started_at, is_abort):
        self.id = sid
        self.unit = unit
        self.src = src
        self.started_at = started_at
        self.is_abort = is_abort
        self.main = Task()
        self.watchers = []
        self.guards = []
        self.stack = []
        self.file = unit.file
        self.line = getattr(unit, "line", 0)
        self.step = 0
        self.next_at = None
        self.held = 0.0
        self.hold_since = None
        self.dead = False
        self.end = None
        self.enabled_blocks = set()
        self.kick = True
        self.proceeded = None           # the token an operator just answered

    def seq_time(self, now):
        """Sequence time: wall time since start, less any time the clock was held."""
        held = self.held + ((now - self.hold_since) if self.hold_since is not None else 0.0)
        return now - self.started_at - held


class RuleState(object):
    def __init__(self, unit):
        self.unit = unit
        self.enabled = unit.enabled
        self.true = False
        self.acted = False
        self.since = None
        self.latched = False
        self.seen_false = False      # a @when fires only after it has SEEN its condition false
        self.fired = 0
        self.last_at = None
        self.fault = None


class TripState(object):
    def __init__(self, t):
        self.t = t
        self.since = None
        self.true = False
        self.fired = 0
        self.last_at = None
        self.fault = None


_DONE = object()
_DEAD = object()


class Engine(object):
    def __init__(self, stand):
        self.stand = stand
        self.interp = Interp(self)
        self.budget = DEFAULT_BUDGET
        self.total_budget = DEFAULT_TOTAL_BUDGET
        self.now = 0.0
        self.scan_no = 0
        self.scan_dt = 0.0
        self._last_scan_at = None
        self._token_n = 0
        self.active = None
        self._zombies = []
        self._depth = 0
        self.cur_rule = None
        self._retained = []
        self.clear()

    def clear(self):
        self._retained = []
        self.program = None
        self.timeline = {}
        self.catalog = {}
        self.names = {}
        self.consts = {}
        self.vars = {}
        self.params = {}
        self.param_defs = {}
        self.rule_states = []
        self.rule_by_name = {}
        self.trip_states = []
        self.permits = {}
        self.sites = {}
        self.hist = {}
        self.holders = {}
        self.faults = []
        self.abort_seq_id = None
        self._refs = {}
        self._refusals = {}
        self._globals = {}
        self._texts = {}
        self._permit_faults = {}

    # ------------------------------------------------------------ loading ----

    def load(self, result, saved_params=None):
        """Install a checked program (check.CheckResult). Variables and timers
        start fresh; a parameter keeps its value if its name and limits still
        allow it, from the running program or from disk."""
        old_params = dict(self.params)
        self.clear()
        prog = result.program
        self.program = prog
        self.timeline = result.timeline or {}
        for sid, unit in self.timeline.items():
            self.catalog[sid] = unit
        for name, unit in prog.sequences.items():
            self.catalog[name] = unit
        self.names = dict(result.env.names)
        for name in prog.sequences:
            self.names[name] = ("seq", name)
        self.consts = dict(prog.consts)
        self.vars = dict(prog.vars)
        for name, pd in prog.params.items():
            self.param_defs[name] = pd
            value = pd.default
            for src in (saved_params or {}, old_params):
                v = _num(src.get(name)) if isinstance(src, dict) else None
                if v is not None and (pd.min is None or v >= pd.min) and (pd.max is None or v <= pd.max):
                    value = v
                    break
            self.params[name] = value
        for unit in prog.rules.values():
            rs = RuleState(unit)
            self.rule_states.append(rs)
            self.rule_by_name[unit.name] = rs
        self.trip_states = [TripState(t) for t in prog.trips]
        for p in prog.permits:
            self.permits.setdefault(p.valve, []).append(p)
        env_abort = result.env.abort_seq
        self.abort_seq_id = env_abort if env_abort in self.catalog else None
        scfg = self.stand.script_cfg or {}
        self.budget = self._budget(scfg.get("stepBudget"), DEFAULT_BUDGET)
        self.total_budget = self._budget(scfg.get("totalStepBudget"), DEFAULT_TOTAL_BUDGET)
        self.interp.total_limit = self.total_budget

    @staticmethod
    def _budget(v, default):
        try:
            v = int(v or 0)
        except (TypeError, ValueError):
            v = 0
        return v if v > 0 else default

    def replace_sequences(self, result):
        """An armed activation that changed only sequences: swap the sequences
        and leave every rule, trip, permit, variable, parameter and timer as it
        is (their syntax is identical by the activation test, and a `@when`
        that has fired must not fire again because a sequence was edited).
        The old program is kept alive so no node id can be reused under a
        stale per-call-site memory."""
        prog = result.program
        self._retained.append(self.program)
        self.program = prog
        self.timeline = result.timeline or {}
        self.catalog = {}
        for sid, unit in self.timeline.items():
            self.catalog[sid] = unit
        for name, unit in prog.sequences.items():
            self.catalog[name] = unit
        self.names = dict(result.env.names)
        for name in prog.sequences:
            self.names[name] = ("seq", name)
        env_abort = result.env.abort_seq
        self.abort_seq_id = env_abort if env_abort in self.catalog else None
        self._refs = {}
        self._globals = {}
        self._texts = {}

    @property
    def running(self):
        return self.active is not None and not self.active.dead

    def is_running(self, sid):
        run = self.active
        return run is not None and not run.dead and (run.id == sid or sid in run.stack)

    # --------------------------------------------------------- name table ----

    def ref_of(self, name, fr, node):
        r = self._refs.get(name)
        if r is None:
            ent = self.names.get(name)
            if ent is None:
                self.interp.fail(fr, node, "unknown name %s" % name)
            r = self._refs[name] = Ref(ent[0], ent[1])
        return r

    def reading(self, sid):
        return _num(self.stand.readings.get(sid))

    def name_value(self, name, fr, node):
        if name in self.vars:
            return self.vars[name]
        if name in self.params:
            return self.params[name]
        if name in self.consts:
            return self.consts[name]
        ent = self.names.get(name)
        if ent is not None:
            if ent[0] == "sensor":
                return self.reading(ent[1])
            return self.ref_of(name, fr, node)
        if name == "armed":
            return self.stand.armed
        if name == "aborted":
            return self.stand.aborted
        if name == "link_ok":
            return not self.stand._link_lost
        if name == "scan_time":
            return self.scan_dt
        self.interp.fail(fr, node, "%s is not defined" % name)

    def attr(self, ref, attr):
        stand = self.stand
        if ref.kind == "valve":
            vid = ref.id
            if attr == "is_open":
                return stand.outputs.get(vid) == "open"
            if attr == "is_closed":
                return stand.outputs.get(vid) == "closed"
            if attr == "owner":
                return stand.owner_of(vid) is not None or self.rule_holder(vid) is not None
            if attr == "time_in_state":
                last = stand.last.get(vid)
                return (self.now - last["at"]) if last else None
            st = stand.fb.get(vid)
            if attr == "amps":
                return st["amps"] if st else None
            if attr == "energized":
                return st["energized"] if st else None
            if attr == "fault":
                return bool(st and st["fault"])
        elif ref.kind == "reg":
            b = stand.blocks.get(ref.id)
            if b is None:
                return False if attr in ("enabled", "active") else None
            if attr == "enabled":
                return b.enabled
            if attr == "active":
                return bool(b.enabled and b.is_open())
            s = b.settings
            return s.get(attr) if isinstance(s, dict) else None
        elif ref.kind in ("seq", "jseq"):
            return self.is_running(ref.id)
        return None

    def unit_globals(self, node):
        g = self._globals.get(id(node))
        if g is None:
            names = set()
            for n in ast.walk(node):
                if isinstance(n, ast.Global):
                    names.update(n.names)
            g = self._globals[id(node)] = frozenset(names)
        return g

    def site(self, node):
        st = self.sites.get(id(node))
        if st is None:
            st = self.sites[id(node)] = {}
        return st

    def readings_text(self, node):
        key = id(node)
        ids = self._texts.get(key)
        if ids is None:
            ids = []
            for n in ast.walk(node):
                if isinstance(n, ast.Name):
                    ent = self.names.get(n.id)
                    if ent is not None and ent[0] == "sensor" and ent[1] not in ids:
                        ids.append(ent[1])
            self._texts[key] = ids
        parts = []
        for sid in ids:
            v = self.reading(sid)
            parts.append("%s=%s" % (sid, ("%.1f" % v) if v is not None else "no data"))
        return ", ".join(parts)

    # ------------------------------------------------------------ history ----

    def rate(self, sid, window):
        dq = self.hist.get(sid)
        cur = self.reading(sid)
        if cur is None or not dq:
            return None
        lo = self.now - window - 1e-9
        first = None
        for t, v in dq:
            if t >= lo:
                first = (t, v)
                break
        last = dq[-1]
        if first is None or last[0] <= first[0]:
            return None
        return (last[1] - first[1]) / (last[0] - first[0])

    def avg(self, sid, window):
        dq = self.hist.get(sid)
        if self.reading(sid) is None or not dq:
            return None
        lo = self.now - window - 1e-9
        vals = [v for t, v in dq if t >= lo]
        return (sum(vals) / len(vals)) if vals else None

    # --------------------------------------------------------- scan phases ----

    def safety(self, now, readings):
        """SAFETY phase: advance the clock, record history, evaluate trips."""
        if self._last_scan_at is not None:
            self.scan_dt = max(0.0, now - self._last_scan_at)
        self._last_scan_at = now
        self.now = now
        self.scan_no += 1
        self.interp.total_limit = self.total_budget
        self.interp.reset_scan()
        prog = self.program
        if prog is None:
            return
        for sid, win in prog.history.items():
            v = self.reading(sid)
            if v is None:
                continue
            dq = self.hist.get(sid)
            if dq is None:
                dq = self.hist[sid] = deque()
            dq.append((now, v))
            while len(dq) > 2 and dq[0][0] < now - win - 0.1:
                dq.popleft()
        for ts in self.trip_states:
            self._eval_trip(ts, now)

    def _eval_trip(self, ts, now):
        t = ts.t
        interp = self.interp
        interp.begin(self.budget)
        src = "trip:%s" % t.name
        try:
            on = True if t.when is None else interp.cond_in(t.when, t.file, src, t.name)
            c = bool(on and interp.cond_in(t.cond, t.file, src, t.name))
            ts.fault = None
        except ScriptFault as exc:
            self._trip_fault(ts, exc, now)
            return
        except Exception as exc:                     # a bug here must not take the scan down
            self._trip_fault(ts, self._internal(exc, t.file, t.line), now)
            return
        ts.true = c
        if not c:
            ts.since = None
            return
        if ts.since is None:
            ts.since = now
        if now - ts.since >= t.hold and not self.stand.aborted:
            try:
                if t.message is not None:
                    msg = interp.message_in(t.message, t.file, src, t.name)
                else:
                    msg = "trip: %s" % getattr(t.cond, "_label", t.name)
                detail = self.readings_text(t.cond)
            except ScriptFault as exc:
                msg, detail = "trip %s" % t.name, ""
            ts.fired += 1
            ts.last_at = now
            self.stand.abort("%s%s" % (msg, (" (%s)" % detail) if detail else ""), now, src)

    def _trip_fault(self, ts, exc, now):
        msg = exc.message
        if ts.fault != msg:
            ts.fault = msg
            self._record_fault("trip " + ts.t.name, exc.file or ts.t.file, exc.line or ts.t.line, msg, "abort")
        self.stand.abort("script fault in trip %s: %s" % (ts.t.name, msg), now, "trip:%s" % ts.t.name)

    def run_scripts(self, now, readings):
        """SCRIPTS phase: rules and @when, then the running sequence."""
        self.now = now
        interp = self.interp
        stand = self.stand
        for rs in self.rule_states:
            if not rs.enabled:
                rs.true = False
                continue
            unit = rs.unit
            if unit.armed_only and not stand.armed:
                rs.true = False
                rs.since = None
                rs.latched = False
                rs.seen_false = False
                continue
            interp.begin(self.budget)
            rs.acted = False
            self.cur_rule = rs
            try:
                if unit.kind == "rule":
                    interp.run_rule(unit)
                    rs.true = rs.acted
                else:
                    self._run_when(rs, now)
            except ScriptFault as exc:
                self._rule_fault(rs, exc, now)
            except Exception as exc:
                self._rule_fault(rs, self._internal(exc, unit.file, unit.line), now)
            finally:
                self.cur_rule = None
        self._reap()
        self._advance_active(now)

    def _advance_active(self, now, only_kicked=False):
        """Advance the running sequence; if that ended it and started another
        (an ABORT starting the abort sequence, a fail sequence), let the new one
        take its first steps in the same scan."""
        for _ in range(3):
            run = self.active
            if run is None or run.dead or (only_kicked and not run.kick):
                return
            self._advance(run, now)
            if self.active is run:
                return
            only_kicked = True

    def _run_when(self, rs, now):
        unit = rs.unit
        c = self.interp.cond_in(unit.cond, unit.file, "rule:%s" % unit.name, unit.name)
        if c:
            if rs.since is None:
                rs.since = now
            held = (now - rs.since) >= unit.hold
        else:
            rs.since = None
            rs.latched = False
            rs.seen_false = True
            held = False
        rs.true = held
        # Only a false-to-true change this rule has observed fires it. The first
        # evaluation after activation, a re-enable or a re-arm only records.
        if held and not rs.latched and rs.seen_false:
            rs.latched = True
            rs.fired += 1
            rs.last_at = now
            rs.acted = True
            self.interp.run_rule(unit)

    def _rule_fault(self, rs, exc, now):
        unit = rs.unit
        rs.enabled = False
        rs.true = False
        rs.fault = exc.message
        self._record_fault(unit.name, exc.file or unit.file, exc.line or unit.line, exc.message, "disabled, abort")
        self.stand.log("error", "*** SCRIPT FAULT *** rule %s (%s:%s): %s - the rule is DISABLED and the stand ABORTS"
                       % (unit.name, exc.file or unit.file, exc.line or unit.line, exc.message), "rule:%s" % unit.name)
        self.stand.changed = True
        self.stand.abort("script fault in rule %s: %s" % (unit.name, exc.message), now, "rule:%s" % unit.name)

    def _internal(self, exc, file, line):
        traceback.print_exc()
        return ScriptFault("internal error in the script engine: %r" % (exc,), file, line)

    def kick(self, now):
        """After GC's requests were handled: let a freshly started (or just
        released) sequence move in the same scan instead of the next."""
        self.now = now
        self._advance_active(now, only_kicked=True)

    # ------------------------------------------------------------- permits ----

    def check_permit(self, vid, state, src):
        """Called by Stand.gate for a command away from safe. (ok, message)."""
        plist = self.permits.get(vid)
        if not plist:
            return True, None
        interp = self.interp
        saved = (interp.steps, interp.limit, interp.total_used, interp.total_bound)
        try:
            for p in plist:
                if p.to != state:
                    continue
                interp.begin(self.budget)
                try:
                    ok = interp.cond_in(p.when, p.file, "permit", p.name)
                    if ok:
                        continue
                    if p.message is not None:
                        return False, interp.message_in(p.message, p.file, "permit", p.name)
                    return False, "%s -> %s is not permitted: %s" % (vid, state, getattr(p.when, "_label", "permit"))
                except ScriptFault as exc:
                    # An interlock that cannot be evaluated fails closed.
                    key = (p.name, exc.message)
                    if self._permit_faults.get(p.name) != key:
                        self._permit_faults[p.name] = key
                        self._record_fault("permit " + p.name, exc.file or p.file, exc.line or p.line, exc.message, "refused")
                        self.stand.log("error", "permit %s (%s:%s) could not be evaluated: %s - the command is refused"
                                       % (p.name, p.file, exc.line or p.line, exc.message), "permit")
                    return False, "permit at %s:%s could not be evaluated (%s)" % (p.file, p.line, exc.message)
            return True, None
        finally:
            used = interp.steps                     # the permit's own steps count toward the scan total
            interp.steps, interp.limit, interp.total_used, interp.total_bound = saved
            interp.total_used += used

    # ------------------------------------------------------------ commands ----

    def command(self, src, vid, state, run=None, quiet=False):
        """One valve command through the gate. (ok, error)."""
        from_abort = bool(run is not None and run.is_abort)
        ok, err = self.stand.gate(vid, state, src, self.now, from_abort=from_abort, quiet=quiet)
        if ok and src.startswith("rule:"):
            self.holders[vid] = (src[5:], self.scan_no)
        return ok, err

    def rule_holder(self, vid):
        h = self.holders.get(vid)
        return h[0] if (h is not None and h[1] == self.scan_no) else None

    def owner_label(self, vid):
        name = self.rule_holder(vid)
        return ("rule:%s" % name) if name is not None else None

    def _acted(self, fr):
        if fr.run is None and self.cur_rule is not None:
            self.cur_rule.acted = True

    def _stamp(self, fr):
        return ("T+%.2f " % fr.run.seq_time(self.now)) if fr.run is not None else ""

    def _log_refusal(self, fr, text):
        """A sequence's refusal is logged every time; a rule that is refused
        every scan is logged once per REFUSAL_REPEAT_S."""
        if fr.run is None:
            key = (fr.src, text)
            last = self._refusals.get(key)
            if last is not None and self.now - last < REFUSAL_REPEAT_S:
                return
            self._refusals[key] = self.now
        self.stand.log("error", "%s%s" % (self._stamp(fr), text), fr.src)

    def cmd_valve(self, fr, vid, state):
        ok, err = self.command(fr.src, vid, state, run=fr.run)
        self._acted(fr)
        if not ok:
            self._log_refusal(fr, "%s -> %s REFUSED: %s" % (vid, state, err))
        return ok

    def pulse_valve(self, fr, vid, secs):
        ok = self.cmd_valve(fr, vid, "open")
        if ok:
            self.stand.schedule_revert(vid, self.now + secs, "closed", fr.src)
        return ok

    def script_log(self, fr, level, msg):
        self._acted(fr)
        if fr.run is not None and level == "info":
            level = "sequence"
        self.stand.log(level, "%s%s" % (self._stamp(fr), msg), fr.src)

    def script_abort(self, fr, msg):
        self._acted(fr)
        self.stand.abort(msg, self.now, fr.src)

    def script_safe_all(self, fr):
        self._acted(fr)
        self.stand.safe_all(fr.src, self.now)

    def reg_command(self, fr, rid, method, patch):
        stand = self.stand
        block = stand.blocks.get(rid)
        self._acted(fr)
        if block is None:
            self._log_refusal(fr, "%s.%s: this stand has no such regulator" % (rid, method))
            return False
        patch = dict(patch)
        if method == "disable":
            patch["enabled"] = False
        elif method == "enable":
            patch["enabled"] = True
        ok, err = block.set(patch, fr.src, self.now, stand.readings)
        stand.changed = True
        if not ok:
            self._log_refusal(fr, "%s.%s REFUSED: %s" % (rid, method, err))
            return False
        if method == "enable" and fr.run is not None:
            fr.run.enabled_blocks.add(rid)
        return True

    def bangbang_step(self, target, patch, src):
        """A timeline `bangbang` step. [(target, error)] for the ones refused."""
        stand = self.stand
        failures = []
        if target == "*":
            blocks = [b for b in stand.blocks.values() if isinstance(b, BangBang) and not b.sensor_selectable]
        else:
            b = stand.blocks.get(target)
            blocks = [b] if b is not None else []
            if b is None:
                failures.append((target, "this stand has no such regulator"))
        run = self.active
        for b in blocks:
            ok, err = b.set(dict(patch), src, self.now, stand.readings)
            if not ok:
                failures.append((b.id, err))
            elif patch.get("enabled") is True and run is not None and not run.dead:
                # Like enable() in a script: a regulator this sequence turned on is one it
                # started, and the link-loss `finish` policy lets it keep regulating.
                run.enabled_blocks.add(b.id)
        stand.changed = True
        return failures

    def force_valves(self, items, src):
        return self.stand.force_valves(items, src, self.now)

    def start_from_rule(self, sid, fr):
        self._acted(fr)
        ok, err = self.start(sid, fr.src)
        if not ok:
            self._log_refusal(fr, "start(%s) REFUSED: %s" % (sid, err))
        return ok

    # --------------------------------------------------------- sequences ----

    def sequence_infos(self):
        return [u.info() for u in self.catalog.values()]

    def start(self, sid, src="operator"):
        """Returns (ok, error)."""
        stand = self.stand
        unit = self.catalog.get(sid)
        if unit is None:
            return False, 'Unknown sequence "%s"' % (sid,)
        if self.running:
            return False, '"%s" is already running - stop it first' % (self.active.unit.label,)
        if unit.requires_arm and not stand.armed:
            return False, '"%s" requires the stand to be ARMED' % (unit.label,)
        is_abort = sid == self.abort_seq_id
        if stand.aborted and not is_abort:
            return False, "Stand is in ABORT - clear the abort before running a sequence"
        ok, err = stand.before_sequence(unit, src, is_abort)
        if not ok:
            return False, err
        run = Run(sid, unit, "seq:%s" % sid, self.now, is_abort)
        if unit.kind == "timeline":
            run.main.gen = tl.timeline_gen(self, run, unit, 0.0)
        else:
            run.main.gen = self.interp.sequence_gen(unit, run, 0.0)
        self.active = run
        stand.log("sequence", "SEQUENCE START: %s" % unit.label, src)
        self._emit_seq("start", run)
        stand.changed = True
        return True, None

    def stop(self, reason="Stopped by operator", src="operator"):
        run = self.active
        if run is None or run.dead:
            return False, "No sequence is running"
        self._end(run, "halted", reason, src)
        return True, None

    def proceed(self, token):
        run = self.active
        if run is None or run.dead:
            return False, "No sequence is running"
        req = run.main.req
        if req is None or req.kind != "hold" or req.token is None:
            return False, "Nothing is waiting for Proceed"
        if token != req.token:
            return False, "That hold is no longer waiting (stale token)"
        run.proceeded = token
        run.kick = True
        self.stand.log("sequence", "HOLD released: %s" % req.message, run.src)
        return True, None

    def run_inline(self, sid, fr, node):
        """`run(other)`: the other sequence's generator, inline."""
        run = fr.run
        unit = self.catalog.get(sid)
        if unit is None:
            self.interp.fail(fr, node, "no sequence called %s" % sid)
        if len(run.stack) >= MAX_DEPTH:
            self.interp.fail(fr, node, "run() is nested more than %d deep" % MAX_DEPTH)
        if node is not None:
            self.stand.log("sequence", "%sRUN %s" % (self._stamp(fr), unit.label), fr.src)
        cursor = fr.cursor
        if unit.kind == "timeline":
            yield from tl.timeline_gen(self, run, unit, cursor)
        else:
            yield from self.interp.sequence_gen(unit, run, cursor)
        fr.cursor = run.seq_time(self.now)

    def guard_failed(self, g, fr):
        """A guard's condition went false (or was false on entry). Raises what
        the guard's on_fail asks for, or returns to carry on past the block."""
        stand = self.stand
        run = fr.run
        text = g.message()
        _, detail = g.check()
        full = "%s [%s]" % (text, detail) if detail else text
        stand.log("error", "%sGUARD FAIL: %s" % (self._stamp(fr), full), fr.src)
        mode = g.on_fail
        if mode == "continue":
            return
        if mode == "stop":
            raise SeqStop("guard: %s" % text)
        if mode == "safe_all":
            stand.safe_all(fr.src, self.now)
            raise SeqStop("guard: %s" % text)
        if isinstance(mode, tuple):
            raise SeqSwitch(mode[1], "guard: %s" % text)
        stand.abort("%s%s" % (text, (" [%s]" % detail) if detail else ""), self.now, fr.src)
        raise SeqStop("abort")

    # ------------------------------------------------------------ driving ----

    def spawn(self, run, gen, req, step=None, then=None):
        """Start a background task (a non-blocking gate) and poll it once."""
        task = Task(gen, step=step, then=then)
        run.watchers.append(task)
        r = self._resume(run, task, "send", None)
        if r is _DONE or r is _DEAD:
            self._drop(run, task)
            return
        self._issue(run, task, r, self.now, hold=False)
        self._poll_task(run, task, self.now, hold=False)

    def drop_task(self, run, task):
        self._drop(run, task)
        if task.gen is not None:
            try:
                task.gen.close()
            except Exception:
                pass

    def _drop(self, run, task):
        if task in run.watchers:
            run.watchers.remove(task)

    def _advance(self, run, now):
        """Take a run as far as it can go this scan without waiting."""
        run.kick = False
        self.interp.begin(self.budget)
        try:
            self._guards(run, now)
            if run.dead:
                return
            for task in list(run.watchers):
                if run.dead:
                    return
                self._poll_task(run, task, now, hold=False)
            while not run.dead:
                task = run.main
                if task.req is not None:
                    done, value = self._poll(run, task, now)
                    if run.dead:
                        return
                    if not done:
                        break
                    self._complete(run, task, now)
                    payload = value
                else:
                    payload = None
                r = self._resume(run, task, "send", payload)
                if r is _DEAD or run.dead:
                    return
                if r is _DONE:
                    task.req = None
                    break
                self._issue(run, task, r, now, hold=True)
        finally:
            if self._depth == 0:
                self._reap()
        if not run.dead and run.main.gen is not None and run.main.req is None:
            self._end(run, "complete", None)

    def _guards(self, run, now):
        for g in list(run.guards):
            if run.dead:
                return
            if g not in run.guards:
                continue
            try:
                ok, _detail = g.check()
            except ScriptFault as exc:
                self._fault(run, exc)
                return
            except Exception as exc:
                self._fault(run, self._internal(exc, run.file, run.line))
                return
            if not ok:
                if run.hold_since is not None:       # settle the hold the interrupted wait was making
                    run.held += now - run.hold_since
                    run.hold_since = None
                run.main.req = None
                r = self._resume(run, run.main, "throw", GuardFail(g))
                if r is _DEAD or run.dead:
                    return
                if r is _DONE:
                    run.main.req = None
                    return
                self._issue(run, run.main, r, now, hold=True)
                return

    def _poll_task(self, run, task, now, hold):
        """Poll a background task's request and, if it is done, resume it."""
        while not run.dead and task in run.watchers:
            if task.req is None:
                return
            done, value = self._poll(run, task, now)
            if run.dead or not done:
                return
            task.req = None
            r = self._resume(run, task, "send", value)
            if r is _DONE or r is _DEAD:
                self._drop(run, task)
                return
            self._issue(run, task, r, now, hold=False)

    def _issue(self, run, task, req, now, hold):
        req.opened = now
        req.scan = self.scan_no
        req.file = run.file
        if not req.line:
            req.line = run.line
        task.req = req
        if hold and req.kind in ("until", "hold") and run.hold_since is None:
            run.hold_since = now
        if req.kind == "hold":
            self._token_n += 1
            req.token = "h%d" % self._token_n
            self.stand.log("sequence", "%sHOLD: %s" % ("T+%.2f " % run.seq_time(now), req.message), run.src)
            self.stand.emit("hold", token=req.token, message=req.message, sequence=run.id)
            self.stand.changed = True

    def _complete(self, run, task, now):
        req = task.req
        task.req = None
        if run.hold_since is not None and req.kind in ("until", "hold"):
            run.held += now - run.hold_since
            run.hold_since = None
            self.stand.changed = True

    def _poll(self, run, task, now):
        """(done, value) for the request a task is waiting on."""
        req = task.req
        k = req.kind
        try:
            if k == "tick":
                return self.scan_no > req.scan, None
            if k == "at":
                return run.seq_time(now) >= req.due - 1e-9, None
            if k == "hold":
                return run.proceeded == req.token, None
            ok, detail = req.cond()
            req.detail = detail
            if ok:
                if req.ok_since is None:
                    req.ok_since = now
                if now - req.ok_since >= req.hold - 1e-9:
                    return True, True
            else:
                req.ok_since = None
                if req.timeout is not None and now - req.opened >= req.timeout - 1e-9:
                    return True, False
            return False, None
        except ScriptFault as exc:
            self._fault(run, exc)
        except Exception as exc:
            self._fault(run, self._internal(exc, run.file, run.line))
        return False, None

    def _resume(self, run, task, how, payload):
        self._depth += 1
        try:
            if how == "send":
                return task.gen.send(payload)
            return task.gen.throw(payload)
        except StopIteration:
            return _DONE
        except SeqStop as exc:
            if not run.dead:
                self._end(run, "halted", exc.reason)
            return _DEAD
        except SeqSwitch as exc:
            self._switch(run, exc)
            return _DEAD
        except ScriptFault as exc:
            self._fault(run, exc)
            return _DEAD
        except GuardFail:
            return _DONE
        except Exception as exc:
            self._fault(run, self._internal(exc, run.file, run.line))
            return _DEAD
        finally:
            self._depth -= 1
            if self._depth == 0:
                self._reap()

    # ----------------------------------------------------------- endings ----

    def _end(self, run, status, reason, src=None):
        if run.dead:
            return
        run.dead = True
        run.end = (status, reason)
        if self.active is run:
            self.active = None
        self._zombies.append(run)
        stand = self.stand
        t = run.seq_time(self.now)
        name = run.unit.label
        if status == "complete":
            stand.log("sequence", "SEQUENCE COMPLETE: %s" % name, "sequencer")
        elif status == "halted":
            stand.log("sequence", "SEQUENCE HALT: %s at T+%.2fs - %s" % (name, t, reason), src or "sequencer")
        else:
            stand.log("error", "SEQUENCE FAULT: %s at T+%.2fs - %s" % (name, t, reason), "sequencer")
        self._emit_seq(status, run, reason)
        stand.changed = True
        if self._depth == 0:
            self._reap()

    def _reap(self):
        """Close the generators of ended runs (never while one is mid-step)."""
        if self._depth:
            return
        while self._zombies:
            run = self._zombies.pop()
            for task in [run.main] + list(run.watchers):
                if task.gen is not None:
                    try:
                        task.gen.close()
                    except Exception:
                        pass
            run.watchers = []
            run.guards = []

    def _emit_seq(self, status, run, reason=None):
        self.stand.emit("sequence", status=status, id=run.id, name=run.unit.label, reason=reason,
                        source=run.unit.kind)

    def _switch(self, run, exc):
        self._end(run, "halted", exc.reason)
        ok, err = self.start(exc.target, "gate")
        if not ok:
            self.stand.log("error", 'Fail sequence "%s" did not start (%s) - aborting' % (exc.target, err), run.src)
            self.stand.abort("%s - and its fail sequence did not start" % exc.reason, self.now, run.src)

    def _fault(self, run, exc):
        if run.dead:
            return
        unit = run.unit
        file = exc.file or run.file
        line = exc.line or run.line
        action = getattr(unit, "on_fault", "abort")
        self._record_fault(unit.id, file, line, exc.message, action)
        self.stand.log("error", "*** SCRIPT FAULT *** sequence %s (%s:%s): %s -> %s"
                       % (unit.id, file, line, exc.message, action.upper()), run.src)
        self._end(run, "fault", "%s (%s:%s)" % (exc.message, file, line))
        if action == "abort":
            self.stand.abort("script fault in sequence %s: %s" % (unit.id, exc.message), self.now, run.src)
        elif action == "safe_all":
            self.stand.safe_all(run.src, self.now)

    def _record_fault(self, unit, file, line, message, action):
        rec = {"unit": unit, "file": file, "line": line, "message": message, "action": action, "t": self.now}
        self.faults.append(rec)
        del self.faults[:-MAX_FAULTS]
        self.stand.emit("fault", unit=unit, file=file, line=line, message=message, action=action)

    def abort_named_valves(self, sid=None):
        """The valves the abort sequence can command, as a set of valve ids.

        Used by ABORT (README "Safety model": every actuator goes to its
        `abortState`): a valve the sequence names follows the sequence's own
        steps and timing; every other valve is driven to its `abortState` up
        front. So the rule has to err toward "not named", which only costs a
        valve being moved to its abort state a moment before the sequence
        moves it again.

        What counts as naming a valve, decided from the checked program and
        never by running it:
          timeline   a `valve` step's target, a gate's `failValves`, and
                     whatever a `run` step or a `failSequence` gate action
                     runs (followed, each sequence once)
          script     the first argument of open(), close() and pulse() (the
                     checker only allows a plain valve name there) and
                     whatever run(other) runs
        `safeAll`, `abortStates` and regulator steps name nothing: they do not
        say which state a valve ends in at the time ABORT is pressed. If
        anything cannot be resolved (a name that is not a valve, a sequence
        that does not exist) the answer is the empty set: every valve is
        treated as un-named.
        """
        sid = sid or self.abort_seq_id
        if sid is None:
            return set()
        named, seen = set(), set()

        def visit(s):
            if s in seen:
                return True
            seen.add(s)
            unit = self.catalog.get(s)
            if unit is None:
                return False
            if unit.kind == "timeline":
                for step in unit.steps:
                    if step.get("action") == "valve":
                        named.add(step.get("target"))
                    elif step.get("action") == "run" and not visit(step.get("target")):
                        return False
                    for spec in (step, step.get("gate")):
                        if not isinstance(spec, dict):
                            continue
                        for fv in spec.get("failValves") or []:
                            if isinstance(fv, dict) and fv.get("valve") is not None:
                                named.add(fv["valve"])
                        if spec.get("onFail") == "sequence" and spec.get("failSequence") and not visit(spec["failSequence"]):
                            return False
                return True
            for n in ast.walk(unit.node):
                if not (isinstance(n, ast.Call) and isinstance(n.func, ast.Name)):
                    continue
                fn = n.func.id
                if fn not in ("open", "close", "pulse", "run", "start"):
                    continue
                arg = n.args[0] if n.args else None
                ent = self.names.get(arg.id) if isinstance(arg, ast.Name) else None
                if ent is None:
                    return False
                if fn in ("open", "close", "pulse"):
                    if ent[0] != "valve":
                        return False
                    named.add(ent[1])
                elif fn == "run" and not visit(ent[1]):
                    return False
            return True

        return named if visit(sid) else set()

    def on_abort(self, now, reason):
        """The stand latched an ABORT. Stop what is running, drive every valve
        the abort sequence does NOT name to its abortState, then start the
        abort sequence if the config names one. Returns whether it started
        (if not, the caller applies every abort state)."""
        run = self.active
        if run is not None and not run.dead:
            self._end(run, "halted", "ABORT: %s" % reason, "abort")
        sid = self.abort_seq_id
        if sid is None:
            return False
        self.stand.apply_abort_states("abort", now, skip=self.abort_named_valves(sid))
        ok, err = self.start(sid, "abort")
        if ok:
            return True
        self.stand.log("error", "Abort sequence failed to start (%s) - applying abort states directly" % err, "abort")
        return False

    # ------------------------------------------------------------- ops ----

    def set_param(self, name, value, src):
        pd = self.param_defs.get(name)
        if pd is None:
            return False, 'unknown parameter "%s"' % (name,)
        v = _num(value)
        if v is None:
            return False, "%s must be a number" % name
        if (pd.min is not None and v < pd.min) or (pd.max is not None and v > pd.max):
            return False, "%s must be between %s and %s%s" % (
                name, "-inf" if pd.min is None else "%g" % pd.min, "inf" if pd.max is None else "%g" % pd.max,
                (" " + pd.units) if pd.units else "")
        old = self.params[name]
        self.params[name] = v
        if v != old:
            self.stand.log("command", "PARAM %s: %g -> %g%s" % (name, old, v, (" " + pd.units) if pd.units else ""), src)
        self.stand.save_params(dict(self.params))
        return True, None

    def set_rule_enabled(self, name, enabled, src):
        rs = self.rule_by_name.get(name)
        if rs is None:
            return False, 'unknown rule "%s"' % (name,)
        if self.stand.armed:
            return False, "rules are switched on and off while DISARMED"
        rs.enabled = bool(enabled)
        if enabled:
            rs.fault = None
        rs.since = None
        rs.latched = False
        rs.seen_false = False
        for n in ast.walk(rs.unit.node):            # rising/falling/ton memory starts over too
            self.sites.pop(id(n), None)
        if rs.unit.cond is not None:
            for n in ast.walk(rs.unit.cond):
                self.sites.pop(id(n), None)
        self.stand.log("command", "RULE %s %s" % (name, "ENABLED" if enabled else "DISABLED"), src)
        self.stand.changed = True
        return True, None

    # ---------------------------------------------------------- telemetry ----

    def hello_info(self):
        run = self.active
        if run is None or run.dead:
            return None
        return {"id": run.id, "name": run.unit.label}

    def sequence_frame(self, now):
        run = self.active
        if run is None or run.dead:
            return None
        unit = run.unit
        req = run.main.req
        hold = None
        if req is not None and req.kind in ("until", "hold"):
            hold = {
                "label": req.message if req.kind == "hold" else req.label,
                "waited": now - req.opened,
                "timeout": float(req.timeout or 0),
                "kind": "point" if req.kind == "hold" else "gate",
                "token": req.token,
            }
        guards = []
        for g in run.guards:
            try:
                ok, detail = g.check()
                guards.append({"message": g.message(), "line": g.line, "ok": bool(ok)})
            except Exception:
                guards.append({"message": "guard", "line": g.line, "ok": None})
        timeline = unit.kind == "timeline"
        return {
            "running": True,
            "id": run.id,
            "name": unit.label,
            "style": unit.style,
            "source": unit.kind,
            "t": run.seq_time(now),
            "startedAt": run.started_at,
            "file": run.file,
            "line": run.line,
            "stack": list(run.stack),
            "waiting": req.label if req is not None else None,
            "hold": hold,
            "gates": len(run.watchers),
            "guards": guards,
            "duration": unit.duration if timeline else None,
            "step": run.step if timeline else None,
            "steps": len(unit.steps) if timeline else None,
            "nextAt": run.next_at if timeline else None,
        }

    def frame(self, now):
        rules = {}
        for rs in self.rule_states:
            u = rs.unit
            e = {"kind": u.kind, "enabled": rs.enabled, "true": rs.true, "lastAt": rs.last_at,
                 "fault": rs.fault, "file": u.file, "line": u.line}
            if u.kind == "when":
                e["fired"] = rs.fired
            rules[u.name] = e
        for ts in self.trip_states:
            t = ts.t
            rules["trip:%s" % t.name] = {"kind": "trip", "enabled": True, "true": ts.true, "fired": ts.fired,
                                         "lastAt": ts.last_at, "fault": ts.fault, "file": t.file, "line": t.line}
        return {
            "sequence": self.sequence_frame(now),
            "rules": rules,
            "vars": dict(self.vars),
            "params": dict(self.params),
            "faults": list(self.faults),
        }
