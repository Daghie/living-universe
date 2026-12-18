"use strict";
// The Industry tab, read from the persisted game store rather than from memory.
//
// WHY THIS FILE EXISTS
//
// The operator read model was built three times over the same population, and
// nothing asserted the copies agreed. The fix was one inspector module per
// runtime, taking its state explicitly -- but a seam with one caller is not a
// seam, it is a function that has been moved. This is the second caller: the
// same `livingEconomyInspector.getIndustryProjection` the live server runs,
// handed a state assembled from SQLite rows instead of from `runtimeState`.
//
// So the projection cannot drift between live and offline, because there is no
// offline projection. There is one projection and two ways of filling its
// arguments.
//
// WHAT IS AND IS NOT ON DISK
//
// Four of the projection's five state reads are persisted, one row per entity,
// in the row groups gamestoreRows.js declares:
//
//   industryJobs        livingEconomyIndustryJobsV2
//   miningDeposits      livingEconomyDepositsV2
//   replacementDemands  livingEconomyReplacementDemandsV2
//   metrics             livingEconomyMetaV2   (a flat row, see below)
//
// plus the two the `industry` shim needs -- `industryBlueprints` and
// `industryPilots`, also one row per entity.
//
// Public market stock is not on disk, but faction industrial stock is. It lives
// in `livingCorporationStock` as station-local faction balances plus separate
// aggregate migration rows. The two must never be summed. This reader captures
// those rows and the split economy state in one SQLite read transaction, and
// exposes either source as unavailable independently.
//
// `metrics` comes from the flat `livingEconomyMetaV2` row because
// livingEconomySplitStorage.js builds that row by *deletion*: everything that is
// not a split collection and not events, telemetry or clocks lands in it.

const fs = require("fs");
const path = require("path");

const {
  NPC_TABLE,
  CORPORATION_STOCK_TABLE,
  ACTORS_GROUP,
  FLIGHTS_GROUP,
  ECONOMY_CAMPAIGN_DEMANDS_GROUP,
  ECONOMY_JOBS_GROUP,
  ECONOMY_PROCUREMENT_ORDERS_GROUP,
  ECONOMY_DEPOSITS_GROUP,
  ECONOMY_INDUSTRY_BLUEPRINTS_GROUP,
  ECONOMY_INDUSTRY_JOBS_GROUP,
  ECONOMY_INDUSTRY_PILOTS_GROUP,
  ECONOMY_MANIFEST_KEY,
  ECONOMY_META_KEY,
  ECONOMY_METRICS_KEY,
  ECONOMY_INDUSTRY_HISTORY_KEY,
  ECONOMY_MINERAL_POLICY_KEY,
  ECONOMY_MINING_DEMANDS_GROUP,
  PIRATE_SUPPLY_GROUP,
  PIRATE_SUPPLY_ROW_KEY,
  TERRITORIES_KEY,
  ECONOMY_REPLACEMENT_DEMANDS_GROUP,
  groupRowPrefix,
  splitRowKey,
} = require("./gamestoreRows.js");
const { openReadonly, tableExists } = require("./store.js");
const { ROW_PREFIX: INDUSTRY_DAILY_ROW_PREFIX } = require(path.join(
  __dirname,
  "../../server/src/_secondary/industryHistoryRows",
));

const inspector = require(path.join(
  __dirname,
  "../../server/src/space/npc/ambientTraffic/livingEconomyInspector",
));
const requestsView = require(path.join(
  __dirname,
  "../../server/src/space/npc/ambientTraffic/livingFactionIndustryRequests",
));

// The mining mission store's own table. Not part of the economy: the mission
// service owns it, and the Requests view reads it by ID for the few mining rows
// a selection carries.
const MINING_MISSION_TABLE = "miningMissionState";
const MINING_MISSION_GROUP = "missionsByID";

// Same threshold universe.js and bots.js use: twice the longest write interval
// the runtime will choose is late enough to call a snapshot stale.
const MAX_PERSIST_INTERVAL_MS = 30_000;

