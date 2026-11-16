"""Comms in a separate process (controller/comms.py): the boundary, the
supervisor, and shutdown. The spawn-heavy cases share stacks to keep the
suite's runtime down."""
import ctypes
import json
import os
import pickle
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from controller import comms as comms_mod
from controller.blackbox import BlackBox
from controller.comms import CommsProcess, Outbound
from controller.scan import Scan
from controller.stand import Stand
from tests.helpers import Client, RecordingIO, make_valves

CRIO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def wait_for(pred, timeout=5.0, step=0.02):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(step)
    return pred()


def pid_alive(pid):
    if sys.platform == "win32":
        # os.kill(pid, 0) would TERMINATE the process on Windows.
        h = ctypes.windll.kernel32.OpenProcess(0x1000, 0, pid)
        if not h:
            return False
        code = ctypes.c_ulong()
        ctypes.windll.kernel32.GetExitCodeProcess(h, ctypes.byref(code))
        ctypes.windll.kernel32.CloseHandle(h)
        return code.value == 259
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


class OutboundTests(unittest.TestCase):
    """The scan's end of the pipe, against a pipe that does not drain."""

    def setUp(self):
        self.gate = threading.Event()
        self.got = []
        self.out = None

    def tearDown(self):
        self.gate.set()
        if self.out:
            self.out.close()

    def blocked_send(self, data):
        self.gate.wait(10)
        self.got.append(pickle.loads(data))

    def test_telemetry_never_blocks_the_caller_and_newest_wins(self):
        self.out = Outbound(self.blocked_send)
        self.out.start()
        t0 = time.perf_counter()
        for i in range(20000):
            self.out.put_telemetry({"seq": i})
        elapsed = time.perf_counter() - t0
        self.assertLess(elapsed, 1.0, "put_telemetry waited on the stuck pipe")
        self.gate.set()
        self.assertTrue(wait_for(lambda: self.got and self.got[-1] == ("tel", {"seq": 19999})))
        # Every frame is either delivered or counted as dropped.
        self.assertEqual(len(self.got) + self.out.telemetry_dropped, 20000)
        self.assertGreater(self.out.telemetry_dropped, 19000)
        seqs = [m[1]["seq"] for m in self.got]
        self.assertEqual(seqs, sorted(seqs))

    def test_reliable_queue_is_bounded_and_keeps_order(self):
        self.out = Outbound(self.blocked_send, max_reliable=50)
        self.out.start()
        accepted = [i for i in range(200) if self.out.put_reliable(("reply", 1, {"n": i}))]
        # One may be in the sender's hands, 50 waiting; nothing past that.
        self.assertLessEqual(len(accepted), 51)
        self.assertGreaterEqual(len(accepted), 50)
        self.assertEqual(accepted, list(range(len(accepted))), "an early message was dropped to make room")
        self.assertTrue(self.out.overflowed)
        self.assertEqual(self.out.reliable_overflows, 200 - len(accepted))
        self.assertLessEqual(self.out.pending(), 50)
        self.gate.set()
        self.assertTrue(wait_for(lambda: len(self.got) == len(accepted)))
        self.assertEqual([m[2]["n"] for m in self.got], accepted)

    def test_reliable_goes_before_telemetry(self):
        self.out = Outbound(self.blocked_send)
        self.out.start()
        self.out.put_reliable(("event", 0))       # taken by the sender, which then blocks
        self.assertTrue(wait_for(lambda: self.out.pending() == 0))
        self.out.put_telemetry({"seq": 1})
        self.out.put_reliable(("event", 1))
        self.gate.set()
        self.assertTrue(wait_for(lambda: len(self.got) == 3))
        self.assertEqual([m[0] for m in self.got], ["event", "event", "tel"])

    def test_an_unpicklable_message_is_dropped_and_counted_not_fatal(self):
        self.gate.set()
        self.out = Outbound(self.blocked_send)
        self.out.start()
        self.out.put_reliable(("event", lambda: None))
        self.out.put_reliable(("event", "fine"))
        self.assertTrue(wait_for(lambda: self.got == [("event", "fine")]))
        self.assertEqual(self.out.encode_errors, 1)

    def test_a_broken_pipe_marks_it_failed(self):
        def send(_):
            raise OSError("gone")
        self.out = Outbound(send)
        self.out.start()
        self.out.put_reliable(("event", 1))
        self.assertTrue(wait_for(lambda: self.out.failed))


