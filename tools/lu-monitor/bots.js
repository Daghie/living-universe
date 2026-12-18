"use strict";
// Read the Living Universe ambient population out of a game store, read-only.
//
// Answers one question: who is in this solar system, and what is each of them
// doing? The population lives in table npcRuntimeState, one row per pilot and
// one per flight, written by livingUniverseState.js. A flight is the unit that
// has a job -- a wing of four Ventures on a belt, a Badger on a freight run, a
// gate camp -- so a flight is what this module returns, with its pilots
// attached.
//
// **This is a snapshot, not a live feed, and it can be half a minute old.**
// getPersistenceIntervalMs in livingUniverseRuntime.js scales the write
// interval with population: 5 s per thousand actors, so 25 s at the shipped
// population of 5,000, capped at 30 s. Every envelope carries snapshot.ageMs
// for that reason, and this module deliberately publishes no countdown to
// nextTransitionAtMs -- by the time a stale row is read, that transition has
// usually already happened in memory, and a countdown would render negative
// and look broken. dueInMs is exposed so the page can say "due" rather than
// tick.
//
// The labels are not this tool's invention. ACTIVITY_LABELS keys mirror
// resolveFlightAssignment (livingUniverseRuntime.js:2541) and the presence
// states mirror resolveActorPresence (:2556), so the panel's wording and the
// server's own idea of what a pilot is doing cannot drift.
//
// Nor are the *rules* this tool's invention any more. flightActivity() below
// used to carry its own copy of the family-to-assignment map, kept "line for
// line with the original" -- and the original moved on: resolveFlightAssignment
// is data-driven off the flight-family registry now, so a descriptor dropped
// into flightFamilies/families/ (which is the documented way to add a family,
// with no core edit) put flights in space that this panel reported as `idle`.
// It reads the registry directly instead. See flightActivity().
//
// The public entry points are readSystem() and readOverview().

const fs = require("node:fs");
const path = require("node:path");

const {
  ACTORS_GROUP,
  ENCOUNTERS_GROUP,
  FLIGHTS_GROUP,
  MANIFEST_KEY,
  NPC_TABLE,
  groupRowPrefix,
  splitRowKey,
} = require("./gamestoreRows.js");
const { NameBook } = require("./names.js");
const { openReadonly, tableExists } = require("./store.js");

// The server's own flight-family descriptors, read rather than copied.
//
// Reaching into server/src from the panel is established -- build_names.js:34
// requires server/src/space/worldData. Two things make this particular require
// need care, and both are why it goes through `descriptors.js` and not through
// `flightFamilies/index.js`:
//
//   1. **index.js requires gameStore transitively**, via the two spawn catalogs
//      it validates bands against. gameStore refuses to be imported in an
//      unisolated `node --test` process, so requiring the registry would take
//      the panel's own test suite out. `descriptors.js` requires nothing but fs
//      and path, on purpose.
//   2. **The panel and the registry are different installable modules.**
//      `tools/lu-monitor/` classifies as industrialHirelings and
//      `flightFamilies/` as livingUniverse (packaging/internal/modules/classify.go
//      :141 and :198), and the two install independently -- so on a
//      hirelings-only install this path does not exist. A hard require would
//      MODULE_NOT_FOUND the whole panel, including the crew-hiring GUI that is
//      the reason it ships with hirelings at all.
//
// So it is tolerated, not assumed. Absent, every family reports its own name,
// which is exactly what the server's own resolveFlightAssignment does for a
// family it does not know -- and the Universe tab is meaningless without
// livingUniverse anyway, because the rows it reads are written by it.
const FAMILIES_BY_KEY = (() => {
  const byKey = new Map();
  try {
    const { loadDescriptors } = require(
      path.join(__dirname, "..", "..", "server", "src", "space", "npc",
        "ambientTraffic", "flightFamilies", "descriptors.js"),
    );
    for (const descriptor of loadDescriptors()) {
      byKey.set(descriptor.key, descriptor);
    }
  } catch (error) {
    if (error && error.code !== "MODULE_NOT_FOUND") throw error;
    // livingUniverse is not installed. Nothing to do; see above.
  }
  return byKey;
})();

