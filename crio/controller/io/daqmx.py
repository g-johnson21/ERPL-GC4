"""The real I/O backend: NI-DAQmx on the cRIO's C Series modules.

    NI-9476   relays: the ARM relay, the valve relays, the dead-man toggle
    NI-9205   coil current, differential, across 100 mOhm shunts
    NI-9208   4-20 mA pressure transducers  (a second one: the fast bang-bang PTs)
    NI-9211   thermocouples (x2)
    NI-9237   load cells

Which module is where, and which sensor and valve is on which channel, is the
WIRING (wiring.py, the `crio` section of a hardware file). It arrives in the
bundle (PROTOCOL 6) or, for a controller started by hand, from `--hardware`.
Every assignment may be null; the backend runs with whatever is filled in and
says plainly what is not.

NEVER BLOCKS THE SCAN
    Every module has its own thread that owns its DAQmx task and publishes its
    newest sample. read_inputs() only picks those up. write_outputs() hands the
    newest line image to the output thread, which does the DAQmx write. Applying
    a new wiring builds the tasks on background threads too: until they are up
    the channels read invalid ("starting"), which is what the scan sees.

WHAT IS PROVEN AND WHAT IS NOT
    MEASURED ON THE CLUB'S cRIO-9047 (NI Linux RT 11.6, Python 3.12.13, NI-DAQmx C
    runtime 26.5), through the ctypes binding (daqmx_c.py): enumeration of
    devices (`cRIO1`, `Mod1`..`Mod7`), product type and slot of each, task
    creation, 9208 current / 9205 differential voltage / 9211 thermocouple
    channels with on-demand reads, a 9476 digital output write (a relay wired to
    line 0 clicked on and off), and the task reserve call. The 9237 refuses
    on-demand (-201087): it needs a sample clock, as here.
    Ported from server/hal/devices/daq_streamer.py (proven on the Draco cDAQ):
      * the NI-9208 task: current channels +-22 mA, HIGH_SPEED ADC timing and
        filter off (best effort), continuous clock, 60 s host buffer
      * the NI-9237 task: bridge channels +-25 mV/V, FULL_BRIDGE, internal
        excitation, HIGH_RESOLUTION tried and allowed to fail, auto-zero off,
        read back the coerced rate and size the buffer to it, drain each pass
      * the NI-9211 task: thermocouple channels in degF, built-in CJC, NO
        sample clock, on-demand reads of one sample from a dedicated thread
      * draining the buffer each pass (avail_samp_per_chan, capped at two
        passes' worth) and resynchronising on -200279
      * a failed read closes the task and rebuilds it; no retry on a dead task
      * unit conversion and the open-circuit limits of the three sensor kinds
      * module detection by product type, the configured slot as the
        identifier (and fallback), claimed modules excluded
      * tare: computed from the newest raw sample in the card's own units
        (amps, V/V, degF), never from an already tared reading, stored in
        engineering units and subtracted after conversion
    NOT YET RUN ON THE HARDWARE (tools/daqmx_smoke.py is the first check):
      * sample-clock timing on the 9208, 9205 and 9237, the 9205 at a
        continuous rate, and draining the buffer
      * building one task per MODULE over single channels ("<dev>/ai3") rather
        than daq_streamer's "<dev>/ai0:15" range
      * the valid 9205 differential channel numbers (ai0-7 and ai16-23)
      * a sustained DO refresh, and the dead-man toggle on the wire

DEVICE NAMES
    Come from enumeration (DAQmxGetSysDevNames, then product type and cRIO slot
    of each), never from a prefix: on this cRIO the chassis is `cRIO1` and the
    modules are `Mod1`..`Mod7`. Product types read like `NI 9205 (DSUB)`, so
    they are matched on the model number. The slot identifies a module when two
    share a model.

A TASK THAT CANNOT BE RESERVED
    DAQmx once answered -200022 (resource already reserved by another task) on
    the relay module with nothing of ours using it, and accepted the same call a
    minute later. A reservation error while opening a task is retried with
    back-off (RESERVE_BACKOFF_S doubling to RESERVE_BACKOFF_MAX_S), shown in
    status() (state "error", the retry count and delay) and logged once per
    streak. Until the task is up the module is failed: its channels read
    invalid and, for the relay module, no line is written and ARM is refused.

RATES AND CONFIGURATION ERRORS
    A card's sample rate is shared by its channels (NI 9208 on the cRIO-9047:
    500 S/s, so 500/N Hz each; 14 channels is 35.7 Hz). Each task asks
    DAQmxGetSampClkMaxRate after its channels are added and runs at the lower of
    that and the configured rateHz, with one log note per module; status() shows
    both (rateHz is the actual one, configuredRateHz what the wiring asked).
    An error that fails identically every time (daqmx_c.CONFIGURATION_CODES:
    -200332 rate too high, an unsupported REQUIRED property, a bad channel) puts
    the module in "error" with the reason and is retried only after
    CONFIG_BACKOFF_S doubling to CONFIG_BACKOFF_MAX_S. Everything else keeps the
    short rebuild. Each unsupported best-effort property warns once per module.

THE NI-9205 RANGE
    +-1 V, configurable (`rangeV` on the module: 0.2, 1, 5 or 10). Across
    0.1 ohm that is +-10 A with 30 uA of ADC step in volts terms (0.3 mA in
    amps): the feedback threshold is 0.1 A and a solenoid coil draws well under
    10 A, so +-1 V resolves a coil's on/off with a wide margin and survives a
    shorted coil or an inrush without railing. +-0.2 V would resolve finer
    (about 60 uA) but rails at 2 A, which a larger valve might exceed, and a
    railed reading reads as "energized" anyway. If the team's coils all draw
    well under 2 A and a finer current trace is wanted, set rangeV to 0.2.
    The input is DIFFERENTIAL. It matters WHERE the shunt sits: a shunt in a
    24 V coil supply (high side) puts 24 V of common mode on the module, whose
    inputs tolerate about +-10 V. That is a question for the hardware team.
"""
import json
import math
import sys
import threading
import time

