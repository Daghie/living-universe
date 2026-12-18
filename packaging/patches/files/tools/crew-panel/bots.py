"""Read the Living Universe ambient population out of a game store, read-only.

Answers one question: who is in this solar system, and what is each of them
doing? The population lives in table ``npcRuntimeState``, one row per pilot and
one per flight, written by ``livingUniverseState.js``. A flight is the unit that
has a job -- a wing of four Ventures on a belt, a Badger on a freight run, a
gate camp -- so a flight is what this module returns, with its pilots attached.

**This is a snapshot, not a live feed, and it can be half a minute old.**
``getPersistenceIntervalMs`` in livingUniverseRuntime.js scales the write
interval with population: 5 s per thousand actors, so 25 s at the shipped
population of 5,000, capped at 30 s. Every envelope carries ``snapshot.ageMs``
for that reason, and this module deliberately publishes no countdown to
``nextTransitionAtMs`` -- by the time a stale row is read, that transition has
usually already happened in memory, and a countdown would render negative and
look broken. ``dueInMs`` is exposed so the page can say "due" rather than tick.

The labels are not this tool's invention. ``ACTIVITY_LABELS`` keys mirror
``resolveFlightAssignment`` (livingUniverseRuntime.js:2235) and the presence
states mirror ``resolveActorPresence`` (:2277), so the panel's wording and the
server's own idea of what a pilot is doing cannot drift.

The public entry points are :func:`read_system` and :func:`read_overview`.
"""

import json
import os
import sqlite3
import time

from gamestore_rows import (
    ACTORS_GROUP,
    ENCOUNTERS_GROUP,
    FLIGHTS_GROUP,
    MANIFEST_KEY,
    NPC_TABLE,
    group_row_prefix,
    split_row_key,
)
from names import NameBook
from store import open_readonly, table_exists

# The write interval at the shipped population, from getPersistenceIntervalMs.
# Only used to tell the reader how stale a snapshot is allowed to look before
# the page should say so.
MAX_PERSIST_INTERVAL_MS = 30_000

# SQLite parameter limit is 999 by default; stay well clear when fetching
# actor rows by exact key.
ACTOR_KEY_BATCH = 400

# Keys mirror resolveFlightAssignment(). Values are ours.
ACTIVITY_LABELS = {
    "combat": "Fighting",
    "gate_camp": "Camping a gate",
    "counter_roam": "Hunting roamers",
    "roaming": "Roaming",
    "freight": "Hauling freight",
    "mining": "Mining",
    "patrol": "Patrolling",
    "escort": "Escorting a convoy",
    "raiding": "Raiding",
    "courier": "Courier run",
    # resolveFlightAssignment's last line returns the family name itself, and
    # "hauler" is the one family with no mapping above it -- a hauler between
    # freight jobs lands here. Without this entry the card would print the raw
    # key.
    "hauler": "Hauling",
    "idle": "Idle",
}

# The 20 states of PHASE in livingUniverseRuntime.js:79.
PHASE_LABELS = {
    "docked": "Docked",
    "virtual_departure": "Undocking",
    "virtual_transit": "In transit",
    "virtual_crossing": "Crossing a gate",
    "virtual_station_approach": "Approaching a station",
    "virtual_duty_departure": "Heading out to work",
    "virtual_duty_return": "Heading home",
    "duty": "On site",
    "station_departure": "Leaving station",
    "aligning": "Aligning",
    "gate_arrival": "Arriving at a gate",
    "warping_to_gate": "Warping to a gate",
    "warping_across_system": "Warping",
    "warping_to_station": "Warping to a station",
    "warping_to_duty": "Warping to the site",
    "duty_live": "Working, on grid",
    "returning_to_station": "Returning to station",
    "gate_dwell": "Holding at a gate",
    "station_dwell": "Holding at a station",
}

FAMILY_LABELS = {
    "hauler": "Hauler",
    "shuttle": "Shuttle",
    "miner": "Mining wing",
    "police": "Police patrol",
    "pirate": "Pirate gang",
    "convoy": "Freight convoy",
}

# Families the population model treats as the aggressors. Used only to badge a
# card; the hostility rules themselves are livingRoamingKernel's.
HOSTILE_FAMILIES = ("pirate",)


