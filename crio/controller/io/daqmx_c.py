"""A thin ctypes binding to the NI-DAQmx C library, standard library only.

Why this exists: the cRIO (NI Linux RT) has the NI-DAQmx C runtime but not the
`nidaqmx` Python package or numpy, and no internet to install them from. The
C library works from ctypes (measured on the club's cRIO-9047: enumeration,
task creation, reads and a digital-output write all succeeded), so the
controller talks to it directly and stays standard-library only.

Only what controller/io/daqmx.py and tools/daqmx_smoke.py use is bound. The
public surface is Daqmx (system queries, create_task) and Task. Everything is
plain Python in and out: lists of floats, strings, ints.

CONSTANTS
    Every constant below is taken from the official header
        C:\\Program Files (x86)\\National Instruments\\NI-DAQ\\DAQmx ANSI C Dev\\include\\NIDAQmx.h
    (NI-DAQmx installed on the development laptop) and checked against it by
    tests/test_daqmx_c.py whenever that file is present. Each line says the
    header macro it comes from. Function prototypes (argument types and
    order) were read from the same header.

ERRORS
    A negative return code raises DaqmxError, carrying `.code` and the text
    DAQmxGetExtendedErrorInfo gives (fetched immediately, on the calling
    thread, because the extended info belongs to the thread's last call). A
    positive code is a warning and is ignored.

THREADS
    DAQmx is thread-safe per task. daqmx.py gives each task to one thread.
"""
import ctypes

# ---- constants (NIDAQmx.h) ---------------------------------------------------
CFG_DEFAULT = -1             # DAQmx_Val_Cfg_Default
TERM_DIFFERENTIAL = 10106    # DAQmx_Val_Diff
UNITS_VOLTS = 10348          # DAQmx_Val_Volts
UNITS_AMPS = 10342           # DAQmx_Val_Amps
UNITS_DEG_F = 10144          # DAQmx_Val_DegF
UNITS_VOLTS_PER_VOLT = 15896 # DAQmx_Val_VoltsPerVolt
SHUNT_INTERNAL = 10200       # DAQmx_Val_Internal (shuntResistorLoc)
EXCIT_INTERNAL = 10200       # DAQmx_Val_Internal (voltageExcitSource)
CJC_BUILT_IN = 10200         # DAQmx_Val_BuiltIn
BRIDGE_FULL = 10182          # DAQmx_Val_FullBridge
GROUP_BY_CHANNEL = 0         # DAQmx_Val_GroupByChannel
LINES_CHAN_PER_LINE = 0      # DAQmx_Val_ChanPerLine
SAMPLE_CONTINUOUS = 10123    # DAQmx_Val_ContSamps
EDGE_RISING = 10280          # DAQmx_Val_Rising
READ_CURRENT_POSITION = 10425  # DAQmx_Val_CurrReadPos
ADC_HIGH_RESOLUTION = 10195  # DAQmx_Val_HighResolution
ADC_HIGH_SPEED = 14712       # DAQmx_Val_HighSpeed
AUTO_ZERO_NONE = 10230       # DAQmx_Val_None (DAQmx_AI_AutoZeroMode)
TASK_RESERVE = 4             # DAQmx_Val_Task_Reserve
TC_TYPES = {
    "J": 10072,              # DAQmx_Val_J_Type_TC
    "K": 10073,              # DAQmx_Val_K_Type_TC
    "N": 10077,              # DAQmx_Val_N_Type_TC
    "R": 10082,              # DAQmx_Val_R_Type_TC
    "S": 10085,              # DAQmx_Val_S_Type_TC
    "T": 10086,              # DAQmx_Val_T_Type_TC
    "B": 10047,              # DAQmx_Val_B_Type_TC
    "E": 10055,              # DAQmx_Val_E_Type_TC
}

