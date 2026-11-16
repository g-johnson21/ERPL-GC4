"""A fake of the DAQmx C binding (controller/io/daqmx_c.py), for the tests only.

It models the binding's surface: a set of devices (name -> product type and
cRIO slot), tasks that record how they were built, analog reads that return
[channel][sample] rows like the real binding, digital writes that land in
`Fake.lines`, and the failures the tests need (a module that is not there, a
read that raises, a read that is slow, a task that cannot be reserved).

    fake = Fake()
    fake.add_device("Mod3", "NI 9208", slot=3)
    fake.set_value("Mod3", 0, 0.012)               # ai0 reads 12 mA
    with fake.installed():
        ...                                          # daqmx_c.api() gives the fake

A device may be given an aggregate rate limit (`max_aggregate`, S/s shared by
its channels, like the NI 9208's 500): the task then answers samp_clk_max_rate
with limit / channels and cfg_samp_clk raises -200332 above it.

What it does NOT model is anything the real library does that the controller
could be relying on without us knowing: that is what the bench is for.
"""
import contextlib
import threading
import time

from controller.io import daqmx_c
from controller.io.daqmx_c import DaqmxError


class DaqError(DaqmxError):
    """A DaqmxError the tests raise with a plain message (code -200000 unless given)."""

    def __init__(self, message, code=-200000):
        DaqmxError.__init__(self, code, message)


class Task(object):
    def __init__(self, fake):
        self.fake = fake
        self.device = None
        self.channel_names = []
        self.kinds = []
        self.params = []                      # per channel: the dict of what it was added with
        self.n_do = 0
        self.started = False
        self.closed = False
        self.reserved = False
        self.rate = None
        self.input_buf_size = 0
        self.read_from_current = None
        self.read_offset = None
        self.props = {}                       # property name -> value (task-wide)
        self.auto_zero = []
        self.written = []
        fake.tasks.append(self)

    # -- channels ----------------------------------------------------------
    def _add(self, kind, physical, **kw):
        self._live()
        device = physical.split("/")[0]
        self.fake._need(device)
        self.device = device
        self.channel_names.append(physical)
        self.kinds.append(kind)
        kw["physical"] = physical
        self.params.append(kw)

    @property
    def kind(self):
        return self.kinds[0] if self.kinds else None

    def add_ai_current(self, physical, min_val, max_val):
        self._add("ai_current", physical, min_val=min_val, max_val=max_val)

    def add_ai_voltage_diff(self, physical, min_val, max_val):
        self._add("ai_voltage", physical, min_val=min_val, max_val=max_val, terminal="DIFFERENTIAL")

    def add_ai_thrmcpl(self, physical, min_val, max_val, tc_type="K", cjc_val=77.0):
        self._add("ai_thrmcpl", physical, min_val=min_val, max_val=max_val, tc_type=tc_type)

    def add_ai_bridge(self, physical, min_val, max_val, excitation_v, bridge_ohms):
        self._add("ai_bridge", physical, min_val=min_val, max_val=max_val,
                  excitation_v=excitation_v, bridge_ohms=bridge_ohms)

    def add_do_line(self, physical):
        self._add("do", physical)
        self.n_do += 1

    # -- timing and tuning ---------------------------------------------------
    def cfg_samp_clk(self, rate_hz, samps_per_chan):
        self._live()
        if self.kind == "ai_thrmcpl":
            raise DaqError("the NI 9211 has no sample clock (cfg_samp_clk must not be called)")
        agg = self.fake.max_aggregate.get(self.device)
        if agg is not None and rate_hz * len(self.channel_names) > agg * (1 + 1e-9):
            raise DaqmxError(-200332, "Specified sample rate is higher than the fastest rate supported "
                                      "by the device. Device: %s" % self.device)
        self.rate = rate_hz
        self.fake.timing_calls.append((self.device, rate_hz))

    def _prop(self, name, value):
        self._live()
        if name in self.fake.unsupported:
            raise DaqError("property %s is not supported by this device" % name, -200452)
        self.props[name] = value

    def set_input_buf_size(self, samples):
        self._prop("input_buf_size", samples)
        self.input_buf_size = samples

    def set_read_from_current_position(self):
        self._prop("read_from_current", True)
        self.read_from_current = True

    def set_read_offset(self, offset):
        self._prop("read_offset", offset)
        self.read_offset = offset

    def set_adc_timing_mode(self, mode):
        self._prop("ai_adc_timing_mode", mode)

    def set_filter_enable(self, enabled):
        self._prop("ai_filter_enable", enabled)

    def set_auto_zero_none(self, physical):
        self._prop("ai_auto_zero_mode", physical)
        self.auto_zero.append(physical)

    # -- state -----------------------------------------------------------------
    def _live(self):
        if self.closed:
            raise DaqError("task is closed", -200088)

    def _check_reservation(self):
        if self.device in self.fake.reserved_by_other:
            self.fake.reservation_attempts.append(self.device)
            raise DaqmxError(-200022, "Resource requested by this task has already been reserved by a "
                                      "different task. Device: %s" % self.device)

    def reserve(self):
        self._live()
        self._check_reservation()
        self.reserved = True

    def start(self):
        self._live()
        self._check_reservation()
        self.started = True

    def stop(self):
        self.started = False

    def close(self):
        self.closed = True
        self.started = False

    @property
    def avail_samp_per_chan(self):
        self._live()
        return self.fake.avail if self.started else 0

    @property
    def samp_clk_rate(self):
        coerce = self.fake.coerce.get(self.device)
        return coerce if coerce else self.rate

    @property
    def samp_clk_max_rate(self):
        """Per-channel maximum for the channels added so far: the device's aggregate / channels."""
        self._live()
        fake = self.fake
        if self.device in fake.max_rate_unsupported:
            raise DaqError("property DAQmx_SampClk_MaxRate is not supported by this device", -200452)
        agg = fake.max_aggregate.get(self.device)
        if agg is None:
            return 1e6
        return agg / max(1, len(self.channel_names))

    # -- data ----------------------------------------------------------------
    def read(self, n, timeout):
        self._live()
        fake = self.fake
        fake._maybe_fail(self.device, "read")
        if self.kind == "ai_thrmcpl" and fake.tc_delay:
            time.sleep(fake.tc_delay)
        fake.reads.append((self.device, n))
        rows = []
        for name in self.channel_names:
            index = int(name.rsplit("ai", 1)[1])
            rows.append([fake.value(self.device, index)] * n)
        return rows

    def write_lines(self, values, timeout=1.0):
        self._live()
        fake = self.fake
        self._check_reservation()
        fake._maybe_fail(self.device, "write")
        if len(values) != self.n_do:
            raise DaqError("write of %d values to %d lines" % (len(values), self.n_do))
        with fake.lock:
            for name, v in zip(self.channel_names, values):
                line = int(name.rsplit("line", 1)[1])
                fake.lines[(self.device, line)] = bool(v)
            fake.write_log.append(dict(((d, l), v) for (d, l), v in fake.lines.items()))
        self.written.append(list(values))


