"""The StandScript checker (SCRIPTING.md; MIGRATION_PLAN 3.1).

A script is parsed with Python's own `ast` and then every node is looked up in
a whitelist. Nothing is ever compiled or executed: the checked tree is what the
interpreter (interp.py) walks. The same code runs on the GC laptop
(`python -m controller.script check`) and on the controller when a bundle is
uploaded, so there is one definition of the language.

    result = check({"hotfire.py": source, ...}, stand_config)
    result.ok            no error diagnostics
    result.diagnostics   [Diagnostic(file, line, col, message, severity)]
    result.program       the Program for the engine (None if there were errors)
    result.timeline      {id: TimelineSeq} the stand config's JSON autosequences

Every file in a bundle shares one namespace: constants, variables, parameters,
units and the stand's tags may not repeat a name. Files are processed in name
order, so a constant defined in `a.py` is visible to `b.py`.

WHAT IS CHECKED, BEYOND "is this syntax allowed"
    - every name resolves: to a tag (hyphens turned to underscores), a built-in,
      a constant, a variable, a parameter, a sequence, or a local assigned above
    - arguments: a valve where a valve is wanted, option names and values
    - `permit` may not name the direction that is the valve's safe state
    - no `while` in a rule; `for` only over a literal list or a bounded range()
    - blocking calls (wait, at, wait_until, hold_point, run, guard) only in a
      @sequence, and wait_until only as a statement, an assignment, or an if test
    - `run()` cannot reach itself, directly or through other sequences
"""
import ast
import difflib
import re
import warnings

from .model import (Diagnostic, Program, ParamDef, SeqUnit, RuleUnit, TripDef, PermitDef,
                    BUILTIN_VALUES, BUILTIN_FUNCS, STYLES, build_env, script_name)
from . import timeline as tl

MAX_LOOP = 1000          # iterations a for-loop may be bounded by
MAX_LIST = 64            # elements in a literal list
MAX_MESSAGE_FMT = re.compile(r"^[+-]?\d{0,3}(\.\d{1,2})?[fdgeEG%]?$")

_NOT_ALLOWED = {
    "Import": "`import` is not allowed; the only line of that kind is `from standscript import *`",
    "ImportFrom": "`import` is not allowed; the only line of that kind is `from standscript import *`",
    "ClassDef": "`class` is not part of StandScript",
    "Lambda": "`lambda` is not part of StandScript",
    "Try": "`try` is not part of StandScript",
    "Delete": "`del` is not part of StandScript",
    "Raise": "`raise` is not part of StandScript; use abort(\"reason\")",
    "Assert": "`assert` is not part of StandScript; use a guard or a trip",
    "AsyncFunctionDef": "`async` is not part of StandScript",
    "Await": "`await` is not part of StandScript",
    "Yield": "`yield` is not part of StandScript",
    "YieldFrom": "`yield` is not part of StandScript",
    "Nonlocal": "`nonlocal` is not part of StandScript",
    "ListComp": "comprehensions are not part of StandScript; use a for loop",
    "SetComp": "comprehensions are not part of StandScript",
    "DictComp": "comprehensions are not part of StandScript",
    "GeneratorExp": "comprehensions are not part of StandScript",
    "Dict": "dicts are not part of StandScript",
    "Set": "sets are not part of StandScript",
    "List": "lists are only allowed as the thing a for loop goes over",
    "Tuple": "tuples are not part of StandScript",
    "Subscript": "indexing is not part of StandScript",
    "Starred": "`*` unpacking is not part of StandScript",
    "NamedExpr": "`:=` is not part of StandScript",
    "Match": "`match` is not part of StandScript",
    "AnnAssign": "annotated assignment is not part of StandScript",
    "FunctionDef": "a nested `def` is not allowed",
    "With": "only `with guard(...)` is allowed",
    "AsyncWith": "`async` is not part of StandScript",
    "AsyncFor": "`async` is not part of StandScript",
}

# name -> (positional kinds, optional positional kinds, keyword kinds, category, varargs)
#   category: cmd      changes the stand; not allowed inside a condition
#             pure     reads only
#             state    reads only, keeps memory per call site
#             seq      blocking; only in a @sequence
#             rule     only in a rule or @when (start)
#             seqpure  reads only; only in a @sequence
FUNCS = {
    "open": (["valve"], [], {}, "cmd", False),
    "close": (["valve"], [], {}, "cmd", False),
    "pulse": (["valve", "num"], [], {}, "cmd", False),
    "log": (["msg"], [], {}, "cmd", False),
    "warn": (["msg"], [], {}, "cmd", False),
    "abort": (["msg"], [], {}, "cmd", False),
    "safe_all": ([], [], {}, "cmd", False),
    "start": (["seq"], [], {}, "rule", False),
    "run": (["seq"], [], {}, "seq", False),
    "wait": (["num"], [], {}, "seq", False),
    "at": (["num"], [], {}, "seq", False),
    "wait_until": (["cond"], ["numnone", "num"], {"timeout": "numnone", "hold": "num"}, "seq", False),
    "hold_point": (["msg"], [], {}, "seq", False),
    "valid": (["sensor"], [], {}, "pure", False),
    "rate": (["sensor"], ["const"], {}, "pure", False),
    "avg": (["sensor", "const"], [], {}, "pure", False),
    "elapsed": ([], [], {}, "seqpure", False),
    "abs": (["num"], [], {}, "pure", False),
    "min": (["num", "num"], [], {}, "pure", True),
    "max": (["num", "num"], [], {}, "pure", True),
    "clamp": (["num", "num", "num"], [], {}, "pure", False),
    "round": (["num"], ["const"], {}, "pure", False),
    "ton": (["cond", "num"], [], {}, "state", False),
    "tof": (["cond", "num"], [], {}, "state", False),
    "rising": (["cond"], [], {}, "state", False),
    "falling": (["cond"], [], {}, "state", False),
}