class ProcStack(object):
    """Stand + Scan here, the TCP server in a comms process."""

    def __init__(self, worker_ops=None, log_dir=None, status_extra=None, blackbox=None, **comms_kw):
        self.stand = Stand(make_valves(), time.monotonic, time.time)
        self.io = RecordingIO(readings={"PT1": 12.5})
        self.logged = []
        real_log = self.stand.log
        self.stand.log = lambda level, message, src="controller": (self.logged.append((level, message, src)),
                                                                   real_log(level, message, src))
        extra = status_extra or {}
        self.comms = CommsProcess(
            {"node": "gse", "stand_name": "Test", "caps": list(Stand.caps), "host": "127.0.0.1",
             "port": 0, "log_dir": log_dir},
            status=lambda: dict({"armed": self.stand.armed}, **extra),
            worker_ops=worker_ops, **comms_kw)
        self.scan = Scan(self.io, self.stand, self.comms.inbox, self.comms, hz=200, telemetry_hz=100,
                         link_info=self.comms.info, blackbox=blackbox)
        self.scan.comms_notes = self.comms.drain_notes
        self.stop = threading.Event()
        self.port = self.comms.start()
        self.thread = threading.Thread(target=self.scan.run, args=(self.stop,), daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        self.thread.join(2)
        self.comms.stop()


class ProcessBoundaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.logdir = tempfile.mkdtemp()
        with open(os.path.join(cls.logdir, "bb_20240101_000000.csv"), "w", newline="\n") as f:
            f.write("t,time\n1,2\n")
        cls.sim_calls = []

        def sim_set(args):
            cls.sim_calls.append((args, threading.current_thread().name))
            if args.get("boom"):
                raise RuntimeError("plant exploded")
            return True, None, {"echo": args}

        cls.stack = ProcStack(worker_ops={"sim.set": sim_set}, log_dir=cls.logdir,
                              status_extra={"rt": {"sched": "off: test"}})

    @classmethod
    def tearDownClass(cls):
        cls.stack.close()
        shutil.rmtree(cls.logdir, ignore_errors=True)

    def setUp(self):
        self.clients = []

    def tearDown(self):
        for c in self.clients:
            c.close()

    def client(self):
        c = Client(self.stack.port)
        self.clients.append(c)
        return c

    def test_hello_state_telemetry_and_rt_cross_the_process_boundary(self):
        c = self.client()
        r = c.hello()
        self.assertTrue(r["ok"])
        self.assertEqual(r["result"]["node"], "gse")
        self.assertEqual(r["result"]["stand"], "Test")
        self.assertEqual(r["result"]["caps"], list(Stand.caps))
        st = c.recv_until(lambda m: m.get("ev") == "state")
        self.assertIsNotNone(st, "no state after hello: the _hello request or its reply was lost")
        t1 = c.recv_until(lambda m: m.get("ev") == "telemetry")
        t2 = c.recv_until(lambda m: m.get("ev") == "telemetry")
        self.assertGreater(t2["seq"], t1["seq"])
        self.assertEqual(t1["readings"], {"PT1": 12.5})
        self.assertEqual(t1["link"]["comms"]["mode"], "process")

    def test_replies_come_back_in_request_order_and_events_reach_every_peer(self):
        cmd, mon = self.client(), self.client()
        cmd.hello()
        mon.hello(role="monitor")
        for i in range(40):
            cmd.send({"op": "safe_all", "id": 100 + i, "src": "t", "args": {}})
        seen = []
        while len(seen) < 40:
            m = cmd.recv_until(lambda m: "re" in m and m["re"] is not None and m["re"] >= 100)
            self.assertIsNotNone(m)
            self.assertTrue(m["ok"])
            seen.append(m["re"])
        self.assertEqual(seen, list(range(100, 140)))
        # A change of state is an event for everyone, not just the asker.
        self.assertTrue(cmd.request("arm", {"armed": True}, rid=300)["ok"])
        self.assertIsNotNone(mon.recv_until(lambda m: m.get("ev") == "state" and m.get("armed") is True))
        self.assertTrue(cmd.request("arm", {"armed": False}, rid=301)["ok"])

    def test_a_monitor_cannot_send_and_unknown_ops_are_the_scans_answer(self):
        mon = self.client()
        mon.hello(role="monitor")
        self.assertFalse(mon.request("safe_all", rid=5)["ok"])
        cmd = self.client()
        cmd.hello()
        r = cmd.request("no.such.op", rid=6)
        self.assertFalse(r["ok"])
        self.assertIn("unknown op", r["error"])

    def test_log_ops_run_in_the_comms_process_from_the_log_directory(self):
        c = self.client()
        c.hello()
        r = c.request("log.list", rid=20)
        self.assertTrue(r["ok"])
        self.assertEqual([f["name"] for f in r["files"]], ["bb_20240101_000000.csv"])
        r = c.request("log.fetch", {"name": "bb_20240101_000000.csv"}, rid=21)
        self.assertTrue(r["ok"])
        self.assertEqual(r["data"], "t,time\n1,2\n")
        r = c.request("log.fetch", {"name": "../secret"}, rid=22)
        self.assertFalse(r["ok"])

    def test_sim_ops_run_on_a_worker_thread_not_the_scan(self):
        c = self.client()
        c.hello()
        r = c.request("sim.set", {"x": 1}, rid=30)
        self.assertTrue(r["ok"])
        self.assertEqual(r["echo"], {"x": 1})
        args, thread = self.sim_calls[-1]
        self.assertTrue(thread.startswith("comms-worker"), thread)
        self.assertNotEqual(thread, self.stack.thread.name)
        r = c.request("sim.set", {"boom": True}, rid=31)
        self.assertFalse(r["ok"])
        self.assertIn("plant exploded", r["error"])
        mon = self.client()
        mon.hello(role="monitor")
        self.assertFalse(mon.request("sim.set", {"x": 2}, rid=32)["ok"])

    def test_the_commander_heartbeat_reaches_the_scan_and_stops_when_it_leaves(self):
        c = self.client()
        c.hello()
        c.send({"op": "hb"})
        self.assertTrue(wait_for(lambda: (self.stack.comms.info()["hbAgeMs"] or 1e9) < 500))
        a = self.stack.comms.info()["hbAgeMs"]
        time.sleep(0.2)
        # Extrapolated on the scan's clock between messages.
        self.assertGreater(self.stack.comms.info()["hbAgeMs"], a)
        c.close()
        self.assertTrue(wait_for(lambda: self.stack.comms.info()["hbAgeMs"] is None))

    def test_the_scan_does_not_wait_for_a_peer_that_never_reads(self):
        c = self.client()
        c.hello()                         # and never reads again
        s0 = self.stack.scan.timer.scans
        time.sleep(0.5)
        self.assertGreater(self.stack.scan.timer.scans - s0, 60)


class CommsDeathTests(unittest.TestCase):
    def test_the_scan_survives_the_comms_process_dying_and_it_comes_back(self):
        logdir = tempfile.mkdtemp()
        bb = BlackBox(logdir)
        bb.start()
        stack = ProcStack(blackbox=bb, backoff=(1.5, 1.5))
        stack.stand.link_loss.update(afterMs=400, disarmAfterMs=900)
        c = Client(stack.port)
        try:
            c.hello()
            c.send({"op": "hb"})
            self.assertTrue(c.request("arm", {"armed": True}, rid=9)["ok"])
            wait_for(lambda: stack.comms.info()["hbAgeMs"] is not None)
            old_pid = stack.comms.pid
            writes = len(stack.io.writes)
            scans = stack.scan.timer.scans
            stack.comms._gen.proc.kill()                       # the comms process dies

            # The scan keeps scanning and writing outputs...
            self.assertTrue(wait_for(lambda: any("comms process" in m for _, m, _ in stack.logged), 3))
            time.sleep(0.4)
            self.assertGreater(stack.scan.timer.scans - scans, 40)
            self.assertGreater(len(stack.io.writes) - writes, 40)
            # ...heartbeats stopped, so the age only grows and the link-loss
            # policy (not comms) disarms the stand...
            self.assertIsNotNone(stack.comms.info()["hbAgeMs"])
            self.assertTrue(wait_for(lambda: not stack.stand.armed, 3), "link-loss did not take over")
            # ...and the death is in the log, with its reason.
            death = [m for _, m, _ in stack.logged if "comms process" in m][0]
            self.assertIn("exited", death)
            self.assertIn("restarting", death)

            # After the back-off a new process listens on the same port.
            self.assertTrue(wait_for(lambda: stack.comms.restarts == 1, 8))
            self.assertNotEqual(stack.comms.pid, old_pid)
            self.assertFalse(pid_alive(old_pid))
            self.assertEqual(stack.comms.port, stack.port)
            c2 = Client(stack.port)
            try:
                self.assertTrue(c2.hello()["ok"])
                self.assertIsNotNone(c2.recv_until(lambda m: m.get("ev") == "telemetry"))
                self.assertTrue(c2.request("safe_all", rid=3)["ok"])
            finally:
                c2.close()

            # A child that stops reading (the reliable bound) is replaced too.
            stack.comms._gen.out.overflowed = True
            self.assertTrue(wait_for(lambda: stack.comms.restarts == 2, 8))
            self.assertTrue(any("stopped reading" in m for _, m, _ in stack.logged))
        finally:
            c.close()
            stack.close()
            bb.stop()
        text = ""
        for n in os.listdir(logdir):
            with open(os.path.join(logdir, n)) as f:
                text += f.read()
        shutil.rmtree(logdir, ignore_errors=True)
        self.assertIn("comms process", text, "the death never reached the black box")


class ShutdownTests(unittest.TestCase):
    """No comms process may outlive the controller, however it ends."""

    def spawn(self):
        kw = {}
        if sys.platform == "win32":
            kw["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        proc = subprocess.Popen(
            [sys.executable, "-u", "-m", "controller", "--io", "null", "--comms", "process",
             "--listen-port", "0", "--scan-hz", "50", "--exit-on-stdin-eof"],
            cwd=CRIO_DIR, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **kw)
        box = queue.Queue()
        threading.Thread(target=lambda: box.put(proc.stdout.readline()), daemon=True).start()
        return proc, box

    def ready(self, proc, box):
        line = box.get(timeout=20)
        info = json.loads(line.decode("utf-8"))
        self.assertTrue(info["ready"])
        self.assertEqual(info["comms"], "process")
        self.assertTrue(pid_alive(info["commsPid"]))
        return info["commsPid"]

    def test_comms_process_ends_with_the_controller_on_every_path(self):
        cases = ["stdin", "terminate", "hard"]
        if sys.platform != "win32":
            cases.append("sigint")
        procs = dict((name, self.spawn()) for name in cases)
        pids = dict((name, self.ready(*procs[name])) for name in cases)
        try:
            procs["stdin"][0].stdin.close()                       # --exit-on-stdin-eof
            if sys.platform == "win32":
                procs["terminate"][0].send_signal(signal.CTRL_BREAK_EVENT)
            else:
                procs["terminate"][0].send_signal(signal.SIGTERM)
            if "sigint" in procs:
                procs["sigint"][0].send_signal(signal.SIGINT)
            procs["hard"][0].kill()                               # no chance to clean up
            for name in cases:
                proc = procs[name][0]
                proc.wait(timeout=10)
                if name != "hard":
                    self.assertEqual(proc.returncode, 0, name)
            for name in cases:
                self.assertTrue(wait_for(lambda: not pid_alive(pids[name]), 8),
                                "comms process left behind after: " + name)
        finally:
            for proc, _ in procs.values():
                if proc.poll() is None:
                    proc.kill()
                for s in (proc.stdin, proc.stdout):
                    try:
                        s.close()
                    except OSError:
                        pass
            for pid in pids.values():
                if pid_alive(pid):
                    if sys.platform == "win32":
                        subprocess.call(["taskkill", "/F", "/PID", str(pid)], stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL)
                    else:
                        os.kill(pid, signal.SIGKILL)


if __name__ == "__main__":
    unittest.main()
