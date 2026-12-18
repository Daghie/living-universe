"use strict";

/**
 * Build a Living Universe population for the fixture game store.
 *
 * Unlike `fixture_contracts.js`, which drives Living Universe's own contract
 * service to get genuine records, these rows are written by hand. The population
 * runtime cannot be asked for them offline: `livingUniverseRuntime.js` requires
 * `gameStore`, which loads `better-sqlite3`, and building the population at
 * all means `buildPopulationPlan` walking the route table against a loaded
 * world. Reaching for that would give this tool the native-module dependency it
 * exists to avoid.
 *
 * So the shape is pinned a different way. Every field name and every value here
 * was read out of a real played world -- the prod worktree's game store,
 * 2026-08-21, generation 469, 5,000 actors in 2,789 flights -- and the IDs are
 * real: Jita is 30000142, belt 40140121 really is "Sukirah IX - Asteroid Belt 2",
 * gate 50014001 really is "Stargate (Tama)". If Living Universe changes the
 * record shape, these rows go stale silently, which is the cost of not being
 * able to generate them. `verifyLivingUniverse*.js` in the server is what
 * actually guards the writer.
 *
 * The population is deliberately awkward. It covers every branch of
 * `flight_activity` including the precedence between them, all three presence
 * states, a flight whose actor rows are missing, an encounter in another system
 * and one already resolved.
 */

// These mirror gamestoreRows.js (itself mirroring V2_PATHS in
// livingUniverseState.js and ROW_GROUPS in sqliteStore.js).
const ACTORS_GROUP = "livingUniverseActorsV2";
const FLIGHTS_GROUP = "livingUniverseFlightsV2";
const ENCOUNTERS_GROUP = "livingUniverseEncountersV2";
const MANIFEST_KEY = "livingUniverseStorageV2";
const META_KEY = "livingUniverseMetaV2";
const ROAMING_KEY = "livingUniverseRoamingV2";

// Real IDs, so the fixture exercises the name cache rather than its fallbacks.
const JITA = 30000142;
const SUKIRAH = 30002200;
const JITA_44 = 60003760;
const SUKIRAH_STATION = 60007147;
const BELT = 40140121;        // Sukirah IX - Asteroid Belt 2
const GATE = 50014001;        // Stargate (Tama)

const VENTURE = 32880;
const BADGER = 648;
const NEREUS = 650;
const SHUTTLE = 672;          // Caldari Shuttle
const CARACAL = 621;
const GILA = 17715;
const RETRIEVER = 17478;

// The snapshot is deliberately old enough to be believable and young enough not
// to trip the stale flag, which is 2x the 30 s persistence ceiling.
const SNAPSHOT_AGE_MS = 8_000;

let _actorNumber = 0;

/** Python's str.title(): capitalize the first letter of every run of letters. */
function title(text) {
  return String(text).replace(
    /[A-Za-z]+/g,
    (word) => word[0].toUpperCase() + word.slice(1).toLowerCase()
  );
}

/** One pilot. actorID and characterID follow the runtime's own numbering. */
function _actor(flightID, shipTypeID, role, name, options = {}) {
  const {
    trips = 0,
    losses = 0,
    materialized = false,
    band = "standard",
    corporation = "Test Holdings",
    faction = "Test Faction",
  } = options;
  _actorNumber += 1;
  const actorID = `living_actor_${_actorNumber}`;
  return {
    actorID: actorID,
    flightID: flightID,
    profileID: `fixture_${role}_${shipTypeID}`,
    shipTypeID: shipTypeID,
    doctrineID: `fixture_${role}_v1`,
    role: role,
    capabilities: [role],
    currentAssignment: role,
    equipmentBand: band,
    homeStationID: JITA_44,
    homeStationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
    homeSystemID: JITA,
    homeSystemName: "Jita",
    corporationID: 1000035,
    corporationName: corporation,
    factionID: 500001,
    factionName: faction,
    raceID: 1,
    pirateFactionKey: null,
    profession: role,
    currentSystemID: JITA,
    state: materialized ? "materialized" : "virtual",
    liveEntityID: materialized ? 90_000 + _actorNumber : 0,
    tripsCompleted: trips,
    losses: losses,
    replacementCount: losses,
    pilot: {
      // PILOT_CHARACTER_ID_BASE + actor number, as the pilot directory does.
      characterID: 2_120_000_000 + _actorNumber,
      characterName: name,
      nameRevision: 2,
      gender: 0,
      typeID: 1373,
      raceID: 1,
      bloodlineID: 1,
      ancestryID: 1,
      schoolID: 11,
      corporationID: 1000035,
      allianceID: 0,
      warFactionID: 0,
      factionID: 500001,
      affiliationRevision: 1,
      securityStatus: 0,
      createDateTime: "2023-10-23T12:00:00.000Z",
      portraitSourceCharacterID: 3011299,
      portraitRevision: 1,
      title: `${title(role)} Pilot`,
    },
  };
}

