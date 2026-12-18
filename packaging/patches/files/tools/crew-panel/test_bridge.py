"""Tests for the panel's half of hiring.

    python -m unittest test_bridge -v

Covers bridge.py against a stub HTTP server standing in for the in-server
bridge, and the two panel.py routes that carry a hire. The game server is never
started; what is proved here is that the panel discovers the bridge, sends the
right thing, and stays useful when the bridge is not there.

The service's own half is tested by ``node test_bridge_service.js``.
"""

import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import panel
from bridge import Bridge, default_handshake_path


class StubBridgeHandler(BaseHTTPRequestHandler):
    """Stands in for _secondary/crewPanel/server.js. Records what it is sent."""

    token = "test-token"
    identify_as_bridge = True
    received = []
    context_payload = {"ok": True, "catalog": [], "pilots": []}
    hire_payload = {"success": True, "message": "#1 commissioned.", "command": "/hireling hire crew venture_crew"}
    hire_status = 200

    def _authorized(self):
        return self.headers.get("Authorization") == "Bearer {}".format(self.token)

    def do_GET(self):  # noqa: N802
        # /health is unauthenticated in the real service, which is what makes it
        # usable as a liveness probe when the token has gone missing.
        if self.path == "/health":
            self._send(200, {"ok": True} if not self.identify_as_bridge
                       else {"ok": True, "service": "crewPanelBridge"})
            return
        if not self._authorized():
            self._send(401, {"ok": False, "error": "bad or missing bridge token"})
            return
        if self.path == "/context":
            self._send(200, self.context_payload)
        else:
            self._send(404, {"ok": False, "error": "no such route"})

    def do_POST(self):  # noqa: N802
        if not self._authorized():
            self._send(401, {"ok": False, "error": "bad or missing bridge token"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        type(self).received.append((self.path, body))
        self._send(self.hire_status, self.hire_payload)

    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):  # noqa: A002
        pass


class BridgeTestCase(unittest.TestCase):
    """A live stub bridge plus a handshake file pointing at it."""

    @classmethod
    def setUpClass(cls):
        cls.stub = ThreadingHTTPServer(("127.0.0.1", 0), StubBridgeHandler)
        cls.stub_port = cls.stub.server_address[1]
        cls.thread = threading.Thread(target=cls.stub.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.stub.shutdown()
        cls.stub.server_close()

    def setUp(self):
        StubBridgeHandler.received = []
        StubBridgeHandler.hire_status = 200
        self.workdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.workdir.cleanup)
        self.handshake_path = os.path.join(self.workdir.name, "bridge.json")

    def write_handshake(self, **overrides):
        payload = {
            "host": "127.0.0.1",
            "port": self.stub_port,
            "token": StubBridgeHandler.token,
            "pid": 1234,
            "startedAtMs": 0,
        }
        payload.update(overrides)
        with open(self.handshake_path, "w", encoding="utf-8") as stream:
            json.dump(payload, stream)
        return payload


class HandshakeDiscoveryTests(unittest.TestCase):
    def test_handshake_sits_in_local_beside_the_game_store(self):
        db = os.path.join("G:", os.sep, "tree", "_local", "gameStore", "gamestore.sqlite")
        expected = os.path.join("G:", os.sep, "tree", "_local", "crewPanel", "bridge.json")
        self.assertEqual(default_handshake_path(db), expected)

    def test_an_unusual_db_path_still_yields_a_path(self):
        # It will not exist, which the panel reports as "offline" -- much better
        # than raising while the read-only half of the panel is working fine.
        self.assertTrue(default_handshake_path("scratch.sqlite").endswith("bridge.json"))


class OfflineTests(BridgeTestCase):
    def test_a_missing_handshake_reads_as_offline_not_as_an_error(self):
        # probe_port=None because this machine may well have a real bridge up on
        # the default port, and that would send the answer down the other branch.
        answer = Bridge(self.handshake_path, probe_port=None).context()
        self.assertFalse(answer["online"])
        self.assertIn("not running", answer["error"])

    def test_a_live_bridge_with_no_handshake_asks_for_a_restart(self):
        """The third case, and the one that reads as the second if you guess.

        A stopped server and a running server whose handshake was deleted look
        identical from the file alone, and want opposite advice. The token is
        only ever written once, at listen, so nothing short of a restart will
        put it back -- saying "the server is not running" would send someone
        looking in the wrong place.
        """
        answer = Bridge(
            self.handshake_path, probe_port=self.stub.server_address[1],
        ).context()
        self.assertFalse(answer["online"])
        self.assertIn("handshake file is", answer["error"])
        self.assertIn("Restart the server", answer["error"])
        self.assertNotIn("not running", answer["error"])

    def test_something_else_on_the_probe_port_is_not_mistaken_for_the_bridge(self):
        """/health has to identify itself; any old listener will not do."""
        StubBridgeHandler.identify_as_bridge = False
        try:
            answer = Bridge(
                self.handshake_path, probe_port=self.stub.server_address[1],
            ).context()
            self.assertIn("not running", answer["error"])
        finally:
            StubBridgeHandler.identify_as_bridge = True

    def test_a_corrupt_handshake_is_reported(self):
        with open(self.handshake_path, "w", encoding="utf-8") as stream:
            stream.write("{ not json")
        answer = Bridge(self.handshake_path).context()
        self.assertFalse(answer["online"])
        self.assertIn("unreadable", answer["error"])

    def test_a_handshake_missing_its_token_is_refused_before_any_request(self):
        self.write_handshake(token=None)
        answer = Bridge(self.handshake_path).context()
        self.assertFalse(answer["online"])
        self.assertIn("port or token", answer["error"])

    def test_a_stale_handshake_says_so_rather_than_hanging_up_silently(self):
        # The server was killed without running its shutdown hook, so the file
        # outlives the listener.
        self.write_handshake(port=9)
        answer = Bridge(self.handshake_path).context()
        self.assertFalse(answer["online"])
        self.assertIn("nothing is listening", answer["error"])

    def test_a_wrong_token_surfaces_the_status_code(self):
        self.write_handshake(token="wrong")
        answer = Bridge(self.handshake_path).context()
        self.assertFalse(answer["online"])
        self.assertIn("401", answer["error"])


class RequestTests(BridgeTestCase):
    def test_context_is_returned_and_marked_online(self):
        self.write_handshake()
        StubBridgeHandler.context_payload = {
            "ok": True,
            "crewModeEnabled": True,
            "catalog": [{"crewTypeID": "venture_crew"}],
            "pilots": [{"characterID": 90000001}],
        }
        answer = Bridge(self.handshake_path).context()
        self.assertTrue(answer["online"])
        self.assertTrue(answer["crewModeEnabled"])
        self.assertEqual(answer["catalog"][0]["crewTypeID"], "venture_crew")

    def test_a_crew_hire_posts_the_crew_type(self):
        self.write_handshake()
        answer = Bridge(self.handshake_path).hire(90000001, crew_type_id="venture_crew")
        self.assertTrue(answer["online"])
        self.assertTrue(answer["success"])
        self.assertEqual(
            StubBridgeHandler.received,
            [("/hire", {"characterID": 90000001, "crewTypeID": "venture_crew"})],
        )

    def test_a_legacy_hire_posts_the_role_instead(self):
        self.write_handshake()
        Bridge(self.handshake_path).hire(90000001, role="miner")
        self.assertEqual(
            StubBridgeHandler.received,
            [("/hire", {"characterID": 90000001, "role": "miner"})],
        )

    def test_a_refusal_is_online_and_unsuccessful_which_are_different_things(self):
        self.write_handshake()
        StubBridgeHandler.hire_payload = {
            "success": False,
            "message": "Dock before commissioning a mining crew.",
            "command": "/hireling hire crew venture_crew",
        }
        answer = Bridge(self.handshake_path).hire(90000001, crew_type_id="venture_crew")
        self.addCleanup(setattr, StubBridgeHandler, "hire_payload", {"success": True, "message": "ok"})
        self.assertTrue(answer["online"])
        self.assertFalse(answer["success"])
        self.assertIn("Dock before", answer["message"])

    def test_the_token_is_re_read_each_call_so_a_restart_needs_no_panel_restart(self):
        self.write_handshake(token="stale")
        first = Bridge(self.handshake_path).context()
        self.assertFalse(first["online"])
        self.write_handshake()
        self.assertTrue(Bridge(self.handshake_path).context()["online"])


class PanelRouteTests(BridgeTestCase):
    """The panel's own HTTP surface, exercised over a real socket."""

    def setUp(self):
        super().setUp()
        self.write_handshake()
        StubBridgeHandler.context_payload = {
            "ok": True,
            "crewModeEnabled": True,
            "catalog": [],
            "pilots": [{"characterID": 90000001, "dockedLocationID": 60003760}],
        }
        StubBridgeHandler.hire_payload = {
            "success": True,
            "message": "#1 commissioned.",
            "command": "/hireling hire crew venture_crew",
        }
        self.panel_server = panel.build_server(
            "127.0.0.1", 0,
            os.path.join(self.workdir.name, "gamestore.sqlite"),
            5000, True, self.handshake_path,
        )
        self.panel_port = self.panel_server.server_address[1]
        thread = threading.Thread(target=self.panel_server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.panel_server.server_close)
        self.addCleanup(self.panel_server.shutdown)

    def call(self, route, payload=None, headers=None):
        url = "http://127.0.0.1:{}{}".format(self.panel_port, route)
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(url, data=body, method="POST" if body else "GET")
        for key, value in (headers or {}).items():
            request.add_header(key, value)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8"))

    def test_hiring_context_names_the_station_the_server_only_gave_an_id_for(self):
        status, answer = self.call("/api/hiring")
        self.assertEqual(status, 200)
        self.assertTrue(answer["online"])
        # names.json may or may not be built; either way the key is present and
        # the panel has something to print.
        self.assertIn("dockedLocationName", answer["pilots"][0])
        self.assertTrue(answer["pilots"][0]["dockedLocationName"])

    def test_a_hire_reaches_the_bridge(self):
        status, answer = self.call(
            "/api/hire", {"characterID": 90000001, "crewTypeID": "venture_crew"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(answer["success"])
        self.assertEqual(
            StubBridgeHandler.received,
            [("/hire", {"characterID": 90000001, "crewTypeID": "venture_crew"})],
        )

    def test_a_cross_site_post_is_refused_before_the_bridge_is_touched(self):
        # Any page in any other tab can reach loopback. Hiring on someone's
        # behalf from one would be a real, if small, theft of agency.
        status, answer = self.call(
            "/api/hire",
            {"characterID": 90000001, "crewTypeID": "venture_crew"},
            {"Sec-Fetch-Site": "cross-site"},
        )
        self.assertEqual(status, 403)
        self.assertIn("cross-site", answer["error"])
        self.assertEqual(StubBridgeHandler.received, [])

    def test_a_body_that_is_not_json_is_refused(self):
        url = "http://127.0.0.1:{}/api/hire".format(self.panel_port)
        request = urllib.request.Request(url, data=b"not json at all", method="POST")
        try:
            with urllib.request.urlopen(request, timeout=5):
                self.fail("expected 400")
        except urllib.error.HTTPError as error:
            self.assertEqual(error.code, 400)
        self.assertEqual(StubBridgeHandler.received, [])

    def test_the_read_only_half_still_answers_with_no_game_store(self):
        # The point of the split: a missing database costs you the contract
        # cards, not the whole page.
        status, answer = self.call("/api/contracts")
        self.assertEqual(status, 200)
        self.assertFalse(answer["available"])
        self.assertIn("No game store", answer["message"])


if __name__ == "__main__":
    unittest.main()