from . import daqmx_c
from .base import IOBackend, Inputs
from .. import wiring as W

OPEN = "open"
PHASE_0_3 = (
    "--io daqmx needs the NI-DAQmx C library (libnidaqmx.so.1) on this machine "
    "(Phase 0.3 of docs/crio/MIGRATION_PLAN.md). It could not be loaded: %s"
)

# How often a continuous-input thread looks for new samples.
PASS_S = 0.01
# A module with no data for this many stale-limits is restarted even though no
# read has failed (a task can stop producing without raising).
RESTART_AFTER_STALES = 5
REOPEN_WAIT_S = 0.25
OUTPUT_REFRESH_S = 0.25
# Waits after a failed open caused by another task holding the hardware.
RESERVE_BACKOFF_S = 0.5
RESERVE_BACKOFF_MAX_S = 10.0
# Waits after a CONFIGURATION error (a rate the card cannot do, an unsupported
# required setting, a channel that does not exist): it fails the same way every
# time, so retry rarely (daqmx_c.CONFIGURATION_CODES).
CONFIG_BACKOFF_S = 30.0
CONFIG_BACKOFF_MAX_S = 300.0


def require_daqmx():
    """Exit with a clear message when the NI-DAQmx C library cannot be loaded."""
    try:
        daqmx_c.api()
    except daqmx_c.DaqmxUnavailable as exc:
        raise SystemExit(PHASE_0_3 % (exc,))


def _note_err(msg):
    sys.stderr.write("[daqmx] %s\n" % (msg,))
    sys.stderr.flush()


def _try_set(label, fn, *args, **kw):
    """Run an optional DAQmx property call, tolerating modules that lack it.
    These are tuning, never correctness: a missing property degrades the stream
    and must not abort the task (daq_streamer.py). `first` (a callable taking a
    key, true the first time) makes the warning appear once, not once per
    channel per rebuild."""
    try:
        fn(*args)
        return True
    except Exception as exc:
        first = kw.get("first")
        if first is None or first(label):
            _note_err("%s unavailable: %s" % (label, str(exc).splitlines()[0] if str(exc) else exc.__class__.__name__))
        return False


def _finite(v):
    try:
        return math.isfinite(float(v))
    except (TypeError, ValueError):
        return False


def _rows(raw, n_channels):
    """What Task.read() returns -> one list of samples per channel.

    The binding gives [channel][sample]; a flat list (or a bare number) is
    accepted for one channel."""
    if n_channels == 1:
        if isinstance(raw, (list, tuple)):
            if raw and isinstance(raw[0], (list, tuple)):
                return [list(raw[0])]
            return [list(raw)]
        return [[raw]]
    out = []
    for row in raw:
        out.append(list(row) if isinstance(row, (list, tuple)) else [row])
    return out


# ------------------------------------------------------------ conversions ----
# Each takes the raw value in the card's own units and the sensor's wiring meta
# and returns (engineering value, None) or (None, why it is invalid). The tare
# is NOT applied here: it is subtracted after, and computed by calling these.

def convert_pt(amps, meta):
    """4-20 mA -> psi. Span is 16 mA above zero_ma."""
    ma = amps * 1000.0
    if not math.isfinite(ma) or ma < 3.0 or ma > 25.0:
        return None, "open circuit or out of range (%s mA)" % ("%.1f" % ma if math.isfinite(ma) else "no value")
    max_psi = meta.get("maxPsi")
    if max_psi is None:
        return None, "no maxPsi for this transducer in the wiring"
    zero_ma = float(meta.get("zeroMa", 4.0))
    return (ma - zero_ma) * (float(max_psi) / 16.0), None


def convert_lc(v_per_v, meta):
    """V/V -> lbf: slope * x + offset, slope from the certificate when not given."""
    if not math.isfinite(v_per_v):
        return None, "open circuit (no value)"
    slope = meta.get("slope")
    if slope is None:
        capacity, rated = meta.get("capacityLbf"), meta.get("ratedMvPerV")
        if capacity is None or rated is None:
            return None, "load cell not calibrated: give slope, or capacityLbf with ratedMvPerV"
        slope = float(capacity) / (float(rated) / 1000.0) * float(meta.get("mechanicalGain", 1.0))
    return float(slope) * v_per_v + float(meta.get("offset", 0.0)), None


def convert_tc(degf, meta):
    """degF + offset. -350 degF is a VALID LOX reading, so the floor sits below it."""
    if degf is None or not math.isfinite(degf) or degf < -450.0 or degf > 3500.0:
        return None, "open circuit or out of range"
    return degf + float(meta.get("offset", 0.0)), None


CONVERT = {"pt": convert_pt, "ptFast": convert_pt, "lc": convert_lc, "tc": convert_tc}


# ---------------------------------------------------------------- workers ----

