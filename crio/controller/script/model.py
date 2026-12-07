"""Shared data for the StandScript checker and engine: diagnostics, the name
table built from a stand config, and the checked program.

Nothing here executes anything. The checker (check.py) fills these in; the
engine (engine.py) and interpreter (interp.py) read them.
"""
import keyword
import re

# Sequence "style" values the sidebar knows (public/js: normal, safe, danger, abort).
STYLES = ("normal", "safe", "danger", "abort")

# Built-in value names (SCRIPTING 3, "Stand").
BUILTIN_VALUES = ("armed", "aborted", "link_ok", "scan_time")

# Names the language itself uses; a tag may not take one.
BUILTIN_FUNCS = (
    "open", "close", "pulse", "log", "warn", "abort", "safe_all", "start", "run",
    "wait", "at", "wait_until", "hold_point", "valid", "rate", "avg", "elapsed",
    "abs", "min", "max", "clamp", "round", "ton", "tof", "rising", "falling",
    "param", "trip", "permit", "guard", "sequence", "rule", "when", "standscript",
)

_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def script_name(tag):
    """A tag as a script name (`-` becomes `_`), or None if it is not a usable
    identifier. The checker skips such tags: they exist, a script cannot say them."""
    if not isinstance(tag, str):
        return None
    name = tag.replace("-", "_")
    if not _IDENT.match(name) or keyword.iskeyword(name) or name in ("None", "True", "False"):
        return None
    return name


class Diagnostic(object):
    """One finding: file, line and column (1-based; line 0 = the whole file or
    the stand config), a plain message, and a severity."""
    __slots__ = ("file", "line", "col", "message", "severity")

    def __init__(self, file, line, col, message, severity="error"):
        self.file = file
        self.line = line
        self.col = col
        self.message = message
        self.severity = severity

    def to_dict(self):
        return {"file": self.file, "line": self.line, "col": self.col,
                "message": self.message, "severity": self.severity}

    def __str__(self):
        loc = self.file if not self.line else "%s:%d:%d" % (self.file, self.line, self.col)
        return "%s: %s: %s" % (loc, self.severity, self.message)

    __repr__ = __str__


def _sensor_id(s):
    return s if isinstance(s, str) else (s.get("id") if isinstance(s, dict) else None)


class Env(object):
    """Every global name a stand config gives a script.

    names      script name -> (kind, id), kind one of valve, sensor, reg, jseq
    valves     valve id -> {"safe": "open"|"closed"}
    regs       regulator id -> "bangbang" | "gox"
    seq_ids    JSON autosequence ids
    abort_seq  safety.abortSequenceId or None
    """

    def __init__(self):
        self.names = {}
        self.valves = {}
        self.sensors = set()
        self.regs = {}
        self.seq_ids = []
        self.abort_seq = None
        self.diags = []

    def add(self, tag, kind, what):
        name = script_name(tag)
        if name is None:
            return
        if name in BUILTIN_VALUES or name in BUILTIN_FUNCS:
            # Not an error: the stand config is not wrong, a script just cannot name it.
            self.diags.append(Diagnostic("stand.json", 0, 0,
                "%s \"%s\" is not available to scripts: %s is a StandScript built-in" % (what, tag, name), "warning"))
            return
        if name in self.names:
            other = self.names[name]
            self.diags.append(Diagnostic("stand.json", 0, 0,
                "%s \"%s\" and %s \"%s\" are both %s in scripts (a hyphen becomes an underscore); rename one"
                % (what, tag, {"valve": "valve", "sensor": "sensor", "reg": "regulator", "jseq": "sequence"}[other[0]],
                   other[1], name)))
            return
        self.names[name] = (kind, tag)


def build_env(cfg):
    """Build the name table from a stand config (a bundle's `stand`, or a full
    GC config: only the sections the controller acts on are read)."""
    env = Env()
    cfg = cfg if isinstance(cfg, dict) else {}
    for v in cfg.get("valves") or []:
        vid = v.get("id") if isinstance(v, dict) else None
        if not isinstance(vid, str):
            continue
        env.valves[vid] = {"safe": (v.get("safeState") or "closed")}
        env.add(vid, "valve", "valve")
    for s in cfg.get("sensors") or []:
        sid = _sensor_id(s)
        if not isinstance(sid, str):
            continue
        env.sensors.add(sid)
        env.add(sid, "sensor", "sensor")
    for b in cfg.get("bangbang") or []:
        if isinstance(b, dict) and isinstance(b.get("id"), str):
            env.regs[b["id"]] = "bangbang"
            env.add(b["id"], "reg", "regulator")
    if isinstance(cfg.get("gn2Press"), dict):
        gid = cfg["gn2Press"].get("id") or "gn2Press"
        env.regs[gid] = "bangbang"
        env.add(gid, "reg", "regulator")
    if isinstance(cfg.get("goxPurge"), dict):
        gid = cfg["goxPurge"].get("id") or "goxPurge"
        env.regs[gid] = "gox"
        env.add(gid, "reg", "regulator")
    for s in cfg.get("autosequences") or []:
        if isinstance(s, dict) and isinstance(s.get("id"), str):
            env.seq_ids.append(s["id"])
            env.add(s["id"], "jseq", "sequence")
    env.abort_seq = (cfg.get("safety") or {}).get("abortSequenceId")
    return env


