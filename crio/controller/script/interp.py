"""The StandScript interpreter: walks a checked AST. Nothing is compiled, exec'd
or eval'd; every construct that can run is one the checker's whitelist let in.

HOW A SEQUENCE CAN WAIT WITHOUT BLOCKING THE SCAN
    Every statement handler here is either a plain function (it finishes) or a
    GENERATOR. A sequence is one generator: `wait(2)`, `at(t)`, `wait_until`,
    `hold_point` and each pass round a `while` loop `yield` a request object
    (Req) back to the engine, which keeps the generator in a dict and calls
    `send()` on it from the SCRIPTS phase of a later scan, once the request is
    satisfied. `run(other)` is a `yield from` into the other sequence's
    generator, so a nested sequence waits through its caller's request.
    A `guard` is a record on the run; each scan the engine checks it and, if it
    fails, `throw()`s a GuardFail into the generator, which unwinds to the
    `with` statement that owns the guard.

    Generators were chosen over an explicit frame stack because the Python
    call stack does the bookkeeping (locals, loops, nested if/for) for free and
    the resumable state is exactly the generator object. The cost is that a
    paused sequence cannot be pickled, which nothing needs: a sequence never
    survives a restart (ARCHITECTURE 6).

    A rule is the same code driven to the end in one go; a request from a rule
    is a fault (the checker refuses it, this is the belt to that brace).

THE STEP BUDGET
    Every expression node and every statement counts one step. The engine sets
    `limit` and zeroes `steps` once per unit per scan, so a unit that does too
    much work in a scan faults instead of stalling the controller.

A DEAD SENSOR NEVER SATISFIES A COMPARISON
    A sensor with no reading evaluates to None. Arithmetic on None is None, and
    every comparison with a None operand is False, in every form: ==, !=, <, >,
    <=, >=, and each link of a chain such as `10 <= PT1 <= 20`. (`not` of that
    False is True: use valid() when the difference matters.)
"""
import ast
import math


# ------------------------------------------------------------- signals ----

class ScriptFault(Exception):
    """A run-time fault in a unit (SCRIPTING 7). file/line are the script's."""

    def __init__(self, message, file=None, line=0):
        Exception.__init__(self, message)
        self.message = message
        self.file = file
        self.line = line


class SeqStop(Exception):
    """End the operator-started sequence this was raised in (already logged)."""

    def __init__(self, reason):
        Exception.__init__(self, reason)
        self.reason = reason


class SeqSwitch(Exception):
    """Stop this sequence and start another in its place."""

    def __init__(self, target, reason):
        Exception.__init__(self, reason)
        self.target = target
        self.reason = reason


class GuardFail(Exception):
    def __init__(self, guard):
        Exception.__init__(self, "guard failed")
        self.guard = guard


class _Return(Exception):
    pass


class _Break(Exception):
    pass


class _Continue(Exception):
    pass


# ------------------------------------------------------------ requests ----

class Req(object):
    """What a sequence yields to wait. kind:
        at     continue when sequence time reaches `due`
        tick   continue on the next scan
        until  continue when cond() has held for `hold` s; result True, or
               False once `timeout` s have passed without it (blocking waits
               hold the sequence clock)
        hold   continue when the operator answers token (a hold_point)
    """
    __slots__ = ("kind", "due", "cond", "timeout", "hold", "label", "message", "token",
                 "opened", "ok_since", "scan", "detail", "line", "file", "then")

    def __init__(self, kind, due=None, cond=None, timeout=None, hold=0.0, label="", message="", then=None):
        self.kind = kind
        self.due = due
        self.cond = cond
        self.timeout = timeout
        self.hold = hold
        self.label = label
        self.message = message
        self.then = then
        self.token = None
        self.opened = None
        self.ok_since = None
        self.scan = None
        self.detail = ""
        self.line = 0
        self.file = None


class Guard(object):
    """An active `with guard(...)` (or an abortConditions entry): checked every
    scan while its block runs. check() returns (ok, detail_text)."""
    __slots__ = ("check", "message", "on_fail", "file", "line", "node")

    def __init__(self, check, message, on_fail, file, line, node=None):
        self.check = check
        self.message = message          # callable -> text
        self.on_fail = on_fail
        self.file = file
        self.line = line
        self.node = node