// The four collections the projection and its `industry` shim read, and the
// state key each lands under. Declared as data so a group added upstream is one
// line here rather than a fifth copy of the same loop.
const COLLECTIONS = Object.freeze([
  { stateKey: "industryJobs", group: ECONOMY_INDUSTRY_JOBS_GROUP },
  { stateKey: "miningDeposits", group: ECONOMY_DEPOSITS_GROUP },
  { stateKey: "replacementDemands", group: ECONOMY_REPLACEMENT_DEMANDS_GROUP },
  { stateKey: "industryBlueprints", group: ECONOMY_INDUSTRY_BLUEPRINTS_GROUP },
  { stateKey: "industryPilots", group: ECONOMY_INDUSTRY_PILOTS_GROUP },
  // The Requests view's collections. Ore, freight and buy orders are requests the
  // economy raised, so a stopped server can still say what was outstanding.
  { stateKey: "jobs", group: ECONOMY_JOBS_GROUP },
  { stateKey: "campaignDemands", group: ECONOMY_CAMPAIGN_DEMANDS_GROUP },
]);

function asInt(value, fallback = 0) {
  const number = typeof value === "number" ? Math.trunc(value) : parseInt(value, 10);
  return Number.isNaN(number) ? fallback : number;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptyEconomyState() {
  const state = { metrics: {} };
  for (const spec of COLLECTIONS) state[spec.stateKey] = {};
  return state;
}

// One flat row, parsed. Absent and malformed are told apart by the caller: an
// absent economy manifest means the economy has never been written, which is a
// different answer from a corrupt one.
function readFlatRow(connection, key) {
  const row = connection
    .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key = ?`)
    .get(key);
  if (row === undefined) return { present: false, record: null };
  try {
    const record = JSON.parse(row.json);
    return { present: true, record: isObject(record) ? record : null };
  } catch {
    return { present: true, record: null };
  }
}

/**
 * Every entity of one row group, keyed by its row key.
 *
 * A row that will not parse is counted rather than dropped silently -- the
 * pattern bots.js established, and for its reason: a corrupt record read as an
 * absent one is a panel that says the economy is idle.
 *
 * The group's own skeleton row -- key exactly equal to the group name, written
 * so an empty group round-trips -- is excluded by the prefix, because the prefix
 * carries the separator. The `splitRowKey` guard below is belt and braces.
 */
function readGroup(connection, group, table = NPC_TABLE) {
  const records = {};
  let unreadable = 0;
  const rows = connection
    .prepare(`SELECT key, json FROM "${table}" WHERE key LIKE ?`)
    .all(groupRowPrefix(group) + "%");
  for (const row of rows) {
    const [, entityKey] = splitRowKey(row.key);
    if (entityKey === null) continue;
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
    records[entityKey] = record;
  }
  return { records, unreadable };
}

// A malformed daily row is counted, not dropped silently, as readGroup does. A
// row filed under the wrong key or without a day is malformed too.
function readDailyTotals(connection) {
  const records = {};
  let unreadable = 0;
  const rows = connection
    .prepare(`SELECT key, json FROM "${NPC_TABLE}" WHERE substr(key, 1, ?) = ?`)
    .all(INDUSTRY_DAILY_ROW_PREFIX.length, INDUSTRY_DAILY_ROW_PREFIX);
  for (const row of rows) {
    const totalID = row.key.slice(INDUSTRY_DAILY_ROW_PREFIX.length);
    let record;
    try {
      record = JSON.parse(row.json);
    } catch {
      unreadable += 1;
      continue;
    }
    if (!isObject(record) || record.totalID !== totalID ||
        !Number.isInteger(record.onlineDay) || record.onlineDay < 1) {
      unreadable += 1;
      continue;
    }
    records[totalID] = record;
  }
  return { records, unreadable };
}

function readFactionStock(connection) {
  if (!tableExists(connection, CORPORATION_STOCK_TABLE)) {
    return {
      state: "unavailable",
      reason: `${CORPORATION_STOCK_TABLE} table is not present`,
      revision: 0,
      balances: [],
      aggregateBalances: [],
      custody: [],
      miningDropoffs: [],
      hulls: [],
      receipts: [],
      baseLosses: [],
      marketIntakes: [],
      exoticSources: [],
      deployments: [],
      unreadable: {},
    };
  }
  const groups = {};
  const unreadable = {};
  for (const [name, key] of [
    ["deployments", "deploymentsByCorporationID"],
    ["balances", "factionBalancesByID"],
    ["custody", "factionCustodyByID"],
    ["miningDropoffs", "factionMiningDropoffsByID"],
    ["hulls", "factionHullCustodyByID"],
    ["receipts", "factionReceiptsByID"],
    ["baseLosses", "factionBaseLossesByID"],
    ["marketIntakes", "factionMarketIntakesByID"],
    ["exoticSources", "factionExoticSourcesByID"],
  ]) {
    const result = readGroup(connection, key, CORPORATION_STOCK_TABLE);
    groups[name] = Object.values(result.records);
    if (result.unreadable > 0) unreadable[key] = result.unreadable;
  }
  const balanceRows = groups.balances;
  const unreadableCount = Object.values(unreadable)
    .reduce((sum, count) => sum + asInt(count), 0);
  return {
    state: unreadableCount > 0 ? "partial" : "available",
    reason: unreadableCount > 0
      ? `${unreadableCount} faction-stock row(s) could not be decoded`
      : null,
    revision: 0,
    balances: balanceRows.filter(row => asInt(row && row.stationID) > 0),
    aggregateBalances: balanceRows.filter(row => !(asInt(row && row.stationID) > 0)),
    custody: groups.custody,
    // Held ore is separate from balances: a non-base berth cannot spend it.
    miningDropoffs: groups.miningDropoffs,
    hulls: groups.hulls,
    receipts: groups.receipts,
    baseLosses: groups.baseLosses,
    marketIntakes: groups.marketIntakes,
    exoticSources: groups.exoticSources,
    deployments: groups.deployments,
    unreadable,
  };
}

// Row layout 2 stamps its revision into the meta row (see splitStorage rowSplitRevision).
function laidOutBySplit(metaRecord) {
  return Number(metaRecord && metaRecord.rowSplitRevision) >= 2;
}

// The Living Universe meta row as the caller used to find it: the territory plan and the pirate
// mining ledger are rows of their own since row layout 2, and put back where the readers expect them.
function readUniverseMeta(connection) {
  const meta = readFlatRow(connection, "livingUniverseMetaV2").record;
  if (!laidOutBySplit(meta)) return meta;
  const territories = readFlatRow(connection, TERRITORIES_KEY).record;
  const supply = readFlatRow(connection, PIRATE_SUPPLY_ROW_KEY).record;
  const byFaction = readGroup(connection, PIRATE_SUPPLY_GROUP).records;
  return {
    ...meta,
    corporateTerritories: territories ? territories.corporateTerritories ?? null : null,
    pirateMiningSupply: supply && isObject(supply.pirateMiningSupply)
      ? { ...supply.pirateMiningSupply, byFaction } : undefined,
  };
}

function readEconomyState(connection) {
  const state = emptyEconomyState();
  const unreadable = {};
  for (const spec of COLLECTIONS) {
    const { records, unreadable: bad } = readGroup(connection, spec.group);
    state[spec.stateKey] = records;
    if (bad > 0) unreadable[spec.stateKey] = bad;
  }
  // Standing market buy orders are one row each under the economy's procurement
  // container; the state shape the projection reads is `procurement.orders`.
  const procurement = readGroup(connection, ECONOMY_PROCUREMENT_ORDERS_GROUP);
  state.procurement = { orders: procurement.records };
  if (procurement.unreadable > 0) unreadable.procurementOrders = procurement.unreadable;
  const meta = readFlatRow(connection, ECONOMY_META_KEY);
  const policy = readFlatRow(connection, ECONOMY_MINERAL_POLICY_KEY);
  // A pre-upgrade snapshot still has its policy in meta. A malformed new row
  // is unavailable; it must not silently fall back to an older capture.
  state.mineralReservePolicy = policy.present ? policy.record?.mineralReservePolicy
    : meta.record?.mineralReservePolicy;
  if (policy.present && !policy.record) unreadable.mineralReservePolicy = 1;
  // b29 L11: `metrics` is a row of its own; a save from before it still has it in meta.
  const metricsRow = readFlatRow(connection, ECONOMY_METRICS_KEY);
  state.metrics = isObject(metricsRow.record && metricsRow.record.metrics) ? metricsRow.record.metrics
    : isObject(meta.record && meta.record.metrics) ? meta.record.metrics : {};
  // Mining demands: one row each since row layout 2 (a save from before it still has them in the
  // meta row). Absent when the meta row would not parse, which the view reports as "unavailable"
  // rather than as no demands.
  if (laidOutBySplit(meta.record)) {
    const demands = readGroup(connection, ECONOMY_MINING_DEMANDS_GROUP);
    state.miningDemands = demands.records;
    if (demands.unreadable > 0) unreadable.miningDemands = demands.unreadable;
  } else if (isObject(meta.record && meta.record.miningDemands)) {
    state.miningDemands = meta.record.miningDemands;
  }
  // Industry daily totals (#302): the clock rides in meta, the rows are plain
  // documents under their own prefix (industryHistoryRows.js), not a row group.
  // Without the clock the projection reports totals as unavailable.
  // b29 L11: the clock is a row of its own; a save from before it still has it in meta.
  const historyRow = readFlatRow(connection, ECONOMY_INDUSTRY_HISTORY_KEY);
  const industryHistory = isObject(historyRow.record && historyRow.record.industryHistory)
    ? historyRow.record.industryHistory : meta.record && meta.record.industryHistory;
  if (isObject(industryHistory)) {
    state.industryHistory = industryHistory;
    const daily = readDailyTotals(connection);
    state.industryDailyTotals = daily.records;
    if (daily.unreadable > 0) unreadable.industryDailyTotals = daily.unreadable;
  }
  return { state, unreadable, metaPresent: meta.present };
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
    // The manifest reaches "complete" only once every collection row is in
    // place, so this is the field that says whether the rows can be trusted as
    // one consistent picture rather than a half-written one.
    complete: manifest.status === "complete",
    generation: asInt(manifest.generation),
    writtenAtMs: asInt(manifest.writtenAtMs),
    maxIntervalMs: MAX_PERSIST_INTERVAL_MS,
  };
}

/**
 * The `industry` dependency, answered from the rows instead of from the
 * planner's in-memory indexes.
 *
 * `getStatus` supplies six fields the projection reads. Five are recoverable
 * from disk exactly: `activeJobs` by counting the job rows the shared
 * `isActiveIndustryJob` calls active, three counters off the meta row, and both
 * rollups from the very functions livingEconomyIndustry.getStatus calls. The
 * sixth, `inputUnitsConsumed`, is a counter too. Nothing here is a second
 * implementation of a live number.
 *
 * `getStationCorporationID` prefers the station's own authored corporation and
 * falls back to the world's station row, which is what the planner does -- the
 * fallback needs `worldData`, so a caller without one passes `stationOwner`.
 */
function buildIndustryReader(state, { stationOwner = null } = {}) {
  let activeJobs = 0;
  for (const jobID in state.industryJobs || {}) {
    if (inspector.isActiveIndustryJob(state.industryJobs[jobID])) activeJobs += 1;
  }
  const metrics = state.metrics || {};
  return {
    getStationCorporationID(station) {
      const authored = inspector.toPositiveInt(station && station.corporationID, 0);
      if (authored > 0) return authored;
      if (typeof stationOwner !== "function") return 0;
      return inspector.toPositiveInt(stationOwner(station), 0);
    },
    getStatus() {
      return {
        activeJobs,
        jobsCompleted: inspector.toFiniteNumber(metrics.industryJobsCompleted, 0),
        inputUnitsConsumed: inspector.toFiniteNumber(metrics.industryInputUnitsConsumed, 0),
        outputUnitsProduced: inspector.toFiniteNumber(metrics.industryOutputUnitsProduced, 0),
        workforce: inspector.summarizeIndustryWorkforce(state),
        blueprints: inspector.summarizeIndustryBlueprints(state),
      };
    },
  };
}

// One mining mission, by key. The table is exploded one row per mission, so this
// is a primary-key read; the thousands of closed missions are never walked.
function readMissionRow(connection, missionID) {
  if (!tableExists(connection, MINING_MISSION_TABLE)) return null;
  const row = connection
    .prepare(`SELECT json FROM "${MINING_MISSION_TABLE}" WHERE key = ?`)
    .get(groupRowPrefix(MINING_MISSION_GROUP) + String(missionID));
  if (row === undefined) return null;
  try {
    const record = JSON.parse(row.json);
    return isObject(record) ? record : null;
  } catch {
    return null;
  }
}

// A flight's crew in the shape the live bridge's describeDepositCrew answers:
// the flight, its size, and up to six named pilots. A flight that is not in the
// snapshot has been reconciled away, which is null rather than an error.
function readCrewRow(connection, flightID) {
  const flightRow = connection
    .prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key = ?`)
    .get(groupRowPrefix(FLIGHTS_GROUP) + String(flightID));
  if (flightRow === undefined) return null;
  let flight;
  try {
    flight = JSON.parse(flightRow.json);
  } catch {
    return null;
  }
  if (!isObject(flight)) return null;
  const actorIDs = Array.isArray(flight.actorIDs) ? flight.actorIDs : [];
  const pilots = [];
  let corporationID = 0;
  let corporationName = null;
  const findActor = connection.prepare(`SELECT json FROM "${NPC_TABLE}" WHERE key = ?`);
  for (const actorID of actorIDs.slice(0, 6)) {
    const actorRow = findActor.get(groupRowPrefix(ACTORS_GROUP) + String(actorID));
    if (actorRow === undefined) continue;
    let actor;
    try {
      actor = JSON.parse(actorRow.json);
    } catch {
      continue;
    }
    if (!isObject(actor)) continue;
    if (!corporationID) {
      corporationID = asInt(actor.corporationID);
      corporationName = actor.corporationName ? String(actor.corporationName) : null;
    }
    pilots.push({
      actorID: String(actorID),
      name: actor.pilot && actor.pilot.characterName
        ? String(actor.pilot.characterName)
        : String(actorID),
      role: actor.role ? String(actor.role) : null,
      shipName: null,
    });
  }
  return {
    flightID: String(flightID),
    kind: "flight",
    family: flight.family ? String(flight.family) : null,
    fleetID: 0,
    crewSize: actorIDs.length,
    pilots,
    corporationID,
    corporationName,
  };
}