class _Worker(object):
    """One module: a thread that owns its task and keeps the newest samples."""

    def __init__(self, rt, mod, channels):
        self.rt = rt
        self.mod = mod
        self.channels = sorted(channels)
        self.device = None
        self.task = None
        self.lock = threading.Lock()
        self.latest = {}                    # channel -> (value in card units, monotonic s)
        self.state = "starting"             # starting | ok | error | missing | unassigned
        self.detail = ""
        self.reads = 0
        self.restarts = 0
        self.reserve_streak = 0             # consecutive "hardware reserved by another task" failures
        self.config_streak = 0              # consecutive configuration errors (retried on a long back-off)
        self.retry_in_s = 0.0
        self.actual_rate_hz = mod.rate_hz   # what the module runs at: the clamped, then the coerced, rate
        self.requested_hz = mod.rate_hz     # what the task was last asked to run at
        self.rate_limit_hz = None           # the card's per-channel maximum, when it said
        self.last_data = None
        self.stop_evt = threading.Event()
        self.thread = None

    # -- state -------------------------------------------------------------
    def set_state(self, state, detail=""):
        with self.lock:
            changed = state != self.state
            self.state, self.detail = state, detail
            if state == "ok":
                self.reserve_streak = 0
                self.config_streak = 0
                self.retry_in_s = 0.0
        if changed:
            self.rt.io._state_note(self, state, detail)

    def mark_missing(self, why):
        self.set_state("missing", why)

    def snapshot(self, channel):
        """(value, age_s) of a channel's newest sample, or (None, None)."""
        with self.lock:
            item = self.latest.get(channel)
        if item is None:
            return None, None
        return item[0], self.rt.io.clock() - item[1]

    # -- lifecycle ---------------------------------------------------------
    def begin(self, device):
        self.device = device
        thread = threading.Thread(target=self._run, name="daqmx-" + self.mod.id, daemon=True)
        thread.start()
        self.thread = thread

    def stop(self):
        self.stop_evt.set()

    def join(self, timeout):
        if self.thread is not None:
            self.thread.join(timeout)

    def close_task(self):
        task, self.task = self.task, None
        if task is not None:
            try:
                task.close()
            except Exception:
                pass

    def _fail(self, exc):
        """Record a failure, close the task, and return how long to wait before rebuilding it."""
        text = str(exc).strip() or exc.__class__.__name__
        with self.lock:
            self.latest = {}                # nothing the failed task produced is still true
        self.restarts += 1
        reserved = daqmx_c.is_reservation_error(exc)
        configuration = not reserved and daqmx_c.is_configuration_error(exc)
        if reserved:
            self.config_streak = 0
            self.reserve_streak += 1
            wait = min(RESERVE_BACKOFF_MAX_S, RESERVE_BACKOFF_S * (2 ** (self.reserve_streak - 1)))
            detail = "hardware reserved by another task (%d); retry %d in %.1f s" % (
                exc.code, self.reserve_streak, wait)
        elif configuration:
            self.reserve_streak = 0
            self.config_streak += 1
            wait = min(CONFIG_BACKOFF_MAX_S, CONFIG_BACKOFF_S * (2 ** (self.config_streak - 1)))
            detail = "configuration error: %s; not retried for %.0f s (attempt %d)" % (
                text.splitlines()[0][:200], wait, self.config_streak)
        else:
            self.reserve_streak = 0
            self.config_streak = 0
            wait = REOPEN_WAIT_S
            detail = text.splitlines()[0][:200]
        self.retry_in_s = wait
        first = self.state != "error"          # one line per streak of failures, not one per retry
        self.set_state("error", detail)
        with self.lock:
            self.detail = detail            # the retry count moves while the state does not
        if first:
            if configuration:
                _note_err("%s: %s; a configuration error, retrying in %.0f s and backing off to %.0f s" % (
                    self.mod.label(), text.splitlines()[0] if text else text, wait, CONFIG_BACKOFF_MAX_S))
            else:
                _note_err("%s: %s; rebuilding the task" % (self.mod.label(), text.splitlines()[0] if text else text))
        self.close_task()
        return wait

    def _run(self):
        try:
            self._loop()
        finally:
            self._finish()

    def _finish(self):
        self.close_task()

    def _loop(self):
        while not self.stop_evt.is_set():
            try:
                if self.task is None:
                    self._open()
                    self.last_data = self.rt.io.clock()
                busy = self._pass()
            except Exception as exc:
                if self.stop_evt.is_set():
                    break               # stop() aborting a read is not a fault
                self.stop_evt.wait(self._fail(exc))
                continue
            if not busy:
                self.stop_evt.wait(PASS_S)
                self._check_alive()

    def _check_alive(self):
        limit = self.mod.stale_s * RESTART_AFTER_STALES
        if self.task is not None and self.last_data is not None and self.rt.io.clock() - self.last_data > limit:
            self._fail(RuntimeError("no data for %.1f s" % (self.rt.io.clock() - self.last_data)))


