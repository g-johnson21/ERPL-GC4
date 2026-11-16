import json
import socket
import threading
import time
import unittest

from controller.io import plant as plant_mod
from controller.io.plant import PlantIO


class FakePlant(object):
    """Just enough of plant-server.js's protocol to drive PlantIO."""

    def __init__(self, frames_before_hello=0):
        self.frames_before_hello = frames_before_hello
        self.srv = socket.socket()
        self.srv.bind(("127.0.0.1", 0))
        self.srv.listen(1)
        self.port = self.srv.getsockname()[1]
        self.images = []
        self.args = []
        self.conn = None
        self.f = None
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        self.conn, _ = self.srv.accept()
        self.f = self.conn.makefile("rb")
        for line in self.f:
            msg = json.loads(line)
            if msg["op"] == "hello":
                for _ in range(self.frames_before_hello):
                    self.send({"ev": "readings", "t": 0.0, "readings": {"PT1": 1.0}})
                self.send({"re": msg["id"], "ok": True, "result": {
                    "plant": "fake", "sensors": ["PT1", "PT2"],
                    "valves": [{"id": "V1", "safeState": "closed"}]}})
            elif msg["op"] == "valves":
                self.images.append(msg["args"]["valves"])
                self.args.append(msg["args"])
                self.args.append(msg["args"])
            elif msg["op"] == "sim.set":
                self.send({"re": msg["id"], "ok": True, "name": "Hand valve", "state": msg["args"]["state"]})

    def send(self, obj):
        self.conn.sendall((json.dumps(obj) + "\n").encode())

    def close(self):
        for s in (self.conn, self.srv):
            try:
                s.shutdown(socket.SHUT_RDWR)   # makefile() holds a reference: close() alone leaves it open
            except Exception:
                pass
            try:
                s.close()
            except Exception:
                pass


class HelloRaceTests(unittest.TestCase):
    def test_frames_ahead_of_the_hello_reply_are_skipped_not_taken_for_a_refusal(self):
        plant = FakePlant(frames_before_hello=3)
        io = PlantIO("127.0.0.1", plant.port)
        try:
            io.start()
            self.assertEqual(io.describe()["sensors"], ["PT1", "PT2"])
        finally:
            io.stop()
            plant.close()


class PlantIOTests(unittest.TestCase):
    def setUp(self):
        self.plant = FakePlant()
        self.io = PlantIO("127.0.0.1", self.plant.port)
        self.io.start()

    def tearDown(self):
        self.io.stop()
        self.plant.close()

    def wait(self, cond, timeout=2.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if cond():
                return True
            time.sleep(0.01)
        return False

    def test_describe_comes_from_the_plant(self):
        d = self.io.describe()
        self.assertEqual(d["sensors"], ["PT1", "PT2"])
        self.assertEqual(d["valves"][0]["id"], "V1")

    def test_readings_arrive_and_null_means_invalid(self):
        self.plant.send({"ev": "readings", "t": 1.0, "readings": {"PT1": 5.5, "PT2": None},
                         "sim": {"manual": {}}})
        self.assertTrue(self.wait(lambda: self.io.read_inputs().readings))
        inp = self.io.read_inputs()
        self.assertEqual(inp.readings, {"PT1": 5.5})
        self.assertIn("PT2", inp.invalid)
        self.assertEqual(inp.extra, {"sim": {"manual": {}}})

    def test_no_data_yet_and_stale_data_are_invalid_not_frozen(self):
        inp = self.io.read_inputs()
        self.assertEqual(inp.readings, {})
        self.assertEqual(set(inp.invalid), {"PT1", "PT2"})
        self.plant.send({"ev": "readings", "t": 1.0, "readings": {"PT1": 1.0, "PT2": 2.0}})
        self.assertTrue(self.wait(lambda: self.io.read_inputs().readings))
        old = plant_mod.STALE_S
        plant_mod.STALE_S = 0.05
        try:
            time.sleep(0.15)
            inp = self.io.read_inputs()
            self.assertEqual(inp.readings, {})
            self.assertIn("no data", inp.invalid["PT1"])
        finally:
            plant_mod.STALE_S = old

    def test_the_output_image_is_sent_when_it_changes_and_never_blocks(self):
        t0 = time.monotonic()
        self.io.write_outputs({"V1": "open"})
        self.assertLess(time.monotonic() - t0, 0.05)
        self.assertTrue(self.wait(lambda: {"V1": "open"} in self.plant.images))

    def test_the_arm_relay_is_written_with_the_image_and_defaults_to_open(self):
        self.io.write_arm(False)
        self.io.write_outputs({"V1": "open"})
        self.assertTrue(self.wait(lambda: {"valves": {"V1": "open"}, "arm": False} in self.plant.args))
        self.io.write_arm(True)
        self.io.write_outputs({"V1": "open"})
        self.assertTrue(self.wait(lambda: {"valves": {"V1": "open"}, "arm": True} in self.plant.args))

    def test_with_the_relay_open_the_coil_current_is_zero_whatever_the_image_says(self):
        old = plant_mod.COIL_RISE_S
        plant_mod.COIL_RISE_S = 0.0
        try:
            self.io.write_arm(True)
            self.io.write_outputs({"V1": "open"})
            self.assertEqual(self.io.read_inputs().feedback, {"V1": plant_mod.COIL_A})
            self.io.write_arm(False)
            self.io.write_outputs({"V1": "open"})            # the image still says energized
            self.assertEqual(self.io.read_inputs().feedback, {"V1": 0.0})
            self.io.sim_feedback({"valve": "V1", "amps": 0.4})
            self.assertEqual(self.io.read_inputs().feedback, {"V1": 0.0}, "no power, no current, even a forced one")
        finally:
            plant_mod.COIL_RISE_S = old

    def test_disarming_a_stand_on_the_plant_backend_raises_no_feedback_fault(self):
        from controller.stand import Stand, Valve
        from tests.helpers import FakeClock
        clock = FakeClock()
        io = self.io
        io.clock = clock
        stand = Stand([Valve("V1", "closed")], clock, lambda: 0, io=io)
        stand.set_armed(True, "op", clock())
        self.assertTrue(stand.gate("V1", "open", "op", clock())[0])

        def scans(seconds):
            for _ in range(int(seconds / 0.01)):
                clock.t += 0.01
                stand.safety(clock(), {}, 0.0, io.read_inputs().feedback)
                io.write_arm(stand.armed)
                io.write_outputs(stand.outputs)
        scans(1.0)
        self.assertTrue(stand.fb["V1"]["energized"])
        stand.set_armed(False, "op", clock())
        self.assertEqual(stand.outputs["V1"], "closed")
        stand.drain_events()
        scans(2.0)
        self.assertIsNone(stand.fb["V1"]["fault"])
        self.assertFalse(stand.fb["V1"]["energized"])
        self.assertEqual(stand.fb["V1"]["amps"], 0.0)
        self.assertFalse([e for e in stand.drain_events() if "FEEDBACK FAULT" in e.get("message", "")])

    def test_sim_set_round_trips(self):
        ok, err, extra = self.io.sim_set({"id": "B2", "state": "open"})
        self.assertTrue(ok)
        self.assertEqual(extra, {"name": "Hand valve", "state": "open"})

    def test_losing_the_plant_marks_every_sensor_invalid(self):
        self.plant.close()
        self.assertTrue(self.wait(lambda: not self.io.status()["connected"]))
        self.assertIn("link down", self.io.read_inputs().invalid["PT1"])


if __name__ == "__main__":
    unittest.main()