def _as_int(value, fallback=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def _as_float(value, fallback=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return fallback


def flight_activity(flight):
    """What this flight is doing, in resolveFlightAssignment's own vocabulary.

    Reimplemented rather than called, because the server holds it in memory and
    this process only has the row. Kept line for line with the original so the
    two answers match: the order of the tests matters, and an encounter beats a
    camp beats a job.
    """
    if not isinstance(flight, dict):
        return "idle"
    family = str(flight.get("family") or "")
    if flight.get("encounterID"):
        return "combat"
    if flight.get("roamingGroupID"):
        if str(flight.get("roamingPhase") or "") == "camping":
            return "gate_camp"
        return "counter_roam" if family == "police" else "roaming"
    if flight.get("campaignID") and family == "pirate":
        return "combat"
    if flight.get("freightJobID"):
        return "freight"
    return {
        "miner": "mining",
        "police": "patrol",
        "convoy": "escort",
        "pirate": "raiding",
        "shuttle": "courier",
    }.get(family, family or "idle")


def flight_presence(flight):
    """``docked`` | ``virtual`` | ``physical``, mirroring resolveActorPresence.

    ``physical`` is the one that matters to a player: only a materialized
    flight is a real ship on the grid. The global cap is
    ``livingUniverseMaxMaterializedGlobal`` (180) against a population of
    5,000, so most of a busy Local is virtual.

    ``docked`` pilots are deliberately not in Local at all -- resolveActorPresence
    sets ``localVisible: !docked`` -- so they are the one group here the game
    itself will not show you.
    """
    if not isinstance(flight, dict):
        return "virtual"
    if flight.get("materialized") is True:
        return "physical"
    return "docked" if str(flight.get("phase") or "") == "docked" else "virtual"


def load_manifest(connection):
    """The snapshot manifest, or None when the population has never been saved.

    ``status`` is ``"complete"`` only after every collection row for that
    generation is written; anything else means a write was in flight or failed,
    and the rows being read may be a mix of two generations.
    """
    row = connection.execute(
        'SELECT json FROM "{}" WHERE key = ?'.format(NPC_TABLE),
        (MANIFEST_KEY,),
    ).fetchone()
    if not row:
        return None
    try:
        manifest = json.loads(row["json"])
    except ValueError:
        return None
    return manifest if isinstance(manifest, dict) else None


def _supports_json_extract(connection):
    """Whether this SQLite can filter inside the stored JSON.

    JSON1 has been compiled in by default since SQLite 3.38, so this is true
    everywhere in practice. The fallback exists because being wrong about it
    would mean an exception instead of a slower panel.
    """
    try:
        connection.execute("SELECT json_extract('{\"a\":1}', '$.a')").fetchone()
    except sqlite3.Error:
        return False
    return True


def load_flights_for_system(connection, system_id):
    """Every flight whose ``currentSystemID`` is ``system_id``, plus bad rows.

    The filter goes into SQLite rather than into Python. On the played world's
    2,789 flights that is the difference between 140 ms and 30 ms per poll,
    because the rows that do not match are never decoded. There is no index on
    the JSON, so this is still a scan -- it is the decode that was expensive.

    Two things about the WHERE clause are load-bearing.

    ``json_extract`` cannot be reached unguarded: given a malformed row it
    raises, and the exception takes down the whole query, so one corrupt record
    would read as an empty system.

    The guard is an ``OR`` rather than an ``AND`` so that a corrupt row still
    comes back and can be reported instead of vanishing. SQLite short-circuits
    ``OR``, so ``json_extract`` is never evaluated for a row that failed
    ``json_valid``. Doing it as a second sweep instead cost a whole extra scan,
    which on the real store measured 30 ms a poll for a condition that should
    never happen.
    """
    prefix = group_row_prefix(FLIGHTS_GROUP)
    if _supports_json_extract(connection):
        cursor = connection.execute(
            'SELECT key, json FROM "{}" WHERE key LIKE ? AND ('
            "NOT json_valid(json) "
            "OR json_extract(json, '$.currentSystemID') = ?)".format(NPC_TABLE),
            (prefix + "%", system_id),
        )
    else:
        cursor = connection.execute(
            'SELECT key, json FROM "{}" WHERE key LIKE ?'.format(NPC_TABLE),
            (prefix + "%",),
        )

    flights = []
    errors = []
    for row in cursor:
        try:
            record = json.loads(row["json"])
        except ValueError as error:
            _, entity_key = split_row_key(row["key"])
            errors.append({"id": entity_key or row["key"], "error": str(error)})
            continue
        if not isinstance(record, dict):
            continue
        if _as_int(record.get("currentSystemID")) == system_id:
            flights.append(record)
    return flights, errors


def load_actors(connection, actor_ids):
    """Actor rows for ``actor_ids``, keyed by actorID.

    Fetched by exact key in batches rather than by scanning the group: a busy
    system is a hundred pilots out of five thousand.
    """
    prefix = group_row_prefix(ACTORS_GROUP)
    wanted = [str(actor_id) for actor_id in actor_ids if actor_id]
    actors = {}
    errors = []
    for start in range(0, len(wanted), ACTOR_KEY_BATCH):
        batch = wanted[start:start + ACTOR_KEY_BATCH]
        placeholders = ",".join("?" * len(batch))
        cursor = connection.execute(
            'SELECT key, json FROM "{}" WHERE key IN ({})'.format(
                NPC_TABLE, placeholders
            ),
            [prefix + actor_id for actor_id in batch],
        )
        for row in cursor:
            try:
                record = json.loads(row["json"])
            except ValueError as error:
                errors.append({"id": row["key"], "error": str(error)})
                continue
            if isinstance(record, dict) and record.get("actorID"):
                actors[str(record["actorID"])] = record
    return actors, errors


def load_encounters_for_system(connection, system_id):
    """Unresolved encounters targeting ``system_id``.

    Resolved ones are history and the runtime prunes them, so they are dropped
    here rather than shown as a fight that is not happening.
    """
    prefix = group_row_prefix(ENCOUNTERS_GROUP)
    cursor = connection.execute(
        'SELECT json FROM "{}" WHERE key LIKE ?'.format(NPC_TABLE),
        (prefix + "%",),
    )
    encounters = []
    for row in cursor:
        try:
            record = json.loads(row["json"])
        except ValueError:
            continue
        if not isinstance(record, dict):
            continue
        if _as_int(record.get("targetSystemID")) != system_id:
            continue
        if str(record.get("phase") or "") == "resolved":
            continue
        encounters.append(record)
    return encounters


def _normalize_pilot(actor, book):
    pilot = actor.get("pilot") if isinstance(actor.get("pilot"), dict) else {}
    return {
        "actorID": str(actor.get("actorID") or ""),
        "characterID": _as_int(pilot.get("characterID")),
        "name": pilot.get("characterName") or None,
        "title": pilot.get("title") or None,
        "role": actor.get("role") or None,
        "hull": book.hull(actor.get("shipTypeID")),
        "equipmentBand": actor.get("equipmentBand") or None,
        "doctrineID": actor.get("doctrineID") or None,
        # "virtual" or "materialized", set alongside the flight's own flag.
        "state": actor.get("state") or None,
        "tripsCompleted": _as_int(actor.get("tripsCompleted")),
        "losses": _as_int(actor.get("losses")),
        "replacementCount": _as_int(actor.get("replacementCount")),
        "portraitSourceCharacterID": _as_int(pilot.get("portraitSourceCharacterID")),
        "capabilities": [
            str(capability)
            for capability in (actor.get("capabilities") or [])
            if capability
        ],
    }


def _normalize_job(flight, activity, book):
    """The specific thing this flight is working on, if it has one.

    Returns None for a flight that is simply travelling. ``label`` is a phrase
    the card can print after the activity, so it reads "Mining - Sukirah IX -
    Asteroid Belt 2".
    """
    manifest = flight.get("miningManifest")
    if activity == "mining" and isinstance(manifest, dict):
        belt = book.belt(manifest.get("beltID"))
        ore = manifest.get("ore") if isinstance(manifest.get("ore"), list) else []
        return {
            "kind": "mining",
            "label": belt["name"] if belt else None,
            "belt": belt,
            "cycleNumber": _as_int(manifest.get("cycleNumber")),
            "resourceFamily": manifest.get("resourceFamily") or None,
            "volumeM3": _as_float(manifest.get("totalVolumeM3")),
            "oreKinds": len(ore),
            # "pending" until the cycle is credited on docking; a deposit ID
            # appears once livingEconomy has taken the ore.
            "status": manifest.get("source") or None,
            "reference": manifest.get("cycleID") or None,
        }

    if flight.get("freightJobID"):
        return {
            "kind": "freight",
            "label": None,
            "reference": str(flight["freightJobID"]),
        }

    if activity == "gate_camp":
        gate = book.gate(flight.get("roamingGateID"))
        return {
            "kind": "camp",
            "label": gate["name"] if gate else None,
            "gate": gate,
            "reference": str(flight.get("roamingGroupID") or ""),
        }

    if activity in ("roaming", "counter_roam"):
        return {
            "kind": "roam",
            "label": flight.get("roamingPhase") or None,
            "reference": str(flight.get("roamingGroupID") or ""),
        }

    if flight.get("encounterID"):
        return {
            "kind": "combat",
            "label": flight.get("campaignName") or None,
            "reference": str(flight["encounterID"]),
        }

    return None


def normalize_flight(flight, actors_by_id, now_ms, book):
    """Turn a stored flight row into the flat shape the panel renders."""
    activity = flight_activity(flight)
    presence = flight_presence(flight)
    family = str(flight.get("family") or "")
    actor_ids = [str(actor_id) for actor_id in (flight.get("actorIDs") or [])]
    pilots = [
        _normalize_pilot(actors_by_id[actor_id], book)
        for actor_id in actor_ids
        if actor_id in actors_by_id
    ]
    due_at_ms = _as_int(flight.get("nextTransitionAtMs"))

    return {
        "flightID": str(flight.get("flightID") or ""),
        "family": family,
        "familyLabel": FAMILY_LABELS.get(family, family or "unknown"),
        "activity": activity,
        "activityLabel": ACTIVITY_LABELS.get(activity, activity),
        "phase": str(flight.get("phase") or ""),
        "phaseLabel": PHASE_LABELS.get(
            str(flight.get("phase") or ""), flight.get("phase") or "unknown"
        ),
        "presence": presence,
        "physical": presence == "physical",
        "docked": presence == "docked",
        # Docked pilots are the ones Local will not show you at all.
        "inLocal": presence != "docked",
        "hostile": family in HOSTILE_FAMILIES,
        "corporationName": flight.get("homeCorporationName") or None,
        "factionName": flight.get("homeFactionName") or None,
        "homeStation": book.station(flight.get("homeStationID")),
        "homeSystem": book.system(flight.get("homeSystemID")),
        "riskBand": flight.get("riskBand") or None,
        "routeClass": flight.get("routeClass") or None,
        "routeID": flight.get("routeID") or None,
        "campaignName": flight.get("campaignName") or None,
        "spawnGroupID": flight.get("spawnGroupID") or None,
        "job": _normalize_job(flight, activity, book),
        # Deliberately not a countdown. See the module docstring: the snapshot
        # is old enough that this is usually already in the past.
        "dueAtMs": due_at_ms,
        "dueInMs": (due_at_ms - now_ms) if due_at_ms else None,
        "pilotCount": len(pilots),
        "pilots": pilots,
        "lastTransitionReason": flight.get("lastTransitionReason") or None,
    }


def normalize_encounter(encounter, book):
    return {
        "encounterID": str(encounter.get("encounterID") or ""),
        "phase": encounter.get("phase") or None,
        "kind": encounter.get("kind") or None,
        "campaignName": encounter.get("campaignName") or None,
        "battleClass": encounter.get("battleClass") or None,
        "attackerCount": len(encounter.get("attackerActorIDs") or []),
        "defenderCount": len(encounter.get("defenderActorIDs") or []),
        "victimCount": len(encounter.get("victimActorIDs") or []),
        "gate": book.gate(encounter.get("targetGateID")),
        "startsAtMs": _as_int(encounter.get("startsAtMs")),
        "materialized": encounter.get("materialized") is True,
        "distressBeaconActive": encounter.get("distressBeaconActive") is True,
    }


def summarize(flights, encounters):
    """System-level totals. Counts pilots, not flights, where a player would."""
    in_space = [flight for flight in flights if not flight["docked"]]
    physical = [flight for flight in flights if flight["physical"]]
    activities = {}
    families = {}
    for flight in in_space:
        activities[flight["activity"]] = activities.get(flight["activity"], 0) + \
            flight["pilotCount"]
        families[flight["family"]] = families.get(flight["family"], 0) + \
            flight["pilotCount"]
    return {
        "flightCount": len(flights),
        "pilotCount": sum(flight["pilotCount"] for flight in flights),
        "inSpaceFlights": len(in_space),
        "inSpacePilots": sum(flight["pilotCount"] for flight in in_space),
        "dockedFlights": len(flights) - len(in_space),
        "dockedPilots": sum(
            flight["pilotCount"] for flight in flights if flight["docked"]
        ),
        "physicalFlights": len(physical),
        "physicalPilots": sum(flight["pilotCount"] for flight in physical),
        "hostilePilots": sum(
            flight["pilotCount"] for flight in in_space if flight["hostile"]
        ),
        "campingFlights": sum(
            1 for flight in in_space if flight["activity"] == "gate_camp"
        ),
        "activities": activities,
        "families": families,
        "encounterCount": len(encounters),
        "activeEncounters": sum(
            1 for encounter in encounters if encounter["phase"] == "active"
        ),
    }


def _snapshot(manifest, now_ms):
    """How old the rows are, and whether the write that made them finished."""
    manifest = manifest or {}
    updated_at_ms = _as_int(manifest.get("snapshotUpdatedAtMs"))
    age_ms = max(0, now_ms - updated_at_ms) if updated_at_ms else None
    return {
        "updatedAtMs": updated_at_ms,
        "ageMs": age_ms,
        "stale": age_ms is not None and age_ms > MAX_PERSIST_INTERVAL_MS * 2,
        "status": manifest.get("status") or None,
        "complete": manifest.get("status") == "complete",
        "generation": _as_int(manifest.get("generation")),
        "actorCount": _as_int(manifest.get("actorCount")),
        "flightCount": _as_int(manifest.get("flightCount")),
        "encounterCount": _as_int(manifest.get("encounterCount")),
        "maxIntervalMs": MAX_PERSIST_INTERVAL_MS,
    }


def _envelope(db_path, now_ms, book):
    return {
        "nowMs": now_ms,
        "dbPath": db_path,
        "available": False,
        "message": None,
        "namesLoaded": book.loaded,
        "hullNamesLoaded": book.has_hulls,
        "system": None,
        "snapshot": _snapshot(None, now_ms),
        "flights": [],
        "encounters": [],
        "totals": summarize([], []),
        "errors": [],
    }


def _open(db_path, envelope):
    """Open and sanity-check, or fill in ``message`` and return None."""
    if not os.path.isfile(db_path):
        envelope["message"] = "No game store at {}".format(db_path)
        return None
    try:
        connection = open_readonly(db_path)
    except sqlite3.Error as error:
        envelope["message"] = "Could not open the game store read-only: {}".format(error)
        return None
    if not table_exists(connection, NPC_TABLE):
        connection.close()
        envelope["message"] = (
            "This game store has no {} table, so there is no ambient population "
            "in it. Either Living Universe is not installed in this tree, or "
            "livingUniverseEnabled is off."
        ).format(NPC_TABLE)
        return None
    return connection


def read_system(db_path, system_id, book=None, now_ms=None):
    """Every bot in ``system_id``, with what it is doing. Never raises.

    ``available`` is False when the database or the population table is not
    there. An empty ``flights`` with ``available`` True is a real answer: that
    system has no traffic in it.
    """
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    book = book or NameBook.load()
    system_id = _as_int(system_id)
    envelope = _envelope(db_path, now_ms, book)
    envelope["system"] = book.system(system_id)

    if not system_id:
        envelope["message"] = "Pick a solar system."
        return envelope

    connection = _open(db_path, envelope)
    if connection is None:
        return envelope

    try:
        manifest = load_manifest(connection)
        envelope["snapshot"] = _snapshot(manifest, now_ms)
        if manifest is None:
            envelope["message"] = (
                "The population has never been written to this game store. Start "
                "the server, or run /population status in game to see whether "
                "Living Universe is running."
            )
            return envelope

        raw_flights, errors = load_flights_for_system(connection, system_id)
        actor_ids = [
            actor_id
            for flight in raw_flights
            for actor_id in (flight.get("actorIDs") or [])
        ]
        actors_by_id, actor_errors = load_actors(connection, actor_ids)
        errors.extend(actor_errors)

        flights = []
        for raw in raw_flights:
            try:
                flights.append(normalize_flight(raw, actors_by_id, now_ms, book))
            except Exception as error:  # one bad row must not blank the panel
                errors.append({
                    "id": str(raw.get("flightID") or "a flight"),
                    "error": repr(error),
                })

        encounters = [
            normalize_encounter(encounter, book)
            for encounter in load_encounters_for_system(connection, system_id)
        ]

        # In space before docked, then the loudest activity first, then by size
        # so a wing of four outranks a lone shuttle.
        activity_rank = {name: index for index, name in enumerate(ACTIVITY_LABELS)}
        flights.sort(key=lambda flight: (
            flight["docked"],
            not flight["physical"],
            activity_rank.get(flight["activity"], len(activity_rank)),
            -flight["pilotCount"],
            flight["flightID"],
        ))

        envelope["available"] = True
        envelope["flights"] = flights
        envelope["encounters"] = encounters
        envelope["totals"] = summarize(flights, encounters)
        envelope["errors"] = errors
        if not flights:
            envelope["message"] = (
                "No ambient traffic in this system. The population is spread over "
                "the routes in livingUniverseRuntime's route table, so most "
                "systems are empty most of the time."
            )
        return envelope
    except sqlite3.Error as error:
        envelope["message"] = "Read failed: {}".format(error)
        return envelope
    finally:
        connection.close()


def read_overview(db_path, book=None, now_ms=None, limit=12):
    """The busiest systems, for the picker before a system is chosen.

    Costs a scan of every flight row, so it is a separate call the page makes
    once rather than part of the per-system poll.
    """
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    book = book or NameBook.load()
    envelope = {
        "nowMs": now_ms,
        "available": False,
        "message": None,
        "snapshot": _snapshot(None, now_ms),
        "busiest": [],
    }

    connection = _open(db_path, envelope)
    if connection is None:
        return envelope

    try:
        manifest = load_manifest(connection)
        envelope["snapshot"] = _snapshot(manifest, now_ms)
        prefix = group_row_prefix(FLIGHTS_GROUP)
        # Only the two fields the tally needs are decoded, which is what keeps
        # a whole-population scan to roughly the cost of one system read.
        if _supports_json_extract(connection):
            cursor = connection.execute(
                'SELECT json_extract(json, \'$.currentSystemID\') AS systemID, '
                'json_extract(json, \'$.family\') AS family '
                'FROM "{}" WHERE key LIKE ? AND json_valid(json)'.format(NPC_TABLE),
                (prefix + "%",),
            )
            rows = [(_as_int(row["systemID"]), row["family"]) for row in cursor]
        else:
            cursor = connection.execute(
                'SELECT json FROM "{}" WHERE key LIKE ?'.format(NPC_TABLE),
                (prefix + "%",),
            )
            rows = []
            for row in cursor:
                try:
                    record = json.loads(row["json"])
                except ValueError:
                    continue
                if isinstance(record, dict):
                    rows.append((
                        _as_int(record.get("currentSystemID")),
                        record.get("family"),
                    ))

        tally = {}
        for system_id, family in rows:
            if not system_id:
                continue
            entry = tally.setdefault(system_id, {"flights": 0, "pirates": 0})
            entry["flights"] += 1
            if family in HOSTILE_FAMILIES:
                entry["pirates"] += 1

        busiest = sorted(
            tally.items(),
            key=lambda item: (-item[1]["flights"], item[0]),
        )[:limit]
        envelope["available"] = True
        envelope["busiest"] = [
            {
                "system": book.system(system_id),
                "flights": counts["flights"],
                "pirateFlights": counts["pirates"],
            }
            for system_id, counts in busiest
        ]
        envelope["systemsWithTraffic"] = len(tally)
        return envelope
    except sqlite3.Error as error:
        envelope["message"] = "Read failed: {}".format(error)
        return envelope
    finally:
        connection.close()