class _AiWorker(_Worker):
    """A continuous analog input: NI-9208, NI-9205, NI-9237."""

    reduce = "last"          # 'last' sample of a pass, or the 'mean' of the pass

    def _add_channels(self, task):
        raise NotImplementedError

    def _open(self):
        task = daqmx_c.api().create_task("")
        try:
            self.task = task
            self._add_channels(task)
            rate = self._clamp_rate(task)
            task.cfg_samp_clk(rate, int(rate * 10))
            _try_set("%s host buffer" % self.mod.id, task.set_input_buf_size, int(rate * 60), first=self.once)
            self._tune(task)
            task.start()
            self._after_start(task)
            _try_set("read position", task.set_read_from_current_position, first=self.once)
            _try_set("read offset", task.set_read_offset, 0, first=self.once)
        except Exception:
            self.close_task()
            raise
        self.set_state("ok")

    def once(self, label):
        """True the first time this module warns about `label` in this process."""
        return self.rt.io._first_time((self.mod.id, label))

    def _clamp_rate(self, task):
        """The rate to ask for: the configured one, or the card's maximum for
        the channels now in the task when that is lower. A card with N channels
        shares its aggregate rate (NI 9208 here: 500 S/s, so 500/N each), and
        asking for more is -200332 every time. If the card cannot say, ask for
        the configured rate and let the coerced-rate readback sort it out."""
        configured = float(self.mod.rate_hz)
        self.actual_rate_hz = self.requested_hz = configured
        try:
            limit = float(task.samp_clk_max_rate)
        except Exception:
            self.rate_limit_hz = None
            return configured
        if not (limit > 0 and math.isfinite(limit)):
            self.rate_limit_hz = None
            return configured
        self.rate_limit_hz = limit
        if configured <= limit:
            return configured
        self.actual_rate_hz = self.requested_hz = limit
        key = ("rate clamp", configured, round(limit, 3), len(self.channels))
        if self.rt.io._first_time((self.mod.id,) + key):
            msg = "%s: configured %g Hz, card max %.4g Hz for %d channel(s); running at %.4g Hz" % (
                self.mod.label(), configured, limit, len(self.channels), limit)
            _note_err(msg)
            self.rt.io._note("warn", msg)
        return limit

    def _tune(self, task):
        pass

    def _after_start(self, task):
        try:
            coerced = float(task.samp_clk_rate)
            if coerced > 0:
                self.actual_rate_hz = coerced
        except Exception:
            pass

    def _pass(self):
        """Drain what the module has buffered since the last pass.

        Draining (not "the most recent N") is what daq_streamer.py settled on:
        faster, total, and immune to -200277. The read is capped at two
        passes' worth so a backlog unwinds over several passes."""
        task = self.task
        avail = int(task.avail_samp_per_chan)
        if avail <= 0:
            return False
        cap = max(1, int((self.actual_rate_hz or 100.0) * PASS_S * 2))
        n = min(avail, cap)
        try:
            raw = task.read(n, 0.5)
        except Exception as exc:
            text = str(exc)
            if getattr(exc, "code", None) == daqmx_c.ERR_SAMPLES_NO_LONGER_AVAILABLE \
                    or "-200279" in text or "keep up with the hardware" in text:
                # The host fell behind and the module's buffer overflowed: the
                # backlog is gone. One sample resynchronises.
                raw = task.read(1, 0.5)
            else:
                raise
        rows = _rows(raw, len(self.channels))
        now = self.rt.io.clock()
        with self.lock:
            for ch, samples in zip(self.channels, rows):
                samples = [s for s in samples if _finite(s)] or samples
                if not samples:
                    continue
                self.latest[ch] = ((sum(samples) / len(samples)) if self.reduce == "mean" else samples[-1], now)
            self.reads += 1
        self.last_data = now
        if self.state != "ok":
            self.set_state("ok")
        return n >= cap


class _PtWorker(_AiWorker):
    """NI-9208, 4-20 mA. HIGH_SPEED timing is required at 100 Hz (daq_streamer.py)."""

    def _add_channels(self, task):
        for ch in self.channels:
            task.add_ai_current("%s/ai%d" % (self.device, ch), -0.022, 0.022)

    def _tune(self, task):
        # 2 ms per channel. HIGH_RESOLUTION is 52 ms per channel (~19 S/s) and
        # cannot keep up. Tuning, not correctness: never let it abort the task.
        _try_set("9208 ADC timing mode", task.set_adc_timing_mode, daqmx_c.ADC_HIGH_SPEED, first=self.once)
        _try_set("9208 filter disable", task.set_filter_enable, False, first=self.once)


class _LcWorker(_AiWorker):
    """NI-9237 bridge input. See daq_streamer.py on the ADC timing mode.
    It REFUSES on-demand (-201087): it must run with a sample clock."""

    reduce = "mean"

    def _add_channels(self, task):
        for ch in self.channels:
            spec = self.rt.sensor_at(self.mod.id, ch)
            meta = spec.meta if spec else {}
            task.add_ai_bridge("%s/ai%d" % (self.device, ch), -0.025, 0.025,
                               float(meta.get("excitationV", self.mod.excitation_v)),
                               float(meta.get("bridgeOhms", self.mod.bridge_ohms)))

    def _tune(self, task):
        # Where the part supports it, HIGH_RESOLUTION lets the delta-sigma ADC
        # decimate to the requested rate. The DSUB variant on the Draco chassis
        # does NOT expose it (-200452) and the rate coerces to 12800/8 =
        # 1612.9 Hz, which the drain loop sustains. Best effort.
        _try_set("9237 ADC timing mode", task.set_adc_timing_mode, daqmx_c.ADC_HIGH_RESOLUTION, first=self.once)
        for name in list(task.channel_names):
            _try_set("9237 auto-zero", task.set_auto_zero_none, name, first=self.once)

    def _after_start(self, task):
        _AiWorker._after_start(self, task)
        rate = self.requested_hz
        if self.actual_rate_hz and self.actual_rate_hz > rate * 1.5:
            # Oversampled: grow the host buffer to match the coerced rate.
            try:
                task.stop()
                task.set_input_buf_size(int(self.actual_rate_hz * 60))
                task.start()
            except Exception as exc:
                _note_err("could not resize the 9237 buffer: %s" % (exc,))
            _note_err("9237 coerced to %.1f Hz; buffer sized to match" % self.actual_rate_hz)


