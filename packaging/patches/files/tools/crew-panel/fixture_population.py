"""Build a Living Universe population for the fixture game store.

Unlike ``fixture_contracts.js``, which drives Living Universe's own contract
service to get genuine records, these rows are written by hand. The population
runtime cannot be asked for them offline: ``livingUniverseRuntime.js`` requires
``gameStore``, which loads ``better-sqlite3``, and building the population at
all means ``buildPopulationPlan`` walking the route table against a loaded
world. Reaching for that would give this tool the native-module dependency it
exists to avoid.

So the shape is pinned a different way. Every field name and every value here
was read out of a real played world -- the prod worktree's game store,
2026-08-21, generation 469, 5,000 actors in 2,789 flights -- and the IDs are
real: Jita is 30000142, belt 40140121 really is "Sukirah IX - Asteroid Belt 2",
gate 50014001 really is "Stargate (Tama)". If Living Universe changes the
record shape, these rows go stale silently, which is the cost of not being able
to generate them. ``verifyLivingUniverse*.js`` in the server is what actually
guards the writer.

The population is deliberately awkward. It covers every branch of
``flight_activity`` including the precedence between them, all three presence
states, a flight whose actor rows are missing, an encounter in another system
and one already resolved.
"""

import time

from gamestore_rows import (
    ACTORS_GROUP,
    ENCOUNTERS_GROUP,
    FLIGHTS_GROUP,
    MANIFEST_KEY,
    META_KEY,
    ROAMING_KEY,
)

# Real IDs, so the fixture exercises the name cache rather than its fallbacks.
JITA = 30000142
SUKIRAH = 30002200
JITA_44 = 60003760
SUKIRAH_STATION = 60007147
BELT = 40140121               # Sukirah IX - Asteroid Belt 2
GATE = 50014001               # Stargate (Tama)

VENTURE = 32880
BADGER = 648
NEREUS = 650
SHUTTLE = 672                 # Caldari Shuttle
CARACAL = 621
GILA = 17715
RETRIEVER = 17478

# The snapshot is deliberately old enough to be believable and young enough not
# to trip the stale flag, which is 2x the 30 s persistence ceiling.
SNAPSHOT_AGE_MS = 8_000

_actor_number = 0


def _actor(flight_id, ship_type_id, role, name, trips=0, losses=0,
           materialized=False, band="standard", corporation="Test Holdings",
           faction="Test Faction"):
    """One pilot. actorID and characterID follow the runtime's own numbering."""
    global _actor_number
    _actor_number += 1
    actor_id = "living_actor_{}".format(_actor_number)
    return {
        "actorID": actor_id,
        "flightID": flight_id,
        "profileID": "fixture_{}_{}".format(role, ship_type_id),
        "shipTypeID": ship_type_id,
        "doctrineID": "fixture_{}_v1".format(role),
        "role": role,
        "capabilities": [role],
        "currentAssignment": role,
        "equipmentBand": band,
        "homeStationID": JITA_44,
        "homeStationName": "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
        "homeSystemID": JITA,
        "homeSystemName": "Jita",
        "corporationID": 1000035,
        "corporationName": corporation,
        "factionID": 500001,
        "factionName": faction,
        "raceID": 1,
        "pirateFactionKey": None,
        "profession": role,
        "currentSystemID": JITA,
        "state": "materialized" if materialized else "virtual",
        "liveEntityID": 90_000 + _actor_number if materialized else 0,
        "tripsCompleted": trips,
        "losses": losses,
        "replacementCount": losses,
        "pilot": {
            # PILOT_CHARACTER_ID_BASE + actor number, as the pilot directory does.
            "characterID": 2_120_000_000 + _actor_number,
            "characterName": name,
            "nameRevision": 2,
            "gender": 0,
            "typeID": 1373,
            "raceID": 1,
            "bloodlineID": 1,
            "ancestryID": 1,
            "schoolID": 11,
            "corporationID": 1000035,
            "allianceID": 0,
            "warFactionID": 0,
            "factionID": 500001,
            "affiliationRevision": 1,
            "securityStatus": 0,
            "createDateTime": "2023-10-23T12:00:00.000Z",
            "portraitSourceCharacterID": 3011299,
            "portraitRevision": 1,
            "title": "{} Pilot".format(role.title()),
        },
    }


