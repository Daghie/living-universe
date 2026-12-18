"use strict";
// The whole ambient population at once, rather than one system of it.
//
// The Local space tab answers "who is in my system". This answers "what is the
// world doing" -- how many pilots exist, how many are real ships, what they are
// all busy with, and what the economy and the conflict layer are up to. It is
// the translation of dhaginator's sidecar monitor onto this tree: same
// question, different plumbing, and the cards that described his Law-33 gates
// are gone because this tree has no gates to describe.
//
// Two sources, and the difference matters.
//
// The bridge is live. It calls livingUniverseRuntime.getStatus() inside the
// server, so the counts are this second's, and it can report things that exist
// nowhere on disk -- the scheduler's metrics, the physical budget, RSS.
//
// The game store is not. It is the same up-to-25-second snapshot the Local
// space tab reads, and it is what is left when the server is stopped. Every
// number sourced from it is labelled, and the page says how old the snapshot
// is, for the reason bots.js spells out at length: a stale figure presented as
// a live one is worse than no figure.
//
// mergeUniverse() puts the two together and marks every section with where it
// came from, so the tab renders one shape whether or not the server is up.
//
// Read-only throughout, like every other reader here.

const fs = require("node:fs");

const {
  ACTORS_GROUP,
  ENCOUNTERS_GROUP,
  ECONOMY_INDUSTRY_JOBS_GROUP,
  ECONOMY_INDUSTRY_PILOTS_GROUP,
  FLIGHTS_GROUP,
  META_KEY,
  POPULATION_KEY,
  NPC_TABLE,
  groupRowPrefix,
} = require("./gamestoreRows.js");
const {
  ACTIVITY_LABELS,
  FAMILY_LABELS,
  HOSTILE_FAMILIES,
  flightActivity,
  flightPresence,
  loadManifest,
} = require("./bots.js");
const { openReadonly, tableExists } = require("./store.js");
const inspector = require("../../server/src/space/npc/ambientTraffic/livingEconomyInspector");
const populationCensus = require("../../server/src/space/npc/ambientTraffic/livingPopulationCensus");

// Same threshold bots.js uses, and for the same reason: twice the longest
// write interval getPersistenceIntervalMs will choose is late enough to say so.
const MAX_PERSIST_INTERVAL_MS = 30_000;

function asInt(value, fallback = 0) {
  const number = typeof value === "number" ? Math.trunc(value) : parseInt(value, 10);
  return Number.isNaN(number) ? fallback : number;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptyPopulation() {
  return {
    flights: 0,
    flightPilots: 0,
    pilots: 0,
    actualUniquePeople: 0,
    actorRows: 0,
    presence: { inSpace: 0, physical: 0, virtual: 0, docked: 0 },
    activities: {},
    families: {},
    phases: {},
    hostilePilots: 0,
    systemsWithTraffic: 0,
    flightSystemsWithTraffic: 0,
    census: null,
  };
}

// The flight group is decoded once per operation because formation validation
// and the traffic tally both need the same rows. The population census then
// joins those rows to the one actor-group pass; there is no per-role or
// per-faction query.
function readGroupRecords(connection, group) {
  const records = {};
  let unreadable = 0;
  const rows = connection
    .prepare(`SELECT key, json FROM "${NPC_TABLE}" WHERE key LIKE ?`)
    .all(groupRowPrefix(group) + "%");
  for (const row of rows) {
    let record;
    try {
      record = JSON.parse(row.json);
    } catch {
      unreadable += 1;
      continue;
    }
    if (!isObject(record)) {
      unreadable += 1;
      continue;
    }
    const separator = String(row.key).indexOf("\u001f");
    const entityKey = separator >= 0 ? String(row.key).slice(separator + 1) : String(row.key);
    records[entityKey] = record;
  }
  return { records, unreadable };
}

function readFlatRecord(connection, key) {
  const row = connection.prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key = ?`).get(key);
  if (!row) return null;
  try {
    const value = JSON.parse(row.json);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function tallyFlights(flights) {
  const population = emptyPopulation();
  const systems = new Set();
  const rows = Array.isArray(flights) ? flights : Object.values(flights || {});
  for (const flight of rows) {
    if (!isObject(flight)) continue;
    const activity = flightActivity(flight);
    const presence = flightPresence(flight);
    const pilots = Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0;
    const family = flight.family;

    population.flights += 1;
    population.pilots += pilots;
    population.activities[activity] = (population.activities[activity] || 0) + pilots;
    population.families[family] = (population.families[family] || 0) + pilots;
    population.phases[flight.phase] = (population.phases[flight.phase] || 0) + pilots;
    if (presence === "docked") {
      population.presence.docked += pilots;
    } else {
      population.presence.inSpace += pilots;
      population.presence[presence === "physical" ? "physical" : "virtual"] += pilots;
      if (HOSTILE_FAMILIES.includes(family)) population.hostilePilots += pilots;
    }
    const systemID = asInt(flight.currentSystemID, 0);
    if (systemID) systems.add(systemID);
  }

  population.systemsWithTraffic = systems.size;
  population.flightSystemsWithTraffic = systems.size;
  return population;
}

// Unresolved encounters, cluster-wide. Cheap: there were 47 of them on the
// played world against 2,789 flights.
function tallyEncounters(connection) {
  const rows = connection
    .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key LIKE ?`)
    .all(groupRowPrefix(ENCOUNTERS_GROUP) + "%");
  let total = 0;
  let active = 0;
  for (const row of rows) {
    let record;
    try {
      record = JSON.parse(row.json);
    } catch {
      continue;
    }
    if (!isObject(record)) continue;
    if (String(record.phase || "") === "resolved") continue;
    total += 1;
    if (String(record.phase || "") === "active") active += 1;
  }
  return { total, active };
}