/**
 * The gather-to-build chain as the game store last saw it. Never raises.
 *
 * `catalog` is required and is the economy catalog -- `STATIONS`, `GOODS`,
 * `CATEGORY`, `getStation`, `getGood`, `getTargetQuantity`. It is an argument
 * rather than a require so this module stays testable from a literal and so the
 * panel owns the decision to load the world; `loadCatalog` below is the
 * production answer.
 *
 * `stationOwner(station)` resolves a station's corporation when the station
 * entry does not name one. Optional: without it, only authored ownership counts.
 *
 * Returns an envelope shaped like universe.js's, so the panel merges the two the
 * same way: `{ nowMs, dbPath, available, message, snapshot, stockAvailable,
 * unreadableRows, industry }`.
 */
function readOfflineIndustry(dbPath, options = {}) {
  const {
    nowMs: requestedNowMs = null,
    catalog = null,
    stationOwner = null,
    names = null,
    ...projectionOptions
  } = options;
  const nowMs = requestedNowMs != null ? Math.trunc(requestedNowMs) : Date.now();
  const envelope = {
    nowMs,
    dbPath,
    available: false,
    message: null,
    snapshot: snapshotOf(null, nowMs),
    // Filled after the independent faction-stock source is inspected. A
    // missing market snapshot never decides this value.
    stockAvailable: false,
    unreadableRows: {},
    industry: null,
  };

  if (!catalog || !Array.isArray(catalog.STATIONS) || catalog.STATIONS.length <= 0) {
    envelope.message =
      "The economy catalog is not available in this process, so there are no " +
      "stations to group by. This needs the converted static game data on " +
      "disk -- see docs/SHIP-DOCTRINES.md.";
    return envelope;
  }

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
        `This game store has no ${NPC_TABLE} table, so there is no living ` +
        "economy in it. Either Living Universe is not installed in this tree, " +
        "or livingEconomyEnabled is off.";
      return envelope;
    }
    connection.exec("BEGIN");
    const manifest = readFlatRow(connection, ECONOMY_MANIFEST_KEY);
    envelope.snapshot = snapshotOf(manifest.record, nowMs);
    if (!manifest.present) {
      envelope.message =
        "The living economy has never been written to this game store. Start " +
        "the server, or run /economy status in game to see whether it is " +
        "running.";
      connection.exec("ROLLBACK");
      return envelope;
    }
    const { state, unreadable } = readEconomyState(connection);
    const factionStock = readFactionStock(connection);
    const universeMeta = readUniverseMeta(connection);
    const pirateSupply = require("../../server/src/_secondary/pirateMiningDiagnostics")
      .readStatus(universeMeta?.pirateMiningSupply);
    connection.exec("COMMIT");
    const unreadableEconomyRows = Object.values(unreadable)
      .reduce((sum, count) => sum + asInt(count), 0);
    const economyComplete = envelope.snapshot.complete && unreadableEconomyRows === 0;
    const economyReason = !envelope.snapshot.complete
      ? "economy snapshot is incomplete"
      : unreadableEconomyRows > 0
        ? `${unreadableEconomyRows} economy row(s) could not be decoded`
        : null;
    envelope.unreadableRows = {
      ...unreadable,
      ...(Object.keys(factionStock.unreadable || {}).length > 0
        ? { factionStock: factionStock.unreadable }
        : {}),
    };
    let projectionCatalog = catalog;
    if (universeMeta?.corporateTerritories && typeof catalog.getFactionIndustryStation === "function") {
      const access = require("../../server/src/space/npc/ambientTraffic/livingFactionAccess").createFactionAccess({
        getWorld: () => require("../../server/src/space/worldData"), readAudit: () => universeMeta.corporateTerritories,
      });
      projectionCatalog = require("../../server/src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
        ledger: { factionAccess: access }, catalog, mineralPolicy: state.mineralReservePolicy,
      }).projectionCatalog();
    }
    envelope.industry = inspector.getIndustryProjection({
      state,
      catalog: projectionCatalog,
      industry: buildIndustryReader(state, { stationOwner }),
      factionStock,
      replacementSource: { reason: "current pilot replacement needs are unavailable in an offline snapshot" },
      sourceRevisions: {
        economy: envelope.snapshot.generation,
        factionStock: 0,
        population: envelope.snapshot.generation,
        facilities: 0,
      },
      sourceAvailability: {
        economy: {
          state: economyComplete ? "available" : "partial",
          generation: envelope.snapshot.generation,
          reason: economyReason,
        },
        population: {
          state: unreadable.industryPilots > 0 ? "partial" : "available",
          generation: envelope.snapshot.generation,
          reason: unreadable.industryPilots > 0
            ? `${unreadable.industryPilots} industry-pilot row(s) could not be decoded`
            : null,
        },
        facilities: {
          state: "available",
          generation: 0,
          reason: null,
        },
      },
      stockCacheStatus: null,
      // The mission store's table is in this same connection.
      requestSources: {
        pirateSupply,
        getMission: id => readMissionRow(connection, id),
        stockInputReason: "stock-class input rows are computed in memory each pulse; " +
          "a stopped server cannot recompute them",
      },
      enabled: true,
    }, { ...projectionOptions, nowMs });
    envelope.stockAvailable = ["available", "partial"].includes(factionStock.state);
    // The Requests view's two joins, by primary key, over the rows the selection
    // kept. The connection is still open and the rows are one capture's worth.
    const requestBlock = envelope.industry && envelope.industry.detail &&
      envelope.industry.detail.requests;
    if (requestBlock) {
      requestsView.attachCrews(requestBlock, id => readCrewRow(connection, id));
      requestsView.attachNames(requestBlock, names);
    }
    envelope.capture = {
      transaction: "sqlite-read-transaction",
      economyGeneration: envelope.snapshot.generation,
      factionStockState: factionStock.state,
      factionStockStationRows: factionStock.balances.length,
      factionStockAggregateRowsExcluded: factionStock.aggregateBalances.length,
      factionStockMiningDropoffRows: factionStock.miningDropoffs.length,
    };
    envelope.available = true;
    return envelope;
  } catch (error) {
    envelope.message = `Read failed: ${error.message}`;
    return envelope;
  } finally {
    connection.close();
  }
}

