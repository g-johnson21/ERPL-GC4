"""JSON timeline sequences on the script engine (MIGRATION_PLAN 3.5).

A stand config's `autosequences[]` entry is compiled into a TimelineSeq (this
file, `compile_timeline`), and run by the SAME engine as a StandScript
@sequence: `timeline_gen` is a generator that yields the same requests
(interp.Req) a script does, so lateness, holds, guards and abort conditions
have one set of semantics (ARCHITECTURE 4.5).

    step at t             yield Req("at", t) then act: late steps fire in order
    gate (blocking)       yield an `until` request: holds the sequence clock
    gate (non-blocking)   a background task polled every scan beside the timeline
    gated valve step      a gate with `then`: the valve moves only on a pass;
                          a later step on the same valve drops a waiting one
    abortConditions       guards around the whole sequence
    gate onFail           abort | sequence | safeAll | setValves | stop | continue

The step vocabulary is the legacy one (server/sequencer.js) plus `run`, which
runs another sequence (script or timeline) inline.
"""
from .interp import Req, Guard, Frame, SeqStop, SeqSwitch, GuardFail
from .model import Diagnostic

GATE_OPS = (">", "<", ">=", "<=", "between", "outside")
RANGE_OPS = ("between", "outside")
FAIL_ACTIONS = ("abort", "sequence", "safeAll", "setValves", "stop", "continue")
ACTIONS = ("valve", "bangbang", "log", "safeAll", "abortStates", "abort", "end", "gate", "run")
ABORT_OPS = (">", "<", ">=", "<=")
# What a bang-bang step may set: what the operator can retune on the card. The
# board-only keys the PANDA understood are accepted and ignored.
BB_KEYS = ("enabled", "setpoint", "deadband", "maxOpenMs", "minIntervalMs", "maxOpenSeconds")
BB_IGNORED = ("ventTrigger", "ventAuto", "vent", "abort")
FILE = "stand.json"


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and abs(v) != float("inf")


class TimelineSeq(object):
    kind = "timeline"

    def __init__(self, cfg, steps, abort_conditions):
        self.id = cfg["id"]
        self.name = cfg.get("name") or self.id
        self.label = self.name
        self.file = FILE
        self.line = 0
        self.style = cfg.get("style") or "normal"
        self.requires_arm = cfg.get("requiresArm", True) is not False
        self.confirm = bool(cfg.get("confirm", False))
        self.keybind = cfg.get("keybind")
        self.hidden = bool(cfg.get("hidden", False))
        self.abbrev = cfg.get("abbrev") or self.name
        self.description = cfg.get("description") or ""
        self.steps = steps
        self.abort_conditions = abort_conditions
        self.duration = cfg.get("duration") if _is_num(cfg.get("duration")) else (steps[-1]["t"] if steps else 0)
        self.on_fault = "abort"

    def info(self):
        return {"id": self.id, "name": self.name, "label": self.label, "style": self.style,
                "requiresArm": self.requires_arm, "confirm": self.confirm, "keybind": self.keybind,
                "hidden": self.hidden, "abbrev": self.abbrev, "description": self.description,
                "source": "timeline", "duration": self.duration, "steps": len(self.steps),
                "onFault": self.on_fault}


# --------------------------------------------------------------- compile ----