class _CoilWorker(_AiWorker):
    """NI-9205 differential voltage across the coil shunts. See the module
    docstring for the range choice and what is unverified."""

    reduce = "mean"

    def _add_channels(self, task):
        r = self.mod.range_v
        for ch in self.channels:
            task.add_ai_voltage_diff("%s/ai%d" % (self.device, ch), -r, r)


class _TcWorker(_Worker):
    """NI-9211. No sample clock: on-demand reads of one sample, from this
    thread, ~966 ms per call (measured on the cRIO). NEVER call cfg_samp_clk on it."""

    def _open(self):
        task = daqmx_c.api().create_task("")
        try:
            self.task = task
            for ch in self.channels:
                spec = self.rt.sensor_at(self.mod.id, ch)
                kind = str((spec.meta if spec else {}).get("type", "K")).upper()
                task.add_ai_thrmcpl(
                    "%s/ai%d" % (self.device, ch), -320.0, 2282.0,   # degF; -328 is the Type-K floor
                    kind if kind in W.TC_TYPES else "K", 77.0)
            task.start()
        except Exception:
            self.close_task()
            raise
        self.set_state("ok")

    def _pass(self):
        # A healthy read is ~1 s (measured); 5 s bounds how long a silent loss goes unnoticed.
        raw = self.task.read(1, 5.0)
        rows = _rows(raw, len(self.channels))
        now = self.rt.io.clock()
        with self.lock:
            for ch, samples in zip(self.channels, rows):
                if samples:
                    self.latest[ch] = (samples[0], now)
            self.reads += 1
        self.last_data = now
        if self.state != "ok":
            self.set_state("ok")
        return True


class _DoWorker(_Worker):
    """NI-9476: one on-demand digital-output task over every assigned line.

    The scan hands over the newest line image (post); this thread writes it.
    The dead-man line is toggled by the scan, once per scan, in that image, so
    a thread that is stuck inside a write stops the toggle on the wire, which
    is the point of a dead-man. The write itself was measured on the cRIO."""

    def __init__(self, rt, mod, lines):
        _Worker.__init__(self, rt, mod, lines)
        self.image = None
        self.evt = threading.Event()
        self.writes = 0

    def post(self, image):
        with self.lock:
            self.image = image
        self.evt.set()

    def stop(self):
        self.stop_evt.set()
        self.evt.set()

    def _open(self):
        task = daqmx_c.api().create_task("")
        try:
            self.task = task
            for line in self.channels:
                task.add_do_line("%s/port0/line%d" % (self.device, line))
            # Take the hardware now: a conflict shows up here, before anything
            # is written, and is retried with back-off by the loop.
            task.reserve()
            # A known state before anything else: every line low (ARM open,
            # every relay off), whatever the module powered up with.
            task.write_lines([False] * len(self.channels))
        except Exception:
            self.close_task()
            raise
        self.set_state("ok")

    def _loop(self):
        while not self.stop_evt.is_set():
            try:
                if self.task is None:
                    self._open()
                self.evt.wait(OUTPUT_REFRESH_S)
                self.evt.clear()
                if self.stop_evt.is_set():
                    break
                with self.lock:
                    image = self.image
                if image is None:
                    continue
                self.task.write_lines([bool(image.get(line, False)) for line in self.channels], 1.0)
                self.writes += 1
                self.last_data = self.rt.io.clock()
            except Exception as exc:
                if self.stop_evt.is_set():
                    break
                self.stop_evt.wait(self._fail(exc))

    def _finish(self):
        # Leaving: every line low (the ARM relay opens, every relay drops),
        # then release the task.
        task = self.task
        if task is not None:
            try:
                task.write_lines([False] * len(self.channels))
            except Exception:
                pass
        self.close_task()


# ---------------------------------------------------------------- runtime ----

class _Dev(object):
    """One enumerated DAQmx device: its name, product type string and cRIO slot."""

    def __init__(self, name, product, slot):
        self.name = name
        self.product = product
        self.slot = slot
        self.model = W.product_key(product)           # 'NI 9205 (DSUB)' -> 'NI-9205'


