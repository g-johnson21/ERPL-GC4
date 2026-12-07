import json
import time
import unittest

from controller import PROTO
from controller.link import Conn, Link, TELEMETRY_DEPTH, encode
from tests.helpers import Client, FakeClock, Stack


class FramingAndHelloTests(unittest.TestCase):
    def setUp(self):
        self.stack = Stack()
        self.clients = []

    def tearDown(self):
        for c in self.clients:
            c.close()
        self.stack.close()

    def client(self):
        c = Client(self.stack.port)
        self.clients.append(c)
        return c

    def test_hello_names_the_node_and_lists_only_real_caps(self):
        c = self.client()
        r = c.hello()
        self.assertTrue(r["ok"])
        res = r["result"]
        self.assertEqual(res["proto"], PROTO)
        self.assertEqual(res["node"], "gse")
        self.assertEqual(res["stand"], "Test")
        self.assertEqual(res["caps"], ["valves", "arm", "abort", "blocks", "bundle", "sequences", "scripts"])
        self.assertIs(res["armed"], False)
        self.assertIn("time", res)

    def test_two_messages_in_one_write_and_one_message_in_two_writes(self):
        c = self.client()
        c.send_raw(b'{"op":"hello","id":1,"args":{"proto":1,"role":"commander"}}\n{"op":"nope","id":2}\n')
        self.assertTrue(c.recv_until(lambda m: m.get("re") == 1)["ok"])
        r = c.recv_until(lambda m: m.get("re") == 2)
        self.assertFalse(r["ok"])
        part = b'{"op":"safe_all","id":3,"ar'
        c.send_raw(part)
        time.sleep(0.05)
        c.send_raw(b'gs":{}}\n')
        self.assertTrue(c.recv_until(lambda m: m.get("re") == 3)["ok"])

    def test_garbage_gets_an_error_not_a_dropped_connection(self):
        c = self.client()
        c.hello()
        c.send_raw(b"this is not json\n[1,2]\n")
        e1 = c.recv_until(lambda m: m.get("ok") is False)
        e2 = c.recv_until(lambda m: m.get("ok") is False)
        self.assertIn("JSON", e1["error"])
        self.assertIn("object", e2["error"])
        self.assertTrue(c.request("safe_all", rid=5)["ok"])

    def test_protocol_mismatch_is_refused_naming_both_versions(self):
        c = self.client()
        r = c.hello(proto=2)
        self.assertFalse(r["ok"])
        self.assertIn("proto 1", r["error"])
        self.assertIn("proto 2", r["error"])

    def test_anything_before_hello_is_refused(self):
        c = self.client()
        r = c.request("valve.set", {"valve": "SV-VENT", "state": "closed"})
        self.assertFalse(r["ok"])
        self.assertIn("hello", r["error"])

    def test_unknown_op_returns_ok_false_with_the_request_id(self):
        c = self.client()
        c.hello()
        r = c.request("bundle.upload", {}, rid=77)
        self.assertEqual(r["re"], 77)
        self.assertFalse(r["ok"])
        self.assertIn("unknown op", r["error"])

    def test_a_state_event_follows_the_hello(self):
        c = self.client()
        c.hello()
        st = c.recv_until(lambda m: m.get("ev") == "state")
        self.assertIsNotNone(st)
        self.assertIn("valves", st)

    def test_telemetry_reaches_a_connected_client(self):
        c = self.client()
        c.hello()
        t = c.recv_until(lambda m: m.get("ev") == "telemetry")
        self.assertEqual(t["readings"], {"PT1": 12.5})
        self.assertEqual(set(t["valves"]), {"SV-VENT", "SV-PRESS", "SV-IGN"})
        self.assertIn("hbAgeMs", t["link"])

    def test_valve_set_round_trip_returns_the_fresh_state_and_logs(self):
        c = self.client()
        c.hello()
        r = c.request("arm", {"armed": True})
        self.assertTrue(r["ok"])
        self.assertTrue(r["state"]["armed"])
        r = c.request("valve.set", {"valve": "SV-PRESS", "state": "open"}, rid=3, src="op@lap")
        self.assertTrue(r["ok"])
        self.assertEqual(r["state"]["valves"]["SV-PRESS"]["state"], "open")
        self.assertEqual(r["state"]["valves"]["SV-PRESS"]["src"], "op@lap")
        log = c.recv_until(lambda m: m.get("ev") == "log" and "SV-PRESS" in m["message"])
        self.assertEqual(log["src"], "op@lap")
        self.assertEqual(log["level"], "command")
        self.assertTrue(self.stack.io.writes[-1]["SV-PRESS"] == "open")

    def test_a_refused_valve_command_says_why(self):
        c = self.client()
        c.hello()
        r = c.request("valve.set", {"valve": "SV-PRESS", "state": "open"})
        self.assertFalse(r["ok"])
        self.assertIn("ARMED", r["error"])


class RoleTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.stack = Stack(clock=self.clock)
        self.clients = []

    def tearDown(self):
        for c in self.clients:
            c.close()
        self.stack.close()

    def client(self):
        c = Client(self.stack.port)
        self.clients.append(c)
        return c

    def test_a_second_commander_is_refused_while_the_first_one_heartbeats(self):
        a = self.client()
        self.assertTrue(a.hello()["ok"])
        a.send({"op": "hb"})
        b = self.client()
        r = b.hello()
        self.assertFalse(r["ok"])
        self.assertIn("commander", r["error"])

    def test_a_second_commander_takes_over_when_the_first_has_gone_quiet(self):
        a = self.client()
        self.assertTrue(a.hello()["ok"])
        self.clock.t += 3.0           # past the heartbeat-alive window, no hb sent
        b = self.client()
        self.assertTrue(b.hello()["ok"])
        # The stale connection was closed: reading it ends in EOF, not a timeout.
        a.sock.settimeout(1.0)
        eof = False
        for _ in range(50):
            try:
                if a.sock.recv(65536) == b"":
                    eof = True
                    break
            except OSError:
                eof = True
                break
        self.assertTrue(eof)
        self.assertTrue(b.request("safe_all")["ok"])

    def test_monitors_get_telemetry_but_cannot_command(self):
        cmd = self.client()
        cmd.hello()
        mon = self.client()
        self.assertTrue(mon.hello(role="monitor")["ok"])     # does not displace the commander
        self.assertIsNotNone(mon.recv_until(lambda m: m.get("ev") == "telemetry"))
        r = mon.request("valve.set", {"valve": "SV-VENT", "state": "closed"})
        self.assertFalse(r["ok"])
        self.assertIn("monitor", r["error"])
        self.assertEqual(self.stack.stand.outputs["SV-VENT"], "open")
        mon.send({"op": "hb"})                                # allowed, silently
        self.assertTrue(cmd.request("safe_all")["ok"])

    def test_hello_reports_heartbeat_age_in_telemetry(self):
        c = self.client()
        c.hello()
        c.send({"op": "hb"})
        t = c.recv_until(lambda m: m.get("ev") == "telemetry" and m["link"]["hbAgeMs"] is not None)
        self.assertIsNotNone(t)

    def test_a_wrong_token_is_refused(self):
        self.stack.close()
        self.stack = Stack(token="s3cret")
        c = self.client()
        self.assertFalse(c.hello(token="nope")["ok"])
        c2 = self.client()
        self.assertTrue(c2.hello(token="s3cret")["ok"])


class TelemetryQueueTests(unittest.TestCase):
    def test_conn_keeps_the_newest_frames_and_counts_the_ones_it_drops(self):
        conn = Conn(1, _NullSock(), ("x", 0))
        for i in range(TELEMETRY_DEPTH + 6):
            conn.put_telemetry({"seq": i})
        self.assertEqual(conn.dropped, 6)
        self.assertEqual([f["seq"] for f in conn.telemetry], list(range(6, TELEMETRY_DEPTH + 6)))

    def test_replies_are_never_dropped_and_go_out_before_telemetry(self):
        conn = Conn(1, _NullSock(), ("x", 0))
        conn.put_telemetry({"seq": 1})
        for i in range(100):
            conn.put_reliable({"re": i})
        out = [conn.next_out() for _ in range(101)]
        self.assertEqual([m["re"] for m in out[:100]], list(range(100)))
        self.assertEqual(out[100], {"seq": 1})

    def test_a_peer_that_never_reads_drops_telemetry_and_never_blocks_the_scan(self):
        """The scan-side calls must return at once however stuck the peer is."""
        stack = Stack()
        try:
            c = Client(stack.port)
            c.hello()
            # From here the client reads nothing at all. A 200 KB payload per
            # frame fills the kernel buffers within a few frames, which blocks
            # the writer thread in sendall().
            blob = "x" * 200000
            worst = 0.0
            t0 = time.monotonic()
            for i in range(400):
                a = time.monotonic()
                stack.link.telemetry({"ev": "telemetry", "seq": i, "blob": blob})
                worst = max(worst, time.monotonic() - a)
            total = time.monotonic() - t0
            self.assertLess(worst, 0.05, "a telemetry hand-off blocked for %.3f s" % worst)
            self.assertLess(total, 2.0)
            self.assertGreater(stack.link.info()["droppedFrames"], 100)
            # And the scan kept running meanwhile.
            n = stack.scan.timer.scans
            time.sleep(0.2)
            self.assertGreater(stack.scan.timer.scans, n + 10)
            c.close()
        finally:
            stack.close()


class _NullSock(object):
    def shutdown(self, *a):
        pass

    def close(self):
        pass


class EncodeTests(unittest.TestCase):
    def test_frames_are_one_line_of_compact_json(self):
        raw = encode({"a": 1, "b": [1, 2], "c": "é"})
        self.assertTrue(raw.endswith(b"\n"))
        self.assertEqual(raw.count(b"\n"), 1)
        self.assertEqual(json.loads(raw.decode("utf-8")), {"a": 1, "b": [1, 2], "c": "é"})


if __name__ == "__main__":
    unittest.main()