def compile_timeline(cfg, env, script_sequences=()):
    """Validate and normalise every autosequence. Returns ({id: TimelineSeq},
    [Diagnostic]). Everything the legacy config store refused is refused here
    too, because a controller that accepted a step it cannot run would find out
    at T-0."""
    diags = []
    out = {}

    def err(where, msg):
        diags.append(Diagnostic(FILE, 0, 0, "autosequences %s: %s" % (where, msg)))

    seqs = (cfg or {}).get("autosequences") or []
    own_ids = [s.get("id") for s in seqs if isinstance(s, dict)]
    # A step may run, or a gate may fail into, a script sequence as well.
    ids = own_ids + list(script_sequences)
    regs = set(env.regs)
    loops = set(r for r, k in env.regs.items() if k == "bangbang")
    for i, s in enumerate(seqs):
        if not isinstance(s, dict) or not isinstance(s.get("id"), str):
            err("[%d]" % i, "needs an id")
            continue
        sid = s["id"]
        if own_ids.count(sid) > 1 and sid in out:
            err(sid, "duplicate sequence id")
            continue
        steps = []
        for j, raw in enumerate(s.get("steps") or []):
            where = "%s step %d" % (sid, j + 1)
            if not isinstance(raw, dict):
                err(where, "is not an object")
                continue
            step = dict(raw)
            t = step.get("t", 0)
            if not _is_num(t) or t < 0:
                err(where, "t must be a number >= 0")
                continue
            step["t"] = float(t)
            action = step.get("action")
            if action not in ACTIONS:
                err(where, 'unknown action "%s"' % (action,))
                continue
            if action == "valve":
                if step.get("target") not in env.valves:
                    err(where, 'target "%s" is not a defined valve' % (step.get("target"),))
                    continue
                if step.get("state") not in ("open", "closed"):
                    err(where, 'state must be "open" or "closed"')
                    continue
                if step.get("gate") is not None:
                    if not isinstance(step["gate"], dict):
                        err(where, "gate must be an object")
                        continue
                    _check_gate(step["gate"], where + " gate", env, ids, err)
            elif action == "bangbang":
                if step.get("target") != "*" and step.get("target") not in loops:
                    err(where, 'target "%s" is not a defined bang-bang controller' % (step.get("target"),))
                    continue
            elif action == "gate":
                _check_gate(step, where, env, ids, err)
            elif action == "run":
                if step.get("target") not in ids:
                    err(where, 'target "%s" is not a defined sequence' % (step.get("target"),))
                    continue
            steps.append(step)
        conds = []
        for k, c in enumerate(s.get("abortConditions") or []):
            where = "%s abortConditions[%d]" % (sid, k + 1)
            if not isinstance(c, dict) or c.get("sensor") not in env.sensors:
                err(where, 'sensor "%s" is not a defined sensor' % (c.get("sensor") if isinstance(c, dict) else None,))
            elif c.get("op") not in ABORT_OPS:
                err(where, "op must be one of > < >= <=")
            elif not _is_num(c.get("value")):
                err(where, "value must be a number")
            else:
                conds.append(dict(c))
        out[sid] = TimelineSeq(s, steps, conds)
    if env.abort_seq is not None and env.abort_seq not in ids:
        err("", 'safety.abortSequenceId "%s" is not a defined autosequence' % (env.abort_seq,))
    return out, diags


def _check_gate(spec, where, env, ids, err):
    conds = spec.get("conditions")
    if not isinstance(conds, list) or not conds:
        err(where, "needs at least one condition")
        conds = []
    for k, c in enumerate(conds):
        at = "%s condition %d" % (where, k + 1)
        if not isinstance(c, dict):
            err(at, "is not an object")
            continue
        if c.get("sensor") not in env.sensors:
            err(at, '"%s" is not a defined sensor' % (c.get("sensor"),))
        if c.get("op") not in GATE_OPS:
            err(at, "op must be one of %s" % " ".join(GATE_OPS))
        elif c["op"] in RANGE_OPS:
            if not _is_num(c.get("min")) or not _is_num(c.get("max")):
                err(at, "%s needs numeric min and max" % c["op"])
            elif c["min"] > c["max"]:
                err(at, "min is above max")
        elif not _is_num(c.get("value")):
            err(at, "value must be a number")
    if spec.get("match") not in (None, "all", "any"):
        err(where, 'match must be "all" or "any"')
    for key in ("timeout", "hold"):
        if spec.get(key) is not None and (not _is_num(spec[key]) or spec[key] < 0):
            err(where, "%s must be a number of seconds >= 0" % key)
    if spec.get("blocking") is not None and not isinstance(spec["blocking"], bool):
        err(where, "blocking must be true or false")
    on_fail = spec.get("onFail") or "abort"
    if on_fail not in FAIL_ACTIONS:
        err(where, "onFail must be one of %s" % ", ".join(FAIL_ACTIONS))
    elif on_fail == "sequence" and spec.get("failSequence") not in ids:
        err(where, 'failSequence "%s" is not a defined sequence' % (spec.get("failSequence"),))
    elif on_fail == "setValves":
        for k, fv in enumerate(spec.get("failValves") or []):
            if not isinstance(fv, dict):
                err(where, "failValves[%d] is not an object" % k)
            elif "bangbang" in fv:
                if fv["bangbang"] not in env.regs:
                    err(where, 'failValves[%d]: "%s" is not a regulator' % (k, fv["bangbang"]))
            elif fv.get("valve") not in env.valves or fv.get("state") not in ("open", "closed"):
                err(where, "failValves[%d] needs a defined valve and an open/closed state" % k)


# ------------------------------------------------------------ evaluation ----

def condition_met(value, cond):
    """Whether one reading meets one gate condition. A missing reading never does."""
    if value is None:
        return False
    op = cond["op"]
    if op == "between":
        return cond["min"] <= value <= cond["max"]
    if op == "outside":
        return value < cond["min"] or value > cond["max"]
    v = cond["value"]
    if op == ">":
        return value > v
    if op == "<":
        return value < v
    if op == ">=":
        return value >= v
    if op == "<=":
        return value <= v
    return False