function familyDescriptor(key) {
  return FAMILIES_BY_KEY.get(String(key || "")) || null;
}

// Every registered family, in emitOrder. Empty when livingUniverse is absent.
function listFamilyDescriptors() {
  return [...FAMILIES_BY_KEY.values()]
    .sort((left, right) => left.emitOrder - right.emitOrder);
}

// The write interval at the shipped population, from getPersistenceIntervalMs.
// Only used to tell the reader how stale a snapshot is allowed to look before
// the page should say so.
const MAX_PERSIST_INTERVAL_MS = 30_000;

// SQLite parameter limit is 999 by default; stay well clear when fetching
// actor rows by exact key.
const ACTOR_KEY_BATCH = 400;

// Keys mirror resolveFlightAssignment(). Values are ours.
//
// The keys a family can produce come off the registry now, so this list is the
// wording rather than the vocabulary; bots.test.js asserts every assignment any
// registered family can resolve to has an entry, which is the check that fails
// when a new family arrives with a new assignment word.
const ACTIVITY_LABELS = {
  combat: "Fighting",
  // A pirate wing on a combat-probe gank (livingGank).
  ganking: "Ganking",
  gate_camp: "Camping a gate",
  counter_roam: "Hunting roamers",
  roaming: "Roaming",
  freight: "Hauling freight",
  mining: "Mining",
  salvage: "Recovering salvage",
  patrol: "Patrolling",
  defence_reserve: "Defence reserve",
  escort_reserve: "Escort reserve",
  mission_outbound: "Travelling to assignment",
  mission_arrived: "On assignment",
  mission_returning: "Returning for supplies",
  mission_returned: "Returned from assignment",
  escort: "Escorting a convoy",
  raiding: "Raiding",
  courier: "Courier run",
  // resolveFlightAssignment's last line returns the family name itself, and
  // "hauler" is the one family with no mapping above it -- a hauler between
  // freight jobs lands here. Without this entry the card would print the raw
  // key.
  hauler: "Hauling",
  idle: "Idle",
};

// The 19 states of PHASE in livingUniverseRuntime.js:137.
//
// Still a hand-kept copy, unlike the family map below: PHASE is a private const
// in a 56,000-line runtime module and is not exported, so there is nothing to
// read. The parity test in bots.test.js is what catches drift here -- it asserts
// one label per state against the runtime's own source.
const PHASE_LABELS = {
  docked: "Docked",
  virtual_departure: "Undocking",
  virtual_transit: "In transit",
  virtual_crossing: "Crossing a gate",
  virtual_station_approach: "Approaching a station",
  virtual_duty_departure: "Heading out to work",
  virtual_duty_return: "Heading home",
  duty: "On site",
  station_departure: "Leaving station",
  aligning: "Aligning",
  gate_arrival: "Arriving at a gate",
  warping_to_gate: "Warping to a gate",
  warping_across_system: "Warping",
  warping_to_station: "Warping to a station",
  warping_to_duty: "Warping to the site",
  duty_live: "Working, on grid",
  returning_to_station: "Returning to station",
  gate_dwell: "Holding at a gate",
  station_dwell: "Holding at a station",
};

// Wording for a family card. These values ARE this tool's invention -- the
// registry has no display name -- so a new family lands here as its own key
// until someone writes it a phrase. Every caller falls back to the key, so the
// worst case is a card reading "gatecamp" rather than a card reading nothing.
const FAMILY_LABELS = {
  hauler: "Hauler",
  shuttle: "Shuttle",
  miner: "Mining wing",
  salvage: "Salvage fleet",
  police: "Police patrol",
  pirate: "Pirate gang",
  convoy: "Freight convoy",
};