class Frame(object):
    """Locals and time base of one running unit."""
    __slots__ = ("unit", "locals", "globals", "run", "file", "src", "base", "cursor", "name")

    def __init__(self, unit, run, src, base=0.0, globals_=()):
        self.unit = unit
        self.name = unit.name
        self.file = unit.file
        self.locals = {}
        self.globals = globals_
        self.run = run
        self.src = src
        self.base = base
        self.cursor = base


BIG = 2 ** 62
BLOCKING = ("wait", "at", "hold_point", "run", "wait_until")

REG_KW = {
    "setpoint": "setpoint", "deadband": "deadband", "max_open_ms": "maxOpenMs",
    "min_interval_ms": "minIntervalMs", "max_open_seconds": "maxOpenSeconds",
    "overpressure": "overpressure", "sensor": "sensor",
    "open_at": "openAt", "close_at": "closeAt", "dwell_ms": "dwellMs",
}


def truthy(v):
    return v is not None and bool(v)


def _norm(r):
    if type(r) is int and (r > BIG or r < -BIG):
        return float(r)
    return r


def fmt_value(v, spec=None):
    if v is None:
        return "n/a"
    if spec:
        return format(v, spec)
    if isinstance(v, bool):
        return "True" if v else "False"
    if isinstance(v, float):
        return "%.6g" % v
    return str(v)


