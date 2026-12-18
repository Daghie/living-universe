"""Serve the crew and local-space panel on loopback.

    python panel.py                       # this tree's own game store
    python panel.py --db ..\\..\\..\\<other-tree>\\_local\\gameStore\\gamestore.sqlite
    python panel.py --port 26050 --interval 5

The default database is resolved from the location of this file, so the panel
reads the tree it is installed in wherever that tree is copied to. Nothing here
knows the name of any particular tree; point --db somewhere else to watch one.

Two tabs. Crews reads your hireling contracts; local space reads the Living
Universe ambient population and says who is in a given system and what each of
them is doing.

The database is read-only throughout: every database access goes through
reader.py or bots.py, both of which open SQLite with mode=ro, and the server
being watched does not need to be stopped.

Hiring is the one thing that leaves this process, and it does not touch the
database either -- bridge.py posts to the running server, which hires through
the same code /hireling uses. No server, no hire buttons; everything else still
works, local space included.

Binds to 127.0.0.1 by design, like everything else in this workspace.
"""

import argparse
import json
import os
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import bots
import reader
from bridge import Bridge, default_handshake_path
from names import NameBook

HERE = os.path.dirname(os.path.abspath(__file__))
# This file lives at <tree>/tools/crew-panel/, so two levels up is the tree that
# owns this panel. Deriving it rather than naming a tree is what lets the same
# checkout read the dev worktree, the prod one, or a copy of either, with no edit.
TREE_ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
DEFAULT_DB = os.path.join(TREE_ROOT, "_local", "gameStore", "gamestore.sqlite")
PAGE_PATH = os.path.join(HERE, "panel.html")

# Clear of every port RUNNING.md lists: 26000-26003 game/image/microservices/CDN,
# 40110-40111 market, 5222 XMPP.
DEFAULT_PORT = 26050
DEFAULT_INTERVAL_SECONDS = 5


class PanelHandler(BaseHTTPRequestHandler):
    server_version = "CrewPanel/1.1"

    # Injected by build_server().
    db_path = DEFAULT_DB
    name_book = None
    bridge = None
    poll_ms = DEFAULT_INTERVAL_SECONDS * 1000
    quiet = True

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler's naming
        parsed = urlparse(self.path)
        route = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        if route == "/":
            self._send_page()
        elif route == "/api/contracts":
            self._send_contracts()
        elif route == "/api/hiring":
            self._send_json(200, self._hiring_context())
        elif route == "/api/bots":
            self._send_bots(query)
        elif route == "/api/traffic":
            self._send_json(200, bots.read_overview(self.db_path, book=self.name_book))
        elif route == "/api/systems":
            self._send_json(200, self._system_search(query))
        else:
            self._send_bytes(404, "text/plain; charset=utf-8", b"Not found")

    def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler's naming
        route = self.path.split("?", 1)[0].rstrip("/") or "/"
        if route != "/api/hire":
            self._send_bytes(404, "text/plain; charset=utf-8", b"Not found")
            return
        # This process is on loopback, but a page in any other tab is too. A
        # cross-site POST here would hire a crew on the player's behalf, so
        # refuse anything the browser did not mark same-origin.
        if self.headers.get("Sec-Fetch-Site") not in (None, "same-origin"):
            self._send_json(403, {"online": False, "error": "cross-site request refused"})
            return
        payload = self._read_json_body()
        if payload is None:
            self._send_json(400, {"online": False, "error": "body is not JSON"})
            return
        self._send_json(200, self.bridge.hire(
            payload.get("characterID") or 0,
            crew_type_id=payload.get("crewTypeID"),
            role=payload.get("role"),
        ))

    def _read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if length <= 0 or length > 8192:
            return None
        try:
            parsed = json.loads(self.rfile.read(length).decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError):
            return None
        return parsed if isinstance(parsed, dict) else None

    def _send_page(self):
        try:
            with open(PAGE_PATH, encoding="utf-8") as stream:
                markup = stream.read()
        except OSError as error:
            self._send_bytes(
                500, "text/plain; charset=utf-8",
                "panel.html could not be read: {}".format(error).encode("utf-8"),
            )
            return
        markup = markup.replace("__POLL_MS__", str(self.poll_ms))
        self._send_bytes(200, "text/html; charset=utf-8", markup.encode("utf-8"))

    def _send_contracts(self):
        # read_panel never raises on bad or missing data; it reports instead.
        panel = reader.read_panel(self.db_path, book=self.name_book)
        self._send_json(200, panel)

    def _send_bots(self, query):
        """The ambient population in one system.

        The system comes from the page rather than from the bridge on purpose.
        The page already knows where its chosen character is, from /api/hiring,
        so this route stays a pure database read -- which is what lets the local
        space tab keep working with the game server down.
        """
        try:
            system_id = int((query.get("system") or ["0"])[0])
        except ValueError:
            system_id = 0
        self._send_json(
            200, bots.read_system(self.db_path, system_id, book=self.name_book)
        )

    def _system_search(self, query):
        """Name or ID to solar system, for the tab's own system box.

        names.json is here and not in the game server, so this is the only side
        that can answer it, and it answers whether or not the server is up.
        """
        text = (query.get("q") or [""])[0]
        return {"query": text, "systems": self.name_book.find_systems(text)}

    def _hiring_context(self):
        """The bridge's context, with station IDs named from the local cache.

        The server knows the ID it would use as a home station; only this side
        has names.json. Resolving here keeps that cache in one place instead of
        loading a second copy inside the game server.
        """
        context = self.bridge.context()
        for pilot in context.get("pilots") or []:
            station = self.name_book.station(pilot.get("dockedLocationID"))
            pilot["dockedLocationName"] = station["name"] if station else None
        return context

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", body, cache=False)

    def _send_bytes(self, status, content_type, body, cache=True):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if not cache:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):  # noqa: A002 - matches the base class
        if not self.quiet:
            super().log_message(format, *args)


