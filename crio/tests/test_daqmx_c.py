"""The ctypes binding (controller/io/daqmx_c.py) against a fake CDLL: prototypes,
error mapping, string getters, array layout. No library, no hardware."""
import ctypes
import os
import re
import unittest

from controller.io import daqmx_c
from controller.io.daqmx_c import DaqmxError

HEADER = r"C:\Program Files (x86)\National Instruments\NI-DAQ\DAQmx ANSI C Dev\include\NIDAQmx.h"


class _Fn(object):
    def __init__(self, lib, name):
        self.lib, self.name = lib, name
        self.argtypes = None
        self.restype = None

    def __call__(self, *args):
        self.lib.calls.append((self.name, args))
        impl = self.lib.impl.get(self.name)
        return impl(*args) if impl else 0


class FakeLib(object):
    """Stands in for ctypes.CDLL: any attribute is a function that records its calls."""

    def __init__(self, **impl):
        self.impl = impl
        self.calls = []
        self._fns = {}

    def __getattr__(self, name):
        if name.startswith("DAQmx"):
            return self._fns.setdefault(name, _Fn(self, name))
        raise AttributeError(name)

    def names(self):
        return [n for n, _a in self.calls]


def put_string(buf, text):
    buf.value = text.encode()


class BindingCase(unittest.TestCase):
    def test_every_function_gets_argtypes_and_a_32_bit_restype(self):
        lib = FakeLib()
        daqmx_c.Daqmx(lib)
        for name in daqmx_c.FUNCTIONS:
            fn = getattr(lib, name)
            self.assertIsNotNone(fn.argtypes, name)
            self.assertIs(fn.restype, ctypes.c_int32, name)
        self.assertIn("DAQmxGetExtendedErrorInfo", daqmx_c.FUNCTIONS)
        self.assertIn("DAQmxWriteDigitalLines", daqmx_c.FUNCTIONS)

    def test_a_negative_code_becomes_an_exception_carrying_the_code_and_the_driver_text(self):
        def create(name, handle):
            return -200220

        def ext(buf, size):
            put_string(buf, "Device identifier is invalid.\nDevice: Mod9")
            return 0
        api = daqmx_c.Daqmx(FakeLib(DAQmxCreateTask=create, DAQmxGetExtendedErrorInfo=ext))
        with self.assertRaises(DaqmxError) as cm:
            api.create_task("t")
        self.assertEqual(cm.exception.code, -200220)
        self.assertIn("Device identifier is invalid", str(cm.exception))
        self.assertIn("-200220", str(cm.exception))
        self.assertFalse(daqmx_c.is_reservation_error(cm.exception))

    def test_a_positive_code_is_a_warning_not_an_error(self):
        api = daqmx_c.Daqmx(FakeLib(DAQmxCreateTask=lambda name, handle: 200010))
        api.create_task("")

    def test_an_error_text_that_cannot_be_fetched_still_raises_with_the_code(self):
        def boom(buf, size):
            raise OSError("no")
        api = daqmx_c.Daqmx(FakeLib(DAQmxCreateTask=lambda n, h: -200022, DAQmxGetExtendedErrorInfo=boom))
        with self.assertRaises(DaqmxError) as cm:
            api.create_task("")
        self.assertEqual(cm.exception.code, -200022)
        self.assertTrue(daqmx_c.is_reservation_error(cm.exception))

    def test_reservation_codes_are_recognised(self):
        for code in (-200022, -201352, -200597, -200587):
            self.assertTrue(daqmx_c.is_reservation_error(DaqmxError(code)), code)
        self.assertFalse(daqmx_c.is_reservation_error(DaqmxError(-200279)))
        self.assertFalse(daqmx_c.is_reservation_error(RuntimeError("x")))

    def test_configuration_errors_are_told_from_transient_ones(self):
        for code in (-200332, -200452, -200170, -200077):
            self.assertTrue(daqmx_c.is_configuration_error(DaqmxError(code)), code)
        for code in (-200279, -200324, -200022, -200088, -200000):
            self.assertFalse(daqmx_c.is_configuration_error(DaqmxError(code)), code)
        self.assertFalse(daqmx_c.is_configuration_error(RuntimeError("x")))
        self.assertFalse(daqmx_c.CONFIGURATION_CODES & daqmx_c.RESERVATION_CODES)

    def test_the_max_rate_is_read_per_channel_for_the_current_channels(self):
        def max_rate(handle, out):
            out._obj.value = 500.0 / 14
            return 0
        lib = FakeLib(DAQmxGetSampClkMaxRate=max_rate)
        task = daqmx_c.Daqmx(lib).create_task("")
        self.assertAlmostEqual(task.samp_clk_max_rate, 500.0 / 14)
        self.assertIn("DAQmxGetSampClkMaxRate", daqmx_c.FUNCTIONS)

    def test_a_failing_max_rate_query_raises_with_its_code(self):
        task = daqmx_c.Daqmx(FakeLib(DAQmxGetSampClkMaxRate=lambda h, out: -200452)).create_task("")
        with self.assertRaises(DaqmxError) as cm:
            task.samp_clk_max_rate
        self.assertEqual(cm.exception.code, -200452)

    def test_enumeration_parses_names_product_types_and_slots(self):
        products = {b"cRIO1": "cRIO-9047", b"Mod1": "NI 9476", b"Mod2": "NI 9205 (DSUB)"}
        slots = {b"Mod1": 1, b"Mod2": 2}

        def names(buf, size):
            put_string(buf, "cRIO1, Mod1, Mod2")
            return 0

        def product(dev, buf, size):
            put_string(buf, products[dev])
            return 0

        def slot(dev, out):
            if dev not in slots:
                return -200220                     # the chassis has no slot
            out._obj.value = slots[dev]
            return 0
        api = daqmx_c.Daqmx(FakeLib(DAQmxGetSysDevNames=names, DAQmxGetDevProductType=product,
                                    DAQmxGetDevCompactRIOSlotNum=slot))
        self.assertEqual(api.device_names(), ["cRIO1", "Mod1", "Mod2"])
        self.assertEqual([api.product_type(n) for n in api.device_names()],
                         ["cRIO-9047", "NI 9476", "NI 9205 (DSUB)"])
        self.assertEqual([api.slot_number(n) for n in api.device_names()], [None, 1, 2])

    def test_a_string_getter_retries_once_with_a_bigger_buffer(self):
        sizes = []

        def lines(dev, buf, size):
            sizes.append(size)
            if size < 10000:
                return daqmx_c.ERR_BUFFER_TOO_SMALL_FOR_STRING
            put_string(buf, ",".join("Mod1/port0/line%d" % i for i in range(32)))
            return 0
        api = daqmx_c.Daqmx(FakeLib(DAQmxGetDevDOLines=lines))
        got = api.do_lines("Mod1")
        self.assertEqual(len(got), 32)
        self.assertEqual(len(sizes), 2)
        self.assertGreater(sizes[1], sizes[0])

    def test_channels_are_created_with_the_arguments_the_hardware_accepted(self):
        lib = FakeLib()
        api = daqmx_c.Daqmx(lib)
        task = api.create_task("")
        task.add_ai_current("Mod3/ai0", -0.022, 0.022)
        task.add_ai_voltage_diff("Mod2/ai0", -1.0, 1.0)
        task.add_ai_thrmcpl("Mod5/ai0", -100.0, 500.0, "K", 25.0)
        by_name = dict((n, a) for n, a in lib.calls)
        cur = by_name["DAQmxCreateAICurrentChan"]
        self.assertEqual((cur[1], cur[3], cur[6], cur[7]), (b"Mod3/ai0", -1, 10342, 10200))
        volt = by_name["DAQmxCreateAIVoltageChan"]
        self.assertEqual((volt[1], volt[3], volt[6]), (b"Mod2/ai0", 10106, 10348))
        tc = by_name["DAQmxCreateAIThrmcplChan"]
        self.assertEqual((tc[1], tc[5], tc[6], tc[7]), (b"Mod5/ai0", 10144, 10073, 10200))
        self.assertEqual(task.channel_names, ["Mod3/ai0", "Mod2/ai0", "Mod5/ai0"])

    def test_read_returns_one_row_per_channel_in_group_by_channel_order(self):
        def read(handle, n, timeout, fill, data, size, got, reserved):
            self.assertEqual(fill, daqmx_c.GROUP_BY_CHANNEL)
            self.assertEqual(size, 2 * n)
            for ch in range(2):
                for k in range(n):
                    data[ch * n + k] = ch * 10 + k
            got._obj.value = n
            return 0
        api = daqmx_c.Daqmx(FakeLib(DAQmxReadAnalogF64=read))
        task = api.create_task("")
        task.add_ai_current("Mod3/ai0", -0.022, 0.022)
        task.add_ai_current("Mod3/ai1", -0.022, 0.022)
        self.assertEqual(task.read(3, 0.5), [[0.0, 1.0, 2.0], [10.0, 11.0, 12.0]])

    def test_a_short_multichannel_read_is_refused_not_misparsed(self):
        def read(handle, n, timeout, fill, data, size, got, reserved):
            got._obj.value = n - 1
            return 0
        api = daqmx_c.Daqmx(FakeLib(DAQmxReadAnalogF64=read))
        task = api.create_task("")
        task.add_ai_current("Mod3/ai0", -0.022, 0.022)
        task.add_ai_current("Mod3/ai1", -0.022, 0.022)
        with self.assertRaises(DaqmxError):
            task.read(4, 0.5)

    def test_write_lines_sends_one_byte_per_line_with_autostart(self):
        seen = []

        def write(handle, n, auto, timeout, layout, arr, written, reserved):
            seen.append((n, auto, timeout, layout, list(arr)))
            written._obj.value = 1
            return 0
        api = daqmx_c.Daqmx(FakeLib(DAQmxWriteDigitalLines=write))
        task = api.create_task("")
        task.add_do_line("Mod1/port0/line0")
        task.add_do_line("Mod1/port0/line5")
        task.write_lines([True, False], 2.0)
        self.assertEqual(seen, [(1, 1, 2.0, 0, [1, 0])])
        with self.assertRaises(DaqmxError):
            task.write_lines([True])

    def test_close_clears_once_and_a_closed_task_refuses_calls(self):
        lib = FakeLib()
        task = daqmx_c.Daqmx(lib).create_task("")
        task.close()
        task.close()
        self.assertEqual(lib.names().count("DAQmxClearTask"), 1)
        with self.assertRaises(DaqmxError):
            task.start()

    def test_reserve_uses_the_reserve_action(self):
        lib = FakeLib()
        daqmx_c.Daqmx(lib).create_task("").reserve()
        self.assertEqual([a for n, a in lib.calls if n == "DAQmxTaskControl"][0][1], 4)

    def test_an_unloadable_library_says_so(self):
        import unittest.mock as mock
        with mock.patch.object(daqmx_c.ctypes, "CDLL", side_effect=OSError("cannot open shared object file")):
            with self.assertRaises(daqmx_c.DaqmxUnavailable) as cm:
                daqmx_c.load_library()
        self.assertIn("libnidaqmx.so.1", str(cm.exception))


