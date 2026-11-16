"""BlackBox: every scan, written on the controller, whenever the stand is armed.

GC records a CSV from telemetry, which is a sample of the scan and stops when
the link does. This is the other recording (ARCHITECTURE 5.5): every scan,
every channel, every valve command and event, on the controller's own disk,
independent of the link. GC lists and downloads the files after a test
(`log.list`, `log.fetch`).

    One file per armed session:  bb_<UTC yyyymmdd_hhmmss>.csv
    Columns:  t, time, armed, abort, <sensor ids>, <valve ids>, event
    A valve column is 1 open / 0 closed. `event` holds the log lines emitted
    during that scan, as GC's CSV does. A reading with no value is blank.

A file opens when the stand arms and closes HOLD_S after it disarms, so the
tail of a test (the part still pressurized) is on tape.

NEVER BLOCKS THE SCAN
    sample() formats nothing and touches no file: it copies the scan's numbers
    into a bounded queue. A writer thread does the formatting and the disk
    I/O. If the disk cannot keep up, rows are dropped and counted rather than
    the scan being made late.
"""
import collections
import os
import threading
import time

HOLD_S = 5.0
QUEUE_ROWS = 5000
FLUSH_S = 0.5
MAX_FETCH = 256 * 1024
PREFIX = "bb_"


def _safe_name(name):
    """A bare file name in the log directory, or None. No paths, no traversal."""
    if not isinstance(name, str) or not name.startswith(PREFIX) or not name.endswith(".csv"):
        return None
    if os.path.basename(name) != name or "/" in name or "\\" in name or ".." in name:
        return None
    return name


class LogFiles(object):
    """The read side: log.list and log.fetch over a log directory. Touches
    only the directory, so the comms process can answer them without the
    black box (`current` names the file being written, for the `open` flag)."""

    def __init__(self, directory, current=lambda: None):
        self.directory = directory
        self.current = current

    def op_list(self, args):
        """log.list -> {files: [{name, bytes, mtime}]}, newest first."""
        try:
            names = [n for n in os.listdir(self.directory) if _safe_name(n)]
        except OSError as exc:
            return False, str(exc), {}
        files = []
        for n in names:
            try:
                st = os.stat(os.path.join(self.directory, n))
            except OSError:
                continue
            files.append({"name": n, "bytes": st.st_size, "mtime": st.st_mtime, "open": n == self.current()})
        files.sort(key=lambda x: x["name"], reverse=True)
        return True, None, {"files": files}

    def op_fetch(self, args):
        """log.fetch {name, offset, length} -> {data, offset, eof, bytes}."""
        name = _safe_name(args.get("name"))
        if name is None:
            return False, "log.fetch needs the name of a black-box file", {}
        try:
            offset = max(0, int(args.get("offset") or 0))
            length = max(1, min(MAX_FETCH, int(args.get("length") or MAX_FETCH)))
            path = os.path.join(self.directory, name)
            size = os.path.getsize(path)
            with open(path, "rb") as f:
                f.seek(offset)
                data = f.read(length)
        except FileNotFoundError:
            # Said the same on every OS: GC turns it into a 404.
            return False, "no such black-box file: %s" % name, {}
        except (OSError, ValueError, TypeError) as exc:
            return False, str(exc), {}
        # The file is ASCII CSV apart from event text; latin-1 round-trips
        # every byte, so a chunk boundary can never split a character.
        return True, None, {"data": data.decode("latin-1"), "offset": offset,
                            "bytes": size, "eof": offset + len(data) >= size}


class BlackBox(object):
    def __init__(self, directory, clock=time.monotonic):
        self.directory = directory
        self.clock = clock
        self.dropped = 0
        self.rows = 0
        self.file = None            # name of the file being written, or None
        self.error = None
        self._queue = collections.deque()
        self._cond = threading.Condition()
        self._stopping = False
        self._recording = False
        self._disarmed_at = None
        self._thread = None

    def start(self):
        os.makedirs(self.directory, exist_ok=True)
        self._thread = threading.Thread(target=self._writer, name="blackbox", daemon=True)
        self._thread.start()

    def stop(self):
        with self._cond:
            self._stopping = True
            self._cond.notify()
        if self._thread is not None:
            self._thread.join(3.0)

    # ------------------------------------------------- scan side ----

    def sample(self, t, wall, stand, inputs, events):
        """Called once per scan, from the scan thread."""
        if stand.armed:
            self._disarmed_at = None
            if not self._recording:
                self._recording = True
                self._put(("open", wall, sorted(stand.sensors), list(stand.valves)))
        elif self._recording:
            if self._disarmed_at is None:
                self._disarmed_at = t
            elif t - self._disarmed_at >= HOLD_S:
                self._recording = False
                self._disarmed_at = None
                self._put(("close",))
                return
        if not self._recording:
            return
        readings = inputs.readings if inputs is not None else {}
        self._put(("row", t, wall, stand.armed, stand.aborted, dict(readings), dict(stand.outputs),
                   [e["message"] for e in events if "message" in e] if events else None))

    def _put(self, item):
        with self._cond:
            if len(self._queue) >= QUEUE_ROWS and item[0] == "row":
                self.dropped += 1
                return
            self._queue.append(item)
            self._cond.notify()

    # ----------------------------------------------- writer side ----

    def _writer(self):
        f = None
        sensors, valves = [], []
        last_flush = 0.0
        while True:
            with self._cond:
                while not self._queue and not self._stopping:
                    self._cond.wait(FLUSH_S)
                    if f is not None:
                        break
                items = list(self._queue)
                self._queue.clear()
                stopping = self._stopping
            try:
                for item in items:
                    kind = item[0]
                    if kind == "open":
                        if f is not None:
                            f.close()
                        _, wall, sensors, valves = item
                        name = PREFIX + time.strftime("%Y%m%d_%H%M%S", time.gmtime(wall)) + ".csv"
                        f = open(os.path.join(self.directory, name), "w", encoding="utf-8", newline="\n")
                        f.write(",".join(["t", "time", "armed", "abort"] + sensors + valves + ["event"]) + "\n")
                        self.file = name
                    elif kind == "close":
                        if f is not None:
                            f.close()
                            f = None
                        self.file = None
                    elif f is not None:
                        _, t, wall, armed, aborted, readings, outputs, events = item
                        cells = ["%.4f" % t, "%.4f" % wall, "1" if armed else "0", "1" if aborted else "0"]
                        for sid in sensors:
                            v = readings.get(sid)
                            cells.append("" if v is None else repr(float(v)))
                        for vid in valves:
                            cells.append("1" if outputs.get(vid) == "open" else "0")
                        text = " | ".join(events) if events else ""
                        cells.append('"' + text.replace('"', '""') + '"' if text else "")
                        f.write(",".join(cells) + "\n")
                        self.rows += 1
                now = self.clock()
                if f is not None and now - last_flush >= FLUSH_S:
                    f.flush()
                    last_flush = now
                self.error = None
            except (OSError, ValueError) as exc:
                self.error = str(exc)
            if stopping:
                if f is not None:
                    try:
                        f.close()
                    except OSError:
                        pass
                return

    # ------------------------------------------------ link side ----

    def status(self):
        return {"file": self.file, "rows": self.rows, "dropped": self.dropped, "error": self.error}

    def op_list(self, args):
        return LogFiles(self.directory, lambda: self.file).op_list(args)

    def op_fetch(self, args):
        return LogFiles(self.directory).op_fetch(args)