/** One flight, with every field the reader touches present and defaulted. */
function _flight(flightID, family, systemID, phase, actorIDs, overrides = {}) {
  const flight = {
    flightID: flightID,
    family: family,
    spawnGroupID: `fixture_${family}_group`,
    routeID: `fixture_route_${systemID}`,
    dynamicRouteSpec: null,
    routeClass: "feeder",
    riskBand: "highsec",
    minimumSecurity: 0.5,
    doctrineFactionKey: "caldari",
    campaignID: null,
    campaignName: null,
    campaignIntensity: 0,
    logisticsProfile: null,
    miningSupportProfile: null,
    resourceFamily: null,
    actorIDs: actorIDs.slice(),
    homeNodeIndex: 0,
    homeStationID: JITA_44,
    homeStationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
    homeSystemID: JITA,
    homeSystemName: "Jita",
    homeCorporationID: 1000035,
    homeCorporationName: "Test Holdings",
    homeFactionID: 500001,
    homeFactionName: "Test Faction",
    currentNodeIndex: 0,
    currentSystemID: systemID,
    direction: 1,
    phase: phase,
    nextTransitionAtMs: 0,
    materialized: false,
    physicalReservationID: null,
    entityIDs: [],
    leadEntityID: 0,
    poweredUndock: null,
    warpPlan: null,
    miningFleetID: 0,
    miningCycleNumber: 0,
    miningManifest: null,
    freightJobID: null,
    virtualTravel: null,
    encounterID: null,
    roamingGroupID: null,
    roamingPhase: null,
    roamingGateID: null,
    lastTransitionReason: "fixture",
    lastError: null,
  };
  Object.assign(flight, overrides);
  return flight;
}