function snapshotOf(manifest, nowMs) {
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

function allocationFromCensus(census, source = {}) {
  const migration = census && census.migration || {};
  const roleCells = census && census.roleCells || [];
  const filled = roleCells.filter(cell => cell.actualPeople >= cell.targetActors).length;
  const findings = roleCells
    .filter(cell => cell.shortfall > 0 || cell.operational !== true)
    .slice(0, 100)
    .map(cell => ({
      flightID: "",
      factionName: cell.factionName,
      role: cell.role,
      reason: cell.shortfall > 0
        ? "Faction/role target is not met by authoritative people"
        : Number(cell.targetActors) === 0 && !Number(cell.actualPeople)
          ? "Role not planned for this faction (target 0)"
          : cell.operationalReason,
    }));
  return {
    allocationPolicyRevision: asInt(
      source.allocationPolicyRevision || migration.allocationPolicyRevision,
      0,
    ),
    coveragePolicyApplied: source.coveragePolicyApplied === true,
    target: census && census.configuredPopulationTarget || 0,
    complete: filled === roleCells.length && roleCells.length > 0 && migration.pending !== true,
    roleCoverage: {
      required: roleCells.length,
      filled,
      legal: roleCells.filter(cell => cell.legallyBased === true).length,
    },
    legalRoleCoverage: {
      required: roleCells.length,
      filled: roleCells.filter(cell => cell.legallyBased === true).length,
    },
    roleCells,
    findings,
    findingsTotal: findings.length,
    migration: {
      allocationPolicyRevision: migration.allocationPolicyRevision || 0,
      pendingFlights: migration.pendingFlightKeys ? migration.pendingFlightKeys.length : 0,
      grandfatheredBusyFlights: migration.grandfatheredBusyFlightIDs
        ? migration.grandfatheredBusyFlightIDs.length : 0,
      pendingRetirementCount: migration.pendingRetirementCount || 0,
      pendingRetirementFlights: migration.pendingRetirementFlights || [],
      pendingStockReturns: migration.pendingStockReturns || 0,
      lastReconciledAtMs: migration.lastReconciledAtMs || 0,
    },
    census,
    targetBlocks: census && census.target && census.target.blocks || null,
    targetRoles: census && census.target && census.target.roles || null,
    factionTargets: census && census.target && census.target.factions || null,
    actual: census && census.actual || null,
    manufacturer: census && census.manufacturer || null,
    formations: census && census.formations || null,
    status: census && census.status || null,
    censusMigration: census && census.migration || null,
  };
}

/**
 * The population as the game store last saw it. Never raises.
 *
 * This is the whole tab when the server is stopped, and the fallback for the
 * counts when it is running but the bridge is not reachable. What it cannot
 * supply is anything the runtime holds only in memory: the economy, the
 * conflict layer's live groups, the module host, and this process's memory.
 */
function readOffline(dbPath, { nowMs = null } = {}) {
  nowMs = nowMs != null ? Math.trunc(nowMs) : Date.now();
  const envelope = {
    nowMs,
    dbPath,
    available: false,
    message: null,
    snapshot: snapshotOf(null, nowMs),
    population: emptyPopulation(),
    encounters: { total: 0, active: 0 },
  };

  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) {
    envelope.message = `No game store at ${dbPath}`;
    return envelope;
  }

  let connection;
  try {
    connection = openReadonly(dbPath);
  } catch (error) {
    envelope.message = `Could not open the game store read-only: ${error.message}`;
    return envelope;
  }

  try {
    if (!tableExists(connection, NPC_TABLE)) {
      envelope.message =
        `This game store has no ${NPC_TABLE} table, so there is no ambient ` +
        "population in it. Either Living Universe is not installed in this " +
        "tree, or livingUniverseEnabled is off.";
      return envelope;
    }
    const manifest = loadManifest(connection);
    envelope.snapshot = snapshotOf(manifest, nowMs);
    if (manifest === null) {
      envelope.message =
        "The population has never been written to this game store. Start the " +
        "server, or run /population status in game to see whether Living " +
        "Universe is running.";
      return envelope;
    }
    const flightRows = readGroupRecords(connection, FLIGHTS_GROUP);
    const actorRows = readGroupRecords(connection, ACTORS_GROUP);
    const industryRows = readGroupRecords(connection, ECONOMY_INDUSTRY_PILOTS_GROUP);
    const industryJobRows = readGroupRecords(connection, ECONOMY_INDUSTRY_JOBS_GROUP);
    // The population coverage, family allocation and migration are a row of their own since row
    // layout 2; a save from before it still has them in the meta row.
    const meta = readFlatRecord(connection, META_KEY) || {};
    const populationRow = Number(meta.rowSplitRevision) >= 2 ? readFlatRecord(connection, POPULATION_KEY) || {} : meta;
    const populationAllocation = {
      allocationPolicyRevision: meta.factionAllocationRevision || 0,
      coveragePolicyApplied: meta.coveragePolicyApplied === true,
      familyAllocation: populationRow.familyAllocation || null,
      coverage: populationRow.populationCoverage || null,
      migration: populationRow.populationMigration || null,
      pendingStockReturns: Array.isArray(meta.pendingStockReturns)
        ? meta.pendingStockReturns.length : 0,
    };
    const operationIndex = populationCensus.buildOperationIndex({
      actors: actorRows.records,
      flights: flightRows.records,
    });
    const workforce = inspector.summarizeIndustryWorkforce({
      industryPilots: industryRows.records,
      industryJobs: industryJobRows.records,
      manufacturerResearchSkillPolicy: meta.manufacturerResearchSkillPolicy,
    });
    const census = populationCensus.summarizePopulation({
      operationIndex,
      populationTarget: inspector.toPositiveInt(meta.populationSize, manifest.actorCount),
      populationAllocation,
      workforce,
    });
    envelope.population = tallyFlights(operationIndex.flights);
    envelope.population.flightPilots = envelope.population.pilots;
    envelope.population.pilots = census.actualUniquePeople;
    envelope.population.actualUniquePeople = census.actualUniquePeople;
    envelope.population.actorRows = census.actual.actorRows;
    envelope.population.presence = census.actual.presence;
    envelope.population.hostilePilots = census.actual.presence.hostilePeople;
    envelope.population.systemsWithTraffic = census.actual.presence.systemsWithTraffic;
    envelope.population.census = census;
    envelope.population.allocation = allocationFromCensus(census, populationAllocation);
    envelope.unreadableRows = {
      actors: actorRows.unreadable,
      flights: flightRows.unreadable,
      industryPilots: industryRows.unreadable,
      industryJobs: industryJobRows.unreadable,
    };
    envelope.encounters = tallyEncounters(connection);
    envelope.available = true;
    return envelope;
  } catch (error) {
    envelope.message = `Read failed: ${error.message}`;
    return envelope;
  } finally {
    connection.close();
  }
}