class Interp(object):
    def __init__(self, eng):
        self.eng = eng
        self.steps = 0
        self.limit = 5000
        self.total_used = 0
        self.total_limit = 10 ** 9
        self.total_bound = False
        self._ev = {
            ast.Constant: self.ev_Constant, ast.Name: self.ev_Name, ast.BinOp: self.ev_BinOp,
            ast.UnaryOp: self.ev_UnaryOp, ast.BoolOp: self.ev_BoolOp, ast.Compare: self.ev_Compare,
            ast.IfExp: self.ev_IfExp, ast.Attribute: self.ev_Attribute, ast.Call: self.ev_Call,
        }
        self._st = {
            ast.Expr: self.st_Expr, ast.Assign: self.st_Assign, ast.AugAssign: self.st_AugAssign,
            ast.If: self.st_If, ast.For: self.st_For, ast.While: self.st_While, ast.With: self.st_With,
            ast.Return: self.st_Return, ast.Pass: self.st_Pass, ast.Break: self.st_Break,
            ast.Continue: self.st_Continue, ast.Global: self.st_Pass,
        }
        self._fn = {
            "open": self.f_open, "close": self.f_close, "pulse": self.f_pulse,
            "log": self.f_log, "warn": self.f_warn, "abort": self.f_abort, "safe_all": self.f_safe_all,
            "start": self.f_start, "valid": self.f_valid, "rate": self.f_rate, "avg": self.f_avg,
            "elapsed": self.f_elapsed, "abs": self.f_abs, "min": self.f_min, "max": self.f_max,
            "clamp": self.f_clamp, "round": self.f_round, "ton": self.f_ton, "tof": self.f_tof,
            "rising": self.f_rising, "falling": self.f_falling,
        }

    # ------------------------------------------------------------- util ----

    def fail(self, fr, node, msg):
        raise ScriptFault(msg, fr.file if fr is not None else None, getattr(node, "lineno", 0))

    def begin(self, limit):
        """Start a unit's slice. Its allowance is `limit`, or what is left of the
        scan's TOTAL (total_limit) if that is smaller."""
        self.total_used += self.steps
        self.steps = 0
        remaining = max(0, self.total_limit - self.total_used)
        self.total_bound = remaining < limit
        self.limit = remaining if self.total_bound else limit

    def reset_scan(self):
        self.steps = 0
        self.total_used = 0

    def charge(self, fr, node):
        self.steps += 1
        if self.steps > self.limit:
            if self.total_bound:
                self.fail(fr, node, "total step budget exceeded (%d steps across all units in one scan); "
                                    "the scripts together must finish within the scan" % self.total_limit)
            self.fail(fr, node, "step budget exceeded (%d steps in one scan); a unit must finish its work "
                                "within the scan" % self.limit)

    def num(self, node, fr, what):
        v = self.ev(node, fr)
        if v is None:
            self.fail(fr, node, "%s has no value (a sensor it depends on has no reading)" % what)
        return v

    # ------------------------------------------------------ expressions ----

    def ev(self, node, fr):
        self.steps += 1
        if self.steps > self.limit:
            self.charge(fr, node)
        h = self._ev.get(type(node))
        if h is None:
            self.fail(fr, node, "cannot evaluate %s" % type(node).__name__)
        return h(node, fr)

    def cond(self, node, fr):
        return truthy(self.ev(node, fr))

    def ev_Constant(self, node, fr):
        return node.value

    def ev_Name(self, node, fr):
        name = node.id
        loc = fr.locals
        if name in loc:
            return loc[name]
        return self.eng.name_value(name, fr, node)

    def ev_BinOp(self, node, fr):
        a = self.ev(node.left, fr)
        b = self.ev(node.right, fr)
        if a is None or b is None:
            return None
        return self.binop(node.op, a, b, fr, node)

    def binop(self, op, a, b, fr, node):
        try:
            if isinstance(op, ast.Add):
                r = a + b
            elif isinstance(op, ast.Sub):
                r = a - b
            elif isinstance(op, ast.Mult):
                r = a * b
            elif isinstance(op, ast.Div):
                r = a / b
            elif isinstance(op, ast.FloorDiv):
                r = a // b
            else:
                r = a % b
        except ZeroDivisionError:
            self.fail(fr, node, "division by zero")
        except OverflowError:
            self.fail(fr, node, "number too large")
        return _norm(r)

    def ev_UnaryOp(self, node, fr):
        v = self.ev(node.operand, fr)
        if isinstance(node.op, ast.Not):
            return not truthy(v)
        if v is None:
            return None
        return -v if isinstance(node.op, ast.USub) else +v

    def ev_BoolOp(self, node, fr):
        if isinstance(node.op, ast.And):
            v = True
            for n in node.values:
                v = self.ev(n, fr)
                if not truthy(v):
                    return v
            return v
        v = False
        for n in node.values:
            v = self.ev(n, fr)
            if truthy(v):
                return v
        return v

    def ev_IfExp(self, node, fr):
        return self.ev(node.body if self.cond(node.test, fr) else node.orelse, fr)

    def ev_Compare(self, node, fr):
        left = self.ev(node.left, fr)
        for op, comp in zip(node.ops, node.comparators):
            right = self.ev(comp, fr)
            if left is None or right is None:
                return False
            if isinstance(op, ast.Lt):
                ok = left < right
            elif isinstance(op, ast.LtE):
                ok = left <= right
            elif isinstance(op, ast.Gt):
                ok = left > right
            elif isinstance(op, ast.GtE):
                ok = left >= right
            elif isinstance(op, ast.Eq):
                ok = left == right
            else:
                ok = left != right
            if not ok:
                return False
            left = right
        return True

    def ev_Attribute(self, node, fr):
        ref = self.eng.ref_of(node.value.id, fr, node)
        return self.eng.attr(ref, node.attr)

    def ev_Call(self, node, fr):
        f = node.func
        if isinstance(f, ast.Attribute):
            return self.reg_method(node, fr)
        fn = self._fn.get(f.id)
        if fn is None:
            self.fail(fr, node, "%s() cannot be used here" % f.id)
        return fn(node, fr)

    # ---------------------------------------------------------- messages ----

    def message(self, node, fr):
        if isinstance(node, ast.Constant):
            return str(node.value)
        out = []
        for part in node.values:
            if isinstance(part, ast.Constant):
                out.append(str(part.value))
            else:
                spec = None
                if part.format_spec is not None:
                    spec = "".join(p.value for p in part.format_spec.values)
                v = self.ev(part.value, fr)
                try:
                    out.append(fmt_value(v, spec))
                except (ValueError, TypeError):
                    self.fail(fr, part, "cannot format that value as {%s}" % spec)
        return "".join(out)

    # --------------------------------------------------------- functions ----

    def _vid(self, node, fr):
        return self.eng.ref_of(node.id, fr, node).id

    def f_open(self, node, fr):
        return self.eng.cmd_valve(fr, self._vid(node.args[0], fr), "open")

    def f_close(self, node, fr):
        return self.eng.cmd_valve(fr, self._vid(node.args[0], fr), "closed")

    def f_pulse(self, node, fr):
        vid = self._vid(node.args[0], fr)
        secs = self.num(node.args[1], fr, "pulse duration")
        if secs <= 0:
            self.fail(fr, node, "pulse() needs a duration above 0 seconds")
        return self.eng.pulse_valve(fr, vid, float(secs))

    def f_log(self, node, fr):
        self.eng.script_log(fr, "info", self.message(node.args[0], fr))

    def f_warn(self, node, fr):
        self.eng.script_log(fr, "warn", self.message(node.args[0], fr))

    def f_abort(self, node, fr):
        self.eng.script_abort(fr, self.message(node.args[0], fr))
        if fr.run is not None:
            raise SeqStop("abort")
        raise _Return()

    def f_safe_all(self, node, fr):
        self.eng.script_safe_all(fr)

    def f_start(self, node, fr):
        return self.eng.start_from_rule(self.eng.ref_of(node.args[0].id, fr, node).id, fr)

    def f_valid(self, node, fr):
        return self.eng.reading(self.eng.ref_of(node.args[0].id, fr, node).id) is not None

    def f_rate(self, node, fr):
        sid = self.eng.ref_of(node.args[0].id, fr, node).id
        window = float(self.ev(node.args[1], fr)) if len(node.args) > 1 else 0.5
        return self.eng.rate(sid, window)

    def f_avg(self, node, fr):
        sid = self.eng.ref_of(node.args[0].id, fr, node).id
        return self.eng.avg(sid, float(self.ev(node.args[1], fr)))

    def f_elapsed(self, node, fr):
        run = fr.run
        if run is None:
            self.fail(fr, node, "elapsed() is only meaningful in a sequence")
        return max(0.0, run.seq_time(self.eng.now) - fr.base)

    def f_abs(self, node, fr):
        v = self.ev(node.args[0], fr)
        return None if v is None else abs(v)

    def f_min(self, node, fr):
        vals = [self.ev(a, fr) for a in node.args]
        return None if any(v is None for v in vals) else min(vals)

    def f_max(self, node, fr):
        vals = [self.ev(a, fr) for a in node.args]
        return None if any(v is None for v in vals) else max(vals)

    def f_clamp(self, node, fr):
        x, lo, hi = [self.ev(a, fr) for a in node.args]
        if x is None or lo is None or hi is None:
            return None
        if lo > hi:
            self.fail(fr, node, "clamp(): the low limit %g is above the high limit %g" % (lo, hi))
        return max(lo, min(hi, x))

    def f_round(self, node, fr):
        v = self.ev(node.args[0], fr)
        if v is None:
            return None
        n = int(self.ev(node.args[1], fr)) if len(node.args) > 1 else 0
        if isinstance(v, float) and (math.isinf(v) or math.isnan(v)):
            return v
        return round(v, n) if n else float(round(v))

    # Stateful blocks. One memory per call site: the node object IS the site.

    def f_ton(self, node, fr):
        c = self.cond(node.args[0], fr)
        s = self.num(node.args[1], fr, "ton() time")
        st = self.eng.site(node)
        scan = self.eng.scan_no
        if st.get("scan") == scan:
            return st["out"]
        if st.get("scan") != scan - 1:
            st["since"] = None
        now = self.eng.now
        if c:
            if st.get("since") is None:
                st["since"] = now
            out = (now - st["since"]) >= s
        else:
            st["since"] = None
            out = False
        st["scan"], st["out"] = scan, out
        return out

    def f_tof(self, node, fr):
        c = self.cond(node.args[0], fr)
        s = self.num(node.args[1], fr, "tof() time")
        st = self.eng.site(node)
        scan = self.eng.scan_no
        if st.get("scan") == scan:
            return st["out"]
        if st.get("scan") != scan - 1:
            st["last_true"] = None
        now = self.eng.now
        if c:
            st["last_true"] = now
            out = True
        else:
            lt = st.get("last_true")
            out = lt is not None and (now - lt) < s
        st["scan"], st["out"] = scan, out
        return out

    def f_rising(self, node, fr):
        return self._edge(node, fr, True)

    def f_falling(self, node, fr):
        return self._edge(node, fr, False)

    def _edge(self, node, fr, rising):
        c = self.cond(node.args[0], fr)
        st = self.eng.site(node)
        scan = self.eng.scan_no
        if st.get("scan") == scan:
            return st["out"]
        # The first evaluation only records the state: an edge is a change this
        # call site has SEEN, never a condition that was already true.
        if "prev" not in st:
            out = False
        else:
            prev = st["prev"]
            out = (c and not prev) if rising else (prev and not c)
        st["scan"], st["out"], st["prev"] = scan, out, c
        return out

    # ------------------------------------------------------ regulators ----

    def reg_method(self, node, fr):
        f = node.func
        ref = self.eng.ref_of(f.value.id, fr, node)
        patch = {}
        for kw in node.keywords:
            key = REG_KW[kw.arg]
            if kw.arg == "sensor":
                patch[key] = self.eng.ref_of(kw.value.id, fr, kw.value).id
            else:
                patch[key] = self.num(kw.value, fr, "%s=" % kw.arg)
        return self.eng.reg_command(fr, ref.id, f.attr, patch)

    # -------------------------------------------------------- statements ----

    def exec_block(self, body, fr):
        run = fr.run
        for s in body:
            self.steps += 1
            if self.steps > self.limit:
                self.charge(fr, s)
            if run is not None:
                run.line = s.lineno
                run.file = fr.file
            h = self._st.get(type(s))
            if h is None:
                self.fail(fr, s, "cannot run %s" % type(s).__name__)
            r = h(s, fr)
            if r is not None:
                yield from r

    def st_Pass(self, s, fr):
        return None

    def st_Break(self, s, fr):
        raise _Break()

    def st_Continue(self, s, fr):
        raise _Continue()

    def st_Return(self, s, fr):
        raise _Return()

    def st_Expr(self, s, fr):
        v = s.value
        if isinstance(v, ast.Constant):
            return None
        if isinstance(v.func, ast.Name) and v.func.id in BLOCKING:
            return self.blocking(v, fr)
        self.ev(v, fr)
        return None

    def store(self, name, value, fr):
        if name in fr.globals:
            self.eng.vars[name] = value
        else:
            fr.locals[name] = value

    def st_Assign(self, s, fr):
        name = s.targets[0].id
        if getattr(s.value, "_sb", False):
            return self._assign_blocking(name, s, fr)
        self.store(name, self.ev(s.value, fr), fr)
        return None

    def _assign_blocking(self, name, s, fr):
        v = yield from self.gen_value(s.value, fr)
        self.store(name, v, fr)

    def st_AugAssign(self, s, fr):
        name = s.target.id
        cur = self.ev(ast.copy_location(ast.Name(id=name, ctx=ast.Load()), s), fr)
        rhs = self.ev(s.value, fr)
        if cur is None or rhs is None:
            self.store(name, None, fr)
        else:
            self.store(name, self.binop(s.op, cur, rhs, fr, s), fr)
        return None

    def st_If(self, s, fr):
        if getattr(s.test, "_sb", False):
            t = yield from self.gen_value(s.test, fr)
        else:
            t = self.cond(s.test, fr)
        if t:
            yield from self.exec_block(s.body, fr)
        elif s.orelse:
            yield from self.exec_block(s.orelse, fr)

    def st_For(self, s, fr):
        it = s.iter
        if isinstance(it, ast.Call):
            vals = [int(self.ev(a, fr)) for a in it.args]
            seq = range(*vals)
        else:
            seq = [self.ev(e, fr) for e in it.elts]
        name = s.target.id
        for v in seq:
            self.store(name, v, fr)
            try:
                yield from self.exec_block(s.body, fr)
            except _Continue:
                continue
            except _Break:
                break

    def st_While(self, s, fr):
        while self.cond(s.test, fr):
            try:
                yield from self.exec_block(s.body, fr)
            except _Continue:
                pass
            except _Break:
                break
            # One pass round the loop takes one scan, so a loop cannot stall the controller.
            yield Req("tick", label="while %s" % getattr(s.test, "_label", "loop"))
            fr.cursor = fr.run.seq_time(self.eng.now)

    # ------------------------------------------------------------ guards ----

    def st_With(self, s, fr):
        call = s.items[0].context_expr
        g = self.make_guard(call, fr)
        run = fr.run
        failed = False
        ok, _detail = g.check()
        if not ok:
            failed = True
        else:
            run.guards.append(g)
            try:
                yield from self.exec_block(s.body, fr)
            except GuardFail as gf:
                if gf.guard is not g:
                    raise
                failed = True
            finally:
                for i, x in enumerate(run.guards):
                    if x is g:
                        del run.guards[i]
                        break
        if failed:
            self.eng.guard_failed(g, fr)

    def make_guard(self, call, fr):
        cond = call.args[0]
        msg_node = None
        on_fail = "abort"
        for k in call.keywords:
            if k.arg == "message":
                msg_node = k.value
            elif k.arg == "on_fail":
                v = k.value
                on_fail = v.value if isinstance(v, ast.Constant) else ("seq", self.eng.ref_of(v.id, fr, v).id)
        label = getattr(cond, "_label", None) or "guard"

        def check():
            return truthy(self.ev(cond, fr)), self.eng.readings_text(cond)

        def message():
            if msg_node is not None:
                return self.message(msg_node, fr)
            return "guard failed: %s" % label

        return Guard(check, message, on_fail, fr.file, call.lineno, cond)

    # ---------------------------------------------------------- blocking ----

    def gen_value(self, node, fr):
        neg = False
        call = node
        if isinstance(node, ast.UnaryOp):
            neg = True
            call = node.operand
        ok = yield from self.wait_until(call, fr)
        return (not ok) if neg else ok

    def wait_until(self, node, fr):
        args = node.args
        kw = dict((k.arg, k.value) for k in node.keywords)
        tnode = args[1] if len(args) > 1 else kw.get("timeout")
        hnode = args[2] if len(args) > 2 else kw.get("hold")
        timeout = self.ev(tnode, fr) if tnode is not None else None
        hold = self.ev(hnode, fr) if hnode is not None else 0.0
        if hold is None or hold < 0:
            self.fail(fr, node, "wait_until hold must be a number of seconds, 0 or more")
        if tnode is not None and timeout is not None and timeout < 0:
            self.fail(fr, node, "wait_until timeout must be a number of seconds, 0 or more")
        cond_node = args[0]

        def check():
            return truthy(self.ev(cond_node, fr)), ""

        req = Req("until", cond=check, timeout=timeout, hold=float(hold),
                  label="wait_until %s" % (getattr(node, "_label", "") or ""))
        req.line = node.lineno
        ok = yield req
        fr.cursor = fr.run.seq_time(self.eng.now)
        return bool(ok)

    def blocking(self, node, fr):
        name = node.func.id
        if name == "wait":
            d = self.num(node.args[0], fr, "wait()")
            if d < 0:
                self.fail(fr, node, "wait() needs a number of seconds, 0 or more")
            due = fr.cursor + d
            req = Req("at", due=due, label="wait %g s" % d)
            yield req
            fr.cursor = max(fr.cursor, due)
        elif name == "at":
            t = self.num(node.args[0], fr, "at()")
            if t < 0:
                self.fail(fr, node, "at() needs a time of 0 or more")
            due = fr.base + t
            yield Req("at", due=due, label="at T+%.2f" % t)
            fr.cursor = max(fr.cursor, due)
        elif name == "wait_until":
            yield from self.wait_until(node, fr)
        elif name == "hold_point":
            msg = self.message(node.args[0], fr)
            req = Req("hold", message=msg, label="hold_point: %s" % msg)
            yield req
            fr.cursor = fr.run.seq_time(self.eng.now)
        elif name == "run":
            target = self.eng.ref_of(node.args[0].id, fr, node).id
            yield from self.eng.run_inline(target, fr, node)

    # ------------------------------------------------------------- units ----

    def sequence_gen(self, unit, run, cursor):
        """The generator for one @sequence run, started at sequence time `cursor`."""
        fr = Frame(unit, run, "seq:%s" % run.id, base=cursor, globals_=self.eng.unit_globals(unit.node))
        run.stack.append(unit.name)
        try:
            try:
                yield from self.exec_block(unit.node.body, fr)
            except _Return:
                pass
        finally:
            run.stack.pop()

    def run_rule(self, unit):
        """Run a @rule / @when body to completion in this scan."""
        fr = Frame(unit, None, "rule:%s" % unit.name, globals_=self.eng.unit_globals(unit.node))
        try:
            for _ in self.exec_block(unit.node.body, fr):
                raise ScriptFault("a rule cannot wait", unit.file, unit.node.lineno)
        except _Return:
            pass
        except (_Break, _Continue):
            pass

    def cond_in(self, node, file, src, unit_name):
        """Evaluate a condition from a trip, permit or @when (no locals)."""
        fr = Frame(_Anon(unit_name, file), None, src)
        return truthy(self.ev(node, fr))

    def message_in(self, node, file, src, unit_name):
        fr = Frame(_Anon(unit_name, file), None, src)
        return self.message(node, fr)


class _Anon(object):
    def __init__(self, name, file):
        self.name = name
        self.file = file
