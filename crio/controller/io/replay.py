"""Replay I/O: a recorded GC-4 CSV played back as sensor input.

Lets a trip, a regulator setting or (later) a script be run against a real
hot-fire or waterflow trace before it is trusted on the stand: "would this
have fired during the last test, and when?"

    python -m controller --io replay --replay ../data/Draco_..._hotfire.csv

The file is a GC-4 recording (server/recorder.js): `timestamp`, `elapsed_s`,
then one column per sensor whose header starts with the sensor's tag, e.g.
`PT4 LOX Tank Downstream (psi)` is sensor `PT4`. Valve state, setpoint and
event columns are ignored: the controller under test decides those itself.

Rows are played against the controller's own clock from the moment the
backend starts, at `speed` times real time. After the last row the final
values are held (`loop=False`) or the file starts again.

There are no outputs: write_outputs() only remembers the image, so a test can
read back what the controller commanded.
"""
import csv
import time

from .base import IOBackend, Inputs, Tares

# Column headers that are not sensors.
_NOT_SENSOR = ("timestamp", "elapsed_s", "armed", "sequence", "event")


def _sensor_id(header):
    """`PT4 LOX Tank Downstream (psi)` -> `PT4`; None for a non-sensor column."""
    h = header.strip()
    if not h or h in _NOT_SENSOR or h.endswith("(state)"):
        return None
    if "(" not in h:
        return None            # setpoint / enabled / board columns carry no units
    return h.split()[0]


def load(path):
    """(times, sensor_ids, rows) from a recording. rows[i][j] is a float or None."""
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as f:
        reader = csv.reader(f)
        header = next(reader)
        try:
            t_col = header.index("elapsed_s")
        except ValueError:
            raise ValueError("%s has no elapsed_s column; is it a GC-4 recording?" % path)
        cols = []
        for i, h in enumerate(header):
            sid = _sensor_id(h)
            if sid and sid not in [c[1] for c in cols]:
                cols.append((i, sid))
        times, rows = [], []
        for line in reader:
            try:
                t = float(line[t_col])
            except (ValueError, IndexError):
                continue
            row = []
            for i, _sid in cols:
                try:
                    row.append(float(line[i]))
                except (ValueError, IndexError):
                    row.append(None)
            times.append(t)
            rows.append(row)
    if not rows:
        raise ValueError("%s has no data rows" % path)
    return times, [c[1] for c in cols], rows


class ReplayIO(IOBackend):
    name = "replay"
    can_tare = True

    def __init__(self, path, speed=1.0, loop=False, clock=time.monotonic):
        self.path = path
        self.speed = float(speed) if speed else 1.0
        self.loop = bool(loop)
        self.clock = clock
        self.times, self.sensors, self.rows = load(path)
        self.t0 = self.times[0]
        self.duration = self.times[-1] - self.t0
        self._started = None
        self._index = 0
        self._tares = Tares()
        self._raw = {}
        self.outputs = {}
        self.finished = False

    def describe(self):
        # No valve table: a replay knows what was measured, not what is wired.
        # The bundle supplies the valves.
        return {"valves": [], "sensors": list(self.sensors)}

    def start(self):
        self._started = self.clock()

    def _row_at(self, elapsed):
        """Index of the newest row at or before `elapsed` seconds into the file."""
        target = self.t0 + elapsed
        i = self._index
        if self.times[i] > target:
            i = 0                               # looped back to the start
        while i + 1 < len(self.times) and self.times[i + 1] <= target:
            i += 1
        self._index = i
        return i

    def read_inputs(self):
        elapsed = (self.clock() - self._started) * self.speed
        if elapsed > self.duration:
            if self.loop and self.duration > 0:
                elapsed = elapsed % self.duration
            else:
                elapsed = self.duration
                self.finished = True
        row = self.rows[self._row_at(elapsed)]
        raw, invalid = {}, {}
        for sid, v in zip(self.sensors, row):
            if v is None:
                invalid[sid] = "blank in the recording"
            else:
                raw[sid] = v
        self._raw = raw
        return Inputs(readings=self._tares.apply(raw), invalid=invalid)

    def write_outputs(self, outputs):
        self.outputs = dict(outputs)

    def tare(self, ids, clear):
        return self._tares.tare(ids, clear, self._raw)

    def tare_status(self):
        return dict((s, self._tares.offsets.get(s, 0.0)) for s in self.sensors)

    def status(self):
        return {"connected": True, "detail": "replaying %s at %gx%s" % (
            self.path, self.speed, " (finished, holding the last row)" if self.finished else "")}