// Label maps, so the page prints the server's own words for an activity or a
// family rather than a raw key. Re-exported from bots.js rather than copied.
function labelActivities(counts) {
  return Object.entries(counts || {})
    .map(([key, pilots]) => ({ key, label: ACTIVITY_LABELS[key] || key, pilots }))
    .sort((a, b) => b.pilots - a.pilots || a.key.localeCompare(b.key));
}

function labelFamilies(counts) {
  return Object.entries(counts || {})
    .map(([key, pilots]) => ({ key, label: FAMILY_LABELS[key] || key || "unknown", pilots }))
    .sort((a, b) => b.pilots - a.pilots || a.key.localeCompare(b.key));
}

/**
 * One envelope for the tab, from whichever of the two sources answered.
 *
 * `source` is "live" or "snapshot" and decides what the page is allowed to
 * claim. Live wins whenever the bridge is up and Living Universe is running,
 * because the snapshot behind it is the same data half a minute late. When it
 * is not, the counts fall back and everything memory-only reports its absence
 * rather than a zero -- a zero would read as "the economy is idle" when it
 * means "nobody asked it".
 */
function mergeUniverse(live, offline) {
  const liveRunning = Boolean(live && live.online !== false && live.running === true);
  const population = liveRunning
    ? {
        target: asInt(live.population.target),
        pilots: asInt(live.population.actualUniquePeople || live.population.actors),
        actualUniquePeople: asInt(
          live.population.actualUniquePeople || live.population.actors,
        ),
        actorRows: asInt(live.population.actorRows || live.population.actors),
        flights: asInt(live.population.flights),
        materializedShips: asInt(live.population.materializedShips),
        presence: live.population.presence,
        allocation: live.population.allocation || null,
        census: live.population.allocation && live.population.allocation.census || null,
        manufacturerCapacity: live.economy && live.economy.manufacturerCapacity || null,
        activities: [],
        families: labelFamilies(live.population.roles),
        phases: live.population.phases || {},
        systemsWithTraffic: asInt(live.population.systemsWithPilots),
        hostilePilots: null,
        // b28 solo split: the controller's status block, shown by the Server tab's "Solo pilots" tile.
        // The merge builds this object key by key, so a field it does not name never reaches the page.
        soloSplit: live.population.soloSplit || null,
    }
    : {
      target: offline.population.allocation && offline.population.allocation.target || null,
        pilots: offline.population.pilots,
        actualUniquePeople: offline.population.actualUniquePeople || offline.population.pilots,
        actorRows: offline.population.actorRows || offline.population.actualUniquePeople || offline.population.pilots,
        flights: offline.population.flights,
        materializedShips: offline.population.presence.physical,
        presence: offline.population.presence,
        allocation: offline.population.allocation || null,
        census: offline.population.census || null,
        manufacturerCapacity: offline.population.allocation &&
          offline.population.allocation.manufacturer || null,
        activities: labelActivities(offline.population.activities),
        families: labelFamilies(offline.population.families),
        phases: offline.population.phases,
        systemsWithTraffic: offline.population.systemsWithTraffic,
        hostilePilots: offline.population.hostilePilots,
        soloSplit: null,   // the controller's status is a live-only block: null here, never undefined
      };

  // The snapshot has one thing the live status does not: what every flight is
  // *doing*, in resolveFlightAssignment's own vocabulary. getStatus() reports
  // roles and phases, not assignments. So the activity breakdown comes off disk
  // even when the rest is live, and carries the snapshot's age with it.
  if (liveRunning && offline.available) {
    population.activities = labelActivities(offline.population.activities);
    population.hostilePilots = offline.population.hostilePilots;
  }

  return {
    nowMs: offline.nowMs,
    source: liveRunning ? "live" : "snapshot",
    // Why the live half is missing, when it is. Three different states the tab
    // has to tell apart: no server, server up but Living Universe off, and
    // server up but the bridge handshake gone.
    liveReason: liveRunning ? null : (live && (live.reason || live.error)) || null,
    online: Boolean(live && live.online !== false),
    snapshot: offline.snapshot,
    snapshotAvailable: offline.available,
    // Only meaningful when source is "live": how old the cached getStatus()
    // walk behind these numbers is.
    statusAgeMs: liveRunning ? asInt(live.statusAgeMs) : null,
    // The server's clock when it built the live half. Ages of server-stamped
    // times are measured against this, never against the browser's clock.
    serverTime: liveRunning ? asInt(live.serverTime) || null : null,
    // Only while pilots' work status is still being evaluated after a restart.
    ...(liveRunning && live.workEvaluation && asInt(live.workEvaluation.pending) > 0
      ? { workEvaluation: { pending: asInt(live.workEvaluation.pending), total: asInt(live.workEvaluation.total) } }
      : {}),
    // When an operator last ran ?verify=1 (drift check), if ever.
    ...(liveRunning && asInt(live.statusVerifiedAtMs) > 0 ? { statusVerifiedAtMs: asInt(live.statusVerifiedAtMs) } : {}),
    message: offline.available ? null : offline.message,
    population,
    activityBreakdownIsSnapshot: liveRunning && offline.available,
    encounters: offline.encounters,
    conflict: liveRunning ? live.conflict : null,
    replacement: liveRunning ? live.replacement : null,
    economy: liveRunning ? live.economy : null,
    modules: liveRunning ? live.modules : null,
    // Live-only, and null rather than empty when it is missing. The routes
    // exist on disk in the sense that every stored flight names one, but the
    // network they belong to is built at boot and never written, so a snapshot
    // could report the traffic and not the thing it is travelling on.
    routes: liveRunning ? live.routes : null,
    metrics: liveRunning ? live.metrics : null,
    offGridAcceleration: liveRunning ? live.offGridAcceleration : null,
    // Live-only save health (b29): the Server tab's red "LU is NOT SAVING" line reads persistence.notSaving.
    persistence: liveRunning ? live.persistence || null : null,
    // Live-only and null when the service is off, like the sections above. Both are read by the
    // Server tab (the Incursion tile, the LU missions tiles) and were dropped here until now.
    incursionAvoid: liveRunning ? live.incursionAvoid || null : null,
    luMissions: liveRunning ? live.luMissions || null : null,
    // The one section with no fallback at all: a stopped server has no memory
    // to report, and neither does a running one whose bridge we cannot reach.
    process: (live && live.process) || null,
  };
}

module.exports = {
  MAX_PERSIST_INTERVAL_MS,
  allocationFromCensus,
  labelActivities,
  labelFamilies,
  mergeUniverse,
  readOffline,
};