class HeaderCase(unittest.TestCase):
    """The constants against the official header, when this machine has it."""

    def test_constants_match_NIDAQmx_h(self):
        if not os.path.exists(HEADER):
            self.skipTest("NIDAQmx.h is not on this machine")
        with open(HEADER, encoding="latin-1") as f:
            text = f.read()

        def macro(name):
            m = re.search(r"^#define\s+%s\s+\(?(-?\d+)\)?" % re.escape(name), text, re.M)
            self.assertIsNotNone(m, name)
            return int(m.group(1))
        pairs = {
            "CFG_DEFAULT": "DAQmx_Val_Cfg_Default", "TERM_DIFFERENTIAL": "DAQmx_Val_Diff",
            "UNITS_VOLTS": "DAQmx_Val_Volts", "UNITS_AMPS": "DAQmx_Val_Amps", "UNITS_DEG_F": "DAQmx_Val_DegF",
            "UNITS_VOLTS_PER_VOLT": "DAQmx_Val_VoltsPerVolt", "SHUNT_INTERNAL": "DAQmx_Val_Internal",
            "EXCIT_INTERNAL": "DAQmx_Val_Internal", "CJC_BUILT_IN": "DAQmx_Val_BuiltIn",
            "BRIDGE_FULL": "DAQmx_Val_FullBridge", "GROUP_BY_CHANNEL": "DAQmx_Val_GroupByChannel",
            "LINES_CHAN_PER_LINE": "DAQmx_Val_ChanPerLine", "SAMPLE_CONTINUOUS": "DAQmx_Val_ContSamps",
            "EDGE_RISING": "DAQmx_Val_Rising", "READ_CURRENT_POSITION": "DAQmx_Val_CurrReadPos",
            "ADC_HIGH_RESOLUTION": "DAQmx_Val_HighResolution", "ADC_HIGH_SPEED": "DAQmx_Val_HighSpeed",
            "AUTO_ZERO_NONE": "DAQmx_Val_None", "TASK_RESERVE": "DAQmx_Val_Task_Reserve",
            "ERR_BUFFER_TOO_SMALL_FOR_STRING": "DAQmxErrorBufferTooSmallForString",
            "ERR_SAMPLES_NO_LONGER_AVAILABLE": "DAQmxErrorSamplesNoLongerAvailable",
            "ERR_NOT_SUPPORTED_IN_CONTEXT": "DAQmxErrorAttributeNotSupportedInTaskContext",
            "ERR_SAMP_CLK_RATE_MUST_BE_SPECD": "DAQmxErrorSampClkRateMustBeSpecd",
        }
        for mine, theirs in pairs.items():
            self.assertEqual(getattr(daqmx_c, mine), macro(theirs), mine)
        for letter, value in daqmx_c.TC_TYPES.items():
            self.assertEqual(value, macro("DAQmx_Val_%s_Type_TC" % letter), letter)
        reserved = ("DAQmxErrorResourceAlreadyReserved", "DAQmxErrorReservationConflict",
                    "DAQmxErrorLinesAlreadyReservedForOutput", "DAQmxErrorDigLinesReservedOrUnavailable",
                    "DAQmxErrorPhysChanReservedForOutputWhenDesiredForInput",
                    "DAQmxErrorPhysChanReservedForInputWhenDesiredForOutput")
        self.assertEqual(sorted(daqmx_c.RESERVATION_CODES), sorted(macro(n) for n in reserved))
        config = ("DAQmxErrorSampRateTooHigh", "DAQmxErrorSampRateTooLow",
                  "DAQmxErrorAttributeNotSupportedInTaskContext", "DAQmxErrorSampClkRateMustBeSpecd",
                  "DAQmxErrorSampClkRateInvalid", "DAQmxErrorSampClkRateUnavailable",
                  "DAQmxErrorSampleRateNumChansConvertPeriodCombo", "DAQmxErrorPhysicalChanDoesNotExist",
                  "DAQmxErrorInvalidChannel", "DAQmxErrorInvalidChanName", "DAQmxErrorInvalidChannelNameInList",
                  "DAQmxErrorInvalidPhysChanName", "DAQmxErrorInvalidPhysChanType",
                  "DAQmxErrorPhysicalChannelNotSpecified", "DAQmxErrorInvalidAttributeValue",
                  "DAQmxErrorInvalidAttributeValuePossiblyDueToOtherAttributeValues",
                  "DAQmxErrorInvalidDeviceID", "DAQmxErrorInvalidDeviceIDInList")
        self.assertEqual(sorted(daqmx_c.CONFIGURATION_CODES), sorted(macro(n) for n in config))
        self.assertEqual(daqmx_c.ERR_SAMP_RATE_TOO_HIGH, macro("DAQmxErrorSampRateTooHigh"))
        # Every function the binding declares exists in the header.
        for fn in daqmx_c.FUNCTIONS:
            self.assertRegex(text, r"__CFUNC\s+%s\s*\(" % fn, fn)


if __name__ == "__main__":
    unittest.main()