# --------------------------------------------------------------- program ----

class ParamDef(object):
    __slots__ = ("name", "default", "min", "max", "units", "file", "line")

    def __init__(self, name, default, lo, hi, units, file, line):
        self.name, self.default, self.min, self.max = name, default, lo, hi
        self.units, self.file, self.line = units, file, line

    def to_dict(self):
        return {"name": self.name, "default": self.default, "min": self.min, "max": self.max,
                "units": self.units, "file": self.file, "line": self.line}


class SeqUnit(object):
    """A script `@sequence`."""
    kind = "script"

    def __init__(self, name, node, file, opts):
        self.name = name
        self.id = name
        self.node = node
        self.file = file
        self.line = node.lineno
        self.opts = opts
        self.label = opts.get("label") or name
        self.requires_arm = bool(opts.get("requires_arm", False))
        self.on_fault = opts.get("on_fault", "abort")
        self.style = opts.get("style", "normal")
        self.confirm = bool(opts.get("confirm", False))
        self.keybind = opts.get("keybind")
        self.hidden = bool(opts.get("hidden", False))
        self.abbrev = opts.get("abbrev") or self.label
        self.description = opts.get("description") or ""

    def info(self):
        return {"id": self.id, "name": self.label, "label": self.label, "style": self.style,
                "requiresArm": self.requires_arm, "confirm": self.confirm, "keybind": self.keybind,
                "hidden": self.hidden, "abbrev": self.abbrev, "description": self.description,
                "source": "script", "file": self.file, "line": self.line, "onFault": self.on_fault}


class RuleUnit(object):
    """A `@rule` or `@when`."""

    def __init__(self, kind, name, node, file, opts, cond=None, hold=0.0):
        self.kind = kind            # "rule" | "when"
        self.name = name
        self.node = node
        self.file = file
        self.line = node.lineno
        self.cond = cond
        self.hold = hold
        self.armed_only = bool(opts.get("armed_only", False))
        self.enabled = opts.get("enabled", True) is not False

    def info(self):
        return {"name": self.name, "kind": self.kind, "file": self.file, "line": self.line,
                "armedOnly": self.armed_only, "enabled": self.enabled}


class TripDef(object):
    def __init__(self, name, file, line, cond, hold, message, when):
        self.name, self.file, self.line = name, file, line
        self.cond, self.hold, self.message, self.when = cond, hold, message, when

    def info(self):
        return {"name": self.name, "file": self.file, "line": self.line}


class PermitDef(object):
    def __init__(self, name, valve, to, file, line, when, message):
        self.name, self.valve, self.to = name, valve, to
        self.file, self.line, self.when, self.message = file, line, when, message

    def info(self):
        return {"name": self.name, "valve": self.valve, "to": self.to, "file": self.file, "line": self.line}


class Program(object):
    """The result of a successful check: everything the engine needs, and
    nothing that is the stand's own state."""

    def __init__(self):
        self.files = {}
        self.consts = {}
        self.vars = {}              # name -> initial value (in definition order)
        self.params = {}            # name -> ParamDef
        self.sequences = {}         # name -> SeqUnit
        self.rules = {}             # name -> RuleUnit (rules and whens)
        self.trips = []
        self.permits = []
        self.sources = {}           # file -> source text
        self.history = {}           # sensor id -> longest window (s) a call needs
        self.nonseq_ast = []        # [(file, ast.dump)] of everything but @sequence units

    def is_empty(self):
        return not (self.sequences or self.rules or self.trips or self.permits or self.vars or self.params)

    def summary(self):
        return {
            "sequences": [u.info() for u in self.sequences.values()],
            "rules": [u.info() for u in self.rules.values()],
            "trips": [t.info() for t in self.trips],
            "permits": [p.info() for p in self.permits],
            "params": [p.to_dict() for p in self.params.values()],
            "vars": [{"name": k, "initial": v} for k, v in self.vars.items()],
            "consts": dict(self.consts),
        }