/** The whole `npcRuntimeState` table, ready for `explode_to_rows`. */
function buildTableObject(nowMsArg = null) {
  _actorNumber = 0;
  const nowMs = Math.trunc(nowMsArg != null ? nowMsArg : Date.now());
  const soon = nowMs + 90_000;

  const actors = {};
  const flights = {};

  function add(flight) {
    flights[flight.flightID] = flight;
    return flight;
  }

  function crew(flightID, count, shipTypeID, role, names, options = {}) {
    const made = [];
    for (let index = 0; index < count; index += 1) {
      made.push(_actor(flightID, shipTypeID, role, names[index], options));
    }
    for (const actor of made) {
      actors[actor.actorID] = actor;
    }
    return made.map((actor) => actor.actorID);
  }

  // A real ship on the grid, mining a named belt. The one flight in here a
  // player could actually shoot.
  add(_flight(
    "living_flight_1", "miner", JITA, "duty_live",
    crew("living_flight_1", 4, VENTURE, "miner",
      ["Raute Avabab", "Otinada Schenere", "Korako Sirikka", "Aramin Alkeren"],
      { trips: 16, materialized: true, corporation: "Amarr Constructions" }),
    {
      materialized: true,
      routeClass: "industrial",
      resourceFamily: "ore",
      homeCorporationName: "Amarr Constructions",
      nextTransitionAtMs: soon,
      miningCycleNumber: 7,
      miningManifest: {
        cycleID: "living_flight_1:mining:1787331614054:000007",
        cycleNumber: 7,
        systemID: JITA,
        beltID: BELT,
        resourceFamily: "ore",
        startedAtMs: nowMs - 120_000,
        completedAtMs: 0,
        source: "pending",
        ore: [{ typeID: 34, volumeM3: 900.0 }],
        totalVolumeM3: 900.0,
        depositID: null,
        depositStatus: null,
        depositedAtMs: 0,
        activityTimeMultiplier: 1,
        lastError: null,
      },
    }
  ));

  // A hauler on a freight job.
  add(_flight(
    "living_flight_2", "hauler", JITA, "virtual_transit",
    crew("living_flight_2", 1, BADGER, "hauler", ["Assilik Yemous"], { trips: 29 }),
    {
      freightJobID: "LEF-000001-fixture",
      nextTransitionAtMs: soon,
    }
  ));

  // Camping a named gate. roamingPhase "camping" has to beat the family's own
  // "raiding", and the gate ID has to survive to the card.
  add(_flight(
    "living_flight_3", "pirate", JITA, "duty",
    crew("living_flight_3", 3, GILA, "highsec_pirate",
      ["Trois Sirmeneille", "Puumara Odaka", "Vuik Crielere"],
      { band: "veteran", corporation: "Dominations", faction: "Angel Cartel" }),
    {
      homeCorporationName: "Dominations",
      homeFactionName: "Angel Cartel",
      riskBand: "lowsec",
      routeClass: "frontier",
      roamingGroupID: "roaming_living_flight_3",
      roamingPhase: "camping",
      roamingGateID: GATE,
      nextTransitionAtMs: soon,
    }
  ));

  // Police on a roam: same roamingGroupID branch, different answer, because
  // resolveFlightAssignment splits on family.
  add(_flight(
    "living_flight_4", "police", JITA, "virtual_transit",
    crew("living_flight_4", 2, CARACAL, "police",
      ["Catalenne Autio", "Hevas Arawaiken"],
      { corporation: "Caldari Police Contract" }),
    {
      homeCorporationName: "Caldari Police Contract",
      roamingGroupID: "roaming_living_flight_4",
      roamingPhase: "transit",
      nextTransitionAtMs: soon,
    }
  ));

  // In a fight. An encounterID beats every other test, camp included, so this
  // flight carries both.
  add(_flight(
    "living_flight_5", "pirate", JITA, "duty",
    crew("living_flight_5", 2, GILA, "highsec_pirate",
      ["Corillis Khurelem", "Oksen Lolkir"],
      { band: "veteran", losses: 1, corporation: "Dominations",
        faction: "Angel Cartel" }),
    {
      homeCorporationName: "Dominations",
      homeFactionName: "Angel Cartel",
      encounterID: "LUC-FIXTURE-1",
      roamingGroupID: "roaming_living_flight_5",
      roamingPhase: "camping",
      roamingGateID: GATE,
      campaignID: "fixture_campaign",
      campaignName: "Fixture Border Pressure",
      nextTransitionAtMs: soon,
    }
  ));

  // Docked, so not in Local at all, and "available" rather than working.
  add(_flight(
    "living_flight_6", "shuttle", JITA, "docked",
    crew("living_flight_6", 1, SHUTTLE, "shuttle", ["Sanasna Hus"], { trips: 4 }),
    {
      nextTransitionAtMs: soon,
    }
  ));

  // Its actor rows are absent on purpose: an actorID with no row must cost the
  // pilot list, not the flight.
  add(_flight(
    "living_flight_7", "hauler", JITA, "virtual_crossing",
    ["living_actor_missing_1", "living_actor_missing_2"],
    {
      nextTransitionAtMs: soon,
    }
  ));

  // A different system, to prove the filter.
  add(_flight(
    "living_flight_8", "miner", SUKIRAH, "duty",
    crew("living_flight_8", 2, RETRIEVER, "miner",
      ["Elsebeth Rhiannon", "Mynxee Vachon"], { trips: 3 }),
    {
      currentSystemID: SUKIRAH,
      homeStationID: SUKIRAH_STATION,
      nextTransitionAtMs: soon,
    }
  ));

  const encounters = {
    "LUC-FIXTURE-1": {
      encounterID: "LUC-FIXTURE-1",
      phase: "active",
      kind: "roaming_system_contact",
      battleClass: "skirmish",
      campaignName: "Fixture Border Pressure",
      targetSystemID: JITA,
      targetGateID: GATE,
      attackerActorIDs: ["living_actor_10", "living_actor_11"],
      defenderActorIDs: ["living_actor_8", "living_actor_9"],
      victimActorIDs: ["living_actor_9"],
      startsAtMs: nowMs - 30_000,
      materialized: false,
      distressBeaconActive: true,
    },
    // Resolved: history, and the runtime prunes it. Must not be shown.
    "LUC-FIXTURE-2": {
      encounterID: "LUC-FIXTURE-2",
      phase: "resolved",
      kind: "pirate_interdiction",
      targetSystemID: JITA,
      attackerActorIDs: [],
      defenderActorIDs: [],
      victimActorIDs: [],
    },
    // Another system's fight. Must not leak into Jita.
    "LUC-FIXTURE-3": {
      encounterID: "LUC-FIXTURE-3",
      phase: "active",
      kind: "roaming_route_contact",
      targetSystemID: SUKIRAH,
      attackerActorIDs: [],
      defenderActorIDs: [],
      victimActorIDs: [],
    },
  };

  const snapshotAtMs = nowMs - SNAPSHOT_AGE_MS;
  return {
    [MANIFEST_KEY]: {
      storageSchemaVersion: 2,
      stateSchemaVersion: 1,
      status: "complete",
      generation: 12,
      batchToken: "LUV2-fixture-12-1",
      snapshotUpdatedAtMs: snapshotAtMs,
      actorCount: Object.keys(actors).length,
      flightCount: Object.keys(flights).length,
      encounterCount: Object.keys(encounters).length,
      writtenAtMs: snapshotAtMs,
      completedAtMs: snapshotAtMs,
    },
    [META_KEY]: {
      schemaVersion: 1,
      populationRevision: 1,
      populationSize: Object.keys(actors).length,
      createdAtMs: nowMs - 3_600_000,
      updatedAtMs: snapshotAtMs,
      nextEncounterNumber: 4,
      nextConflictAtMs: nowMs + 600_000,
      metrics: {},
    },
    [ROAMING_KEY]: {
      storageSchemaVersion: 2,
      roamingConflict: null,
      pendingRoamingContacts: [],
    },
    [ACTORS_GROUP]: actors,
    [FLIGHTS_GROUP]: flights,
    [ENCOUNTERS_GROUP]: encounters,
  };
}

module.exports = {
  buildTableObject,
  SNAPSHOT_AGE_MS,
  JITA,
  SUKIRAH,
  JITA_44,
  SUKIRAH_STATION,
  BELT,
  GATE,
  VENTURE,
  BADGER,
  NEREUS,
  SHUTTLE,
  CARACAL,
  GILA,
  RETRIEVER,
};