def _flight(flight_id, family, system_id, phase, actor_ids, **overrides):
    """One flight, with every field the reader touches present and defaulted."""
    flight = {
        "flightID": flight_id,
        "family": family,
        "spawnGroupID": "fixture_{}_group".format(family),
        "routeID": "fixture_route_{}".format(system_id),
        "dynamicRouteSpec": None,
        "routeClass": "feeder",
        "riskBand": "highsec",
        "minimumSecurity": 0.5,
        "doctrineFactionKey": "caldari",
        "campaignID": None,
        "campaignName": None,
        "campaignIntensity": 0,
        "logisticsProfile": None,
        "miningSupportProfile": None,
        "resourceFamily": None,
        "actorIDs": list(actor_ids),
        "homeNodeIndex": 0,
        "homeStationID": JITA_44,
        "homeStationName": "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
        "homeSystemID": JITA,
        "homeSystemName": "Jita",
        "homeCorporationID": 1000035,
        "homeCorporationName": "Test Holdings",
        "homeFactionID": 500001,
        "homeFactionName": "Test Faction",
        "currentNodeIndex": 0,
        "currentSystemID": system_id,
        "direction": 1,
        "phase": phase,
        "nextTransitionAtMs": 0,
        "materialized": False,
        "physicalReservationID": None,
        "entityIDs": [],
        "leadEntityID": 0,
        "poweredUndock": None,
        "warpPlan": None,
        "miningFleetID": 0,
        "miningCycleNumber": 0,
        "miningManifest": None,
        "freightJobID": None,
        "virtualTravel": None,
        "encounterID": None,
        "roamingGroupID": None,
        "roamingPhase": None,
        "roamingGateID": None,
        "lastTransitionReason": "fixture",
        "lastError": None,
    }
    flight.update(overrides)
    return flight


