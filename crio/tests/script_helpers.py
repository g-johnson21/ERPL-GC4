"""Scaffolding for the StandScript tests: a stand on a fake clock that is driven
scan by scan in the same phase order as controller/scan.py, with a recorder for
what the sequences commanded."""
import copy
import json

from controller.stand import Stand
from tests.helpers import FakeClock

BASE_CFG = {
    "valves": [
        {"id": "V1", "safeState": "closed"},
        {"id": "V2", "safeState": "closed"},
        {"id": "V3", "safeState": "closed"},
        {"id": "VENT", "safeState": "open", "requiresArm": False, "normallyOpen": True},
        {"id": "PURGE", "safeState": "closed", "abortState": "open"},
        {"id": "BBV", "safeState": "closed"},
        {"id": "BBV2", "safeState": "closed"},
        {"id": "GOXV", "safeState": "closed"},
        {"id": "SV-HYPHEN", "safeState": "closed"},
    ],
    "sensors": ["PT1", "PT2", "PT4", "PT5", "TC3", "GN2-PT"],
    "safety": {"requireArmToActuate": True, "autoDisarmAfterSeconds": 0},
    "bangbang": [
        {"id": "bb-ox", "name": "Ox press", "sensor": "PT4", "valve": "BBV", "setpoint": 450, "deadband": 15,
         "setpointMin": 0, "setpointMax": 1000, "deadbandMin": 1, "deadbandMax": 100, "requiresArm": True,
         "maxOpenMs": 500, "minIntervalMs": 250, "maxOpenSeconds": 30},
        {"id": "bb-fuel", "name": "Fuel press", "sensor": "PT5", "valve": "BBV2", "setpoint": 450, "deadband": 15,
         "setpointMin": 0, "setpointMax": 1000, "deadbandMin": 1, "deadbandMax": 100, "requiresArm": True,
         "maxOpenMs": 500, "minIntervalMs": 250, "maxOpenSeconds": 30},
    ],
    "goxPurge": {"valve": "GOXV", "sensor": "TC3"},
}

READINGS = {"PT1": 0.0, "PT2": 0.0, "PT4": 100.0, "PT5": 100.0, "TC3": -200.0, "GN2-PT": 100.0}


def make_cfg(**changes):
    cfg = copy.deepcopy(BASE_CFG)
    cfg.update(copy.deepcopy(changes))
    return cfg


class Rig(object):
    """A configured Stand plus a clock. `scan()` runs the phases in scan order:
    SAFETY (trips, link watchdog), BLOCKS, SCRIPTS, then the GATE phase's
    housekeeping."""

    def __init__(self, cfg=None, scripts=None, armed=True, readings=None, store=None, abort_seq=None):
        cfg = copy.deepcopy(cfg if cfg is not None else BASE_CFG)
        if abort_seq is not None:
            cfg.setdefault("safety", {})["abortSequenceId"] = abort_seq
        self.clock = FakeClock()
        self.stand = Stand([], self.clock, lambda: 1.7e9, store=store)
        res = self.stand.configure(cfg, "a" * 64, self.clock(), scripts or {})
        assert res[0], res[1:]
        self.cfg = cfg
        self.readings = dict(READINGS if readings is None else readings)
        self.hb = 0.0
        self.feedback = None
        self.cmds = []
        self.log = []            # [(level, message, src)] of everything drained so far
        self.events = []         # non-log events
        self._wrap()
        self.scan()
        if armed:
            self.stand.set_armed(True, "op", self.clock())
        self.drain()
        self.cmds[:] = []
        self.t0 = self.clock()

    def _wrap(self):
        stand = self.stand
        orig_gate = stand.gate
        orig_safe = stand.safe_all
        orig_force = stand.force_valves

        def gate(valve_id, state, src, now, **kw):
            res = orig_gate(valve_id, state, src, now, **kw)
            if res[0] and src.startswith("seq:") and not kw.get("internal"):
                self.cmds.append("%s:%s" % (valve_id, state))
            return res

        def safe_all(src, now):
            self.cmds.append("safeAll")
            return orig_safe(src, now)

        def force_valves(items, src, now):
            for x in items:
                if "valve" in x:
                    self.cmds.append("force %s:%s" % (x["valve"], x["state"]))
            return orig_force(items, src, now)

        stand.gate = gate
        stand.safe_all = safe_all
        stand.force_valves = force_valves

    # --------------------------------------------------------------- driving

    def drain(self):
        for e in self.stand.drain_events():
            if e.get("ev") == "log":
                self.log.append((e["level"], e["message"], e["src"]))
            else:
                self.events.append(e)

    def scan(self, dt=0.01, **readings):
        self.clock.t += dt
        self._scan(readings)

    def scan_at(self, t, **readings):
        """One scan at absolute time `t` (seconds after rig.t0)."""
        self.clock.t = self.t0 + t
        self._scan(readings)

    def _scan(self, readings):
        for k, v in readings.items():
            if v is None:
                self.readings.pop(k, None)
            else:
                self.readings[k] = v
        now = self.clock()
        s = self.stand
        s.safety(now, self.readings, self.hb, self.feedback)
        s.run_blocks(now, self.readings)
        s.run_scripts(now, self.readings)
        s.update(now)
        self.drain()

    def run_for(self, seconds, dt=0.01, **readings):
        n = int(round(seconds / dt))
        for _ in range(n):
            self.scan(dt, **readings)
            readings = {}

    def mark(self):
        """Call right after a sequence starts: later scan_at times are relative to here."""
        self.t0 = self.clock()

    def op(self, _op, **args):
        res = self.stand.ops[_op](args, "test", self.clock())
        self.stand.kick(self.clock())
        self.drain()
        return res

    def start(self, sid, src="operator", kick=True):
        """Start a sequence and mark t0. Returns (ok, error). With kick=False the
        first steps wait for the next scan (what the legacy tests assumed)."""
        res = self.stand.engine.start(sid, src)
        if kick:
            self.stand.kick(self.clock())
        self.drain()
        self.mark()
        return res[0], res[1]

    # ---------------------------------------------------------------- views

    @property
    def eng(self):
        return self.stand.engine

    def out(self, vid):
        return self.stand.outputs[vid]

    def messages(self, level=None):
        self.drain()
        return [m for (lv, m, _src) in self.log if level is None or lv == level]

    def has_log(self, text, level=None):
        return any(text in m for m in self.messages(level))

    def seq_frame(self):
        return self.eng.sequence_frame(self.clock())

    def running(self):
        return self.eng.running

    def active_id(self):
        return self.eng.active.id if self.eng.running else None


def bundle_text(cfg, scripts=None, wiring=None):
    b = {"stand": cfg, "scripts": scripts or {}}
    if wiring is not None:
        b["wiring"] = wiring
    return json.dumps(b)
