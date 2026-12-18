"""Place and hull name lookup for the crew panel.

Reads the cache produced by ``build_names.js``. The panel degrades to raw IDs
when the cache is absent, so a missing cache is a cosmetic problem rather than
a failure.
"""

import json
import os

DEFAULT_CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "names.json")


class NameBook:
    """ID to name lookups, with graceful fallbacks."""

    def __init__(
        self,
        systems=None,
        stations=None,
        belts=None,
        gates=None,
        hulls=None,
        generated_at_ms=0,
        source=None,
    ):
        self._systems = systems or {}
        self._stations = stations or {}
        self._belts = belts or {}
        self._gates = gates or {}
        self._hulls = hulls or {}
        self.generated_at_ms = generated_at_ms
        self.source = source
        self.loaded = bool(self._systems or self._stations)
        # Built on demand: only the bots tab searches by name, and it costs a
        # pass over 8,490 systems.
        self._system_search_index = None

    @classmethod
    def load(cls, path=DEFAULT_CACHE):
        try:
            with open(path, encoding="utf-8") as stream:
                payload = json.load(stream)
        except (OSError, ValueError):
            return cls(source=None)
        return cls(
            systems=payload.get("systems") or {},
            stations=payload.get("stations") or {},
            belts=payload.get("belts") or {},
            gates=payload.get("gates") or {},
            hulls=payload.get("hulls") or {},
            generated_at_ms=payload.get("generatedAtMs") or 0,
            source=path,
        )

    @property
    def has_hulls(self):
        """False for a cache built before hulls, belts and gates were added."""
        return bool(self._hulls)

    def system(self, system_id):
        """Return ``{id, name, region, security}``; name falls back to the ID."""
        system_id = int(system_id or 0)
        if not system_id:
            return None
        record = self._systems.get(str(system_id)) or {}
        return {
            "id": system_id,
            "name": record.get("name") or "System {}".format(system_id),
            "region": record.get("region"),
            "security": record.get("security"),
            "resolved": bool(record.get("name")),
        }

    def station(self, station_id):
        """Return ``{id, name, systemID}``; name falls back to the ID."""
        station_id = int(station_id or 0)
        if not station_id:
            return None
        record = self._stations.get(str(station_id)) or {}
        return {
            "id": station_id,
            "name": record.get("name") or "Station {}".format(station_id),
            "systemID": record.get("systemID") or 0,
            "resolved": bool(record.get("name")),
        }

    def belt(self, belt_id):
        """Asteroid belt name, e.g. "Sukirah IX - Asteroid Belt 2"."""
        return self._flat_name(self._belts, belt_id, "Belt")

    def gate(self, gate_id):
        """Stargate name, e.g. "Stargate (Tama)"."""
        return self._flat_name(self._gates, gate_id, "Gate")

    def hull(self, type_id):
        """Ship type name, e.g. "Venture"."""
        return self._flat_name(self._hulls, type_id, "Type")

    def find_systems(self, text, limit=20):
        """Systems whose name matches ``text``, or the one it names by ID.

        For the bots tab's system box, so it works with the game server down.
        Exact matches sort first, then prefix, then substring; ties break on
        name so the order is stable between polls.
        """
        text = str(text or "").strip()
        if not text:
            return []
        if text.isdigit():
            found = self.system(int(text))
            return [found] if found and found["resolved"] else []

        needle = text.casefold()
        if self._system_search_index is None:
            self._system_search_index = [
                (str(name).casefold(), system_id)
                for system_id, record in self._systems.items()
                for name in [(record or {}).get("name")]
                if name
            ]

        matches = []
        for folded, system_id in self._system_search_index:
            position = folded.find(needle)
            if position < 0:
                continue
            rank = 0 if folded == needle else (1 if position == 0 else 2)
            matches.append((rank, folded, system_id))
        matches.sort()
        return [self.system(int(system_id)) for _, _, system_id in matches[:limit]]

    @staticmethod
    def _flat_name(table, item_id, fallback_label):
        item_id = int(item_id or 0)
        if not item_id:
            return None
        name = table.get(str(item_id))
        return {
            "id": item_id,
            "name": name or "{} {}".format(fallback_label, item_id),
            "resolved": bool(name),
        }