# Error codes (NIDAQmx.h, DAQmxError...).
ERR_BUFFER_TOO_SMALL_FOR_STRING = -200228   # DAQmxErrorBufferTooSmallForString
ERR_SAMPLES_NO_LONGER_AVAILABLE = -200279   # DAQmxErrorSamplesNoLongerAvailable
ERR_NOT_SUPPORTED_IN_CONTEXT = -200452      # DAQmxErrorAttributeNotSupportedInTaskContext
ERR_SAMP_CLK_RATE_MUST_BE_SPECD = -201087   # DAQmxErrorSampClkRateMustBeSpecd
# Another task holds the resource. Seen once on the cRIO as -200022 on Mod1,
# gone a minute later with nothing of ours using DAQmx. All are "try again".
RESERVATION_CODES = frozenset((
    -200022,   # DAQmxErrorResourceAlreadyReserved
    -201352,   # DAQmxErrorReservationConflict
    -200597,   # DAQmxErrorLinesAlreadyReservedForOutput
    -200587,   # DAQmxErrorDigLinesReservedOrUnavailable
    -201162,   # DAQmxErrorPhysChanReservedForOutputWhenDesiredForInput
    -201163,   # DAQmxErrorPhysChanReservedForInputWhenDesiredForOutput
))

# Errors that fail IDENTICALLY every time the task is built: retrying at once
# only repeats them (measured: -200332 on a 14-channel NI 9208 asked for 100 Hz,
# rebuilt about 22 times in 2 minutes). Anything not here, and not a reservation,
# is treated as transient (a buffer overrun, a device that went away, a dead read).
# ERR_NOT_SUPPORTED_IN_CONTEXT only reaches the worker's failure path from a
# REQUIRED setting: the best-effort ones are swallowed by _try_set.
ERR_SAMP_RATE_TOO_HIGH = -200332            # DAQmxErrorSampRateTooHigh
CONFIGURATION_CODES = frozenset((
    -200332,   # DAQmxErrorSampRateTooHigh
    -200331,   # DAQmxErrorSampRateTooLow
    -200452,   # DAQmxErrorAttributeNotSupportedInTaskContext
    -201087,   # DAQmxErrorSampClkRateMustBeSpecd
    -201093,   # DAQmxErrorSampClkRateInvalid
    -200660,   # DAQmxErrorSampClkRateUnavailable
    -200081,   # DAQmxErrorSampleRateNumChansConvertPeriodCombo
    -200170,   # DAQmxErrorPhysicalChanDoesNotExist
    -200087,   # DAQmxErrorInvalidChannel
    -200461,   # DAQmxErrorInvalidChanName
    -200050,   # DAQmxErrorInvalidChannelNameInList
    -201237,   # DAQmxErrorInvalidPhysChanName
    -200430,   # DAQmxErrorInvalidPhysChanType
    -200099,   # DAQmxErrorPhysicalChannelNotSpecified
    -200077,   # DAQmxErrorInvalidAttributeValue
    -201398,   # DAQmxErrorInvalidAttributeValuePossiblyDueToOtherAttributeValues
    -200220,   # DAQmxErrorInvalidDeviceID
    -200207,   # DAQmxErrorInvalidDeviceIDInList
))

LIB_NAMES = ("libnidaqmx.so.1", "libnidaqmx.so")


class DaqmxUnavailable(Exception):
    """The NI-DAQmx C library cannot be loaded on this machine."""


class DaqmxError(Exception):
    def __init__(self, code, message=""):
        self.code = int(code)
        self.message = (message or "").strip()
        Exception.__init__(self, "DAQmx error %d%s" % (self.code, ": " + self.message if self.message else ""))


def is_reservation_error(exc):
    return isinstance(exc, DaqmxError) and exc.code in RESERVATION_CODES


def is_configuration_error(exc):
    """True for an error that will repeat identically until the configuration changes."""
    return isinstance(exc, DaqmxError) and exc.code in CONFIGURATION_CODES