def evaluate_gate(spec, reading):
    """(ok, readings_text). `reading(sensor_id)` gives a number or None."""
    results = []
    for c in spec.get("conditions") or []:
        v = reading(c["sensor"])
        results.append((c, v, condition_met(v, c)))
    # No conditions passes nothing: a gate that somehow has none must not wave a hot fire through.
    if not results:
        ok = False
    elif spec.get("match") == "any":
        ok = any(r[2] for r in results)
    else:
        ok = all(r[2] for r in results)
    text = ", ".join("%s=%s" % (c["sensor"], ("%.1f" % v) if v is not None else "no data") for c, v, _ in results)
    return ok, text


def condition_text(c):
    if c["op"] == "between":
        return "%s in [%g, %g]" % (c["sensor"], c["min"], c["max"])
    if c["op"] == "outside":
        return "%s outside [%g, %g]" % (c["sensor"], c["min"], c["max"])
    return "%s %s %g" % (c["sensor"], c["op"], c["value"])


def gate_label(spec):
    conds = spec.get("conditions") or []
    return (" OR " if spec.get("match") == "any" else " AND ").join(condition_text(c) for c in conds) or "(no conditions)"


def action_text(step):
    if step["action"] == "valve":
        return "%s %s" % (step["target"], step["state"].upper())
    return "%s %s" % (step["action"], step["target"]) if step.get("target") else step["action"]


def _stamp(step):
    return "T+%.2f" % step.get("t", 0.0)


def _compare(a, op, b):
    return {">": a > b, "<": a < b, ">=": a >= b, "<=": a <= b}[op]


# ------------------------------------------------------------- execution ----

def timeline_gen(eng, run, seq, base):
    """The generator for one timeline sequence, started at sequence time `base`."""
    src = "seq:%s" % seq.id
    fr = Frame(seq, run, src, base=base)
    guards = []
    for cond in seq.abort_conditions:
        guards.append(_abort_guard(eng, seq, cond))
    for g in guards:
        ok, _ = g.check()
        if not ok:
            eng.guard_failed(g, fr)
    run.guards.extend(guards)
    run.stack.append(seq.id)
    try:
        try:
            yield from _steps(eng, run, seq, fr, base)
        except GuardFail as gf:
            if gf.guard not in guards:
                raise
            eng.guard_failed(gf.guard, fr)
    finally:
        run.stack.pop()
        for g in guards:
            if g in run.guards:
                run.guards.remove(g)


def _abort_guard(eng, seq, cond):
    sensor, op, limit = cond["sensor"], cond["op"], cond["value"]

    def check():
        v = eng.reading(sensor)
        if v is None:
            return True, ""                      # no reading: it cannot trip
        return (not _compare(v, op, limit)), "%s=%.1f" % (sensor, v)

    def message():
        v = eng.reading(sensor)
        msg = cond.get("message") or "%s %s %g" % (sensor, op, limit)
        return "%s (%s = %s)" % (msg, sensor, ("%.1f" % v) if v is not None else "no data")

    return Guard(check, message, "abort", FILE, 0)


def _steps(eng, run, seq, fr, base):
    src = fr.src
    is_top = len(run.stack) == 1
    for i, step in enumerate(seq.steps):
        if is_top:
            run.step = i
            run.next_at = step["t"]
        yield Req("at", due=base + step["t"], label="at %s" % _stamp(step))
        yield from execute(eng, run, seq, fr, step, gated=False)
    if is_top:
        run.step = len(seq.steps)
        run.next_at = None
    # A non-blocking gate still open past the last step keeps the run (and its
    # abort conditions) alive until it decides.
    while run.watchers:
        yield Req("tick", label="waiting for open gates")


