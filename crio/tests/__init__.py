
# Windows sleeps in ~15.6 ms steps by default, which stretches every short
# wait in the threaded I/O tests (test_daqmx.py) several-fold. Ask for 1 ms.
# Test-run speed only; the controller runs on Linux and needs nothing like it.
import sys as _sys
if _sys.platform == "win32":
    try:
        import ctypes as _ctypes
        _ctypes.windll.winmm.timeBeginPeriod(1)
    except Exception:
        pass
