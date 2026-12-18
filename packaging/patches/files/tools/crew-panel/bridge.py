"""Talk to the in-server crew panel bridge.

Reading a contract needs nothing but the game store. Hiring one needs a live
session, because the server takes the crew's home station from wherever that
character is docked -- so the hire buttons cannot act from out here. They post
to ``server/src/_secondary/crewPanel/server.js`` instead, which resolves the
character to its session and runs the same ``/hireling`` code chat runs.

Discovery and auth are the same file: the bridge writes host, port and a fresh
token to ``_local/crewPanel/bridge.json`` when it starts, and deletes it on
shutdown. Its absence is the normal state of a stopped server, and is reported
as "offline" rather than as an error.

``reader.py`` stays read-only. Every write in this tool goes through here.
"""

import json
import os
import urllib.error
import urllib.request

CONNECT_TIMEOUT_SECONDS = 4.0

# Long enough for a tier 6 hire: performHire materializes crew presence
# synchronously, and a Rorqual division is twelve hulls.
HIRE_TIMEOUT_SECONDS = 20.0

# DEFAULT_PORT in _secondary/crewPanel/server.js. Only used to tell "no server"
# apart from "server up, handshake missing"; the real port always comes from the
# handshake, so an EVEJS_CREW_PANEL_BRIDGE_PORT override just means this probe
# finds nothing and the message stays generic.
PROBE_PORT = 26051
PROBE_TIMEOUT_SECONDS = 0.6


def default_handshake_path(db_path):
    """Where the bridge for the tree owning ``db_path`` writes its handshake.

    The game store lives at ``<tree>/_local/gameStore/gamestore.sqlite`` and the
    handshake at ``<tree>/_local/crewPanel/bridge.json``, so the shared ``_local``
    is two directories up. A db path that is not laid out that way still yields a
    path; it simply will not exist, which reads as "offline".
    """
    local_dir = os.path.dirname(os.path.dirname(os.path.abspath(db_path)))
    return os.path.join(local_dir, "crewPanel", "bridge.json")


class Bridge:
    """A client for one tree's bridge. Re-reads the handshake on every call.

    Deliberately stateless: the server can restart under a running panel, and
    the token changes when it does. Caching it would mean the first click after
    every restart failed with a 401.
    """

    def __init__(self, handshake_path, probe_port=PROBE_PORT):
        self.handshake_path = handshake_path
        # None skips the liveness probe. Tests set it so their answer does not
        # depend on whether a real server happens to be up on this machine.
        self.probe_port = probe_port

    def _bridge_is_listening(self):
        """Whether something answers /health on the default bridge port.

        /health needs no token, which is the point: it distinguishes a stopped
        server from a running one whose handshake has gone missing. Those look
        identical from the file alone and want opposite advice.
        """
        if not self.probe_port:
            return False
        url = "http://127.0.0.1:{}/health".format(self.probe_port)
        try:
            with urllib.request.urlopen(url, timeout=PROBE_TIMEOUT_SECONDS) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except Exception:  # noqa: BLE001 - any failure means "assume not there"
            return False
        return payload.get("service") == "crewPanelBridge"

    def _handshake(self):
        try:
            with open(self.handshake_path, encoding="utf-8") as stream:
                data = json.load(stream)
        except FileNotFoundError:
            if self._bridge_is_listening():
                return None, (
                    "The bridge is running on port {} but its handshake file is "
                    "gone, and the token in it was the only copy. Restart the "
                    "server to get hire buttons back. Everything else on this "
                    "panel reads the database and is unaffected."
                ).format(self.probe_port)
            return None, (
                "The server is not running, or its crew panel bridge is off. "
                "Hire buttons need it; the rest of the panel does not."
            )
        except (OSError, ValueError) as error:
            return None, "Bridge handshake unreadable: {}".format(error)

        host = data.get("host") or "127.0.0.1"
        port = data.get("port")
        token = data.get("token")
        if not port or not token:
            return None, "Bridge handshake is missing its port or token."
        return {"host": host, "port": int(port), "token": str(token)}, None

    def _request(self, method, route, payload=None, timeout=CONNECT_TIMEOUT_SECONDS):
        handshake, problem = self._handshake()
        if handshake is None:
            return {"online": False, "error": problem}

        url = "http://{}:{}{}".format(handshake["host"], handshake["port"], route)
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(url, data=body, method=method)
        request.add_header("Authorization", "Bearer {}".format(handshake["token"]))
        if body is not None:
            request.add_header("Content-Type", "application/json")

        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                decoded = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            # The bridge answers refusals with 200 and success=False, so a status
            # code here really is a protocol fault worth showing verbatim.
            detail = ""
            try:
                detail = json.loads(error.read().decode("utf-8")).get("error") or ""
            except Exception:  # noqa: BLE001 - the body may be anything at all
                pass
            return {
                "online": False,
                "error": "Bridge returned HTTP {}{}".format(
                    error.code, ": {}".format(detail) if detail else ""
                ),
            }
        except urllib.error.URLError as error:
            return {
                "online": False,
                "error": (
                    "Bridge handshake exists but nothing is listening ({}). "
                    "The server may have stopped without cleaning up."
                ).format(error.reason),
            }
        except (OSError, ValueError) as error:
            return {"online": False, "error": "Bridge call failed: {}".format(error)}

        decoded["online"] = True
        return decoded

    def describe(self):
        """One line for the startup banner. Never raises, never blocks for long."""
        handshake, problem = self._handshake()
        if handshake is not None:
            return "{} (ready, bridge on port {})".format(
                self.handshake_path, handshake["port"]
            )
        return "{} -- {}".format(self.handshake_path, problem)

    def context(self):
        """Catalog, feature switches and logged-in pilots. Never raises."""
        return self._request("GET", "/context")

    def hire(self, character_id, crew_type_id=None, role=None):
        """Run one hire. ``success`` is the game's answer, ``online`` is ours."""
        payload = {"characterID": int(character_id)}
        if crew_type_id:
            payload["crewTypeID"] = str(crew_type_id)
        elif role:
            payload["role"] = str(role)
        return self._request("POST", "/hire", payload, timeout=HIRE_TIMEOUT_SECONDS)
