"""The cRIO wiring: which module and channel each sensor, valve coil and relay
is on. Pure data handling, standard library only, no nidaqmx.

The wiring is the `crio` section of a hardware file (config/hardware-crio.example.json
is the template). GC puts it in the bundle (`wiring`, PROTOCOL 6) and the
controller parses it here; the `daqmx` backend then builds one DAQmx task per
module from the result. Every assignment may be null: a null means "not wired
yet", the file still loads, and the controller says exactly what is unassigned.

    {
      "chassis": "cRIO1",                      DAQmx name of the chassis device (cRIO1, measured)
      "modules": [ {"id", "role", "product", "slot", ...}, ... ],
      "sensors": { "PT1": {"module": "pt", "channel": 3, "maxPsi": 1500, "zeroMa": 4}, ... },
      "valves":  { "SV-X": {"line": 5, "senseChannel": 2, "shuntOhms": 0.1}, ... },
      "armLine": 0,
      "deadmanLine": 1
    }

A key that starts with "_" is a comment and is ignored anywhere.
"""
import re

ROLE_PRODUCT = {
    "relays": "NI-9476",
    "coilSense": "NI-9205",
    "pt": "NI-9208",
    "ptFast": "NI-9208",
    "tc": "NI-9211",
    "lc": "NI-9237",
}
SENSOR_ROLES = ("pt", "ptFast", "tc", "lc")

# Channel counts per product. The NI-9205 numbers are the DIFFERENTIAL input
# channels DAQmx accepts (positive terminal ai0-ai7 and ai16-ai23, each paired
# with the terminal eight above it). From memory of the NI-9205 manual, NOT
# from daq_streamer.py: check against NI MAX on the bench.
PRODUCTS = {
    "NI-9476": {"kind": "do", "lines": list(range(32))},
    "NI-9205": {"kind": "ai-volt", "channels": list(range(0, 8)) + list(range(16, 24))},
    "NI-9208": {"kind": "ai-ma", "channels": list(range(16))},
    "NI-9211": {"kind": "ai-tc", "channels": list(range(4))},
    "NI-9237": {"kind": "ai-bridge", "channels": list(range(4))},
}

TC_TYPES = ("K", "J", "T", "E", "N", "R", "S", "B")
SLOTS = 8                      # the largest cRIO chassis (seven modules need this one)

# Per-channel sample rates (Hz) used when a module does not set `rateHz`.
# PHASE 0.5 MEASURES WHAT IS ACHIEVABLE; these are starting points, not facts.
# pt is the rate the cDAQ already runs the NI-9208 at (daq_streamer.py). ptFast
# carries only the bang-bang regulator PTs, so it is asked for more. The NI-9237
# coerces to its own rate (12800/n); the request only has to be close.
DEFAULT_RATE_HZ = {"pt": 100.0, "ptFast": 250.0, "coilSense": 200.0, "lc": 1000.0}

# How old a module's newest sample may be before its channels are reported
# stale. The NI-9211 converts in about 350 ms per module, so it gets longer.
DEFAULT_STALE_S = {"pt": 1.0, "ptFast": 1.0, "coilSense": 1.0, "lc": 1.0, "tc": 3.0, "relays": 1.0}

# NI-9205 input range (volts, symmetric), see io/daqmx.py for why 1 V.
DEFAULT_RANGE_V = 1.0
SHUNT_OHMS = 0.1
COIL_RANGES_V = (0.2, 1.0, 5.0, 10.0)

_NUM = (int, float)


def _is_num(x):
    return isinstance(x, _NUM) and not isinstance(x, bool) and x == x and x not in (float("inf"), float("-inf"))


def _is_int(x):
    return isinstance(x, int) and not isinstance(x, bool)


def product_key(text):
    """'NI 9208', 'ni-9208', '9208' -> 'NI-9208', or None."""
    m = re.search(r"(\d{4})", str(text or ""))
    return "NI-" + m.group(1) if m else None


def strip_comments(obj):
    """The wiring without any `_comment` keys, at every depth. What GC puts in
    the bundle: a comment edit must not change the hash and demand a disarm."""
    if isinstance(obj, dict):
        return dict((k, strip_comments(v)) for k, v in obj.items() if not (isinstance(k, str) and k.startswith("_")))
    if isinstance(obj, list):
        return [strip_comments(v) for v in obj]
    return obj