def build_table_object(now_ms=None):
    """The whole ``npcRuntimeState`` table, ready for ``explode_to_rows``."""
    global _actor_number
    _actor_number = 0
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    soon = now_ms + 90_000

    actors = {}
    flights = {}

    def add(flight):
        flights[flight["flightID"]] = flight
        return flight

    def crew(flight_id, count, ship_type_id, role, names, **kwargs):
        made = [
            _actor(flight_id, ship_type_id, role, names[index], **kwargs)
            for index in range(count)
        ]
        for actor in made:
            actors[actor["actorID"]] = actor
        return [actor["actorID"] for actor in made]

    # A real ship on the grid, mining a named belt. The one flight in here a
    # player could actually shoot.
    add(_flight(
        "living_flight_1", "miner", JITA, "duty_live",
        crew("living_flight_1", 4, VENTURE, "miner",
             ["Raute Avabab", "Otinada Schenere", "Korako Sirikka", "Aramin Alkeren"],
             trips=16, materialized=True, corporation="Amarr Constructions"),
        materialized=True,
        routeClass="industrial",
        resourceFamily="ore",
        homeCorporationName="Amarr Constructions",
        nextTransitionAtMs=soon,
        miningCycleNumber=7,
        miningManifest={
            "cycleID": "living_flight_1:mining:1787331614054:000007",
            "cycleNumber": 7,
            "systemID": JITA,
            "beltID": BELT,
            "resourceFamily": "ore",
            "startedAtMs": now_ms - 120_000,
            "completedAtMs": 0,
            "source": "pending",
            "ore": [{"typeID": 34, "volumeM3": 900.0}],
            "totalVolumeM3": 900.0,
            "depositID": None,
            "depositStatus": None,
            "depositedAtMs": 0,
            "activityTimeMultiplier": 1,
            "lastError": None,
        },
    ))

    # A hauler on a freight job.
    add(_flight(
        "living_flight_2", "hauler", JITA, "virtual_transit",
        crew("living_flight_2", 1, BADGER, "hauler", ["Assilik Yemous"], trips=29),
        freightJobID="LEF-000001-fixture",
        nextTransitionAtMs=soon,
    ))

    # Camping a named gate. roamingPhase "camping" has to beat the family's own
    # "raiding", and the gate ID has to survive to the card.
    add(_flight(
        "living_flight_3", "pirate", JITA, "duty",
        crew("living_flight_3", 3, GILA, "highsec_pirate",
             ["Trois Sirmeneille", "Puumara Odaka", "Vuik Crielere"],
             band="veteran", corporation="Dominations", faction="Angel Cartel"),
        homeCorporationName="Dominations",
        homeFactionName="Angel Cartel",
        riskBand="lowsec",
        routeClass="frontier",
        roamingGroupID="roaming_living_flight_3",
        roamingPhase="camping",
        roamingGateID=GATE,
        nextTransitionAtMs=soon,
    ))

    # Police on a roam: same roamingGroupID branch, different answer, because
    # resolveFlightAssignment splits on family.
    add(_flight(
        "living_flight_4", "police", JITA, "virtual_transit",
        crew("living_flight_4", 2, CARACAL, "police",
             ["Catalenne Autio", "Hevas Arawaiken"],
             corporation="Caldari Police Contract"),
        homeCorporationName="Caldari Police Contract",
        roamingGroupID="roaming_living_flight_4",
        roamingPhase="transit",
        nextTransitionAtMs=soon,
    ))

    # In a fight. An encounterID beats every other test, camp included, so this
    # flight carries both.
    add(_flight(
        "living_flight_5", "pirate", JITA, "duty",
        crew("living_flight_5", 2, GILA, "highsec_pirate",
             ["Corillis Khurelem", "Oksen Lolkir"],
             band="veteran", losses=1, corporation="Dominations",
             faction="Angel Cartel"),
        homeCorporationName="Dominations",
        homeFactionName="Angel Cartel",
        encounterID="LUC-FIXTURE-1",
        roamingGroupID="roaming_living_flight_5",
        roamingPhase="camping",
        roamingGateID=GATE,
        campaignID="fixture_campaign",
        campaignName="Fixture Border Pressure",
        nextTransitionAtMs=soon,
    ))

    # Docked, so not in Local at all, and "available" rather than working.
    add(_flight(
        "living_flight_6", "shuttle", JITA, "docked",
        crew("living_flight_6", 1, SHUTTLE, "shuttle", ["Sanasna Hus"], trips=4),
        nextTransitionAtMs=soon,
    ))

    # Its actor rows are absent on purpose: an actorID with no row must cost the
    # pilot list, not the flight.
    add(_flight(
        "living_flight_7", "hauler", JITA, "virtual_crossing",
        ["living_actor_missing_1", "living_actor_missing_2"],
        nextTransitionAtMs=soon,
    ))

    # A different system, to prove the filter.
    add(_flight(
        "living_flight_8", "miner", SUKIRAH, "duty",
        crew("living_flight_8", 2, RETRIEVER, "miner",
             ["Elsebeth Rhiannon", "Mynxee Vachon"], trips=3),
        currentSystemID=SUKIRAH,
        homeStationID=SUKIRAH_STATION,
        nextTransitionAtMs=soon,
    ))

    encounters = {
        "LUC-FIXTURE-1": {
            "encounterID": "LUC-FIXTURE-1",
            "phase": "active",
            "kind": "roaming_system_contact",
            "battleClass": "skirmish",
            "campaignName": "Fixture Border Pressure",
            "targetSystemID": JITA,
            "targetGateID": GATE,
            "attackerActorIDs": ["living_actor_10", "living_actor_11"],
            "defenderActorIDs": ["living_actor_8", "living_actor_9"],
            "victimActorIDs": ["living_actor_9"],
            "startsAtMs": now_ms - 30_000,
            "materialized": False,
            "distressBeaconActive": True,
        },
        # Resolved: history, and the runtime prunes it. Must not be shown.
        "LUC-FIXTURE-2": {
            "encounterID": "LUC-FIXTURE-2",
            "phase": "resolved",
            "kind": "pirate_interdiction",
            "targetSystemID": JITA,
            "attackerActorIDs": [],
            "defenderActorIDs": [],
            "victimActorIDs": [],
        },
        # Another system's fight. Must not leak into Jita.
        "LUC-FIXTURE-3": {
            "encounterID": "LUC-FIXTURE-3",
            "phase": "active",
            "kind": "roaming_route_contact",
            "targetSystemID": SUKIRAH,
            "attackerActorIDs": [],
            "defenderActorIDs": [],
            "victimActorIDs": [],
        },
    }

    snapshot_at_ms = now_ms - SNAPSHOT_AGE_MS
    return {
        MANIFEST_KEY: {
            "storageSchemaVersion": 2,
            "stateSchemaVersion": 1,
            "status": "complete",
            "generation": 12,
            "batchToken": "LUV2-fixture-12-1",
            "snapshotUpdatedAtMs": snapshot_at_ms,
            "actorCount": len(actors),
            "flightCount": len(flights),
            "encounterCount": len(encounters),
            "writtenAtMs": snapshot_at_ms,
            "completedAtMs": snapshot_at_ms,
        },
        META_KEY: {
            "schemaVersion": 1,
            "populationRevision": 1,
            "populationSize": len(actors),
            "createdAtMs": now_ms - 3_600_000,
            "updatedAtMs": snapshot_at_ms,
            "nextEncounterNumber": 4,
            "nextConflictAtMs": now_ms + 600_000,
            "metrics": {},
        },
        ROAMING_KEY: {
            "storageSchemaVersion": 2,
            "roamingConflict": None,
            "pendingRoamingContacts": [],
        },
        ACTORS_GROUP: actors,
        FLIGHTS_GROUP: flights,
        ENCOUNTERS_GROUP: encounters,
    }