/**
 * The production catalog, loaded once and guarded.
 *
 * `livingEconomyCatalog` reaches `worldData`, which reads the converted static
 * game data from disk. That is not in git and not in every tree, and
 * `catalog.STATIONS` is a lazy getter that comes back empty rather than
 * throwing when the data is missing -- so an unguarded call would report a
 * cluster with no corporations in it as though that were the answer. The failure
 * is returned, the same shape bots.js uses for its own optional require.
 */
let cachedCatalog = null;

function loadCatalog() {
  if (cachedCatalog) return cachedCatalog;
  try {
    const catalog = require(path.join(
      __dirname,
      "../../server/src/space/npc/ambientTraffic/livingEconomyCatalog",
    ));
    const worldData = require(path.join(__dirname, "../../server/src/space/worldData"));
    if (!Array.isArray(catalog.STATIONS) || catalog.STATIONS.length <= 0) {
      cachedCatalog = { catalog: null, stationOwner: null, names: null, error: "the catalog has no stations" };
      return cachedCatalog;
    }
    cachedCatalog = {
      catalog,
      // The planner's own fallback, reproduced against the same world rows:
      // livingEconomyIndustry.getStationCorporationID prefers the authored
      // corporation and otherwise reads the station's owner off the world.
      stationOwner: (station) => {
        const row = worldData.getStationByID(station && station.stationID);
        return (row && (row.corporationID || row.ownerID)) || 0;
      },
      // The Requests view's station and system names, from the same world rows.
      // Stations outside the economy catalog (most of them) are only named here.
      names: {
        stationName: (stationID) => {
          const row = worldData.getStationByID(stationID);
          return row && row.stationName ? String(row.stationName) : null;
        },
        stationSystemID: (stationID) => {
          const row = worldData.getStationByID(stationID);
          return row && row.solarSystemID;
        },
        systemName: (systemID) => {
          const row = worldData.getSolarSystemByID(systemID);
          return row && row.solarSystemName ? String(row.solarSystemName) : null;
        },
      },
      error: null,
    };
    return cachedCatalog;
  } catch (error) {
    cachedCatalog = { catalog: null, stationOwner: null, names: null, error: error.message };
    return cachedCatalog;
  }
}