VALVE_ATTRS = ("is_open", "is_closed", "owner", "time_in_state", "amps", "energized", "fault")
REG_ATTRS = {"bangbang": ("enabled", "setpoint", "deadband", "active"), "gox": ("enabled", "active")}
SEQ_ATTRS = ("running",)
REG_KW = {
    "bangbang": ("setpoint", "deadband", "max_open_ms", "min_interval_ms", "max_open_seconds", "overpressure", "sensor"),
    "gox": ("open_at", "close_at", "max_open_ms", "dwell_ms"),
}
REG_METHODS = ("enable", "disable", "set")
GUARD_FAIL = ("abort", "stop", "safe_all", "continue")
ON_FAULT = ("abort", "stop", "safe_all")

BIN_OPS = (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod)
CMP_OPS = (ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.Eq, ast.NotEq)


class CheckResult(object):
    def __init__(self, diagnostics, program, timeline, env, nonseq_digest_input):
        self.diagnostics = diagnostics
        self.program = program
        self.timeline = timeline
        self.env = env
        self.nonseq = nonseq_digest_input
        self.ok = not any(d.severity == "error" for d in diagnostics)

    @property
    def errors(self):
        return [d for d in self.diagnostics if d.severity == "error"]

    @property
    def warnings(self):
        return [d for d in self.diagnostics if d.severity == "warning"]

    def summary(self):
        out = self.program.summary() if self.program is not None else {}
        out["timeline"] = [t.info() for t in (self.timeline or {}).values()]
        out["names"] = dict((k, v[1]) for k, v in sorted(self.env.names.items()))
        return out


class _CErr(Exception):
    def __init__(self, node, msg):
        Exception.__init__(self, msg)
        self.node = node
        self.msg = msg


class _Unit(object):
    """What the body checker needs to know about the unit it is inside."""

    def __init__(self, kind, name, file):
        self.kind = kind            # sequence | rule | when
        self.name = name
        self.file = file
        self.locals = set()
        self.globals = set()
        self.loop = 0
        self.guards = 0

    @property
    def seq(self):
        return self.kind == "sequence"


def check(files, cfg):
    """files: {name: source text}. cfg: the stand config (see model.build_env).

    Never raises: this runs on the controller against whatever a bundle holds,
    so anything unforeseen comes back as an error diagnostic and the bundle is refused."""
    c = Checker(files, cfg)
    try:
        return c.run()
    except RecursionError:
        c.diags.append(Diagnostic(c.file or "", 0, 0, "a script is nested too deeply to check"))
    except Exception as exc:                      # a checker bug must refuse the bundle, not take the scan down
        c.diags.append(Diagnostic(c.file or "", 0, 0, "internal error in the checker: %r" % (exc,)))
    c.prog = None
    return CheckResult(c.diags, None, {}, c.env, [])