// Families the population model treats as the aggressors. Used only to badge a
// card; the hostility rules themselves are livingRoamingKernel's.
//
// Off the descriptors' `aggressiveSpawn` flag rather than a literal ["pirate"],
// so a second aggressor family badges without a panel edit. Falls back to the
// literal when livingUniverse is not installed, which keeps the badge working on
// whatever rows a mixed install happens to carry.
const HOSTILE_FAMILIES = FAMILIES_BY_KEY.size > 0
  ? listFamilyDescriptors()
    .filter((family) => family.aggressiveSpawn === true)
    .map((family) => family.key)
  : ["pirate"];

function asInt(value, fallback = 0) {
  const number = typeof value === "number" ? Math.trunc(value) : parseInt(value, 10);
  return Number.isNaN(number) ? fallback : number;
}

function asFloat(value, fallback = 0) {
  const number = typeof value === "number" ? value : parseFloat(value);
  return Number.isNaN(number) ? fallback : number;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// What this flight is doing, in resolveFlightAssignment's own vocabulary.
//
// The branch order is reimplemented, because the server holds the state in
// memory and this process only has the row. The *answers* are not: every one
// comes off the family descriptor, exactly as livingUniverseRuntime.js:2541
// does. So the copy is now the six lines of control flow below and nothing else,
// and a new family in flightFamilies/families/ is visible here the moment it
// registers.
//
// Order matters and matches the server's: an encounter beats a camp beats a
// campaign beats a freight job beats the family's own default.
function flightActivity(flight) {
  if (!isObject(flight)) return "idle";
  if (flight.gankOp) return "ganking";
  if (flight.missionJourney) return `mission_${flight.missionJourney.status}`;
  const family = String(flight.family || "");
  if (flight.encounterID) return "combat";
  const descriptor = familyDescriptor(family);
  if (flight.roamingGroupID) {
    if (String(flight.roamingPhase || "") === "camping") return "gate_camp";
    return (descriptor && descriptor.roamingAssignment) || "roaming";
  }
  if (flight.campaignID && descriptor && descriptor.campaignAssignment) {
    return descriptor.campaignAssignment;
  }
  if (flight.freightJobID) return "freight";
  // An unregistered family reports its own name, as the server does.
  return (descriptor && descriptor.assignment) || family || "idle";
}

// "docked" | "virtual" | "physical", mirroring resolveActorPresence.
//
// "physical" is the one that matters to a player: only a materialized flight
// is a real ship on the grid. The global cap is
// livingUniverseMaxMaterializedGlobal (180) against a population of 5,000, so
// most of a busy Local is virtual.
//
// "docked" pilots are in Local and in their station's guest list, like docked
// players (owner order, 28 Oct 2026; resolveActorPresence used to set
// localVisible: !docked).
function flightPresence(flight) {
  if (!isObject(flight)) return "virtual";
  if (flight.materialized === true) return "physical";
  return String(flight.phase || "") === "docked" ? "docked" : "virtual";
}

// The snapshot manifest, or null when the population has never been saved.
//
// status is "complete" only after every collection row for that generation is
// written; anything else means a write was in flight or failed, and the rows
// being read may be a mix of two generations.
function loadManifest(connection) {
  const row = connection
    .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key = ?`)
    .get(MANIFEST_KEY);
  if (!row) return null;
  let manifest;
  try {
    manifest = JSON.parse(row.json);
  } catch {
    return null;
  }
  return isObject(manifest) ? manifest : null;
}

// Whether this SQLite can filter inside the stored JSON.
//
// JSON1 has been compiled in by default since SQLite 3.38, so this is true
// everywhere in practice. The fallback exists because being wrong about it
// would mean an exception instead of a slower panel.
function supportsJsonExtract(connection) {
  try {
    connection.prepare("SELECT json_extract('{\"a\":1}', '$.a')").get();
  } catch {
    return false;
  }
  return true;
}

// Every flight whose currentSystemID is systemID, plus bad rows.
//
// The filter goes into SQLite rather than into JS. On the played world's 2,789
// flights that is the difference between 140 ms and 30 ms per poll, because
// the rows that do not match are never decoded. There is no index on the JSON,
// so this is still a scan -- it is the decode that was expensive.
//
// Two things about the WHERE clause are load-bearing.
//
// json_extract cannot be reached unguarded: given a malformed row it raises,
// and the exception takes down the whole query, so one corrupt record would
// read as an empty system.
//
// The guard is an OR rather than an AND so that a corrupt row still comes back
// and can be reported instead of vanishing. SQLite short-circuits OR, so
// json_extract is never evaluated for a row that failed json_valid. Doing it
// as a second sweep instead cost a whole extra scan, which on the real store
// measured 30 ms a poll for a condition that should never happen.
function loadFlightsForSystem(connection, systemID) {
  const prefix = groupRowPrefix(FLIGHTS_GROUP);
  let rows;
  if (supportsJsonExtract(connection)) {
    rows = connection
      .prepare(
        `SELECT key, json FROM "${NPC_TABLE}" WHERE key LIKE ? AND (` +
        "NOT json_valid(json) " +
        "OR json_extract(json, '$.currentSystemID') = ?)"
      )
      .all(prefix + "%", systemID);
  } else {
    rows = connection
      .prepare(`SELECT key, json FROM "${NPC_TABLE}" WHERE key LIKE ?`)
      .all(prefix + "%");
  }

  const flights = [];
  const errors = [];
  for (const row of rows) {
    let record;
    try {
      record = JSON.parse(row.json);
    } catch (error) {
      const [, entityKey] = splitRowKey(row.key);
      errors.push({ id: entityKey || row.key, error: String(error.message) });
      continue;
    }
    if (!isObject(record)) continue;
    if (asInt(record.currentSystemID) === systemID) flights.push(record);
  }
  return { flights, errors };
}

// Actor rows for actorIDs, keyed by actorID.
//
// Fetched by exact key in batches rather than by scanning the group: a busy
// system is a hundred pilots out of five thousand.
function loadActors(connection, actorIDs) {
  const prefix = groupRowPrefix(ACTORS_GROUP);
  const wanted = actorIDs.filter((actorID) => actorID).map(String);
  const actors = {};
  const errors = [];
  for (let start = 0; start < wanted.length; start += ACTOR_KEY_BATCH) {
    const batch = wanted.slice(start, start + ACTOR_KEY_BATCH);
    const placeholders = batch.map(() => "?").join(",");
    const rows = connection
      .prepare(`SELECT key, json FROM "${NPC_TABLE}" WHERE key IN (${placeholders})`)
      .all(...batch.map((actorID) => prefix + actorID));
    for (const row of rows) {
      let record;
      try {
        record = JSON.parse(row.json);
      } catch (error) {
        errors.push({ id: row.key, error: String(error.message) });
        continue;
      }
      if (isObject(record) && record.actorID) {
        actors[String(record.actorID)] = record;
      }
    }
  }
  return { actors, errors };
}

// Unresolved encounters targeting systemID.
//
// Resolved ones are history and the runtime prunes them, so they are dropped
// here rather than shown as a fight that is not happening.
function loadEncountersForSystem(connection, systemID) {
  const prefix = groupRowPrefix(ENCOUNTERS_GROUP);
  const rows = connection
    .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key LIKE ?`)
    .all(prefix + "%");
  const encounters = [];
  for (const row of rows) {
    let record;
    try {
      record = JSON.parse(row.json);
    } catch {
      continue;
    }
    if (!isObject(record)) continue;
    if (asInt(record.targetSystemID) !== systemID) continue;
    if (String(record.phase || "") === "resolved") continue;
    encounters.push(record);
  }
  return encounters;
}

function normalizePilot(actor, book) {
  const pilot = isObject(actor.pilot) ? actor.pilot : {};
  return {
    actorID: String(actor.actorID || ""),
    characterID: asInt(pilot.characterID),
    name: pilot.characterName || null,
    title: pilot.title || null,
    role: actor.role || null,
    hull: book.hull(actor.shipTypeID),
    equipmentBand: actor.equipmentBand || null,
    doctrineID: actor.doctrineID || null,
    // "virtual" or "materialized", set alongside the flight's own flag.
    state: actor.state || null,
    tripsCompleted: asInt(actor.tripsCompleted),
    losses: asInt(actor.losses),
    replacementCount: asInt(actor.replacementCount),
    portraitSourceCharacterID: asInt(pilot.portraitSourceCharacterID),
    capabilities: (actor.capabilities || [])
      .filter((capability) => capability)
      .map(String),
  };
}

// The specific thing this flight is working on, if it has one.
//
// Returns null for a flight that is simply travelling. `label` is a phrase the
// card can print after the activity, so it reads "Mining - Sukirah IX -
// Asteroid Belt 2".
function normalizeJob(flight, activity, book) {
  const manifest = flight.miningManifest;
  const gankOp = flight.gankOp;
  if (activity === "ganking" && isObject(gankOp)) {
    return {
      kind: "ganking",
      label: gankOp.band ? `${gankOp.band} sec` : null,
      status: gankOp.phase || null,
      target: gankOp.targetName || null,
      engageAtMs: asInt(gankOp.searchEndsAtMs || gankOp.searchStartsAtMs),
      reference: String(gankOp.id || ""),
    };
  }
  if (activity === "mining" && isObject(manifest)) {
    const belt = book.belt(manifest.beltID);
    const ore = Array.isArray(manifest.ore) ? manifest.ore : [];
    return {
      kind: "mining",
      label: belt ? belt.name : null,
      belt,
      // An ore anomaly the anomaly picker chose, rather than a belt. Ice, gas and expedition
      // sites are instanced too but carry no `oreAnomaly` flag.
      anomaly: String(manifest.resourceFamily || "ore") === "ore" &&
        Boolean(manifest.currentSite && manifest.currentSite.oreAnomaly === true) &&
        asInt(manifest.currentSite.instanceID) > 0,
      cycleNumber: asInt(manifest.cycleNumber),
      resourceFamily: manifest.resourceFamily || null,
      volumeM3: asFloat(manifest.totalVolumeM3),
      oreKinds: ore.length,
      // "pending" until the cycle is credited on docking; a deposit ID appears
      // once livingEconomy has taken the ore.
      status: manifest.source || null,
      reference: manifest.cycleID || null,
    };
  }

  if (flight.freightJobID) {
    return {
      kind: "freight",
      label: null,
      reference: String(flight.freightJobID),
    };
  }

  if (activity === "gate_camp") {
    const gate = book.gate(flight.roamingGateID);
    return {
      kind: "camp",
      label: gate ? gate.name : null,
      gate,
      reference: String(flight.roamingGroupID || ""),
    };
  }

  if (activity === "roaming" || activity === "counter_roam") {
    return {
      kind: "roam",
      label: flight.roamingPhase || null,
      reference: String(flight.roamingGroupID || ""),
    };
  }

  if (flight.encounterID) {
    return {
      kind: "combat",
      label: flight.campaignName || null,
      reference: String(flight.encounterID),
    };
  }

  return null;
}

// Turn a stored flight row into the flat shape the panel renders.
function normalizeFlight(flight, actorsByID, nowMs, book) {
  const activity = flightActivity(flight);
  const presence = flightPresence(flight);
  const family = String(flight.family || "");
  const actorIDs = (flight.actorIDs || []).map(String);
  const pilots = actorIDs
    .filter((actorID) => actorID in actorsByID)
    .map((actorID) => normalizePilot(actorsByID[actorID], book));
  const dueAtMs = asInt(flight.nextTransitionAtMs);
  const job = normalizeJob(flight, activity, book);

  return {
    flightID: String(flight.flightID || ""),
    family,
    familyLabel: FAMILY_LABELS[family] || family || "unknown",
    activity,
    activityLabel: (ACTIVITY_LABELS[activity] || activity) +
      (activity === "mining" && job && job.anomaly ? " (Anomaly)" : ""),
    phase: String(flight.phase || ""),
    phaseLabel:
      PHASE_LABELS[String(flight.phase || "")] || flight.phase || "unknown",
    presence,
    physical: presence === "physical",
    docked: presence === "docked",
    // Docked pilots are the ones Local will not show you at all.
    inLocal: presence !== "docked",
    hostile: HOSTILE_FAMILIES.includes(family),
    corporationName: flight.homeCorporationName || null,
    corporationID: asInt(flight.homeCorporationID),
    factionName: flight.homeFactionName || null,
    homeStation: book.station(flight.homeStationID),
    homeSystem: book.system(flight.homeSystemID),
    riskBand: flight.riskBand || null,
    routeClass: flight.routeClass || null,
    routeID: flight.routeID || null,
    campaignName: flight.campaignName || null,
    spawnGroupID: flight.spawnGroupID || null,
    job,
    // Deliberately not a countdown. See the module comment: the snapshot is
    // old enough that this is usually already in the past.
    dueAtMs,
    dueInMs: dueAtMs ? dueAtMs - nowMs : null,
    pilotCount: pilots.length,
    pilots,
    lastTransitionReason: flight.lastTransitionReason || null,
  };
}

function normalizeEncounter(encounter, book) {
  return {
    encounterID: String(encounter.encounterID || ""),
    phase: encounter.phase || null,
    kind: encounter.kind || null,
    campaignName: encounter.campaignName || null,
    battleClass: encounter.battleClass || null,
    attackerCount: (encounter.attackerActorIDs || []).length,
    defenderCount: (encounter.defenderActorIDs || []).length,
    victimCount: (encounter.victimActorIDs || []).length,
    gate: book.gate(encounter.targetGateID),
    startsAtMs: asInt(encounter.startsAtMs),
    materialized: encounter.materialized === true,
    distressBeaconActive: encounter.distressBeaconActive === true,
  };
}

// System-level totals. Counts pilots, not flights, where a player would.
function summarize(flights, encounters) {
  const inSpace = flights.filter((flight) => !flight.docked);
  const physical = flights.filter((flight) => flight.physical);
  const activities = {};
  const families = {};
  for (const flight of inSpace) {
    activities[flight.activity] =
      (activities[flight.activity] || 0) + flight.pilotCount;
    families[flight.family] = (families[flight.family] || 0) + flight.pilotCount;
  }
  const pilotSum = (items) =>
    items.reduce((sum, flight) => sum + flight.pilotCount, 0);
  return {
    flightCount: flights.length,
    pilotCount: pilotSum(flights),
    inSpaceFlights: inSpace.length,
    inSpacePilots: pilotSum(inSpace),
    dockedFlights: flights.length - inSpace.length,
    dockedPilots: pilotSum(flights.filter((flight) => flight.docked)),
    physicalFlights: physical.length,
    physicalPilots: pilotSum(physical),
    hostilePilots: pilotSum(inSpace.filter((flight) => flight.hostile)),
    campingFlights: inSpace.filter((flight) => flight.activity === "gate_camp")
      .length,
    activities,
    families,
    encounterCount: encounters.length,
    activeEncounters: encounters.filter(
      (encounter) => encounter.phase === "active"
    ).length,
  };
}

// How old the rows are, and whether the write that made them finished.
function snapshot(manifest, nowMs) {
  manifest = manifest || {};
  const updatedAtMs = asInt(manifest.snapshotUpdatedAtMs);
  const ageMs = updatedAtMs ? Math.max(0, nowMs - updatedAtMs) : null;
  return {
    updatedAtMs,
    ageMs,
    stale: ageMs !== null && ageMs > MAX_PERSIST_INTERVAL_MS * 2,
    status: manifest.status || null,
    complete: manifest.status === "complete",
    generation: asInt(manifest.generation),
    actorCount: asInt(manifest.actorCount),
    flightCount: asInt(manifest.flightCount),
    encounterCount: asInt(manifest.encounterCount),
    maxIntervalMs: MAX_PERSIST_INTERVAL_MS,
  };
}

function buildEnvelope(dbPath, nowMs, book) {
  return {
    nowMs,
    dbPath,
    available: false,
    message: null,
    namesLoaded: book.loaded,
    hullNamesLoaded: book.hasHulls,
    system: null,
    snapshot: snapshot(null, nowMs),
    flights: [],
    encounters: [],
    totals: summarize([], []),
    errors: [],
  };
}

// Open and sanity-check, or fill in `message` and return null.
function open(dbPath, envelope) {
  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) {
    envelope.message = `No game store at ${dbPath}`;
    return null;
  }
  let connection;
  try {
    connection = openReadonly(dbPath);
  } catch (error) {
    envelope.message = `Could not open the game store read-only: ${error.message}`;
    return null;
  }
  if (!tableExists(connection, NPC_TABLE)) {
    connection.close();
    envelope.message =
      `This game store has no ${NPC_TABLE} table, so there is no ambient ` +
      "population in it. Either Living Universe is not installed in this " +
      "tree, or livingUniverseEnabled is off.";
    return null;
  }
  return connection;
}