/**
 * Merge the live answer and the offline one, live winning.
 *
 * The shape is the live payload's, always, so the panel's renderer has one
 * shape to draw and `source` says which half it came from. A live server that
 * answers is never second-guessed by the rows; a stopped one gets economy and
 * faction-stock rows from one capture. `stockAvailable: false` means that
 * persisted faction source was unavailable, not that the separate public
 * market snapshot was absent.
 */
function mergeIndustry(live, offline) {
  const liveRunning = Boolean(live && live.running === true);
  if (liveRunning) {
    const factionStockState = String(live.sources && live.sources.factionStock &&
      live.sources.factionStock.state || "available");
    return {
      ...live,
      source: "live",
      snapshot: (offline && offline.snapshot) || null,
      stockAvailable: ["available", "partial"].includes(factionStockState),
    };
  }
  if (offline && offline.available === true && offline.industry) {
    return {
      ...offline.industry,
      source: "snapshot",
      snapshot: offline.snapshot,
      stockAvailable: offline.stockAvailable,
      capture: offline.capture || null,
      unreadableRows: offline.unreadableRows,
      // Why the live half is missing, kept beside the snapshot: "the server is
      // stopped" and "the economy is switched off" want different answers from
      // an operator, and only the live half can tell them apart.
      liveReason: (live && (live.reason || live.error)) || null,
    };
  }
  return {
    running: false,
    source: "none",
    reason: (live && (live.reason || live.error)) ||
      (offline && offline.message) ||
      "The server is not answering, and the game store has no economy in it.",
    snapshot: (offline && offline.snapshot) || null,
    stockAvailable: false,
    factions: inspector.canonicalIndustryFactions().map(row => ({
      ...row,
      state: "unavailable",
    })),
    detail: null,
  };
}

module.exports = {
  COLLECTIONS,
  MAX_PERSIST_INTERVAL_MS,
  buildIndustryReader,
  loadCatalog,
  mergeIndustry,
  readOfflineIndustry,
};
