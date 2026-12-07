"""Replay report: would these scripts have fired during a recorded test?

Run from crio/:

    python -m tools.replay_report --config ../config/stand.json --scripts ../scripts/draco \
        "../data/previousdata/Draco_*.csv" --out report.md

It builds a Stand from the stand config plus every *.py in the scripts folder (the
same bundle GC would upload), plays each GC-4 recording through the replay backend
(controller/io/replay.py) on a fake clock, as fast as the machine can go, and reports
for every trip, rule, @when and permit whether it would have fired, when (the
recording's own elapsed_s), and the readings at that moment. For each trip it also
gives the peak (and the peak held for the trip's `hold`) of the sensor it watches and
the margin to the threshold, over the whole recording.

HOW THE ENGINE IS DRIVEN (nothing in the controller was changed for this)

* The recorded stand was whatever state it was in. This tool does not ARM anything.
  Each scan it runs `engine.safety()` (trips) and `engine.run_scripts()` (rules and
  @when) on the recorded readings. `stand.armed` is set as an attribute so that
  `armed_only` rules are evaluated: `--armed always` (default) evaluates them on every
  scan, `--armed recorded` follows the recording's `armed` column.
* Nothing is latched. `Stand.abort` is replaced on the instance by a recorder, so a
  trip that fires is logged with its time and the next trip is still evaluated, and a
  trip that stays true keeps being reported as true.
* Nothing is commanded. `Stand.gate` is replaced on the instance: a command from a
  rule or trip (`open(SV_X)` and so on) is recorded as "would have commanded" and not
  applied. Valve positions come from the recording's valve-state columns (1 = open),
  so `.is_open` in a rule or a permit reads what the stand really did.
* A permit is checked against the recording: each time a recorded valve goes to the
  state a permit guards, the permit's condition is evaluated with the recorded valve
  positions and readings just before that move, and a "would have been refused" is
  counted. This is an evaluation of the permit against what operators and sequences
  actually did, not a replay of a refused command.
* Scans happen once per recorded row by default (`--dt` gives a fixed scan period
  instead). A `hold` is measured in recorded time either way.

The stand being replayed is the CURRENT config. A recording made on an older config is
mapped where its .meta.json makes the mapping clear (a sensor whose name moved to
another tag, a valve column named like a current valve) and otherwise skipped or
reported as unmapped; the report says which.
"""
import argparse
import ast
import csv
import fnmatch
import glob
import hashlib
import json
import math
import os
import re
import sys
from collections import deque, OrderedDict

from controller.io.replay import ReplayIO
from controller.stand import Stand

OPEN, CLOSED = "open", "closed"
_EPS = 1e-6


class ReplayError(Exception):
    pass


class _Clock(object):
    def __init__(self, t=0.0):
        self.t = t

    def __call__(self):
        return self.t


# ----------------------------------------------------------------- inputs ----