// Every bot in systemID, with what it is doing. Never raises.
//
// `available` is false when the database or the population table is not there.
// An empty `flights` with `available` true is a real answer: that system has
// no traffic in it.
function readSystem(dbPath, systemID, { book = null, nowMs = null } = {}) {
  nowMs = nowMs != null ? Math.trunc(nowMs) : Date.now();
  book = book || NameBook.load();
  systemID = asInt(systemID);
  const envelope = buildEnvelope(dbPath, nowMs, book);
  envelope.system = book.system(systemID);

  if (!systemID) {
    envelope.message = "Pick a solar system.";
    return envelope;
  }

  const connection = open(dbPath, envelope);
  if (connection === null) return envelope;

  try {
    const manifest = loadManifest(connection);
    envelope.snapshot = snapshot(manifest, nowMs);
    if (manifest === null) {
      envelope.message =
        "The population has never been written to this game store. Start " +
        "the server, or run /population status in game to see whether " +
        "Living Universe is running.";
      return envelope;
    }

    const { flights: rawFlights, errors } = loadFlightsForSystem(
      connection, systemID
    );
    const actorIDs = rawFlights.flatMap((flight) => flight.actorIDs || []);
    const { actors: actorsByID, errors: actorErrors } = loadActors(
      connection, actorIDs
    );
    errors.push(...actorErrors);

    const flights = [];
    for (const raw of rawFlights) {
      try {
        flights.push(normalizeFlight(raw, actorsByID, nowMs, book));
      } catch (error) {
        // One bad row must not blank the panel.
        errors.push({
          id: String(raw.flightID || "a flight"),
          error: String(error),
        });
      }
    }

    const encounters = loadEncountersForSystem(connection, systemID).map(
      (encounter) => normalizeEncounter(encounter, book)
    );

    // In space before docked, then the loudest activity first, then by size so
    // a wing of four outranks a lone shuttle.
    const activityRank = {};
    Object.keys(ACTIVITY_LABELS).forEach((name, index) => {
      activityRank[name] = index;
    });
    const rankCount = Object.keys(activityRank).length;
    flights.sort((a, b) =>
      (a.docked - b.docked) ||
      ((!a.physical) - (!b.physical)) ||
      ((activityRank[a.activity] ?? rankCount) -
        (activityRank[b.activity] ?? rankCount)) ||
      (b.pilotCount - a.pilotCount) ||
      (a.flightID < b.flightID ? -1 : a.flightID > b.flightID ? 1 : 0)
    );

    envelope.available = true;
    envelope.flights = flights;
    envelope.encounters = encounters;
    envelope.totals = summarize(flights, encounters);
    envelope.errors = errors;
    if (flights.length === 0) {
      envelope.message =
        "No ambient traffic in this system. The population is spread over " +
        "the routes in livingUniverseRuntime's route table, so most systems " +
        "are empty most of the time.";
    }
    return envelope;
  } catch (error) {
    envelope.message = `Read failed: ${error.message}`;
    return envelope;
  } finally {
    connection.close();
  }
}