# ---- prototypes ----------------------------------------------------------------
_H = ctypes.c_void_p
_I32 = ctypes.c_int32
_U32 = ctypes.c_uint32
_U64 = ctypes.c_uint64
_F64 = ctypes.c_double
_STR = ctypes.c_char_p
_PROTOTYPES = {
    "DAQmxGetSysDevNames": [ctypes.c_char_p, _U32],
    "DAQmxGetDevProductType": [_STR, ctypes.c_char_p, _U32],
    "DAQmxGetDevCompactRIOSlotNum": [_STR, ctypes.POINTER(_U32)],
    "DAQmxGetDevDOLines": [_STR, ctypes.c_char_p, _U32],
    "DAQmxGetDevAIPhysicalChans": [_STR, ctypes.c_char_p, _U32],
    "DAQmxCreateTask": [_STR, ctypes.POINTER(_H)],
    "DAQmxClearTask": [_H],
    "DAQmxStartTask": [_H],
    "DAQmxStopTask": [_H],
    "DAQmxTaskControl": [_H, _I32],
    "DAQmxCreateAICurrentChan": [_H, _STR, _STR, _I32, _F64, _F64, _I32, _I32, _F64, _STR],
    "DAQmxCreateAIVoltageChan": [_H, _STR, _STR, _I32, _F64, _F64, _I32, _STR],
    "DAQmxCreateAIThrmcplChan": [_H, _STR, _STR, _F64, _F64, _I32, _I32, _I32, _F64, _STR],
    "DAQmxCreateAIBridgeChan": [_H, _STR, _STR, _F64, _F64, _I32, _I32, _I32, _F64, _F64, _STR],
    "DAQmxCreateDOChan": [_H, _STR, _STR, _I32],
    "DAQmxCfgSampClkTiming": [_H, _STR, _F64, _I32, _I32, _U64],
    "DAQmxReadAnalogF64": [_H, _I32, _F64, _U32, ctypes.POINTER(_F64), _U32, ctypes.POINTER(_I32), ctypes.c_void_p],
    "DAQmxWriteDigitalLines": [_H, _I32, _U32, _F64, _U32, ctypes.POINTER(ctypes.c_uint8),
                               ctypes.POINTER(_I32), ctypes.c_void_p],
    "DAQmxGetExtendedErrorInfo": [ctypes.c_char_p, _U32],
    "DAQmxGetReadAvailSampPerChan": [_H, ctypes.POINTER(_U32)],
    "DAQmxGetSampClkRate": [_H, ctypes.POINTER(_F64)],
    "DAQmxGetSampClkMaxRate": [_H, ctypes.POINTER(_F64)],
    "DAQmxSetBufInputBufSize": [_H, _U32],
    "DAQmxSetReadRelativeTo": [_H, _I32],
    "DAQmxSetReadOffset": [_H, _I32],
    "DAQmxSetAIADCTimingMode": [_H, _STR, _I32],
    "DAQmxSetAIFilterEnable": [_H, _STR, _U32],
    "DAQmxSetAIAutoZeroMode": [_H, _STR, _I32],
}

FUNCTIONS = tuple(sorted(_PROTOTYPES))


def _b(text):
    return text.encode("ascii") if isinstance(text, str) else text