class Module(object):
    def __init__(self, raw):
        self.id = raw["id"]
        self.role = raw["role"]
        self.product = product_key(raw.get("product")) or ROLE_PRODUCT[self.role]
        self.slot = raw.get("slot")
        self.device = raw.get("device") or None        # explicit DAQmx name, overrides detection
        self.raw = raw
        rate = raw.get("rateHz")
        self.rate_hz = float(rate) if _is_num(rate) else DEFAULT_RATE_HZ.get(self.role)
        stale = raw.get("staleS")
        self.stale_s = float(stale) if _is_num(stale) else DEFAULT_STALE_S.get(self.role, 1.0)
        self.range_v = float(raw["rangeV"]) if _is_num(raw.get("rangeV")) else DEFAULT_RANGE_V
        self.excitation_v = float(raw["excitationV"]) if _is_num(raw.get("excitationV")) else 10.0
        self.bridge_ohms = float(raw["bridgeOhms"]) if _is_num(raw.get("bridgeOhms")) else 350.0

    def label(self):
        return "%s (%s%s)" % (self.id, self.product, ", slot %s" % self.slot if self.slot is not None else "")


class SensorSpec(object):
    def __init__(self, sid, raw):
        self.id = sid
        self.module = raw.get("module")
        self.channel = raw.get("channel")
        self.meta = dict((k, v) for k, v in raw.items() if k not in ("module", "channel"))

    @property
    def assigned(self):
        return self.module is not None and self.channel is not None


class ValveSpec(object):
    def __init__(self, vid, raw):
        self.id = vid
        self.line = raw.get("line")
        self.sense_channel = raw.get("senseChannel")
        shunt = raw.get("shuntOhms")
        self.shunt_ohms = float(shunt) if _is_num(shunt) else SHUNT_OHMS


class Wiring(object):
    """A parsed, checked `crio` section."""

    def __init__(self, raw):
        self.raw = raw
        self.chassis = raw.get("chassis") if isinstance(raw.get("chassis"), str) else "cRIO1"
        self.modules = dict((m["id"], Module(m)) for m in raw["modules"])
        self.module_order = [m["id"] for m in raw["modules"]]
        self.sensors = dict((sid, SensorSpec(sid, s or {})) for sid, s in (raw.get("sensors") or {}).items())
        self.valves = dict((vid, ValveSpec(vid, v or {})) for vid, v in (raw.get("valves") or {}).items())
        self.arm_line = raw.get("armLine")
        self.deadman_line = raw.get("deadmanLine")

    def module_for(self, role):
        for mid in self.module_order:
            if self.modules[mid].role == role:
                return self.modules[mid]
        return None

    def wired_valves(self):
        return set(v.id for v in self.valves.values() if v.line is not None)

    def sensed_valves(self):
        return [v for v in self.valves.values() if v.sense_channel is not None]

    def unassigned_sensors(self, ids=None):
        want = list(self.sensors) if ids is None else list(ids)
        return sorted(s for s in want if s not in self.sensors or not self.sensors[s].assigned)

    def unwired_valves(self, ids=None):
        want = list(self.valves) if ids is None else list(ids)
        return sorted(v for v in want if v not in self.valves or self.valves[v].line is None)

    def unsensed_valves(self, ids=None):
        want = list(self.valves) if ids is None else list(ids)
        return sorted(v for v in want if v not in self.valves or self.valves[v].sense_channel is None)

    def report(self, valve_ids=None, sensor_ids=None):
        """Plain-language lines about what is not assigned, for the log at activation."""
        out = []
        uv = self.unwired_valves(valve_ids)
        if uv:
            out.append("%d valve(s) have no relay line and can NEVER be energized: %s" % (len(uv), ", ".join(uv)))
        us = self.unassigned_sensors(sensor_ids)
        if us:
            out.append("%d sensor(s) are unassigned and read invalid: %s" % (len(us), ", ".join(us)))
        un = self.unsensed_valves(valve_ids)
        if un and self.sensed_valves():
            out.append("%d valve(s) have no coil-current sense: %s" % (len(un), ", ".join(un)))
        elif not self.sensed_valves():
            out.append("no coil-sense channel is assigned: coil-current feedback is off")
        if self.arm_line is None:
            out.append("armLine is unassigned: the ARM relay cannot be driven, so ARM is refused")
        if self.deadman_line is None:
            out.append("deadmanLine is unassigned: no dead-man toggle is driven")
        return out