// The busiest systems, for the picker before a system is chosen.
//
// Costs a scan of every flight row, so it is a separate call the page makes
// once rather than part of the per-system poll.
function readOverview(dbPath, { book = null, nowMs = null, limit = 12 } = {}) {
  nowMs = nowMs != null ? Math.trunc(nowMs) : Date.now();
  book = book || NameBook.load();
  const envelope = {
    nowMs,
    available: false,
    message: null,
    snapshot: snapshot(null, nowMs),
    busiest: [],
  };

  const connection = open(dbPath, envelope);
  if (connection === null) return envelope;

  try {
    const manifest = loadManifest(connection);
    envelope.snapshot = snapshot(manifest, nowMs);
    const prefix = groupRowPrefix(FLIGHTS_GROUP);
    // Only the two fields the tally needs are decoded, which is what keeps a
    // whole-population scan to roughly the cost of one system read.
    let rows;
    if (supportsJsonExtract(connection)) {
      rows = connection
        .prepare(
          "SELECT json_extract(json, '$.currentSystemID') AS systemID, " +
          "json_extract(json, '$.family') AS family " +
          `FROM "${NPC_TABLE}" WHERE key LIKE ? AND json_valid(json)`
        )
        .all(prefix + "%")
        .map((row) => [asInt(row.systemID), row.family]);
    } else {
      rows = [];
      for (const row of connection
        .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key LIKE ?`)
        .all(prefix + "%")) {
        let record;
        try {
          record = JSON.parse(row.json);
        } catch {
          continue;
        }
        if (isObject(record)) {
          rows.push([asInt(record.currentSystemID), record.family]);
        }
      }
    }

    const tally = new Map();
    for (const [systemID, family] of rows) {
      if (!systemID) continue;
      if (!tally.has(systemID)) tally.set(systemID, { flights: 0, pirates: 0 });
      const entry = tally.get(systemID);
      entry.flights += 1;
      if (HOSTILE_FAMILIES.includes(family)) entry.pirates += 1;
    }

    const busiest = [...tally.entries()]
      .sort((a, b) => b[1].flights - a[1].flights || a[0] - b[0])
      .slice(0, limit);
    envelope.available = true;
    envelope.busiest = busiest.map(([systemID, counts]) => ({
      system: book.system(systemID),
      flights: counts.flights,
      pirateFlights: counts.pirates,
    }));
    envelope.systemsWithTraffic = tally.size;
    return envelope;
  } catch (error) {
    envelope.message = `Read failed: ${error.message}`;
    return envelope;
  } finally {
    connection.close();
  }
}

module.exports = {
  MAX_PERSIST_INTERVAL_MS,
  ACTIVITY_LABELS,
  PHASE_LABELS,
  FAMILY_LABELS,
  HOSTILE_FAMILIES,
  openReadonly,
  loadManifest,
  // Exported for the parity tests: they drive one case per registered family,
  // and they must see the same descriptors flightActivity() does -- including
  // seeing none of them when livingUniverse is not installed.
  familyDescriptor,
  listFamilyDescriptors,
  flightActivity,
  flightPresence,
  normalizeJob,
  readSystem,
  readOverview,
};