def execute(eng, run, seq, fr, step, gated):
    stand = eng.stand
    src = fr.src
    stamp = _stamp(step)
    action = step["action"]

    if action == "valve":
        # A later command to a valve supersedes a gated one still waiting on it
        # (a non-blocking gate): it must not fire afterwards and undo this one.
        for w in list(run.watchers):
            then = w.then
            if then is not None and then is not step and then["action"] == "valve" and then["target"] == step["target"]:
                eng.drop_task(run, w)
                stand.log("warn", "%s GATE DROPPED: %s superseded by the %s step"
                          % (_stamp(w.step), action_text(then), stamp), src)

    if step.get("gate") is not None and not gated and action != "gate":
        yield from open_gate(eng, run, seq, fr, step["gate"], step, step)
        return

    if action == "valve":
        ok, err = eng.command(src, step["target"], step["state"], run=run, quiet=True)
        if ok:
            stand.log("sequence", "%s %s -> %s" % (stamp, step["target"], step["state"].upper()), src)
        else:
            stand.log("error", "%s %s -> %s REJECTED: %s" % (stamp, step["target"], step["state"], err), src)
    elif action == "bangbang":
        patch = dict((k, step[k]) for k in BB_KEYS if step.get(k) is not None)
        ignored = [k for k in BB_IGNORED if k in step]
        if ignored:
            stand.log("warn", "%s %s: %s not supported on the controller (the PANDA's vent side) - ignored"
                      % (stamp, step["target"], ", ".join(ignored)), src)
        res = eng.bangbang_step(step["target"], patch, src)
        for target, err in res:
            stand.log("error", "%s %s bang-bang REJECTED: %s" % (stamp, target, err), src)
    elif action == "safeAll":
        stand.safe_all(src, eng.now)
        stand.log("sequence", "%s SAFE ALL" % stamp, src)
    elif action == "abortStates":
        stand.apply_abort_states(src, eng.now)
        stand.log("sequence", "%s ABORT STATES APPLIED" % stamp, src)
    elif action == "log":
        stand.log("sequence", "%s %s" % (stamp, step.get("message") or ""), src)
    elif action == "abort":
        stand.abort(step.get("message") or "Commanded abort from %s" % seq.name, eng.now, src)
        raise SeqStop("abort")
    elif action == "end":
        raise SeqStop("sequence end step")
    elif action == "gate":
        yield from open_gate(eng, run, seq, fr, step, step, None)
    elif action == "run":
        stand.log("sequence", "%s RUN %s" % (stamp, step["target"]), src)
        yield from eng.run_inline(step["target"], fr, None)
    else:
        stand.log("warn", "%s unknown step action \"%s\"" % (stamp, action), src)


def open_gate(eng, run, seq, fr, spec, step, then):
    stand = eng.stand
    src = fr.src
    timeout = float(spec.get("timeout") or 0)
    hold = float(spec.get("hold") or 0)
    blocking = spec.get("blocking") is not False
    label = spec.get("message") or gate_label(spec)
    if then is not None:
        label = "%s -> %s" % (label, action_text(then))

    def check():
        return evaluate_gate(spec, eng.reading)

    req = Req("until", cond=check, timeout=timeout, hold=hold, label=label, then=then)
    req.line = 0
    stand.log("sequence", "%s GATE: %s%s%s%s%s" % (
        _stamp(step), gate_label(spec), (" within %gs" % timeout) if timeout else "",
        (", held %gs" % hold) if hold else "", (" before %s" % action_text(then)) if then else "",
        "" if blocking else " (timeline keeps running)"), src)

    if blocking:
        ok = yield req
        yield from close_gate(eng, run, seq, fr, spec, step, then, bool(ok), req)
    else:
        def watch():
            ok = yield req
            yield from close_gate(eng, run, seq, fr, spec, step, then, bool(ok), req)
        eng.spawn(run, watch(), req, step=step, then=then)


def close_gate(eng, run, seq, fr, spec, step, then, passed, req):
    stand = eng.stand
    src = fr.src
    now = eng.now
    waited = now - (req.opened if req.opened is not None else now)
    label = spec.get("message") or gate_label(spec)
    detail = req.detail
    on_fail = spec.get("onFail") or "abort"
    if passed:
        stand.log("sequence", "%s GATE PASS after %.2fs: %s [%s]" % (_stamp(step), waited, label, detail), src)
        if then is not None:
            yield from execute(eng, run, seq, fr, then, gated=True)
        return
    why = "GATE FAIL: %s [%s]" % (label, detail)
    # A gated step never runs on a failed gate, whatever onFail goes on to do.
    stand.log("error", "%s %s%s -> %s" % (_stamp(step), why, (" - %s NOT DONE" % action_text(then)) if then else "",
                                          on_fail.upper()), src)
    if on_fail == "continue":
        return
    if on_fail == "stop":
        raise SeqStop(why)
    if on_fail == "safeAll":
        stand.safe_all(src, now)
        raise SeqStop(why)
    if on_fail == "setValves":
        eng.force_valves(spec.get("failValves") or [], src)
        if spec.get("failStop") is not False:
            raise SeqStop(why)
        return
    if on_fail == "sequence":
        raise SeqSwitch(spec.get("failSequence"), why)
    stand.abort("Gate failed in %s: %s [%s]" % (seq.name, label, detail), now, src)
    raise SeqStop("abort")
    yield  # pragma: no cover  (makes this a generator on every path)