class Daqmx(object):
    """The library, with prototypes declared. `lib` is a ctypes CDLL (or, in
    tests, an object with the same attributes)."""

    def __init__(self, lib):
        self._lib = lib
        for name, argtypes in _PROTOTYPES.items():
            fn = getattr(lib, name)
            fn.argtypes = argtypes
            fn.restype = _I32

    # -- plumbing ----------------------------------------------------------
    def _call(self, name, *args):
        rc = getattr(self._lib, name)(*args)
        if rc < 0:
            raise DaqmxError(rc, self._extended_error())
        return rc

    def _extended_error(self):
        try:
            buf = ctypes.create_string_buffer(2048)
            self._lib.DAQmxGetExtendedErrorInfo(buf, 2048)
            return buf.value.decode("utf-8", "replace")
        except Exception:
            return ""

    def _string(self, name, *pre):
        """A string getter into a buffer, grown once if it was too small."""
        for size in (2048, 65536):
            buf = ctypes.create_string_buffer(size)
            try:
                self._call(name, *(pre + (buf, size)))
            except DaqmxError as exc:
                if exc.code == ERR_BUFFER_TOO_SMALL_FOR_STRING and size < 65536:
                    continue
                raise
            return buf.value.decode("utf-8", "replace")
        return ""

    @staticmethod
    def _split(text):
        return [p.strip() for p in text.split(",") if p.strip()]

    # -- system and device queries ------------------------------------------
    def device_names(self):
        return self._split(self._string("DAQmxGetSysDevNames"))

    def product_type(self, device):
        return self._string("DAQmxGetDevProductType", _b(device))

    def slot_number(self, device):
        """The cRIO slot of a module, or None (the chassis, or not a cRIO module)."""
        out = _U32(0)
        try:
            self._call("DAQmxGetDevCompactRIOSlotNum", _b(device), ctypes.byref(out))
        except DaqmxError:
            return None
        return int(out.value)

    def do_lines(self, device):
        return self._split(self._string("DAQmxGetDevDOLines", _b(device)))

    def ai_channels(self, device):
        return self._split(self._string("DAQmxGetDevAIPhysicalChans", _b(device)))

    def create_task(self, name=""):
        handle = _H()
        self._call("DAQmxCreateTask", _b(name), ctypes.byref(handle))
        return Task(self, handle)