class _Runtime(object):
    """One wiring, built into workers. Replaced whole when the wiring changes."""

    def __init__(self, io, wiring):
        self.io = io
        self.wiring = wiring
        self.workers = {}
        self.scan_error = None
        self.out = None
        self._by_channel = {}                    # (module id, channel) -> SensorSpec
        per_module = {}
        for sp in wiring.sensors.values():
            if sp.assigned:
                self._by_channel[(sp.module, sp.channel)] = sp
                per_module.setdefault(sp.module, set()).add(sp.channel)
        sense = wiring.module_for("coilSense")
        sense_ch = set(v.sense_channel for v in wiring.sensed_valves())
        relays = wiring.module_for("relays")
        lines = set(v.line for v in wiring.valves.values() if v.line is not None)
        for extra in (wiring.arm_line, wiring.deadman_line):
            if extra is not None:
                lines.add(extra)
        klass = {"pt": _PtWorker, "ptFast": _PtWorker, "lc": _LcWorker, "tc": _TcWorker}
        for mid in wiring.module_order:
            mod = wiring.modules[mid]
            if mod.role in klass and per_module.get(mid):
                self.workers[mid] = klass[mod.role](self, mod, per_module[mid])
            elif mod.role == "coilSense" and sense_ch:
                self.workers[mid] = _CoilWorker(self, mod, sense_ch)
            elif mod.role == "relays" and lines:
                self.out = self.workers[mid] = _DoWorker(self, mod, lines)

    def sensor_at(self, module_id, channel):
        return self._by_channel.get((module_id, channel))

    def start(self):
        threading.Thread(target=self._build, name="daqmx-build", daemon=True).start()

    def stop(self):
        for w in self.workers.values():
            w.stop()

    def join(self, timeout):
        end = time.time() + timeout
        for w in self.workers.values():
            w.join(max(0.0, end - time.time()))

    # -- device detection --------------------------------------------------
    def _devices(self):
        """[_Dev] of every device DAQmx enumerates, or None if it cannot say
        (the reason is kept in self.scan_error)."""
        try:
            api = daqmx_c.api()
            out = []
            for name in api.device_names():
                try:
                    product = api.product_type(name)
                except Exception:
                    continue
                try:
                    slot = api.slot_number(name)
                except Exception:
                    slot = None
                out.append(_Dev(name, product, slot))
            return out
        except Exception as exc:
            self.scan_error = str(exc)
            _note_err("device scan failed (%s)" % (exc,))
            return None

    def _exact(self, mod, devices):
        """The device sitting in the module's configured slot with its model, or None."""
        if mod.device:
            return mod.device
        if devices is None or mod.slot is None:
            return None
        for d in devices:
            if d.model == mod.product and d.slot == mod.slot:
                return d.name
        return None

    def _resolve(self, mod, devices, claimed):
        """Module detection by product type, the slot as the identifier
        (daq_streamer.find_device). Returns (device name, note) or (None, why).
        A name is only ever one DAQmx enumerated."""
        if mod.device:
            return mod.device, None
        if devices is None:
            return None, "device enumeration failed (%s): no module can be located" % (self.scan_error or "unknown")
        mine = sorted((d for d in devices if d.name not in claimed and d.model == mod.product),
                      key=lambda d: (d.slot is None, d.slot if d.slot is not None else 0, d.name))
        if mine:
            if mod.slot is not None:
                return mine[0].name, "slot %d has no %s; using %s (slot %s)" % (
                    mod.slot, mod.product, mine[0].name, mine[0].slot)
            return mine[0].name, None
        seen = ", ".join("%s=%s" % (d.name, d.product) for d in devices[:12]) or "none"
        return None, "no %s found%s (devices seen: %s)" % (
            mod.product, " in slot %d" % mod.slot if mod.slot is not None else "", seen)

    def _build(self):
        try:
            self._build_inner()
        except Exception as exc:
            for w in self.workers.values():
                if w.state == "starting":
                    w.set_state("error", "could not start: %s" % (exc,))

    def _build_inner(self):
        try:
            daqmx_c.api()
        except daqmx_c.DaqmxUnavailable as exc:
            for w in self.workers.values():
                w.set_state("error", str(exc))
            return
        devices = self._devices()
        if devices is not None and self.wiring.chassis not in [d.name for d in devices]:
            self.io._note("warn", "chassis %s is not a DAQmx device here (devices: %s)" % (
                self.wiring.chassis, ", ".join(d.name for d in devices) or "none"))
        claimed = set()
        pending = []
        # First every module that is exactly where its slot says (or is named
        # outright), so that a module whose slot is wrong can only take one
        # that nobody else is in the right slot for.
        for w in self.workers.values():
            name = self._exact(w.mod, devices)
            if name is not None and name not in claimed:
                claimed.add(name)
                self._begin(w, name, None)
            else:
                pending.append(w)
        for w in pending:
            name, why = self._resolve(w.mod, devices, claimed)
            if name is None:
                w.mark_missing(why)
                continue
            claimed.add(name)
            self._begin(w, name, why)

    def _begin(self, w, name, why):
        if self.io._stopping or w.stop_evt.is_set():
            return
        if why:
            self.io._note("warn", "%s: %s" % (w.mod.label(), why))
        w.begin(name)


# ------------------------------------------------------------------ backend ----