def build_server(host, port, db_path, poll_ms, quiet, handshake_path=None):
    PanelHandler.db_path = db_path
    PanelHandler.poll_ms = poll_ms
    PanelHandler.quiet = quiet
    PanelHandler.bridge = Bridge(handshake_path or default_handshake_path(db_path))
    # Loaded once: the cache is ~1 MB and only changes when the client build does.
    PanelHandler.name_book = NameBook.load()
    return ThreadingHTTPServer((host, port), PanelHandler)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--db", default=DEFAULT_DB,
        help="game store to read (default: this tree's own, %(default)s)",
    )
    parser.add_argument("--host", default="127.0.0.1", help="bind address (default: %(default)s)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="bind port (default: %(default)s)")
    parser.add_argument(
        "--interval", type=float, default=DEFAULT_INTERVAL_SECONDS,
        help="browser poll interval in seconds (default: %(default)s, matching "
             "industrialHirelingsSchedulerIntervalMs)",
    )
    parser.add_argument(
        "--bridge", default=None,
        help="bridge handshake file for the hire buttons "
             "(default: _local/crewPanel/bridge.json beside the game store)",
    )
    parser.add_argument("--open", action="store_true", help="open a browser on start")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    arguments = parser.parse_args(argv)

    db_path = os.path.abspath(arguments.db)
    if not os.path.isfile(db_path):
        # Not fatal: the panel says so in the page, and the file may appear
        # once the server is started.
        print("warning: no game store at {} (yet)".format(db_path))

    name_book = NameBook.load()
    if not name_book.loaded:
        print("warning: names.json missing; systems and stations will show as IDs.")
        print("         build it with: node build_names.js names.json")
    elif not name_book.has_hulls:
        print("warning: names.json predates hulls, belts and gates. The local space")
        print("         tab needs them. Rebuild it: node build_names.js names.json")

    handshake_path = os.path.abspath(arguments.bridge) if arguments.bridge \
        else default_handshake_path(db_path)

    server = build_server(
        arguments.host, arguments.port, db_path,
        int(arguments.interval * 1000), not arguments.verbose,
        handshake_path,
    )
    url = "http://{}:{}/".format(arguments.host, arguments.port)
    print("panel:      {}".format(url))
    print("reading:    {}".format(db_path))
    # Bridge.describe tells a stopped server apart from a running one whose
    # handshake has gone missing. Both leave the file absent and both turn the
    # hire buttons off, but only one of them is fixed by starting the server.
    print("hiring:     {}".format(Bridge(handshake_path).describe()))
    print("refresh:    every {:g}s   (Ctrl+C to stop)".format(arguments.interval))
    if arguments.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