class Task(object):
    """One DAQmx task. Channels are added one physical channel at a time."""

    def __init__(self, api, handle):
        self._api = api
        self._handle = handle
        self.channel_names = []
        self.n_do = 0
        self._bufs = {}

    def _c(self, name, *args):
        if self._handle is None:
            raise DaqmxError(-200088, "the task is closed")
        return self._api._call(name, self._handle, *args)

    def _added(self, physical):
        self.channel_names.append(physical)

    # -- channels ------------------------------------------------------------
    def add_ai_current(self, physical, min_val, max_val):
        """Current channel, internal shunt (NI 9208)."""
        self._c("DAQmxCreateAICurrentChan", _b(physical), b"", CFG_DEFAULT, min_val, max_val,
                UNITS_AMPS, SHUNT_INTERNAL, 0.0, None)
        self._added(physical)

    def add_ai_voltage_diff(self, physical, min_val, max_val):
        """Differential voltage channel (NI 9205)."""
        self._c("DAQmxCreateAIVoltageChan", _b(physical), b"", TERM_DIFFERENTIAL, min_val, max_val,
                UNITS_VOLTS, None)
        self._added(physical)

    def add_ai_thrmcpl(self, physical, min_val, max_val, tc_type="K", cjc_val=77.0):
        """Thermocouple channel in degF with the module's built-in CJC (NI 9211)."""
        self._c("DAQmxCreateAIThrmcplChan", _b(physical), b"", min_val, max_val, UNITS_DEG_F,
                TC_TYPES[tc_type], CJC_BUILT_IN, cjc_val, None)
        self._added(physical)

    def add_ai_bridge(self, physical, min_val, max_val, excitation_v, bridge_ohms):
        """Full-bridge channel in V/V, internal excitation (NI 9237)."""
        self._c("DAQmxCreateAIBridgeChan", _b(physical), b"", min_val, max_val, UNITS_VOLTS_PER_VOLT,
                BRIDGE_FULL, EXCIT_INTERNAL, excitation_v, bridge_ohms, None)
        self._added(physical)

    def add_do_line(self, physical):
        """One digital output line as its own channel."""
        self._c("DAQmxCreateDOChan", _b(physical), b"", LINES_CHAN_PER_LINE)
        self._added(physical)
        self.n_do += 1

    # -- timing, buffer, tuning ------------------------------------------------
    def cfg_samp_clk(self, rate_hz, samps_per_chan):
        """Continuous acquisition on the internal clock."""
        self._c("DAQmxCfgSampClkTiming", b"", float(rate_hz), EDGE_RISING, SAMPLE_CONTINUOUS,
                int(samps_per_chan))

    def set_input_buf_size(self, samples):
        self._c("DAQmxSetBufInputBufSize", int(samples))

    def set_read_from_current_position(self):
        self._c("DAQmxSetReadRelativeTo", READ_CURRENT_POSITION)

    def set_read_offset(self, offset):
        self._c("DAQmxSetReadOffset", int(offset))

    def _all(self):
        return _b(",".join(self.channel_names))

    def set_adc_timing_mode(self, mode):
        """All channels (the mode must match across a device)."""
        self._c("DAQmxSetAIADCTimingMode", self._all(), int(mode))

    def set_filter_enable(self, enabled):
        self._c("DAQmxSetAIFilterEnable", self._all(), 1 if enabled else 0)

    def set_auto_zero_none(self, physical):
        self._c("DAQmxSetAIAutoZeroMode", _b(physical), AUTO_ZERO_NONE)

    # -- state -----------------------------------------------------------------
    def reserve(self):
        """Take the task's hardware now, so a conflict shows up here and not on the first write."""
        self._c("DAQmxTaskControl", TASK_RESERVE)

    def start(self):
        self._c("DAQmxStartTask")

    def stop(self):
        self._c("DAQmxStopTask")

    def close(self):
        """DAQmxClearTask (stops it too). Safe to call twice."""
        handle, self._handle = self._handle, None
        if handle is not None:
            self._api._call("DAQmxClearTask", handle)

    @property
    def avail_samp_per_chan(self):
        out = _U32(0)
        self._c("DAQmxGetReadAvailSampPerChan", ctypes.byref(out))
        return int(out.value)

    @property
    def samp_clk_rate(self):
        out = _F64(0.0)
        self._c("DAQmxGetSampClkRate", ctypes.byref(out))
        return float(out.value)

    @property
    def samp_clk_max_rate(self):
        """The fastest per-channel rate the device can sample the task's CURRENT
        channels at (DAQmxGetSampClkMaxRate). It falls as channels are added."""
        out = _F64(0.0)
        self._c("DAQmxGetSampClkMaxRate", ctypes.byref(out))
        return float(out.value)

    # -- data ----------------------------------------------------------------
    def read(self, n, timeout):
        """n samples from every channel: [[ch0 samples], [ch1 samples], ...]."""
        nch = len(self.channel_names)
        size = n * nch
        buf = self._bufs.get(size)
        if buf is None:
            buf = self._bufs[size] = (_F64 * size)()
        got = _I32(0)
        self._c("DAQmxReadAnalogF64", int(n), float(timeout), GROUP_BY_CHANNEL, buf, size,
                ctypes.byref(got), None)
        count = got.value
        if count != n and nch > 1:
            # A short read with several channels makes the group-by-channel
            # layout ambiguous; refuse rather than guess. (n never exceeds what
            # avail_samp_per_chan said, so this is not expected.)
            raise DaqmxError(-1, "short read: %d of %d samples per channel" % (count, n))
        return [list(buf[i * n:i * n + count]) for i in range(nch)]

    def write_lines(self, values, timeout=1.0):
        """One sample to every DO channel, one bool per channel, on an on-demand task."""
        if len(values) != self.n_do:
            raise DaqmxError(-1, "write of %d values to %d lines" % (len(values), self.n_do))
        arr = (ctypes.c_uint8 * len(values))(*[1 if v else 0 for v in values])
        written = _I32(0)
        self._c("DAQmxWriteDigitalLines", 1, 1, float(timeout), GROUP_BY_CHANNEL, arr,
                ctypes.byref(written), None)


# ---- loading ---------------------------------------------------------------------
_binding = None


def load_library():
    last = None
    for name in LIB_NAMES:
        try:
            return Daqmx(ctypes.CDLL(name))
        except OSError as exc:
            last = exc
    raise DaqmxUnavailable("the NI-DAQmx C library (%s) cannot be loaded: %s" % (" or ".join(LIB_NAMES), last))


def api():
    """The loaded binding. Raises DaqmxUnavailable when the library is not there."""
    global _binding
    if _binding is None:
        _binding = load_library()
    return _binding


def install(binding):
    """Replace the binding (tests install a fake). Returns the previous one."""
    global _binding
    previous, _binding = _binding, binding
    return previous