class DaqmxIO(IOBackend):
    name = "daqmx"
    can_tare = True

    def __init__(self, wiring=None, clock=time.monotonic):
        """wiring: a `crio` section (dict) to start with, or None to wait for a bundle."""
        self.clock = clock
        self._initial = wiring
        self._rt = None
        self._valves = {}                  # id -> Valve (polarity), from the stand
        self._sensor_ids = set()
        self._tare = {}                    # sensor id -> offset, engineering units
        self._arm = False
        self._deadman = False
        self._stopping = False
        self._notes = []
        self._notes_lock = threading.Lock()
        self._seen = set()                 # keys of warnings already given (once per process)
        self._detail = "no wiring yet: waiting for a bundle"

    # -- plumbing ----------------------------------------------------------
    @classmethod
    def from_file(cls, path, **kw):
        """A hardware file (with a `crio` section) or a bare crio section."""
        try:
            with open(path, "r", encoding="utf-8") as f:
                doc = json.load(f)
        except (OSError, ValueError) as exc:
            raise SystemExit("--hardware %s: %s" % (path, exc))
        section = doc.get("crio") if isinstance(doc, dict) and "crio" in doc else doc
        wiring, errors = W.parse(section)
        if wiring is None:
            raise SystemExit("--hardware %s is not a valid crio wiring:\n  %s" % (path, "\n  ".join(errors)))
        return cls(section, **kw)

    def _note(self, level, message):
        with self._notes_lock:
            self._notes.append((level, message))

    def _first_time(self, key):
        """True the first time `key` is seen by this backend, False after."""
        with self._notes_lock:
            if key in self._seen:
                return False
            self._seen.add(key)
            return True

    def _state_note(self, worker, state, detail):
        label = worker.mod.label()
        if state == "ok":
            self._note("info", "%s is up" % label)
        elif state == "missing":
            self._note("error", "*** MODULE MISSING *** %s: %s. Its channels read invalid." % (label, detail))
        elif state == "error":
            again = ("Not retried at once (configuration error)." if worker.config_streak
                     else "Rebuilding the task.")
            if worker.mod.role == "relays":
                self._note("error", "*** OUTPUT MODULE FAILED *** %s: %s. Valve and ARM lines cannot be written; "
                                    "the dead-man toggle has stopped. %s" % (label, detail, again))
            else:
                self._note("error", "%s failed: %s. %s Its channels read invalid." % (label, detail, again))

    def drain_notes(self):
        with self._notes_lock:
            out, self._notes = self._notes, []
        return out

    # -- lifecycle ---------------------------------------------------------
    def start(self):
        try:
            daqmx_c.api()
        except daqmx_c.DaqmxUnavailable as exc:
            raise RuntimeError(PHASE_0_3 % (exc,))
        if self._initial is not None:
            wiring, errors = W.parse(self._initial)
            if wiring is None:
                raise RuntimeError("wiring is not valid: " + "; ".join(errors))
            self._install(wiring)
            for line in wiring.report(None, None):
                self._note("warn", "wiring: " + line)

    def stop(self):
        self._stopping = True
        rt, self._rt = self._rt, None
        if rt is not None:
            rt.stop()
            rt.join(2.0)

    def _install(self, wiring):
        """Make `wiring` current. Unchanged wiring keeps its tasks running."""
        old = self._rt
        if old is not None and old.wiring.raw == wiring.raw:
            return False
        new = _Runtime(self, wiring)
        self._rt = new
        self._tare = {}                    # a zero belongs to the channel it was taken on
        self._detail = "%d module(s), %d sensor channel(s)" % (
            len(new.workers), sum(1 for s in wiring.sensors.values() if s.assigned))
        if old is not None:
            old.stop()                     # its threads close their own tasks (outputs go low first)
        new.start()
        return True

    # -- wiring interface --------------------------------------------------
    def check_wiring(self, wiring, valve_ids, sensor_ids):
        parsed, errors = W.parse(wiring)
        if parsed is not None:
            return None
        more = " (and %d more)" % (len(errors) - 4) if len(errors) > 4 else ""
        return "; ".join(errors[:4]) + more

    def apply_wiring(self, wiring, valves, sensors):
        self._valves = dict(valves)
        self._sensor_ids = set(sensors)
        if wiring is not None:
            parsed, errors = W.parse(wiring)
            if parsed is None:
                return ["wiring not applied: " + "; ".join(errors[:3])]
            self._install(parsed)
        rt = self._rt
        if rt is None:
            return ["no wiring: nothing is wired, every channel reads invalid and no valve can be energized"]
        return rt.wiring.report(list(valves), sorted(sensors))

    def valve_wired(self, valve_id):
        rt = self._rt
        if rt is None:
            return False
        spec = rt.wiring.valves.get(valve_id)
        return spec is not None and spec.line is not None

    def arm_unavailable(self):
        rt = self._rt
        if rt is None:
            return "ARM refused: no wiring is loaded, so the ARM relay cannot be driven"
        if rt.wiring.arm_line is None:
            return "ARM refused: armLine is not assigned in the wiring, so the ARM relay cannot be driven"
        out = rt.out
        if out is None or out.state != "ok":
            return "ARM refused: the relay output module is %s%s" % (
                out.state if out is not None else "not configured", ": " + out.detail if out is not None and out.detail else "")
        return None

    @property
    def has_feedback(self):
        rt = self._rt
        return bool(rt is not None and rt.wiring.sensed_valves())

    # -- description -------------------------------------------------------
    def describe(self):
        """What the wiring names, until a bundle says what the stand is. Valve
        polarity and safe states are the stand config's, not the wiring's, so
        the valves here are assumed normally closed and safe closed: a command
        to OPEN energizes the relay. A bundle replaces all of this."""
        rt = self._rt
        if rt is None:
            return {"valves": [], "sensors": []}
        return {
            "valves": [{"id": vid, "safeState": "closed", "requiresArm": True, "momentary": False,
                        "momentaryMs": 1000} for vid in rt.wiring.valves],
            "sensors": list(rt.wiring.sensors),
        }

    def module_states(self):
        rt = self._rt
        if rt is None:
            return []
        out = []
        for mid in rt.wiring.module_order:
            mod = rt.wiring.modules[mid]
            w = rt.workers.get(mid)
            row = {"id": mid, "role": mod.role, "product": mod.product, "slot": mod.slot}
            if w is None:
                row.update({"state": "unassigned", "detail": "no channels assigned", "device": None})
            else:
                row.update({"state": w.state, "detail": w.detail, "device": w.device,
                            "channels": len(w.channels), "rateHz": w.actual_rate_hz,
                            "configuredRateHz": w.mod.rate_hz, "rateLimitHz": w.rate_limit_hz,
                            "configErrors": w.config_streak, "retryInS": w.retry_in_s, "reserveRetries": w.reserve_streak,
                            "reads": w.writes if isinstance(w, _DoWorker) else w.reads,
                            "restarts": w.restarts})
            out.append(row)
        return out

    def status(self):
        rt = self._rt
        mods = self.module_states()
        bad = [m for m in mods if m["state"] in ("error", "missing")]
        starting = [m for m in mods if m["state"] == "starting"]
        if rt is None:
            return {"connected": False, "detail": self._detail, "modules": []}
        if bad:
            detail = "; ".join("%s %s" % (m["id"], m["state"]) for m in bad)
        elif starting:
            detail = "starting: " + ", ".join(m["id"] for m in starting)
        else:
            detail = self._detail
        return {"connected": not bad and not starting, "detail": detail, "modules": mods}

    # -- inputs ------------------------------------------------------------
    def _raw(self, rt, spec):
        """(raw value in card units, age, why-not) of an assigned sensor."""
        mod = rt.wiring.modules.get(spec.module)
        if mod is None:
            return None, None, "wired to module %s, which is not in the module list" % spec.module
        w = rt.workers.get(spec.module)
        if w is None:
            return None, None, "module %s has no channels assigned" % spec.module
        value, age = w.snapshot(spec.channel)
        if value is None:
            if w.state == "missing":
                return None, None, "module %s missing: %s" % (mod.label(), w.detail)
            if w.state == "error":
                return None, None, "module %s failed: %s" % (mod.label(), w.detail)
            return None, None, "module %s starting" % mod.label()
        if age > mod.stale_s:
            why = "stale: no new sample for %.1f s" % age
            if w.state == "error":
                why += " (module failed: %s)" % w.detail
            return None, None, why
        return value, age, None

    def read_inputs(self):
        rt = self._rt
        known = set(self._sensor_ids)
        if rt is None:
            return Inputs(invalid=dict((s, "no wiring loaded") for s in known))
        known.update(rt.wiring.sensors)
        readings, invalid = {}, {}
        for sid in known:
            spec = rt.wiring.sensors.get(sid)
            if spec is None:
                invalid[sid] = "not in the wiring"
                continue
            if not spec.assigned:
                invalid[sid] = "not assigned in the wiring"
                continue
            raw, _age, why = self._raw(rt, spec)
            if why:
                invalid[sid] = why
                continue
            conv = CONVERT[rt.wiring.modules[spec.module].role]
            value, why = conv(raw, spec.meta)
            if why:
                invalid[sid] = why
                continue
            readings[sid] = value - self._tare.get(sid, 0.0)
        feedback = None
        if rt.wiring.sensed_valves():
            feedback = {}
            sense = rt.wiring.module_for("coilSense")
            w = rt.workers.get(sense.id) if sense is not None else None
            if w is not None:
                for v in rt.wiring.sensed_valves():
                    volts, age = w.snapshot(v.sense_channel)
                    if volts is not None and age <= sense.stale_s and math.isfinite(volts):
                        feedback[v.id] = volts / v.shunt_ohms
        return Inputs(readings=readings, invalid=invalid, feedback=feedback)

    # -- tare --------------------------------------------------------------
    def tare(self, ids, clear):
        """Zero sensors against their newest raw sample, in the card's own
        units, converted with no tare in it (taring twice lands in the same
        place). The offset is kept in engineering units. A channel that has no
        valid sample keeps the zero it had."""
        rt = self._rt
        tared, skipped = [], []
        for sid in ids:
            spec = rt.wiring.sensors.get(sid) if rt is not None else None
            if spec is None or not spec.assigned:
                skipped.append(sid)
                continue
            if clear:
                self._tare.pop(sid, None)
                tared.append(sid)
                continue
            raw, _age, why = self._raw(rt, spec)
            if why:
                skipped.append(sid)
                continue
            value, why = CONVERT[rt.wiring.modules[spec.module].role](raw, spec.meta)
            if why:
                skipped.append(sid)
                continue
            self._tare[sid] = value
            tared.append(sid)
        return tared, skipped

    def tare_status(self):
        rt = self._rt
        if rt is None:
            return {}
        return dict((sid, self._tare.get(sid, 0.0)) for sid, sp in rt.wiring.sensors.items() if sp.assigned)

    # -- outputs -----------------------------------------------------------
    def write_arm(self, armed):
        self._arm = bool(armed)
        self.arm_output = self._arm

    def write_outputs(self, outputs):
        """Build the line image and hand it to the output thread.

        A valve's line is Valve.energized(state) (which already knows normally
        open), and only while the ARM line is high: with the relay open no coil
        has power, and the lines are driven low to match. The arm line follows
        write_arm(); the dead-man line flips on every call, which is every scan."""
        rt = self._rt
        if rt is None or rt.out is None or self._stopping:
            return
        wiring = rt.wiring
        armed = self._arm
        image = {}
        for vid, spec in wiring.valves.items():
            if spec.line is None:
                continue
            state = outputs.get(vid)
            on = False
            if state is not None and armed:
                valve = self._valves.get(vid)
                on = valve.energized(state) if valve is not None else state == OPEN
            image[spec.line] = bool(on)
        if wiring.arm_line is not None:
            image[wiring.arm_line] = armed
        if wiring.deadman_line is not None:
            self._deadman = not self._deadman
            image[wiring.deadman_line] = self._deadman
        rt.out.post(image)