class Fake(object):
    """Stands in for daqmx_c.Daqmx."""

    def __init__(self):
        self.devices = {}          # name -> (product type, slot)
        self.values = {}           # (device, channel) -> value in card units
        self.lines = {}            # (device, line) -> bool, as last written
        self.write_log = []        # a snapshot of `lines` after every write
        self.tasks = []
        self.reads = []
        self.timing_calls = []
        self.read_errors = {}      # device -> Exception to raise on read
        self.write_errors = {}
        self.unsupported = set()   # property names that raise when set
        self.coerce = {}           # device -> rate the module coerces to
        self.max_aggregate = {}    # device -> total samples/s across its channels (-200332 beyond it)
        self.max_rate_unsupported = set()   # devices whose DAQmxGetSampClkMaxRate raises
        self.reserved_by_other = set()   # devices whose resources another task holds (-200022)
        self.reservation_attempts = []
        self.avail = 5             # samples ready per channel on every pass
        self.tc_delay = 0.0        # seconds a 9211 read takes
        self.scan_error = None
        self.lock = threading.Lock()

    # -- set up ------------------------------------------------------------
    def add_device(self, name, product_type, slot=None):
        self.devices[name] = (product_type, slot)

    def set_value(self, device, channel, value):
        self.values[(device, channel)] = value

    def value(self, device, channel):
        v = self.values.get((device, channel), 0.0)
        return v() if callable(v) else v

    def line(self, device, line):
        return self.lines.get((device, line))

    def tasks_of(self, device):
        return [t for t in self.tasks if t.device == device]

    def open_tasks(self, device):
        return [t for t in self.tasks_of(device) if not t.closed]

    # -- the binding surface -------------------------------------------------
    def device_names(self):
        if self.scan_error:
            raise DaqmxError(-200000, self.scan_error)
        return list(self.devices)

    def product_type(self, device):
        self._need(device)
        return self.devices[device][0]

    def slot_number(self, device):
        self._need(device)
        return self.devices[device][1]

    def ai_channels(self, device):
        self._need(device)
        n = {"9208": 16, "9205": 32, "9211": 4, "9237": 4}.get(self._model(device), 0)
        return ["%s/ai%d" % (device, i) for i in range(n)]

    def do_lines(self, device):
        self._need(device)
        n = 32 if self._model(device) == "9476" else 0
        return ["%s/port0/line%d" % (device, i) for i in range(n)]

    def _model(self, device):
        for word in self.devices[device][0].split():
            if word.isdigit():
                return word
        return ""

    def create_task(self, name=""):
        return Task(self)

    # -- internals ---------------------------------------------------------
    def _need(self, device):
        if device not in self.devices:
            raise DaqmxError(-200220, "Device identifier is invalid: %s" % device)

    def _maybe_fail(self, device, what):
        err = (self.read_errors if what == "read" else self.write_errors).get(device)
        if err is not None:
            raise err

    @contextlib.contextmanager
    def installed(self):
        """Make daqmx_c.api() give this fake, for the duration."""
        previous = daqmx_c.install(self)
        try:
            yield self
        finally:
            daqmx_c.install(previous)