def parse(raw):
    """Check a `crio` section. Returns (Wiring or None, [errors])."""
    errors = []
    if not isinstance(raw, dict):
        return None, ["wiring must be an object (the crio section of a hardware file)"]
    raw = strip_comments(raw)
    mods = raw.get("modules")
    if not isinstance(mods, list):
        return None, ["wiring.modules must be a list"]

    ids = set()
    good = []
    for i, m in enumerate(mods):
        at = "modules[%d]" % i
        if not isinstance(m, dict) or not isinstance(m.get("id"), str) or not m.get("id"):
            errors.append("%s needs a string id" % at)
            continue
        at = "module %s" % m["id"]
        if m["id"] in ids:
            errors.append("%s: id is used twice" % at)
            continue
        ids.add(m["id"])
        if m.get("role") not in ROLE_PRODUCT:
            errors.append("%s: role must be one of %s" % (at, ", ".join(sorted(ROLE_PRODUCT))))
            continue
        want = ROLE_PRODUCT[m["role"]]
        got = product_key(m.get("product")) if m.get("product") is not None else want
        if got != want:
            errors.append("%s: role %s needs a %s, not %s" % (at, m["role"], want, m.get("product")))
            continue
        slot = m.get("slot")
        if slot is not None and (not _is_int(slot) or slot < 1 or slot > SLOTS):
            errors.append("%s: slot must be 1-%d or null" % (at, SLOTS))
        for key in ("rateHz", "staleS", "rangeV", "excitationV", "bridgeOhms"):
            if m.get(key) is not None and not (_is_num(m[key]) and m[key] > 0):
                errors.append("%s: %s must be a positive number" % (at, key))
        if m.get("rangeV") is not None and _is_num(m["rangeV"]) and float(m["rangeV"]) not in COIL_RANGES_V:
            errors.append("%s: rangeV must be one of %s" % (at, ", ".join("%g" % r for r in COIL_RANGES_V)))
        if m.get("device") is not None and not isinstance(m["device"], str):
            errors.append("%s: device must be a string" % at)
        good.append(m)
    slots = {}
    for m in good:
        if _is_int(m.get("slot")):
            if m["slot"] in slots:
                errors.append("modules %s and %s are both in slot %d" % (slots[m["slot"]], m["id"], m["slot"]))
            slots[m["slot"]] = m["id"]
    for role in ("relays", "coilSense"):
        if sum(1 for m in good if m["role"] == role) > 1:
            errors.append("only one module may have the role %s" % role)

    by_id = dict((m["id"], m) for m in good)
    by_product = {}
    for m in good:
        by_product.setdefault(product_key(m.get("product")) or ROLE_PRODUCT[m["role"]], []).append(m)

    def ambiguous(mid):
        """Two modules of one product and no slot to tell them apart."""
        m = by_id[mid]
        same = by_product.get(product_key(m.get("product")) or ROLE_PRODUCT[m["role"]], [])
        return len(same) > 1 and m.get("slot") is None and m.get("device") is None

    def check_channel(at, mid, channel):
        m = by_id[mid]
        prod = product_key(m.get("product")) or ROLE_PRODUCT[m["role"]]
        valid = PRODUCTS[prod].get("channels")
        if not _is_int(channel) or channel not in valid:
            errors.append("%s: channel %r is not an input of %s (valid: %s)" % (at, channel, prod, _span(valid)))

    # ------------------------------------------------------------ sensors ----
    seen = {}
    sensors = raw.get("sensors")
    if sensors is not None and not isinstance(sensors, dict):
        errors.append("wiring.sensors must be an object")
        sensors = {}
    for sid, s in (sensors or {}).items():
        at = "sensor %s" % sid
        if not isinstance(s, dict):
            errors.append("%s must be an object" % at)
            continue
        mid, ch = s.get("module"), s.get("channel")
        if (mid is None) != (ch is None):
            errors.append("%s: give both module and channel, or neither" % at)
        if mid is not None:
            if mid not in by_id:
                errors.append("%s: module %r is not in the module list" % (at, mid))
            elif by_id[mid]["role"] not in SENSOR_ROLES:
                errors.append("%s: module %s (role %s) cannot carry a sensor" % (at, mid, by_id[mid]["role"]))
            elif ch is not None:
                check_channel(at, mid, ch)
                if ambiguous(mid):
                    errors.append("%s: module %s shares its model with another module and has no slot, so it "
                                  "cannot be told apart - set its slot" % (at, mid))
                key = (mid, ch)
                if key in seen:
                    errors.append("%s and %s are both on %s channel %s" % (seen[key], sid, mid, ch))
                seen[key] = sid
        role = by_id.get(mid, {}).get("role") if mid is not None else None
        if s.get("maxPsi") is not None and not (_is_num(s["maxPsi"]) and s["maxPsi"] > 0):
            errors.append("%s: maxPsi must be a positive number" % at)
        if s.get("zeroMa") is not None and not _is_num(s["zeroMa"]):
            errors.append("%s: zeroMa must be a number" % at)
        if s.get("type") is not None and str(s["type"]).upper() not in TC_TYPES:
            errors.append("%s: thermocouple type must be one of %s" % (at, ", ".join(TC_TYPES)))
        for key in ("offset", "slope", "mechanicalGain"):
            if s.get(key) is not None and not _is_num(s[key]):
                errors.append("%s: %s must be a number" % (at, key))
        for key in ("capacityLbf", "ratedMvPerV", "excitationV", "bridgeOhms"):
            if s.get(key) is not None and not (_is_num(s[key]) and s[key] > 0):
                errors.append("%s: %s must be a positive number" % (at, key))
        if role == "lc" and s.get("capacityLbf") is not None and s.get("ratedMvPerV") is None and s.get("slope") is None:
            errors.append("%s: give ratedMvPerV with capacityLbf (from the load cell's certificate)" % at)

    # ------------------------------------------------------------- valves ----
    lines = {}
    senses = {}
    valves = raw.get("valves")
    if valves is not None and not isinstance(valves, dict):
        errors.append("wiring.valves must be an object")
        valves = {}
    relay_lines = PRODUCTS["NI-9476"]["lines"]
    any_line = False
    any_sense = False
    for vid, v in (valves or {}).items():
        at = "valve %s" % vid
        if not isinstance(v, dict):
            errors.append("%s must be an object" % at)
            continue
        line, ch = v.get("line"), v.get("senseChannel")
        if line is not None:
            any_line = True
            if not _is_int(line) or line not in relay_lines:
                errors.append("%s: line %r is not an NI-9476 line (0-31)" % (at, line))
            elif line in lines:
                errors.append("%s and %s are both on relay line %d" % (lines[line], vid, line))
            else:
                lines[line] = vid
        if ch is not None:
            any_sense = True
            if not _is_int(ch) or ch not in PRODUCTS["NI-9205"]["channels"]:
                errors.append("%s: senseChannel %r is not a differential NI-9205 input (%s)"
                              % (at, ch, _span(PRODUCTS["NI-9205"]["channels"])))
            elif ch in senses:
                errors.append("%s and %s are both on coil-sense channel %d" % (senses[ch], vid, ch))
            else:
                senses[ch] = vid
        if v.get("shuntOhms") is not None and not (_is_num(v["shuntOhms"]) and v["shuntOhms"] > 0):
            errors.append("%s: shuntOhms must be a positive number" % at)
    for key in ("armLine", "deadmanLine"):
        val = raw.get(key)
        if val is None:
            continue
        any_line = True
        if not _is_int(val) or val not in relay_lines:
            errors.append("%s %r is not an NI-9476 line (0-31)" % (key, val))
        elif val in lines:
            errors.append("%s is line %d, which %s uses" % (key, val, lines[val]))
        else:
            lines[val] = key
    if raw.get("armLine") is not None and raw.get("armLine") == raw.get("deadmanLine"):
        errors.append("armLine and deadmanLine are the same line")

    relays = [m for m in good if m["role"] == "relays"]
    if any_line:
        if not relays:
            errors.append("relay lines are assigned but there is no module with the role relays")
        elif ambiguous(relays[0]["id"]):
            errors.append("the relays module shares its model with another and has no slot - set its slot")
    sense_mod = [m for m in good if m["role"] == "coilSense"]
    if any_sense:
        if not sense_mod:
            errors.append("coil-sense channels are assigned but there is no module with the role coilSense")
        elif ambiguous(sense_mod[0]["id"]):
            errors.append("the coilSense module shares its model with another and has no slot - set its slot")

    if errors:
        return None, errors
    return Wiring(dict(raw, modules=good)), []


def _span(values):
    """[0,1,2,3,16,17] -> '0-3, 16-17'."""
    out = []
    start = prev = None
    for v in values:
        if start is None:
            start = prev = v
        elif v == prev + 1:
            prev = v
        else:
            out.append((start, prev))
            start = prev = v
    if start is not None:
        out.append((start, prev))
    return ", ".join(str(a) if a == b else "%d-%d" % (a, b) for a, b in out)