class Checker(object):
    def __init__(self, files, cfg):
        self.files = dict(files or {})
        self.cfg = cfg if isinstance(cfg, dict) else {}
        self.env = build_env(self.cfg)
        self.diags = list(self.env.diags)
        self.prog = Program()
        self.syms = dict(self.env.names)          # name -> (kind, detail)
        self.trees = {}
        self.units = []                           # [(kind, node, file, opts, extra)] for pass 2
        self.trip_calls = []
        self.permit_calls = []
        self.run_edges = {}                       # unit name -> {target name: (file, line, col)}
        self.file = None
        self.u = None
        self.mode = None                          # None | "pure" | "stateless"
        self.in_expr = False

    # ------------------------------------------------------- diagnostics ----

    def err(self, node, msg, sev="error"):
        line = getattr(node, "lineno", 0) or 0
        col = (getattr(node, "col_offset", 0) or 0) + 1 if line else 0
        self.diags.append(Diagnostic(self.file, line, col, msg, sev))

    def warn(self, node, msg):
        self.err(node, msg, "warning")

    # --------------------------------------------------------------- run ----

    def run(self):
        for fname in sorted(self.files):
            self.file = fname
            self.prog.files[fname] = self.files[fname]
            self.prog.sources[fname] = self.files[fname]
            try:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore")          # e.g. "invalid decimal literal"
                    self.trees[fname] = ast.parse(self.files[fname], filename=fname)
            except SyntaxError as exc:
                self.diags.append(Diagnostic(fname, exc.lineno or 0, (exc.offset or 1), "syntax error: %s" % (exc.msg,)))
            except (ValueError, RecursionError) as exc:
                self.diags.append(Diagnostic(fname, 0, 0, "cannot parse: %s" % (exc,)))
        for fname in sorted(self.trees):
            self.file = fname
            self.collect(self.trees[fname])
        for kind, node, fname, opts, extra in self.units:
            self.file = fname
            self.check_unit(kind, node, opts, extra)
        for call, fname in self.trip_calls:
            self.file = fname
            self.check_trip(call)
        for call, fname in self.permit_calls:
            self.file = fname
            self.check_permit(call)
        self.file = "stand.json"
        timeline, tdiags = tl.compile_timeline(self.cfg, self.env, list(self.prog.sequences))
        self.diags.extend(tdiags)
        for sid, seq in timeline.items():
            for step in seq.steps:
                if step["action"] == "run":
                    target = script_name(step["target"])
                    if target is not None:
                        self.run_edges.setdefault(script_name(sid), {})[target] = ("stand.json", 0, 0)
        self.check_cycles()
        self.check_names_against_config(timeline)
        self.diags.sort(key=lambda d: (d.file, d.line, d.col, d.message))
        ok = not any(d.severity == "error" for d in self.diags)
        nonseq = list(self.prog.nonseq_ast)
        return CheckResult(self.diags, self.prog if ok else None, timeline, self.env, nonseq)

    def check_names_against_config(self, timeline):
        for name, unit in self.prog.sequences.items():
            if name in timeline:
                self.diags.append(Diagnostic(unit.file, unit.line, 1, "sequence %s has the same id as an autosequence in the stand config" % name))

    def check_cycles(self):
        state = {}

        def visit(name, path):
            state[name] = 1
            for target, site in sorted(self.run_edges.get(name, {}).items()):
                if state.get(target) == 1:
                    cyc = " -> ".join(path[path.index(target):] + [target]) if target in path else "%s -> %s" % (name, target)
                    self.diags.append(Diagnostic(site[0], site[1], site[2],
                        "run() makes sequences call each other in a circle (%s); a sequence cannot reach itself" % cyc))
                elif state.get(target) is None:
                    visit(target, path + [target])
            state[name] = 2

        for name in sorted(self.run_edges):
            if state.get(name) is None:
                visit(name, [name])

    # ------------------------------------------------------------ names ----

    def declare(self, node, name, kind, detail=None):
        if name in self.syms:
            other = self.syms[name][0]
            what = {"valve": "a valve", "sensor": "a sensor", "reg": "a regulator", "jseq": "an autosequence",
                    "const": "a constant", "var": "a variable", "param": "a parameter",
                    "seq": "a sequence", "unit": "a rule"}.get(other, other)
            self.err(node, "%s is already %s" % (name, what))
            return False
        if name in BUILTIN_FUNCS or name in BUILTIN_VALUES:
            self.err(node, "%s is a StandScript built-in and cannot be redefined" % name)
            return False
        self.syms[name] = (kind, detail)
        return True

    # --------------------------------------------------------- top level ----

    def collect(self, tree):
        fname = self.file
        for node in tree.body:
            cls = type(node).__name__
            if isinstance(node, ast.ImportFrom):
                if node.module == "standscript" and len(node.names) == 1 and node.names[0].name == "*" and node.level == 0:
                    # Inert (an editor hint): not part of what the armed-activation test compares, so a
                    # new file that holds only sequences is a change to sequences and nothing else.
                    continue
                self.err(node, _NOT_ALLOWED["ImportFrom"])
                continue
            # A module docstring is a comment: editing it must not need a disarm either.
            inert = (isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)
                     and isinstance(node.value.value, str))
            if not self.is_sequence_def(node) and not inert:
                self.prog.nonseq_ast.append((fname, ast.dump(node)))
            if isinstance(node, ast.Expr):
                if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                    continue
                if isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Name):
                    if node.value.func.id == "trip":
                        self.trip_calls.append((node.value, fname))
                        continue
                    if node.value.func.id == "permit":
                        self.permit_calls.append((node.value, fname))
                        continue
                self.err(node, "only trip(...), permit(...), assignments and @sequence / @rule / @when functions are allowed at the top level")
            elif isinstance(node, ast.Assign):
                self.collect_assign(node)
            elif isinstance(node, ast.FunctionDef):
                self.collect_def(node)
            elif isinstance(node, ast.AugAssign):
                self.err(node, "a top-level name is set once; change a variable inside a unit with `global`")
            elif cls in _NOT_ALLOWED:
                self.err(node, _NOT_ALLOWED[cls])
            else:
                self.err(node, "`%s` is not allowed at the top level; only constants, parameters, variables and units go here"
                         % cls.lower())

    def is_sequence_def(self, node):
        if not isinstance(node, ast.FunctionDef) or len(node.decorator_list) != 1:
            return False
        d = node.decorator_list[0]
        d = d.func if isinstance(d, ast.Call) else d
        return isinstance(d, ast.Name) and d.id == "sequence"

    def collect_assign(self, node):
        if len(node.targets) != 1 or not isinstance(node.targets[0], ast.Name):
            self.err(node, "assign to a single name")
            return
        name = node.targets[0].id
        value = node.value
        if isinstance(value, ast.Call) and isinstance(value.func, ast.Name) and value.func.id == "param":
            self.collect_param(node, name, value)
            return
        try:
            v = self.const_eval(value)
        except _CErr as exc:
            self.err(exc.node, "a top-level value must be a number, True/False or param(...): %s" % exc.msg)
            return
        if name.isupper() or re.match(r"^[A-Z][A-Z0-9_]*$", name):
            if self.declare(node, name, "const"):
                self.prog.consts[name] = v
        else:
            if re.match(r"^[A-Z]", name):
                self.warn(node, "%s looks like a constant but has lower-case letters; it is a variable" % name)
            if self.declare(node, name, "var"):
                self.prog.vars[name] = v

    def collect_param(self, node, name, call):
        if call.args and len(call.args) != 1:
            self.err(call, "param(default, min=..., max=..., units=...) takes the default as its only positional argument")
            return
        kw = dict((k.arg, k.value) for k in call.keywords)
        for k in kw:
            if k not in ("min", "max", "units"):
                self.err(call, "param() has no option %r (use min, max, units)" % k)
                return
        if not call.args:
            self.err(call, "param() needs a default value")
            return
        try:
            default = self.const_eval(call.args[0])
            lo = self.const_eval(kw["min"]) if "min" in kw else None
            hi = self.const_eval(kw["max"]) if "max" in kw else None
        except _CErr as exc:
            self.err(exc.node, "param() arguments must be constants: %s" % exc.msg)
            return
        units = ""
        if "units" in kw:
            if not (isinstance(kw["units"], ast.Constant) and isinstance(kw["units"].value, str)):
                self.err(kw["units"], "units must be a text constant")
                return
            units = kw["units"].value
        if isinstance(default, bool):
            self.err(call, "a parameter is a number")
            return
        if lo is not None and hi is not None and lo > hi:
            self.err(call, "param min (%g) is above max (%g)" % (lo, hi))
            return
        if (lo is not None and default < lo) or (hi is not None and default > hi):
            self.err(call, "param default %g is outside its own limits" % default)
            return
        if re.match(r"^[A-Z][A-Z0-9_]*$", name):
            self.warn(node, "%s is upper case, which is for constants; a parameter is lower case" % name)
        if self.declare(node, name, "param"):
            self.prog.params[name] = ParamDef(name, default, lo, hi, units, self.file, node.lineno)

    def const_eval(self, node):
        if isinstance(node, ast.Constant):
            v = node.value
            if isinstance(v, bool) or (isinstance(v, (int, float)) and not isinstance(v, complex)):
                return v
            raise _CErr(node, "not a number")
        if isinstance(node, ast.Name):
            sym = self.syms.get(node.id)
            if sym is not None and sym[0] == "const" and node.id in self.prog.consts:
                return self.prog.consts[node.id]
            if sym is None:
                raise _CErr(node, "%s is not defined above this line" % node.id)
            raise _CErr(node, "%s is not a constant" % node.id)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
            v = self.const_eval(node.operand)
            return -v if isinstance(node.op, ast.USub) else +v
        if isinstance(node, ast.BinOp) and isinstance(node.op, BIN_OPS):
            a, b = self.const_eval(node.left), self.const_eval(node.right)
            try:
                if isinstance(node.op, ast.Add):
                    return a + b
                if isinstance(node.op, ast.Sub):
                    return a - b
                if isinstance(node.op, ast.Mult):
                    return a * b
                if isinstance(node.op, ast.Div):
                    return a / b
                if isinstance(node.op, ast.FloorDiv):
                    return a // b
                return a % b
            except ZeroDivisionError:
                raise _CErr(node, "division by zero")
        raise _CErr(node, "not a constant expression")

    # ------------------------------------------------------------- units ----

    def collect_def(self, node):
        if node.args.args or node.args.vararg or node.args.kwarg or node.args.kwonlyargs or node.args.posonlyargs:
            self.err(node, "a unit takes no arguments")
        decos = node.decorator_list
        if not decos:
            self.err(node, "a function needs @sequence, @rule or @when above it")
            return
        if len(decos) != 1:
            self.err(decos[1], "a unit has exactly one decorator")
            return
        d = decos[0]
        call = d if isinstance(d, ast.Call) else None
        target = d.func if call is not None else d
        if not isinstance(target, ast.Name) or target.id not in ("sequence", "rule", "when"):
            self.err(d, "decorators other than @sequence, @rule and @when are not allowed")
            return
        kind = target.id
        name = node.name
        if kind == "when":
            if call is None or len(call.args) != 1:
                self.err(d, "@when needs a condition: @when(PT4 > 100, hold=1.0)")
                return
        elif call is not None and call.args:
            self.err(call, "@%s takes options as name=value" % kind)
            return
        allowed = {
            "sequence": {"label": "str", "style": "style", "requires_arm": "bool", "confirm": "bool", "keybind": "str",
                         "hidden": "bool", "on_fault": "onfault", "abbrev": "str", "description": "str"},
            "rule": {"armed_only": "bool", "enabled": "bool"},
            "when": {"hold": "const", "armed_only": "bool", "enabled": "bool"},
        }[kind]
        opts = self.options(call, allowed) if call is not None else {}
        if opts is None:
            return
        symkind = "seq" if kind == "sequence" else "unit"
        if not self.declare(node, name, symkind, node):
            return
        if kind == "sequence":
            unit = SeqUnit(name, node, self.file, opts)
            if opts.get("label") == "":
                self.err(node, "label cannot be empty")
            self.prog.sequences[name] = unit
        extra = call.args[0] if kind == "when" else None
        self.units.append((kind, node, self.file, opts, extra))

    def options(self, call, allowed):
        """Constant options from a decorator or option call. None on error."""
        out = {}
        good = True
        for k in call.keywords:
            if k.arg is None or k.arg not in allowed:
                self.err(k.value if k.arg is None else k.value, "unknown option %r (allowed: %s)"
                         % (k.arg, ", ".join(sorted(allowed))))
                good = False
                continue
            kind = allowed[k.arg]
            v = k.value
            if kind == "bool":
                if isinstance(v, ast.Constant) and isinstance(v.value, bool):
                    out[k.arg] = v.value
                else:
                    self.err(v, "%s must be True or False" % k.arg)
                    good = False
            elif kind in ("str", "style", "onfault"):
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    s = v.value
                    if kind == "style" and s not in STYLES:
                        self.err(v, "style must be one of: %s" % ", ".join(STYLES))
                        good = False
                    elif kind == "onfault" and s not in ON_FAULT:
                        self.err(v, "on_fault must be one of: %s" % ", ".join(ON_FAULT))
                        good = False
                    else:
                        out[k.arg] = s
                else:
                    self.err(v, "%s must be a text constant" % k.arg)
                    good = False
            else:
                try:
                    c = self.const_eval(v)
                except _CErr as exc:
                    self.err(exc.node, "%s must be a constant number: %s" % (k.arg, exc.msg))
                    good = False
                    continue
                if isinstance(c, bool) or c < 0:
                    self.err(v, "%s must be a number of seconds, 0 or more" % k.arg)
                    good = False
                else:
                    out[k.arg] = float(c)
        return out if good else None

    def check_unit(self, kind, node, opts, cond_node):
        u = _Unit("sequence" if kind == "sequence" else kind, node.name, self.file)
        self.u = u
        self.pre_scan(node.body, u)
        if kind == "when":
            self.cond(cond_node, "pure")
            self.mk_rule("when", node, opts, cond_node)
        elif kind == "rule":
            self.mk_rule("rule", node, opts, None)
        body = node.body
        if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) \
                and isinstance(body[0].value.value, str):
            body = body[1:]
        if not body:
            self.err(node, "%s has an empty body" % node.name)
        self.block(body)
        self.u = None

    def mk_rule(self, kind, node, opts, cond):
        hold = float(opts.get("hold", 0.0))
        rule = RuleUnit(kind, node.name, node, self.file, opts, cond=cond, hold=hold)
        self.prog.rules[node.name] = rule
        return rule

    def pre_scan(self, body, u):
        """Collect `global` declarations first: they apply to the whole unit."""
        for n in ast.walk(ast.Module(body=body, type_ignores=[])):
            if isinstance(n, ast.Global):
                for name in n.names:
                    sym = self.syms.get(name)
                    if sym is None or sym[0] != "var":
                        self.err(n, "`global %s`: %s is not a top-level variable" % (name, name))
                    else:
                        u.globals.add(name)

    # -------------------------------------------------------- statements ----

    def block(self, body):
        for s in body:
            self.stmt(s)

    def stmt(self, s):
        u = self.u
        cls = type(s).__name__
        h = getattr(self, "stmt_" + cls, None)
        if h is not None:
            h(s)
        elif cls in _NOT_ALLOWED:
            self.err(s, _NOT_ALLOWED[cls])
        else:
            self.err(s, "`%s` is not allowed in StandScript" % cls.lower())

    def stmt_Pass(self, s):
        pass

    def stmt_Global(self, s):
        pass

    def stmt_Break(self, s):
        if not self.u.loop:
            self.err(s, "`break` outside a loop")

    def stmt_Continue(self, s):
        if not self.u.loop:
            self.err(s, "`continue` outside a loop")

    def stmt_Return(self, s):
        if s.value is not None:
            self.err(s.value, "a unit does not return a value; use a bare `return`")

    def stmt_Expr(self, s):
        v = s.value
        if isinstance(v, ast.Call):
            self.call(v, stmt=True)
        elif isinstance(v, ast.Constant) and isinstance(v.value, str):
            self.err(s, "a bare string does nothing here (use log(\"...\") to write a message)")
        else:
            self.err(s, "this expression does nothing; write a call such as open(V) or an assignment")

    def stmt_Assign(self, s):
        if len(s.targets) != 1 or not isinstance(s.targets[0], ast.Name):
            self.err(s, "assign to a single name")
            self.val_or_blocking(s.value)
            return
        self.val_or_blocking(s.value)
        self.assign_target(s.targets[0])

    def stmt_AugAssign(self, s):
        t = s.target
        if not isinstance(t, ast.Name):
            self.err(s, "assign to a single name")
            return
        if not isinstance(s.op, BIN_OPS):
            self.err(s, "this operator is not allowed")
        self.val(s.value)
        name = t.id
        if name not in self.u.locals and name not in self.u.globals:
            sym = self.syms.get(name)
            if sym is not None and sym[0] == "var":
                self.err(t, "%s is a top-level variable: declare `global %s` in this unit to change it" % (name, name))
            else:
                self.err(t, "%s is not defined here" % name)

    def assign_target(self, t):
        name = t.id
        u = self.u
        sym = self.syms.get(name)
        if name in u.globals:
            return
        if sym is not None:
            if sym[0] == "var":
                self.err(t, "assigning %s here would make a local that hides the top-level variable; "
                         "declare `global %s` first, or use another name" % (name, name))
            else:
                self.err(t, "%s is %s and cannot be assigned" % (name, {"const": "a constant", "param": "a parameter",
                         "valve": "a valve", "sensor": "a sensor", "reg": "a regulator", "seq": "a sequence",
                         "jseq": "a sequence", "unit": "a rule"}.get(sym[0], "a name")))
            return
        if name in BUILTIN_FUNCS or name in BUILTIN_VALUES:
            self.err(t, "%s is a StandScript built-in" % name)
            return
        u.locals.add(name)

    def stmt_If(self, s):
        self.test(s.test)
        self.block(s.body)
        self.block(s.orelse)

    def stmt_While(self, s):
        if not self.u.seq:
            self.err(s, "`while` is only allowed in a @sequence: a rule must finish within one scan")
        self.cond(s.test)
        if s.orelse:
            self.err(s.orelse[0], "`while ... else` is not allowed")
        self.u.loop += 1
        self.block(s.body)
        self.u.loop -= 1

    def stmt_For(self, s):
        if not isinstance(s.target, ast.Name):
            self.err(s.target, "the loop variable must be a single name")
        else:
            self.assign_target(s.target)
        it = s.iter
        if isinstance(it, (ast.List, ast.Tuple)):
            if len(it.elts) > MAX_LIST:
                self.err(it, "a literal list in a for loop is limited to %d items" % MAX_LIST)
            for e in it.elts:
                try:
                    self.const_eval(e)
                except _CErr as exc:
                    self.err(exc.node, "a for loop goes over constants: %s" % exc.msg)
        elif isinstance(it, ast.Call) and isinstance(it.func, ast.Name) and it.func.id == "range":
            if not it.args or len(it.args) > 3 or it.keywords:
                self.err(it, "range() takes 1 to 3 constant numbers")
            else:
                try:
                    vals = [self.const_eval(a) for a in it.args]
                    if any(isinstance(v, bool) or v != int(v) for v in vals):
                        raise _CErr(it, "range() takes whole numbers")
                    vals = [int(v) for v in vals]
                    if len(vals) == 3 and vals[2] == 0:
                        raise _CErr(it, "range() step cannot be 0")
                    if len(range(*vals)) > MAX_LOOP:
                        raise _CErr(it, "a for loop is limited to %d iterations" % MAX_LOOP)
                except _CErr as exc:
                    self.err(exc.node, "for ... in range(...) needs a constant bound: %s" % exc.msg)
        else:
            self.err(it, "a for loop goes over a literal list like [1, 2, 3] or range(constant)")
        if s.orelse:
            self.err(s.orelse[0], "`for ... else` is not allowed")
        self.u.loop += 1
        self.block(s.body)
        self.u.loop -= 1

    def stmt_With(self, s):
        if not self.u.seq:
            self.err(s, "`with guard(...)` is only allowed in a @sequence")
        if len(s.items) != 1 or s.items[0].optional_vars is not None:
            self.err(s, "write `with guard(condition, message=..., on_fail=...):`")
            return
        ce = s.items[0].context_expr
        if not (isinstance(ce, ast.Call) and isinstance(ce.func, ast.Name) and ce.func.id == "guard"):
            self.err(ce, "only `with guard(...)` is allowed")
            return
        self.guard_call(ce)
        self.u.guards += 1
        self.block(s.body)
        self.u.guards -= 1

    def guard_call(self, ce):
        if len(ce.args) != 1:
            self.err(ce, "guard(condition, message=..., on_fail=...) takes the condition as its one positional argument")
            return
        self.cond(ce.args[0], "pure")
        ce.args[0]._label = self.source_of(ce.args[0])
        for k in ce.keywords:
            if k.arg == "message":
                self.msg(k.value)
            elif k.arg == "on_fail":
                v = k.value
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    if v.value not in GUARD_FAIL:
                        self.err(v, "on_fail must be one of %s, or the name of a sequence" % ", ".join(GUARD_FAIL))
                elif isinstance(v, ast.Name):
                    sym = self.syms.get(v.id)
                    if sym is None or sym[0] not in ("seq", "jseq"):
                        self.err(v, "on_fail must be one of %s, or the name of a sequence" % ", ".join(GUARD_FAIL))
                else:
                    self.err(v, "on_fail must be one of %s, or the name of a sequence" % ", ".join(GUARD_FAIL))
            else:
                self.err(k.value, "guard() has no option %r (message, on_fail)" % (k.arg,))

    # ------------------------------------------------------ expressions ----

    def test(self, node):
        """An if-test: a condition, or `[not] wait_until(...)` in a sequence."""
        if self.is_blocking_value(node):
            self.blocking_value(node)
        else:
            self.cond(node)

    def val_or_blocking(self, node):
        if self.is_blocking_value(node):
            self.blocking_value(node)
        else:
            self.val(node)

    @staticmethod
    def _is_call(node, name):
        return isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == name

    def is_blocking_value(self, node):
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            node = node.operand
        return self._is_call(node, "wait_until")

    def blocking_value(self, node):
        if not self.u.seq:
            self.err(node, "wait_until can only be used in a @sequence")
            return
        node._sb = True
        inner = node.operand if isinstance(node, ast.UnaryOp) else node
        inner._sb = True
        self.call(inner, stmt=False, allow_blocking=True)

    def cond(self, node, mode=None):
        old = self.mode
        self.mode = mode
        try:
            self.val(node)
        finally:
            self.mode = old

    def val(self, node):
        t = self.expr(node)
        if t == "num":
            return
        if t in ("valve", "reg", "seq"):
            noun = {"valve": "a valve", "reg": "a regulator", "seq": "a sequence"}[t]
            hint = {"valve": " (use %s.is_open or .is_closed)", "reg": " (use %s.enabled)", "seq": " (use %s.running)"}[t]
            name = node.id if isinstance(node, ast.Name) else "it"
            self.err(node, "%s is %s, not a number%s" % (name, noun, hint % name))
        elif t == "str":
            self.err(node, "text is only allowed as a message")
        elif t == "none":
            self.err(node, "None is only allowed as timeout=None")

    def expr(self, node):
        """Check an expression; return its kind: num, str, valve, reg, seq, none."""
        cls = type(node).__name__
        h = getattr(self, "expr_" + cls, None)
        if h is not None:
            return h(node)
        if cls in _NOT_ALLOWED:
            self.err(node, _NOT_ALLOWED[cls])
        else:
            self.err(node, "`%s` is not allowed in StandScript" % cls.lower())
        return "num"

    def expr_Constant(self, node):
        v = node.value
        if isinstance(v, bool) or (isinstance(v, (int, float)) and not isinstance(v, complex)):
            return "num"
        if isinstance(v, str):
            return "str"
        if v is None:
            return "none"
        self.err(node, "this kind of value is not allowed")
        return "num"

    def lookup(self, node):
        name = node.id
        u = self.u
        if u is not None and name in u.locals:
            return "local"
        sym = self.syms.get(name)
        if sym is not None:
            return sym[0]
        if name in BUILTIN_VALUES:
            return "builtin"
        cands = list(self.syms) + list(u.locals if u else []) + list(BUILTIN_VALUES)
        close = difflib.get_close_matches(name, cands, n=1, cutoff=0.75)
        hint = " - did you mean %s?" % close[0] if close else ""
        if name in BUILTIN_FUNCS:
            self.err(node, "%s is a function; call it as %s(...)" % (name, name))
        else:
            self.err(node, "unknown name %s%s" % (name, hint))
        return None

    def expr_Name(self, node):
        k = self.lookup(node)
        if k is None:
            return "num"
        if k in ("local", "const", "var", "param", "builtin", "sensor"):
            return "num"
        if k == "valve":
            return "valve"
        if k == "reg":
            return "reg"
        if k in ("seq", "jseq"):
            return "seq"
        if k == "unit":
            self.err(node, "%s is a rule and cannot be used as a value" % node.id)
        return "num"

    def expr_Attribute(self, node):
        base = node.value
        if not isinstance(base, ast.Name):
            self.err(node, "attribute access is only allowed on a valve, regulator or sequence name")
            return "num"
        k = self.lookup(base)
        if k is None:
            return "num"
        attr = node.attr
        if k == "valve":
            if attr not in VALVE_ATTRS:
                self.err(node, "a valve has %s, not .%s" % (", ".join("." + a for a in VALVE_ATTRS), attr))
        elif k == "reg":
            kind = self.env.regs.get(self.syms[base.id][1], "bangbang")
            if attr not in REG_ATTRS[kind]:
                self.err(node, "a %s regulator has %s, not .%s"
                         % ("GOX purge" if kind == "gox" else "bang-bang", ", ".join("." + a for a in REG_ATTRS[kind]), attr))
        elif k in ("seq", "jseq"):
            if attr not in SEQ_ATTRS:
                self.err(node, "a sequence has only .running, not .%s" % attr)
        else:
            self.err(node, "%s has no attributes: only valves, regulators and sequences do" % base.id)
        return "num"

    def expr_BinOp(self, node):
        if not isinstance(node.op, BIN_OPS):
            self.err(node, "this operator is not allowed (use + - * / // %)")
        self.val(node.left)
        self.val(node.right)
        return "num"

    def expr_UnaryOp(self, node):
        if not isinstance(node.op, (ast.Not, ast.USub, ast.UAdd)):
            self.err(node, "this operator is not allowed")
        self.val(node.operand)
        return "num"

    def expr_BoolOp(self, node):
        for v in node.values:
            self.val(v)
        return "num"

    def expr_IfExp(self, node):
        self.val(node.test)
        self.val(node.body)
        self.val(node.orelse)
        return "num"

    def expr_Compare(self, node):
        for op in node.ops:
            if not isinstance(op, CMP_OPS):
                self.err(node, "only < <= > >= == != can compare here (a chain such as 10 < PT4 < 20 is fine)")
        self.val(node.left)
        for c in node.comparators:
            self.val(c)
        return "num"

    def expr_JoinedStr(self, node):
        self.err(node, "text is only allowed as a message")
        return "str"

    def expr_Call(self, node):
        return self.call(node, stmt=False)

    # ----------------------------------------------------------- calls ----

    def msg(self, node):
        """A message: a text constant or an f-string."""
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return
        if isinstance(node, ast.JoinedStr):
            for part in node.values:
                if isinstance(part, ast.Constant):
                    continue
                if isinstance(part, ast.FormattedValue):
                    self.val(part.value)
                    if part.conversion not in (-1, None):
                        self.err(part, "!r / !s / !a conversions are not allowed in a message")
                    spec = part.format_spec
                    if spec is not None:
                        text = "".join(p.value for p in spec.values if isinstance(p, ast.Constant)) \
                            if all(isinstance(p, ast.Constant) for p in spec.values) else None
                        if text is None or not MAX_MESSAGE_FMT.match(text):
                            self.err(part, "format like {x:.1f} or {x:d}: an optional width, .precision and one of f d g e")
                    continue
                self.err(part, "not allowed in a message")
            return
        self.err(node, "this must be a message in quotes, or an f-string like f\"PT4 is {PT4:.0f}\"")

    def tag(self, node, want):
        """An argument that must be a name of a given kind. Returns the symbol or None."""
        if not isinstance(node, ast.Name):
            self.err(node, "this must be %s name" % ("a valve" if want == "valve" else "a sensor" if want == "sensor" else "a sequence"))
            return None
        k = self.lookup(node)
        if k is None:
            return None
        ok = {"valve": ("valve",), "sensor": ("sensor",), "seq": ("seq", "jseq"), "reg": ("reg",)}[want]
        if k not in ok:
            what = {"local": "a local value", "const": "a constant", "var": "a variable", "param": "a parameter",
                    "valve": "a valve", "sensor": "a sensor", "reg": "a regulator", "seq": "a sequence",
                    "jseq": "a sequence", "builtin": "a stand value", "unit": "a rule"}.get(k, k)
            self.err(node, "%s is %s, but %s is needed here"
                     % (node.id, what, {"valve": "a valve", "sensor": "a sensor", "seq": "a sequence", "reg": "a regulator"}[want]))
            return None
        return self.syms[node.id]

    def call(self, node, stmt, allow_blocking=False):
        f = node.func
        if isinstance(f, ast.Attribute):
            return self.method_call(node, stmt)
        if not isinstance(f, ast.Name):
            self.err(node, "only the StandScript functions can be called")
            return "num"
        name = f.id
        if name in ("guard", "param", "trip", "permit", "sequence", "rule", "when"):
            where = {"guard": "inside `with guard(...)`", "param": "at the top level as `name = param(...)`",
                     "trip": "at the top level", "permit": "at the top level"}.get(name, "as a decorator")
            self.err(node, "%s(...) is only allowed %s" % (name, where))
            return "num"
        sig = FUNCS.get(name)
        if sig is None:
            sym = self.syms.get(name)
            if sym is not None or (self.u and name in self.u.locals):
                self.err(node, "%s is not a function" % name)
            else:
                close = difflib.get_close_matches(name, list(FUNCS), n=1, cutoff=0.7)
                self.err(node, "unknown function %s%s" % (name, " - did you mean %s?" % close[0] if close else ""))
            return "num"
        pos, opt, kws, cat, varargs = sig
        u = self.u
        if cat == "seq" or cat == "seqpure":
            if not u.seq:
                self.err(node, "%s() can only be used in a @sequence" % name)
            elif name == "wait_until" and not (stmt or allow_blocking):
                self.err(node, "wait_until(...) can only be a statement, an assignment, or the test of an `if`")
            elif cat == "seq" and (self.mode is not None):
                self.err(node, "%s() cannot be used inside a condition" % name)
        elif cat == "rule":
            if u.seq:
                self.err(node, "%s() is for rules; a sequence uses run(...) to run another" % name)
        if cat in ("cmd", "rule") and self.mode is not None:
            self.err(node, "%s() changes the stand and cannot be used inside a condition" % name)
        if cat == "state" and self.mode == "stateless":
            self.err(node, "%s() keeps memory between scans and cannot be used in a permit" % name)
        if name == "elapsed" and self.mode == "stateless":
            self.err(node, "elapsed() cannot be used in a permit")
        # argument shape
        if node.keywords:
            for k in node.keywords:
                if k.arg is None:
                    self.err(k.value, "** is not allowed")
                elif k.arg not in kws:
                    self.err(k.value, "%s() has no option %r" % (name, k.arg))
        for a in node.args:
            if isinstance(a, ast.Starred):
                self.err(a, "* is not allowed")
                return "num"
        n = len(node.args)
        maxn = len(pos) + len(opt)
        if n < len(pos) or (n > maxn and not varargs):
            if varargs:
                self.err(node, "%s() needs at least %d arguments" % (name, len(pos)))
            else:
                self.err(node, "%s() takes %s argument%s, got %d" % (
                    name, ("%d" % len(pos)) if not opt else ("%d to %d" % (len(pos), maxn)),
                    "" if (len(pos) == 1 and not opt) else "s", n))
            return "num"
        kinds = list(pos) + list(opt)
        for i, a in enumerate(node.args):
            kind = kinds[i] if i < len(kinds) else "num"
            self.arg(a, kind, name, i)
        for k in node.keywords:
            if k.arg in kws:
                if k.arg in [x for x in kws] and kws[k.arg] and (len(pos) + list(kws).index(k.arg) + 0) < n and \
                        name == "wait_until" and ((k.arg == "timeout" and n >= 2) or (k.arg == "hold" and n >= 3)):
                    self.err(k.value, "%s given twice" % k.arg)
                self.arg(k.value, kws[k.arg], name, k.arg)
        # analysis side effects
        if name in ("rate", "avg") and len(node.args) >= 1 and isinstance(node.args[0], ast.Name):
            sym = self.syms.get(node.args[0].id)
            if sym is not None and sym[0] == "sensor":
                window = 0.5
                wn = node.args[1] if len(node.args) > 1 else None
                if name == "avg" or wn is not None:
                    try:
                        window = float(self.const_eval(wn))
                    except _CErr:
                        window = 0.5
                    if window <= 0:
                        self.err(wn, "the window must be above 0 seconds")
                        window = 0.5
                self.prog.history[sym[1]] = max(self.prog.history.get(sym[1], 0.0), window)
        if name == "wait_until":
            node._label = self.source_of(node.args[0]) if node.args else ""
            if stmt and (len(node.args) > 1 or any(k.arg == "timeout" for k in node.keywords)):
                self.warn(node, "the result of wait_until(...) with a timeout is not checked; "
                          "`if not wait_until(...)` handles a timeout")
        if name == "run" and node.args and isinstance(node.args[0], ast.Name) and u.seq:
            sym = self.syms.get(node.args[0].id)
            if sym is not None and sym[0] in ("seq", "jseq"):
                tgt = node.args[0].id
                self.run_edges.setdefault(u.name, {}).setdefault(tgt, (self.file, node.lineno, node.col_offset + 1))
        return "num"

    def source_of(self, node):
        try:
            text = ast.get_source_segment(self.files.get(self.file, ""), node) or ""
        except Exception:
            text = ""
        text = " ".join(text.split())
        return text if len(text) <= 80 else text[:77] + "..."

    def arg(self, node, kind, fname, where):
        if kind == "valve":
            self.tag(node, "valve")
        elif kind == "sensor":
            self.tag(node, "sensor")
        elif kind == "seq":
            self.tag(node, "seq")
        elif kind == "msg":
            self.msg(node)
        elif kind == "cond":
            old = self.mode
            self.mode = old or "pure"
            try:
                self.val(node)
            finally:
                self.mode = old
        elif kind == "num":
            self.val(node)
        elif kind == "numnone":
            if isinstance(node, ast.Constant) and node.value is None:
                return
            self.val(node)
        elif kind == "const":
            try:
                self.const_eval(node)
            except _CErr as exc:
                self.err(exc.node, "%s() needs a constant here: %s" % (fname, exc.msg))
            return

    def method_call(self, node, stmt):
        f = node.func
        base = f.value
        if not isinstance(base, ast.Name):
            self.err(node, "only a regulator has methods")
            return "num"
        k = self.lookup(base)
        if k is None:
            return "num"
        if k != "reg":
            self.err(node, "%s has no methods; only regulators have .enable(), .disable() and .set()" % base.id)
            return "num"
        if f.attr not in REG_METHODS:
            self.err(node, "a regulator has .enable(...), .disable() and .set(...), not .%s" % f.attr)
            return "num"
        if self.mode is not None:
            self.err(node, "%s.%s() changes the stand and cannot be used inside a condition" % (base.id, f.attr))
        kind = self.env.regs.get(self.syms[base.id][1], "bangbang")
        if node.args:
            self.err(node, "%s.%s() takes options as name=value" % (base.id, f.attr))
        if f.attr == "disable" and node.keywords:
            self.err(node, "disable() takes no options")
        if f.attr == "set" and not node.keywords:
            self.err(node, "set() needs at least one option: %s" % ", ".join(REG_KW[kind]))
        for kw in node.keywords:
            if kw.arg is None:
                self.err(kw.value, "** is not allowed")
            elif kw.arg not in REG_KW[kind]:
                self.err(kw.value, "%s has no setting %r (allowed: %s)" % (base.id, kw.arg, ", ".join(REG_KW[kind])))
            elif kw.arg == "sensor":
                self.tag(kw.value, "sensor")
            else:
                self.val(kw.value)
        return "num"

    # ------------------------------------------------------- trip/permit ----

    def top_options(self, call, allowed, pos_count, what):
        if len(call.args) < pos_count:
            self.err(call, "%s needs %d positional argument(s)" % (what, pos_count))
            return None
        if len(call.args) > pos_count:
            self.err(call.args[pos_count], "%s takes only %d positional argument(s); the rest are name=value" % (what, pos_count))
            return None
        out = {}
        for k in call.keywords:
            if k.arg is None or k.arg not in allowed:
                self.err(k.value, "%s has no option %r (allowed: %s)" % (what, k.arg, ", ".join(sorted(allowed))))
                return None
            out[k.arg] = k.value
        return out

    def check_trip(self, call):
        self.u = _Unit("rule", "trip", self.file)
        opts = self.top_options(call, ("hold", "message", "when", "name"), 1, "trip()")
        if opts is None:
            self.u = None
            return
        self.cond(call.args[0], "pure")
        call.args[0]._label = self.source_of(call.args[0])
        hold = 0.0
        if "hold" in opts:
            try:
                hold = float(self.const_eval(opts["hold"]))
                if hold < 0:
                    raise _CErr(opts["hold"], "must be 0 or more")
            except _CErr as exc:
                self.err(exc.node, "trip hold must be a constant number of seconds: %s" % exc.msg)
        if "when" in opts:
            self.cond(opts["when"], "pure")
        message = None
        if "message" in opts:
            self.msg(opts["message"])
            message = opts["message"]
        name = "%s:%d" % (self.file, call.lineno)
        if "name" in opts:
            n = opts["name"]
            if isinstance(n, ast.Constant) and isinstance(n.value, str) and n.value:
                name = n.value
            else:
                self.err(n, "name must be a text constant")
        if any(t.name == name for t in self.prog.trips):
            self.err(call, "there is already a trip called %s" % name)
        self.prog.trips.append(TripDef(name, self.file, call.lineno, call.args[0], hold, message, opts.get("when")))
        t = self.prog.trips[-1]
        t.call = call
        self.u = None

    def check_permit(self, call):
        self.u = _Unit("rule", "permit", self.file)
        opts = self.top_options(call, ("to", "when", "message"), 1, "permit()")
        if opts is None:
            self.u = None
            return
        sym = self.tag(call.args[0], "valve")
        to = None
        if "to" not in opts:
            self.err(call, "permit() needs to=\"open\" or to=\"closed\"")
        else:
            n = opts["to"]
            if isinstance(n, ast.Constant) and n.value in ("open", "closed"):
                to = n.value
            else:
                self.err(n, "to must be \"open\" or \"closed\"")
        if "when" not in opts:
            self.err(call, "permit() needs when=<condition>")
        else:
            self.cond(opts["when"], "stateless")
            opts["when"]._label = self.source_of(opts["when"])
        message = None
        if "message" in opts:
            self.msg(opts["message"])
            message = opts["message"]
        if sym is not None and to is not None:
            safe = self.env.valves.get(sym[1], {}).get("safe", "closed")
            if to == safe:
                self.err(call, "%s is safe when %s: a permit may not block that direction, "
                         "because the stand can always be made safer" % (call.args[0].id, safe))
            else:
                self.prog.permits.append(PermitDef("%s:%d" % (self.file, call.lineno), sym[1], to, self.file,
                                                   call.lineno, opts.get("when"), message))
        self.u = None