def load_config(path):
    with open(path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if isinstance(cfg, dict) and isinstance(cfg.get("stand"), dict) and "valves" not in cfg:
        cfg = cfg["stand"]
    return cfg


def load_scripts(directories):
    """{file name: source} from one folder or several, merged in file-name order.
    The same file name in two folders is an error (a bundle has one namespace)."""
    if isinstance(directories, str):
        directories = [directories]
    found = {}
    for directory in directories:
        if not os.path.isdir(directory):
            raise ReplayError("not a directory: %s" % directory)
        for path in glob.glob(os.path.join(directory, "*.py")):
            name = os.path.basename(path)
            if name in found:
                raise ReplayError("%s is in both %s and %s" % (name, os.path.dirname(found[name]) or ".", directory))
            found[name] = path
    files = OrderedDict()
    for name in sorted(found):
        with open(found[name], "r", encoding="utf-8") as f:
            files[name] = f.read()
    return files


def bundle_hash(cfg, scripts):
    text = json.dumps({"stand": cfg, "scripts": dict(scripts)}, sort_keys=True)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _sid(s):
    return s if isinstance(s, str) else (s.get("id") if isinstance(s, dict) else None)


def _sname(s):
    return s.get("name") if isinstance(s, dict) else None


def _load_meta(path):
    meta = os.path.splitext(path)[0] + ".meta.json"
    try:
        with open(meta, "r", encoding="utf-8") as f:
            doc = json.load(f)
        cfg = doc.get("config")
        return cfg if isinstance(cfg, dict) else None
    except (OSError, ValueError):
        return None


def sensor_map_from_meta(meta_cfg, cfg):
    """(mapping old id -> current id, notes) from the config a recording was made
    with. A sensor keeps its id unless the recording's config gives it a name that
    now belongs to a different tag."""
    cur = OrderedDict((_sid(s), _sname(s)) for s in (cfg.get("sensors") or []) if _sid(s))
    by_name = {}
    for k, n in cur.items():
        if n:
            by_name.setdefault(n.strip().lower(), []).append(k)
    mapping, notes, kept = {}, [], []
    for s in (meta_cfg.get("sensors") or []):
        old, name = _sid(s), _sname(s)
        if not old:
            continue
        same_name = old in cur and (not name or not cur[old] or cur[old].strip().lower() == name.strip().lower())
        if same_name:
            continue
        cands = by_name.get(name.strip().lower(), []) if name else []
        if len(cands) == 1:
            mapping[old] = cands[0]
            notes.append("sensor %s ('%s') is %s in the current config; mapped by name" % (old, name, cands[0]))
        elif old in cur:
            kept.append(old)
        else:
            notes.append("sensor %s ('%s') has no counterpart in the current config" % (old, name))
    if kept:
        notes.append("%d sensor(s) kept by id although the recording's config names them differently: %s"
                     % (len(kept), ", ".join(kept)))
    return mapping, notes


_DC = re.compile(r"^DC\d+\s+(.*)$")


def resolve_valve_columns(header, cfg, aliases, meta_cfg):
    """({column index: valve id}, [unmapped column labels]) for the `(state)` columns."""
    vids = set(v.get("id") for v in (cfg.get("valves") or []) if isinstance(v, dict))
    by_name = {}
    for v in cfg.get("valves") or []:
        if isinstance(v, dict) and v.get("name"):
            by_name[v["name"].strip().lower()] = v["id"]
    meta_names = {}
    for v in (meta_cfg or {}).get("valves") or []:
        if isinstance(v, dict) and v.get("id") and v.get("name"):
            meta_names[v["id"]] = v["name"]
    cols, unmapped, used = OrderedDict(), [], set()
    for i, h in enumerate(header):
        h = h.strip()
        if not h.endswith("(state)"):
            continue
        text = h[:-len("(state)")].strip()
        m = _DC.match(text)
        name = m.group(1).strip() if m else text
        vid = None
        for key in (text, name):
            if key in aliases and aliases[key] in vids:
                vid = aliases[key]
                break
        if vid is None:
            for key in (text, name):
                if key in vids:
                    vid = key
                    break
        if vid is None and name.lower() in by_name:
            vid = by_name[name.lower()]
        if vid is None:
            mn = meta_names.get(name) or meta_names.get(text)
            if mn and mn.strip().lower() in by_name:
                vid = by_name[mn.strip().lower()]
        if vid is not None and vid not in used:
            cols[i] = vid
            used.add(vid)
        else:
            unmapped.append(text)
    return cols, unmapped


def _read_extras(path, valve_cols):
    """Valve states, the armed flag and recorded aborts, aligned with the rows that
    controller.io.replay.load keeps (same rule: a row needs a numeric elapsed_s)."""
    changes, armed_changes, events, seqs = [], [], [], []
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as f:
        reader = csv.reader(f)
        header = next(reader)
        t_col = header.index("elapsed_s")
        armed_col = header.index("armed") if "armed" in header else None
        ev_col = header.index("event") if "event" in header else None
        sq_col = header.index("sequence") if "sequence" in header else None
        vcols = list(valve_cols.items())
        prev, prev_a, prev_s, idx = None, None, "", -1
        for line in reader:
            try:
                float(line[t_col])
            except (ValueError, IndexError):
                continue
            idx += 1
            if vcols:
                cur = list(prev) if prev is not None else [None] * len(vcols)
                for j, (c, _vid) in enumerate(vcols):
                    try:
                        cell = line[c].strip()
                        if cell != "":
                            cur[j] = OPEN if float(cell) > 0.5 else CLOSED
                    except (ValueError, IndexError):
                        pass
                cur = tuple(cur)
                if cur != prev:
                    changes.append((idx, cur))
                    prev = cur
            if armed_col is not None:
                try:
                    cell = line[armed_col].strip()
                    a = prev_a if cell == "" else (float(cell) > 0.5)
                except (ValueError, IndexError):
                    a = prev_a
                if a != prev_a:
                    armed_changes.append((idx, a))
                    prev_a = a
            if ev_col is not None and len(events) < 20:
                try:
                    ev = line[ev_col]
                except IndexError:
                    ev = ""
                for part in ev.split(" | "):
                    if "*** ABORT ***" in part or ("SEQUENCE HALT" in part and "abort" in part.lower()):
                        events.append((idx, part.strip()))
            if sq_col is not None:
                try:
                    sq = line[sq_col].strip()
                except IndexError:
                    sq = prev_s
                if sq != prev_s:
                    if sq and len(seqs) < 12:
                        seqs.append((idx, sq))
                    prev_s = sq
    return {"order": [vid for _c, vid in vcols], "changes": changes, "armed": armed_changes,
            "has_armed": armed_col is not None, "events": events, "seqs": seqs}


# ------------------------------------------------------------- the program ----

def _const_eval(node, eng):
    """A number for a threshold expression made of constants, parameters and + - * /, or None."""
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return float(node.value)
    if isinstance(node, ast.Name):
        for table in (eng.consts, eng.params, eng.vars):
            v = table.get(node.id)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                return float(v)
        return None
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        v = _const_eval(node.operand, eng)
        return None if v is None else -v
    if isinstance(node, ast.BinOp):
        a, b = _const_eval(node.left, eng), _const_eval(node.right, eng)
        if a is None or b is None:
            return None
        if isinstance(node.op, ast.Add):
            return a + b
        if isinstance(node.op, ast.Sub):
            return a - b
        if isinstance(node.op, ast.Mult):
            return a * b
        if isinstance(node.op, ast.Div):
            return a / b if b else None
    return None


def _unit_label(eng, u):
    """The condition of a @when as written; None for a @rule."""
    lab = getattr(u.cond, "_label", None) if u.cond is not None else None
    if lab:
        return lab
    if u.kind == "when":
        try:
            src = eng.program.sources.get(u.file)
            dec = u.node.decorator_list[0]
            return ast.get_source_segment(src, dec.args[0])
        except (AttributeError, IndexError, TypeError):
            return None
    return None


def _names_in(node, eng, kind):
    out = []
    for n in ast.walk(node):
        if isinstance(n, ast.Name):
            ent = eng.names.get(n.id)
            if ent is not None and ent[0] == kind and ent[1] not in out:
                out.append(ent[1])
    return out


_OPS = {ast.Gt: ">", ast.GtE: ">=", ast.Lt: "<", ast.LtE: "<="}
_FLIP = {">": "<", ">=": "<=", "<": ">", "<=": ">="}


def _trip_terms(cond, eng):
    """[{sensor, op, threshold}] for each `sensor OP number` comparison in a trip's condition."""
    terms = []
    for n in ast.walk(cond):
        if not isinstance(n, ast.Compare) or len(n.ops) != 1 or type(n.ops[0]) not in _OPS:
            continue
        op = _OPS[type(n.ops[0])]
        left, right = n.left, n.comparators[0]
        for a, b, o in ((left, right, op), (right, left, _FLIP[op])):
            if isinstance(a, ast.Name):
                ent = eng.names.get(a.id)
                if ent is not None and ent[0] == "sensor":
                    thr = _const_eval(b, eng)
                    if thr is not None:
                        terms.append({"sensor": ent[1], "op": o, "threshold": thr})
                        break
    return terms


def _sustained(times, values, hold, maximize):
    """The most extreme value that was held, uninterrupted, for at least `hold` seconds
    (a trip with that `hold` fires at any threshold short of it). None if never held,
    or if `hold` is 0 (then the raw extreme is the answer)."""
    if hold <= 0 or not times:
        return None
    sgn = 1.0 if maximize else -1.0
    vals = [(-math.inf if v is None else sgn * v) for v in values]
    n = len(vals)
    best = None
    dq = deque()                       # indices, values increasing: the window minimum is at the front
    j = -1
    for i in range(n):
        while j + 1 < n and (j < i or times[j] - times[i] < hold):
            j += 1
            while dq and vals[dq[-1]] >= vals[j]:
                dq.pop()
            dq.append(j)
        if times[j] - times[i] < hold:
            break                      # the recording ends before a window of `hold` seconds fits
        while dq and dq[0] < i:
            dq.popleft()
        m = vals[dq[0]]
        if m != -math.inf and (best is None or m > best):
            best = m
    return None if best is None else sgn * best


def collect_limits(cfg):
    """The limits the config already has, for reference: regulator abortAbove and
    overpressure, and every sensor's warnHigh / dangerHigh."""
    out = []
    for b in cfg.get("bangbang") or []:
        if isinstance(b, dict) and b.get("abortAbove") is not None and b.get("sensor"):
            out.append({"kind": "abortAbove", "sensor": b["sensor"], "value": float(b["abortAbove"]),
                        "label": "%s abortAbove" % b.get("id")})
    g = cfg.get("gn2Press")
    if isinstance(g, dict) and g.get("overpressure") is not None and g.get("sensor"):
        out.append({"kind": "overpressure", "sensor": g["sensor"], "value": float(g["overpressure"]),
                    "label": "gn2Press overpressure"})
    for s in cfg.get("sensors") or []:
        if isinstance(s, dict):
            for key in ("warnHigh", "dangerHigh"):
                if s.get(key) is not None and s.get("id"):
                    out.append({"kind": key, "sensor": s["id"], "value": float(s[key]),
                                "label": "%s %s" % (s["id"], key)})
    return out


def apply_params(stand, params):
    eng = stand.engine
    for name, value in (params or {}).items():
        pd = eng.param_defs.get(name)
        if pd is None:
            raise ReplayError("no parameter named %s (the program has: %s)" % (name, ", ".join(sorted(eng.param_defs)) or "none"))
        if (pd.min is not None and value < pd.min) or (pd.max is not None and value > pd.max):
            raise ReplayError("parameter %s=%g is outside its limits %s..%s" % (name, value, pd.min, pd.max))
        eng.params[name] = value


# ------------------------------------------------------------------- replay ----

def _fmt(v, nd=1):
    return "n/a" if v is None else ("%.*f" % (nd, v))


def replay_recording(cfg, scripts, path, dt=None, armed="always", params=None,
                     valve_aliases=None, sensor_aliases=None):
    """Replay one recording through the bundle. Returns a plain dict (see render())."""
    res = OrderedDict()
    res["file"] = os.path.basename(path)
    res["path"] = path
    res["used"] = False
    res["skip"] = None
    res["notes"] = []
    try:
        clock = _Clock(0.0)
        io = ReplayIO(path, clock=clock)
    except (ValueError, OSError, StopIteration) as exc:
        res["skip"] = "cannot read as a GC-4 recording: %s" % (exc,)
        return res
    times, rows = io.times, io.rows
    t0 = times[0]
    res["rows"] = len(times)
    res["duration"] = times[-1] - t0
    res["first_t"] = t0

    meta_cfg = _load_meta(path)
    if meta_cfg is None:
        res["notes"].append("no .meta.json next to the recording; sensors mapped by the id in the column header")
    mapping = {}
    if meta_cfg is not None:
        mapping, notes = sensor_map_from_meta(meta_cfg, cfg)
        res["notes"].extend(notes)
    mapping.update(sensor_aliases or {})
    io.sensors = [mapping.get(s, s) for s in io.sensors]

    cfg_sensors = set(_sid(s) for s in (cfg.get("sensors") or []) if _sid(s))
    overlap = [s for s in io.sensors if s in cfg_sensors]
    if not overlap:
        res["skip"] = ("none of its %d sensor columns (%s) is a sensor of this config"
                       % (len(io.sensors), ", ".join(io.sensors[:4]) + (", ..." if len(io.sensors) > 4 else "")))
        return res

    with open(path, "r", encoding="utf-8", errors="replace", newline="") as f:
        header = next(csv.reader(f))
    vcols, unmapped_valves = resolve_valve_columns(header, cfg, valve_aliases or {}, meta_cfg)
    extras = _read_extras(path, vcols)
    if unmapped_valves:
        res["notes"].append("valve column(s) not mapped to a valve of this config, so those valves read as their safe state: "
                            + ", ".join(unmapped_valves))
    res["valves_mapped"] = len(vcols)

    # monotonic time check (replay plays the newest row at or before the clock)
    backwards = sum(1 for i in range(1, len(times)) if times[i] < times[i - 1])
    if backwards:
        res["notes"].append("elapsed_s goes backwards %d time(s); rows after a step back are played late" % backwards)

    io.start()
    stand = Stand([], clock, lambda: 0.0, io=io)
    ok = stand.configure(cfg, bundle_hash(cfg, scripts), clock(), scripts)
    if not ok[0]:
        raise ReplayError("the bundle does not load: %s" % (ok[1],))
    apply_params(stand, params)
    eng = stand.engine

    # ---- what to watch -------------------------------------------------------
    present = {}                                     # sensor -> has any valid reading
    sensor_col = dict((s, j) for j, s in enumerate(io.sensors))
    trips = []
    for ts in eng.trip_states:
        t = ts.t
        terms = _trip_terms(t.cond, eng)
        sens = _names_in(t.cond, eng, "sensor")
        if t.when is not None:
            sens += [s for s in _names_in(t.when, eng, "sensor") if s not in sens]
        trips.append({"ts": ts, "name": t.name, "file": t.file, "line": t.line, "hold": float(t.hold or 0.0),
                      "label": getattr(t.cond, "_label", None) or t.name,
                      "when": getattr(t.when, "_label", None) if t.when is not None else None,
                      "terms": terms, "sensors": sens, "fired_at": None, "fired_readings": None,
                      "fire_scans": 0, "episodes": 0, "last_fired": 0, "prev_fire_scan": -2})
    units = []
    for rs in eng.rule_states:
        u = rs.unit
        units.append({"rs": rs, "name": u.name, "kind": u.kind, "file": u.file, "line": u.line,
                      "armed_only": u.armed_only, "hold": float(getattr(u, "hold", 0.0) or 0.0),
                      "sensors": _names_in(u.node, eng, "sensor"), "valves": _names_in(u.node, eng, "valve"),
                      "label": _unit_label(eng, u),
                      "first_true": None, "first_readings": None, "scans_true": 0, "true_time": 0.0,
                      "episodes": 0, "prev": False, "fired": 0, "first_fired": None, "fired_readings": None,
                      "logs": OrderedDict(), "cmds": OrderedDict()})
    by_unit = dict((u["name"], u) for u in units)
    limits = collect_limits(cfg)
    watch = set(s for tr in trips for s in tr["sensors"]) | set(l["sensor"] for l in limits)
    watch_cols = [(s, sensor_col[s]) for s in sorted(watch) if s in sensor_col]
    ref_sensors = set(watch)
    for u in units:
        ref_sensors.update(u["sensors"])
    permits = []
    for vid, plist in eng.permits.items():
        for p in plist:
            psens = _names_in(p.when, eng, "sensor")
            pvalves = [v for v in _names_in(p.when, eng, "valve") if v != vid]
            ref_sensors.update(psens)
            permits.append({"p": p, "name": p.name, "valve": vid, "to": p.to, "file": p.file, "line": p.line,
                            "label": getattr(p.when, "_label", None) or "", "sensors": psens, "valves": pvalves,
                            "seen": 0, "refused": 0, "first": None, "refusals": [], "evaluable": True, "why": None})
    for sid in ref_sensors:
        j = sensor_col.get(sid)
        present[sid] = bool(j is not None and any(r[j] is not None for r in rows))
    mapped = set(extras["order"])
    for pm in permits:
        miss = [s for s in pm["sensors"] if not present.get(s)]
        vmiss = [v for v in pm["valves"] if v not in mapped]
        if pm["valve"] not in mapped:
            vmiss.append(pm["valve"])
        if miss or vmiss:
            pm["evaluable"] = False
            pm["why"] = "; ".join(x for x in (
                ("no data for " + ", ".join(miss)) if miss else "",
                ("valve(s) not in the recording: " + ", ".join(vmiss)) if vmiss else "") if x)
    for tr in trips:
        tr["missing"] = [s for s in tr["sensors"] if not present.get(s)]
    for u in units:
        u["missing_sensors"] = [s for s in u["sensors"] if not present.get(s)]
        u["missing_valves"] = [v for v in u["valves"] if v not in mapped]

    # ---- instruments on the stand --------------------------------------------
    cur = {"t": t0}
    aborts = OrderedDict()                           # src -> {first, reason, count}
    cmds_all = OrderedDict()

    def rec_abort(reason, now, src="controller"):
        a = aborts.get(src)
        if a is None:
            aborts[src] = {"first": cur["t"], "reason": reason, "count": 1}
        else:
            a["count"] += 1

    orig_gate = stand.gate

    def rec_gate(valve_id, state, src, now, **kw):
        if src.startswith("rule:") or src.startswith("trip:"):
            key = (src, valve_id, state)
            c = cmds_all.get(key)
            if c is None:
                cmds_all[key] = {"first": cur["t"], "count": 1}
            else:
                c["count"] += 1
            return True, None
        return orig_gate(valve_id, state, src, now, **kw)

    def rec_safe_all(src, now):
        key = (src, "SAFE ALL", "")
        c = cmds_all.get(key)
        if c is None:
            cmds_all[key] = {"first": cur["t"], "count": 1}
        else:
            c["count"] += 1

    stand.abort = rec_abort
    stand.gate = rec_gate
    stand.safe_all = rec_safe_all

    def snap(sensors, valves=()):
        parts = []
        for s in sensors:
            v = stand.readings.get(s)
            parts.append("%s=%s" % (s, _fmt(v) if isinstance(v, (int, float)) else "no data"))
        for v in valves:
            parts.append("%s %s" % (v, stand.outputs.get(v, "?")))
        return ", ".join(parts)

    def apply_valves(upto_idx, now, first):
        while state["ci"] < len(extras["changes"]) and extras["changes"][state["ci"]][0] <= upto_idx:
            _i, cur_states = extras["changes"][state["ci"]]
            state["ci"] += 1
            for vid, new in zip(extras["order"], cur_states):
                if new is None or vid not in stand.valves:
                    continue
                old = stand.outputs.get(vid)
                if old == new:
                    continue
                if not state["init"] and new != stand.valves[vid].safe_state:
                    for pm in permits:
                        if pm["valve"] != vid or pm["to"] != new or not pm["evaluable"]:
                            continue
                        pm["seen"] += 1
                        saved = eng.permits[vid]
                        eng.permits[vid] = [pm["p"]]
                        try:
                            ok_, why = eng.check_permit(vid, new, "operator")
                        finally:
                            eng.permits[vid] = saved
                        if not ok_:
                            pm["refused"] += 1
                            if pm["first"] is None:
                                pm["first"] = cur["t"]
                            if len(pm["refusals"]) < 3:
                                pm["refusals"].append({"t": cur["t"], "readings": snap(pm["sensors"], pm["valves"])})
                stand.outputs[vid] = new
                stand.last[vid] = {"at": now, "src": "recording"}
        state["init"] = False

    # ---- the scan loop --------------------------------------------------------
    state = {"ci": 0, "ai": 0, "init": True}
    arm_now = True
    peaks = dict((s, {"max": None, "max_t": None, "min": None, "min_t": None}) for s, _j in watch_cols)
    series_sensors = sorted(set(t["sensor"] for tr in trips for t in tr["terms"]))
    series = dict((s, []) for s in series_sensors)
    series_t = []
    has_armed = extras["has_armed"]
    if armed not in ("always", "recorded"):
        raise ReplayError("--armed must be always or recorded")

    n = len(times)
    if dt:
        steps = int(math.floor(res["duration"] / dt)) + 1
    else:
        steps = n
    row_i = 0
    prev_now = None
    scans = 0
    for k in range(steps):
        if dt:
            vt = k * dt
            while row_i + 1 < n and times[row_i + 1] - t0 <= vt + _EPS:
                row_i += 1
        else:
            row_i = k
            vt = max(0.0, times[k] - t0)
        clock.t = vt + _EPS
        now = clock.t
        cur["t"] = t0 + vt
        readings = io.read_inputs().readings
        stand.readings = readings
        # recorded armed flag, and the valve positions as of this row
        if armed == "always" or not has_armed:
            arm_now = True
        else:
            while state["ai"] < len(extras["armed"]) and extras["armed"][state["ai"]][0] <= row_i:
                arm_now = bool(extras["armed"][state["ai"]][1])
                state["ai"] += 1
        stand.armed = arm_now
        eng.safety(now, readings)
        apply_valves(row_i, now, k == 0)
        eng.run_scripts(now, readings)
        scans += 1
        step_dt = 0.0 if prev_now is None else max(0.0, now - prev_now)
        prev_now = now

        for s, j in watch_cols:
            v = readings.get(s)
            if v is None:
                continue
            pk = peaks[s]
            if pk["max"] is None or v > pk["max"]:
                pk["max"], pk["max_t"] = v, cur["t"]
            if pk["min"] is None or v < pk["min"]:
                pk["min"], pk["min_t"] = v, cur["t"]
        if series_sensors:
            series_t.append(vt)
            for s in series_sensors:
                series[s].append(readings.get(s))

        for tr in trips:
            ts = tr["ts"]
            if ts.fired != tr["last_fired"]:
                tr["last_fired"] = ts.fired
                tr["fire_scans"] += 1
                if tr["fired_at"] is None:
                    tr["fired_at"] = cur["t"]
                    tr["fired_readings"] = snap(tr["sensors"])
                if tr["prev_fire_scan"] != scans - 1:
                    tr["episodes"] += 1
                tr["prev_fire_scan"] = scans
        for u in units:
            rs = u["rs"]
            on = bool(rs.true)
            if on:
                u["scans_true"] += 1
                u["true_time"] += step_dt
                if u["first_true"] is None:
                    u["first_true"] = cur["t"]
                    u["first_readings"] = snap(u["sensors"], u["valves"][:4])
                if not u["prev"]:
                    u["episodes"] += 1
            u["prev"] = on
            if u["kind"] == "when" and rs.fired != u["fired"]:
                u["fired"] = rs.fired
                if u["first_fired"] is None:
                    u["first_fired"] = cur["t"]
                    u["fired_readings"] = snap(u["sensors"], u["valves"][:4])
        for ev in stand.drain_events():
            if ev.get("ev") != "log":
                continue
            src = ev.get("src") or ""
            if src.startswith("rule:"):
                u = by_unit.get(src[5:])
                if u is not None:
                    key = ev.get("level")
                    e = u["logs"].get(key)
                    if e is None:
                        u["logs"][key] = {"first": cur["t"], "count": 1, "message": ev.get("message"),
                                          "readings": snap(u["sensors"], u["valves"][:4])}
                    else:
                        e["count"] += 1
            elif src == "permit" and ev.get("level") == "error":
                res["notes"].append("permit error at %.2f s: %s" % (cur["t"], ev.get("message")))
    res["scans"] = scans

    # ---- results --------------------------------------------------------------
    for (src, vid, st_), c in cmds_all.items():
        u = by_unit.get(src[5:]) if src.startswith("rule:") else None
        if u is not None:
            u["cmds"]["%s -> %s" % (vid, st_)] = c
    for tr in trips:
        for term in tr["terms"]:
            pk = peaks.get(term["sensor"])
            maximize = term["op"] in (">", ">=")
            term["has_data"] = present.get(term["sensor"], False)
            if not term["has_data"] or pk is None or pk["max"] is None:
                term.update({"extreme": None, "extreme_t": None, "sustained": None, "margin": None})
                continue
            ext, ext_t = (pk["max"], pk["max_t"]) if maximize else (pk["min"], pk["min_t"])
            sus = _sustained(series_t, series.get(term["sensor"], []), tr["hold"], maximize) if series_t else None
            basis = sus if sus is not None else (ext if tr["hold"] <= 0 else None)
            term.update({"extreme": ext, "extreme_t": ext_t, "sustained": sus,
                         "margin": (term["threshold"] - ext) if maximize else (ext - term["threshold"]),
                         "sustained_margin": None if basis is None else
                         ((term["threshold"] - basis) if maximize else (basis - term["threshold"]))})
    lim_out = []
    for l in limits:
        pk = peaks.get(l["sensor"])
        e = dict(l)
        if pk is None or pk["max"] is None:
            e.update({"peak": None, "peak_t": None, "margin": None})
        else:
            e.update({"peak": pk["max"], "peak_t": pk["max_t"], "margin": l["value"] - pk["max"]})
        lim_out.append(e)
    res["used"] = True
    res["stand_faults"] = [dict(f) if isinstance(f, dict) else str(f) for f in eng.faults]
    res["trips"] = [{k: v for k, v in tr.items() if k not in ("ts", "last_fired", "prev_fire_scan")} for tr in trips]
    res["units"] = [{k: v for k, v in u.items() if k not in ("rs", "prev")} for u in units]
    res["permits"] = [{k: v for k, v in pm.items() if k not in ("p",)} for pm in permits]
    res["aborts"] = [dict(src=s, **a) for s, a in aborts.items()]
    res["limits"] = lim_out
    res["armed_mode"] = armed if has_armed or armed == "always" else "always (no armed column)"
    res["recorded_aborts"] = [{"t": times[i], "event": ev} for i, ev in extras["events"]]
    res["recorded_sequences"] = [{"t": times[i], "sequence": sq} for i, sq in extras["seqs"]]
    if armed == "recorded" and not has_armed:
        res["notes"].append("no armed column: evaluated as armed throughout")
    return res


def _worker(args):
    cfg, scripts, path, kw = args
    try:
        return replay_recording(cfg, scripts, path, **kw)
    except ReplayError as exc:
        return OrderedDict([("file", os.path.basename(path)), ("path", path), ("used", False),
                            ("skip", "error: %s" % exc), ("notes", [])])


def replay_all(cfg, scripts, paths, jobs=1, **kw):
    work = [(cfg, scripts, p, kw) for p in paths]
    if jobs and jobs > 1 and len(work) > 1:
        import multiprocessing
        pool = multiprocessing.Pool(jobs)
        try:
            return pool.map(_worker, work, 1)
        finally:
            pool.close()
            pool.join()
    return [_worker(w) for w in work]


# ------------------------------------------------------------------ report ----

def _short(name):
    return name[:-4] if name.lower().endswith(".csv") else name


def _t(v):
    return "%.2f s" % v


def summarize(results, bundle_items):
    """Roll the per-recording results up per item."""
    used = [r for r in results if r.get("used")]
    out = {"trips": OrderedDict(), "units": OrderedDict(), "permits": OrderedDict(), "limits": OrderedDict()}
    for it in bundle_items["trips"]:
        out["trips"][it["name"]] = {"item": it, "evaluated": 0, "missing": [], "fired": [], "approach": []}
    for it in bundle_items["units"]:
        out["units"][it["name"]] = {"item": it, "evaluated": 0, "fired": [], "missing": []}
    for it in bundle_items["permits"]:
        out["permits"][it["name"]] = {"item": it, "seen": 0, "refused": [], "not_evaluable": [], "recordings_with_moves": 0}
    for r in used:
        for tr in r["trips"]:
            s = out["trips"][tr["name"]]
            if tr["missing"] and not tr["fired_at"]:
                s["missing"].append(_short(r["file"]))
                continue
            s["evaluated"] += 1
            if tr["fired_at"] is not None:
                s["fired"].append((_short(r["file"]), tr["fired_at"], tr["fired_readings"]))
            if tr["terms"]:
                term = tr["terms"][0]
                if term.get("extreme") is not None:
                    s["approach"].append((term["margin"], _short(r["file"]), term))
        for u in r["units"]:
            s = out["units"][u["name"]]
            blocked = bool(u["missing_sensors"]) and len(u["missing_sensors"]) == len(u["sensors"]) and u["sensors"]
            if blocked:
                s["missing"].append(_short(r["file"]))
                continue
            s["evaluated"] += 1
            when = u["kind"] == "when"
            t = u["first_fired"] if when else u["first_true"]
            if t is not None:
                s["fired"].append((_short(r["file"]), t, (u["fired_readings"] if when else u["first_readings"]),
                                   u["fired"] if when else u["episodes"], u["true_time"], u["logs"], u["cmds"]))
        for pm in r["permits"]:
            s = out["permits"][pm["name"]]
            if not pm["evaluable"]:
                s["not_evaluable"].append((_short(r["file"]), pm["why"]))
                continue
            s["seen"] += pm["seen"]
            if pm["seen"]:
                s["recordings_with_moves"] += 1
            if pm["refused"]:
                s["refused"].append((_short(r["file"]), pm["refused"], pm["seen"], pm["first"], pm["refusals"]))
    for r in used:
        for l in r["limits"]:
            key = l["label"]
            e = out["limits"].setdefault(key, {"limit": l, "best": None})
            if l["peak"] is not None and (e["best"] is None or l["peak"] > e["best"][0]):
                e["best"] = (l["peak"], _short(r["file"]), l["peak_t"])
    return out


def bundle_items(cfg, scripts):
    """The units of the bundle, without replaying anything (for items that no recording could evaluate)."""
    clock = _Clock(0.0)
    stand = Stand([], clock, lambda: 0.0)
    ok = stand.configure(cfg, bundle_hash(cfg, scripts), clock(), scripts)
    if not ok[0]:
        raise ReplayError("the bundle does not load: %s" % (ok[1],))
    eng = stand.engine
    trips = []
    for ts in eng.trip_states:
        t = ts.t
        trips.append({"name": t.name, "file": t.file, "line": t.line, "hold": float(t.hold or 0.0),
                      "label": getattr(t.cond, "_label", None) or t.name,
                      "when": getattr(t.when, "_label", None) if t.when is not None else None,
                      "terms": _trip_terms(t.cond, eng)})
    units = []
    for rs in eng.rule_states:
        u = rs.unit
        units.append({"name": u.name, "kind": u.kind, "file": u.file, "line": u.line, "armed_only": u.armed_only,
                      "hold": float(getattr(u, "hold", 0.0) or 0.0),
                      "label": _unit_label(eng, u)})
    permits = []
    for vid, plist in eng.permits.items():
        for p in plist:
            permits.append({"name": p.name, "valve": vid, "to": p.to, "file": p.file, "line": p.line,
                            "label": getattr(p.when, "_label", None) or ""})
    params = [{"name": n, "value": eng.params.get(n), "min": pd.min, "max": pd.max, "units": pd.units,
               "file": pd.file, "line": pd.line} for n, pd in eng.param_defs.items()]
    unit_sensors = set()
    for rs in eng.rule_states:
        unit_sensors.update(_names_in(rs.unit.node, eng, "sensor"))
    return {"trips": trips, "units": units, "permits": permits, "params": params,
            "unit_sensors": sorted(unit_sensors)}


def render_markdown(results, cfg, scripts, items, command, options, detail=True, excluded=()):
    summ = summarize(results, items)
    used = [r for r in results if r.get("used")]
    L = []
    w = L.append
    w("# Replay report: %s" % ((cfg.get("meta") or {}).get("standName") or "stand"))
    w("")
    w("Command (run from `crio/`):")
    w("")
    w("```")
    w(command)
    w("```")
    w("")
    w("- Bundle: stand config + %d script file(s): %s; hash `%s`" % (
        len(scripts), ", ".join(scripts) or "none", bundle_hash(cfg, scripts)[:12]))
    w("- Scans: %s; armed: %s" % (("one per recorded row" if not options.get("dt") else "fixed %g s" % options["dt"]),
                                   options.get("armed", "always")))
    if options.get("params"):
        w("- Parameter overrides: " + ", ".join("%s=%g" % kv for kv in sorted(options["params"].items())))
    w("- Parameter defaults in the bundle: " + (", ".join("%s=%g" % (p["name"], p["value"]) for p in items["params"]) or "none"))
    w("- Recordings: %d used, %d not used" % (len(used), len(results) - len(used) + len(excluded)))
    w("- Nothing is latched or commanded in this replay: a trip is reported and evaluation goes on, and a rule's valve "
      "commands are recorded as \"would command\" only. Valve positions come from the recording.")
    w("")

    w("## Trips")
    w("")
    w("`peak` is the highest (or lowest, for `<`) reading in the whole recording. `held` is the most extreme value that stayed past the "
      "threshold for the trip's `hold`, which is what the trip actually sees. Margin = threshold minus peak (negative: crossed).")
    w("")
    w("| Trip | Condition | Hold | Fired in | Closest approaches (margin to the threshold, by peak) | Not evaluable in |")
    w("|---|---|---|---|---|---|")
    for name, s in summ["trips"].items():
        it = s["item"]
        fired = "; ".join("%s @ %s" % (f, _t(t)) for f, t, _r in s["fired"][:6])
        if len(s["fired"]) > 6:
            fired += "; +%d more" % (len(s["fired"]) - 6)
        fired = ("%d of %d: %s" % (len(s["fired"]), s["evaluated"], fired)) if s["fired"] else "none of %d" % s["evaluated"]
        ap = sorted(s["approach"], key=lambda x: x[0])[:3]
        approach = "; ".join("%s: peak %s, margin %s%s" % (
            f, _fmt(term["extreme"]), _fmt(m), (", held %s" % _fmt(term["sustained"])) if term.get("sustained") is not None else "")
            for m, f, term in ap) or "no data"
        w("| `%s` (%s:%d) | `%s`%s | %g s | %s | %s | %s |" % (
            name, it["file"], it["line"], it["label"], (" when `%s`" % it["when"]) if it.get("when") else "",
            it["hold"], fired, approach, ("%d recording(s)" % len(s["missing"])) if s["missing"] else "-"))
    if not summ["trips"]:
        w("| (the bundle has no trips) | | | | | |")
    w("")

    w("## Rules and @when")
    w("")
    w("A `@rule` counts as true on a scan in which it did something (a command, a log or a warn); a `@when` is listed when it fired. "
      "Times are elapsed_s in the recording.")
    w("")
    w("| Unit | Kind | Armed only | Condition | Fired / true in | What it did (first recording that fired) |")
    w("|---|---|---|---|---|---|")
    for name, s in summ["units"].items():
        it = s["item"]
        f = s["fired"]
        shown = "; ".join("%s @ %s (x%s)" % (a, _t(t), n) for a, t, _r, n, _tt, _l, _c in f[:6])
        if len(f) > 6:
            shown += "; +%d more" % (len(f) - 6)
        did = ""
        if f:
            logs, cmds = f[0][5], f[0][6]
            bits = ["%s %s x%d" % (lv, ("'" + e["message"] + "'") if e.get("message") else "", e["count"]) for lv, e in logs.items()]
            bits += ["would %s x%d" % (k, c["count"]) for k, c in cmds.items()]
            did = "; ".join(bits)
        w("| `%s` (%s:%d) | %s | %s | %s | %s | %s |" % (
            name, it["file"], it["line"], it["kind"], "yes" if it["armed_only"] else "no",
            ("`%s`%s" % (it["label"], (" hold %g s" % it["hold"]) if it["hold"] else "")) if it.get("label") else "(body)",
            ("%d of %d: %s" % (len(f), s["evaluated"], shown)) if f else "none of %d" % s["evaluated"], did or "-"))
    if not summ["units"]:
        w("| (the bundle has no rules) | | | | | |")
    w("")

    w("## Permits")
    w("")
    w("Each time a recorded valve moved to the state a permit guards, the permit's condition was evaluated on the recorded valve "
      "positions and readings just before the move. \"Refused\" means the permit would have said no to a move that the recorded "
      "operator or sequence made.")
    w("")
    w("| Permit | Guards | Condition | Recorded moves checked | Would have refused | Not evaluable in |")
    w("|---|---|---|---|---|---|")
    for name, s in summ["permits"].items():
        it = s["item"]
        ref = "; ".join("%s: %d of %d, first @ %s [%s]" % (a, n_, seen, _t(t), (rf[0]["readings"] if rf else ""))
                        for a, n_, seen, t, rf in s["refused"][:8])
        if len(s["refused"]) > 8:
            ref += "; +%d more recording(s)" % (len(s["refused"]) - 8)
        w("| `%s` (%s:%d) | %s -> %s | `%s` | %d in %d recording(s) | %s | %s |" % (
            name, it["file"], it["line"], it["valve"], it["to"], it["label"], s["seen"], s["recordings_with_moves"],
            ("%d recording(s), %d move(s): %s" % (len(s["refused"]), sum(x[1] for x in s["refused"]), ref)) if s["refused"] else "none",
            ("%d recording(s)" % len(s["not_evaluable"])) if s["not_evaluable"] else "-"))
    if not summ["permits"]:
        w("| (the bundle has no permits) | | | | | |")
    w("")

    w("## Limits already in the config (reference)")
    w("")
    w("The highest reading of the sensor in any used recording against each limit the config already carries. These are not evaluated as "
      "trips here; they show where the recorded tests sat against them.")
    w("")
    w("| Limit | Value | Highest reading (recording, elapsed) | Margin |")
    w("|---|---|---|---|")
    for key, e in summ["limits"].items():
        l = e["limit"]
        if l["kind"] in ("warnHigh", "dangerHigh") and not _limit_interesting(l, items):
            continue
        b = e["best"]
        w("| %s | %g | %s | %s |" % (key, l["value"], ("%s (%s, %s)" % (_fmt(b[0]), b[1], _t(b[2]))) if b else "no data",
                                      _fmt(l["value"] - b[0]) if b else "n/a"))
    w("")

    w("## Recordings")
    w("")
    w("| Recording | Rows | Duration (s) | Status | Notes |")
    w("|---|---|---|---|---|")
    for r in results:
        if r.get("used"):
            extra = list(r["notes"])
            if r["aborts"]:
                extra.append("%d item(s) tripped/aborted" % len(r["aborts"]))
            if r.get("recorded_aborts"):
                extra.append("the recording itself logged an abort at %s" % _t(r["recorded_aborts"][0]["t"]))
            if r.get("recorded_sequences"):
                extra.append("recorded sequence(s): " + ", ".join("%s @ %s" % (q["sequence"], _t(q["t"])) for q in r["recorded_sequences"][:3]))
            w("| %s | %d | %.1f | used | %s |" % (_short(r["file"]), r["rows"], r["duration"], " ".join(e + "." for e in extra) or "-"))
        else:
            w("| %s | %s | %s | NOT USED | %s |" % (_short(r["file"]), r.get("rows", "-"),
                                                   ("%.1f" % r["duration"]) if "duration" in r else "-", r["skip"]))
    for name, reason in excluded:
        w("| %s | - | - | NOT USED | %s |" % (name, reason))
    w("")

    if detail:
        w("## Per recording")
        w("")
        for r in used:
            w("### %s" % _short(r["file"]))
            w("")
            w("%d rows, %.1f s, %d valve column(s) mapped. %s" % (r["rows"], r["duration"], r.get("valves_mapped", 0),
                                                                 " ".join(n + "." for n in r["notes"])))
            w("")
            if r["trips"]:
                w("| Trip | Fired at | Readings when it fired | Peak (at) | Held for `hold` | Margin |")
                w("|---|---|---|---|---|---|")
                for tr in r["trips"]:
                    if tr["missing"] and not tr["fired_at"]:
                        w("| `%s` | not evaluable | no data for %s | - | - | - |" % (tr["name"], ", ".join(tr["missing"])))
                        continue
                    if tr["terms"]:
                        for i, term in enumerate(tr["terms"]):
                            w("| `%s`%s | %s | %s | %s %s %s (at %s) | %s | %s |" % (
                                tr["name"], ("" if len(tr["terms"]) == 1 else " [%s %s %g]" % (term["sensor"], term["op"], term["threshold"])),
                                _t(tr["fired_at"]) if (tr["fired_at"] is not None and i == 0) else ("no" if i == 0 else ""),
                                tr["fired_readings"] if (tr["fired_at"] is not None and i == 0) else "",
                                term["sensor"], "peak" if term["op"] in (">", ">=") else "low", _fmt(term.get("extreme")),
                                _fmt(term.get("extreme_t")) if term.get("extreme_t") is not None else "n/a",
                                _fmt(term.get("sustained")) if term.get("sustained") is not None else "-",
                                _fmt(term.get("margin"))))
                    else:
                        w("| `%s` | %s | %s | (no sensor-vs-number term) | - | - |" % (
                            tr["name"], _t(tr["fired_at"]) if tr["fired_at"] is not None else "no", tr["fired_readings"] or ""))
                w("")
            fired_units = [u for u in r["units"] if (u["first_fired"] if u["kind"] == "when" else u["first_true"]) is not None]
            if fired_units:
                w("| Unit | First | Count | Readings | Did |")
                w("|---|---|---|---|---|")
                for u in fired_units:
                    when = u["kind"] == "when"
                    did = "; ".join("%s x%d" % (lv, e["count"]) for lv, e in u["logs"].items())
                    did += "; ".join([""] + ["would %s x%d" % (k, c["count"]) for k, c in u["cmds"].items()]) if u["cmds"] else ""
                    w("| `%s` | %s | %s | %s | %s |" % (
                        u["name"], _t(u["first_fired"] if when else u["first_true"]),
                        ("%d firing(s)" % u["fired"]) if when else ("%d episode(s), %.1f s true" % (u["episodes"], u["true_time"])),
                        (u["fired_readings"] if when else u["first_readings"]) or "", did or "-"))
                w("")
            refused = [pm for pm in r["permits"] if pm["refused"]]
            if refused:
                w("| Permit | Moves checked | Would have refused | First | Readings |")
                w("|---|---|---|---|---|")
                for pm in refused:
                    w("| `%s` | %d | %d | %s | %s |" % (pm["name"], pm["seen"], pm["refused"], _t(pm["first"]),
                                                      pm["refusals"][0]["readings"] if pm["refusals"] else ""))
                w("")
            if r["aborts"]:
                w("Would-be aborts: " + "; ".join("%s at %s (%s)" % (a["src"], _t(a["first"]), a["reason"]) for a in r["aborts"]))
                w("")
    return "\n".join(L) + "\n"


def _limit_interesting(l, items):
    """A sensor's warnHigh/dangerHigh is shown when a trip or rule in the bundle refers to that sensor."""
    sens = set()
    for t in items["trips"]:
        sens.update(x["sensor"] for x in t["terms"])
    return l["sensor"] in sens or l["sensor"] in set(items.get("unit_sensors", []))


# --------------------------------------------------------------------- cli ----

def _kv(items, what, number=False):
    out = OrderedDict()
    for it in items or []:
        if "=" not in it:
            raise ReplayError("%s must be NAME=VALUE, got %r" % (what, it))
        k, v = it.split("=", 1)
        out[k.strip()] = float(v) if number else v.strip()
    return out


def expand_recordings(specs):
    paths = []
    for spec in specs:
        if os.path.isdir(spec):
            hits = sorted(glob.glob(os.path.join(spec, "*.csv")))
        else:
            hits = sorted(glob.glob(spec)) or ([spec] if os.path.exists(spec) else [])
        if not hits:
            raise ReplayError("no recording matches %s" % spec)
        for h in hits:
            if h not in paths:
                paths.append(h)
    return paths


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m tools.replay_report",
                                 description="Would these StandScript trips, rules and permits have fired during recorded tests?")
    ap.add_argument("recordings", nargs="*", help="GC-4 recording CSVs, directories of them, or globs (quote a glob)")
    ap.add_argument("--config", required=True, help="the stand config (GC stand.json, or a bundle with a `stand` section)")
    ap.add_argument("--scripts", required=True, action="append", metavar="DIR",
                    help="a scripts folder (every top-level *.py in it is part of the bundle); repeat it to merge folders, "
                         "e.g. the stand's folder and its drafts/ folder")
    ap.add_argument("--check-only", action="store_true",
                    help="check the merged bundle against the config, print the diagnostics, and exit (no recordings needed)")
    ap.add_argument("--dt", type=float, default=None, help="scan period in seconds (default: one scan per recorded row)")
    ap.add_argument("--armed", choices=("always", "recorded"), default="always",
                    help="evaluate armed_only rules on every scan, or only while the recording's armed column is 1")
    ap.add_argument("--param", action="append", metavar="NAME=VALUE", help="override a script parameter (repeatable)")
    ap.add_argument("--valve-alias", action="append", metavar="COLUMN=VALVE_ID",
                    help="map a recording's valve column (its tag, e.g. SV-OP) to a current valve id (repeatable)")
    ap.add_argument("--sensor-alias", action="append", metavar="OLD=NEW", help="map a recording's sensor tag to a current sensor id (repeatable)")
    ap.add_argument("--exclude", action="append", metavar="GLOB=REASON",
                    help="leave out recordings whose file name matches the glob, and say why in the report (repeatable)")
    ap.add_argument("--jobs", type=int, default=1, help="recordings to replay in parallel")
    ap.add_argument("--out", help="write the Markdown report here (default: stdout)")
    ap.add_argument("--json", dest="json_out", help="also write the results as JSON")
    ap.add_argument("--no-detail", action="store_true", help="leave out the per-recording section")
    args = ap.parse_args(sys.argv[1:] if argv is None else argv)
    try:
        cfg = load_config(args.config)
        scripts = load_scripts(args.scripts)
        if args.check_only:
            from controller.script.check import check
            result = check(scripts, cfg)
            for d in result.diagnostics:
                print(d)
            print("%d file(s), %d error(s), %d warning(s)" % (len(scripts), len(result.errors), len(result.warnings)))
            return 0 if result.ok else 1
        if not args.recordings:
            raise ReplayError("no recordings given")
        paths = expand_recordings(args.recordings)
        excl = []
        for spec in args.exclude or []:
            pat, _, reason = spec.partition("=")
            excl.append((pat.strip(), reason.strip() or "excluded"))
        kept, excluded = [], []
        for p in paths:
            base = os.path.basename(p)
            hit = [r for pat, r in excl if fnmatch.fnmatch(base, pat)]
            if hit:
                excluded.append((_short(base), hit[0]))
            else:
                kept.append(p)
        items = bundle_items(cfg, scripts)
        params = _kv(args.param, "--param", number=True)
        options = {"dt": args.dt, "armed": args.armed, "params": params}
        results = replay_all(cfg, scripts, kept, jobs=args.jobs, dt=args.dt, armed=args.armed, params=params,
                             valve_aliases=_kv(args.valve_alias, "--valve-alias"),
                             sensor_aliases=_kv(args.sensor_alias, "--sensor-alias"))
    except (ReplayError, OSError, ValueError) as exc:
        print("replay_report: %s" % (exc,), file=sys.stderr)
        return 2
    command = "python -m tools.replay_report " + " ".join(_quote(a) for a in (sys.argv[1:] if argv is None else argv))
    text = render_markdown(results, cfg, scripts, items, command, options, detail=not args.no_detail, excluded=excluded)
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
    else:
        sys.stdout.write(text)
    if args.json_out:
        with open(args.json_out, "w", encoding="utf-8") as f:
            json.dump({"items": items, "results": results}, f, indent=1, default=str)
    return 0


def _quote(a):
    return a if re.match(r"^[A-Za-z0-9_./=:,@%+-]+$", a) else '"%s"' % a.replace('"', '\\"')


if __name__ == "__main__":
    sys.exit(main())
