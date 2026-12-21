"use strict";

// Living Economy state, stored as one SQLite row per entity instead of one
// giant JSON blob.
//
// The whole runtime state used to live at npcRuntimeState./livingEconomy. On a
// played world that row reaches 14 MB (measured: 4,047 freight jobs, 3,116
// mining deposits), and every discrete economy event rewrote all of it, so an
// idle server with nobody connected still pushed megabytes a second through the
// WAL. Nothing could write less than the whole row because the row *was* the
// state.
//
// This module is the declaration of how that state splits. The write path it
// used to carry is shared with the NPC population's -- splitStorage.js -- which
// is where the manifest, the delta planning and the row bookkeeping live. What
// stays here is what is specific to the economy: which collections get a row
// each, which keys get their own flat row, and how the meta row is built.
//
// The legacy /livingEconomy row is READ but never rewritten once the split
// snapshot exists. It stays on disk as a downgrade escape hatch: an older build
// that does not know about these keys still finds the blob it expects, rewound
// to whenever the migration ran, rather than an empty economy.

const path = require("path");

const {
  createSplitStorage: createGenericSplitStorage,
  completeCollectionSpec,
} = require(path.join(__dirname, "../../../gameStore/splitStorage"));
const eventChunks = require(path.join(__dirname, "./livingEconomyEventChunks"));
const { createPrefixedDocumentRows } = require(path.join(__dirname, "../../../_secondary/prefixedDocumentRows"));

// 3 = the row layout below (ROW_SPLIT_REVISION 2). A snapshot at 2 is the layout before it: it loads, and
// its first save converts it. An older build knows only 2 and refuses a 3 instead of loading it short.
// 4 (perf-minerows) = the same rows; the number is the world's stamp for the split mining rows
// (gameStore/rowSubsplit.js), which a build before it cannot read: it would see empty belts and refill
// them. A build that knows only 3 refuses a 4 here, so it will not start on that world. A snapshot at 3
// loads as it is and its first save restamps it.
// 5 (b29 L11, perf-eventchunks) = the event ring is chunk rows (livingEconomyEventChunks.js) and its
// old flat row is a header. A build that knows only 4 would read that header as an empty ring, so it
// refuses a 5. A snapshot at 4 loads as it is (its ring is still the flat row) and its first save
// converts it.
const STORAGE_SCHEMA_VERSION = 5;
const LEGACY_STORAGE_SCHEMA_VERSIONS = Object.freeze([2, 3, 4]);
// The layout of the rows under that schema. 1 = the meta row carries everything that
// is not a collection or a broken-out flat row; 2 = the big, independently changing
// maps (mining demands, reprocessing runs, T1 access grants, refine earmarks, the
// mining-demand watch) are rows of their own, and so are the career coverage, the
// procurement review and the stock-input watch. The revision is also stamped into the
// manifest and the meta row, so a save torn between the two layouts reads as invalid
// rather than as one that lost those maps.
const ROW_SPLIT_REVISION = 2;
// The separator sqliteStore joins a row group's key on. An entity ID containing
// it would address a different row than the one it names, so it is rejected.
const ROW_KEY_SEPARATOR = "\u001f";

const V2_PATHS = Object.freeze({
  manifest: "/livingEconomyStorageV2",
  meta: "/livingEconomyMetaV2",
  events: "/livingEconomyEventsV2",
  telemetry: "/livingEconomyTelemetryV2",
  clocks: "/livingEconomyClocksV2",
  mineralPolicy: "/livingEconomyMineralPolicyV2",
  careerCoverage: "/livingEconomyCareerCoverageV2",
  procurement: "/livingEconomyProcurementV2",
  stockInputWatch: "/livingEconomyStockInputWatchV2",
  // b22 R2: the NPC restock cursor and map, a small row of its own (Perf N8).
  npcRestock: "/livingEconomyNpcRestockV1",
  // b29 L11 (b): the counters and clocks most saves move, out of the meta row.
  metaHot: "/livingEconomyMetaHotV1",
  metaMetrics: "/livingEconomyMetricsV1",
  metaIndustryHistory: "/livingEconomyIndustryHistoryV1",
  metaFactionMarkets: "/livingEconomyFactionMarketsV1",
  metaStationTrading: "/livingEconomyStationTradingV1",
  // Market lane B (7 Dec): the trade-war check stamp and the border-tension map. Campaigns are one
  // entity row each (TRADE_WAR_CAMPAIGNS below), so growing a basket or counting a fill rewrites one
  // campaign row, not the faction-markets row that grew with every campaign before.
  tradeWarMeta: "/livingEconomyTradeWarMetaV1",
});

// One row per entity. `stateKey` is the collection's name on the runtime state
// object; `container` marks the two-level ones, which live under a parent object
// rather than at the top level. `idField` is the field inside each record that
// must equal its own key - the guard that catches a record filed under the wrong
// ID, which is the failure mode a blob write could never produce.
const ENTITY_COLLECTION_SPECS = [
  { stateKey: "stationTrades", path: "/livingEconomyStationTradesV2", idField: "tradeID" },
  { stateKey: "jobs", path: "/livingEconomyJobsV2", idField: "jobID" },
  // b22 R2 (Perf N10): one row per NPC line restocked in the last 48 h. Introduced later: an older save has none.
  { stateKey: "npcRestockLines", path: "/livingEconomyNpcRestockLinesV1", idField: "lineKey", introducedLater: true },
  { stateKey: "miningDeposits", path: "/livingEconomyDepositsV2", idField: "depositID" },
  { stateKey: "industryJobs", path: "/livingEconomyIndustryJobsV2", idField: "jobID" },
  { stateKey: "industryDailyTotals", path: "/livingEconomyIndustryDailyTotalsV1", idField: "totalID" },
  { stateKey: "industryPilots", path: "/livingEconomyIndustryPilotsV2", idField: "pilotID" },
  {
    stateKey: "industryBlueprints",
    path: "/livingEconomyIndustryBlueprintsV2",
    idField: "blueprintAssetID",
  },
  {
    stateKey: "replacementDemands",
    path: "/livingEconomyReplacementDemandsV2",
    idField: "demandID",
  },
  { stateKey: "campaignDemands", path: "/livingEconomyCampaignDemandsV2", idField: "demandID" },
  { stateKey: "salvageSites", path: "/livingEconomySalvageSitesV2", idField: "siteID" },
  { stateKey: "salvageJobs", path: "/livingEconomySalvageJobsV2", idField: "jobID" },
  {
    stateKey: "procurementOrders",
    path: "/livingEconomyProcurementOrdersV2",
    idField: "orderID",
    container: "procurement",
    containerKey: "orders",
  },
  // Market lane B (7 Dec): one row per trade-war campaign. An old save keeps its campaigns inside the
  // faction-markets row (`factionMarkets.tradeWars.campaigns`), which the fallback reads until the
  // first save moves them here.
  {
    stateKey: "tradeWarCampaigns",
    path: "/livingEconomyTradeWarCampaignsV1",
    idField: "id",
    containerPath: ["factionMarkets", "tradeWars"],
    containerKey: "campaigns",
    introducedLater: true,
    // Campaigns are mutated in place by the hourly stage and the price/fill hooks, and every such mutation is
    // marked as economy-meta dirty rather than by an id. Compared in full on every write, like the maps
    // nobody names: a changed campaign row is written, an unchanged one costs one JSON compare.
    autoDiff: true,
    fallbackWins: true,
    fallbackPath: ["factionMarkets", "tradeWars", "campaigns"],
  },
];

// Maps nobody names the changes of: they are mutated in place at a dozen call sites
// and were persisted for free inside the meta row. `autoDiff` compares them with the
// stored rows on every write and writes only the entries that differ, so no call
// site has to remember to mark anything dirty. `keyOnly`: the key is the identity
// (a few records have no ID field of their own), and a record that is not an object
// is the only thing refused. `introducedLater`: a save from before the layout has
// no count for them, and its fallback is the meta row they used to live in.
const AUTO_DIFF_COLLECTION_SPECS = [
  { stateKey: "reprocessingRuns", path: "/livingEconomyReprocessingRunsV2" },
  { stateKey: "miningDemands", path: "/livingEconomyMiningDemandsV2" },
  { stateKey: "industryT1AccessGrants", path: "/livingEconomyT1AccessGrantsV2" },
  { stateKey: "refineEarmarks", path: "/livingEconomyRefineEarmarksV2" },
  { stateKey: "miningDemandWatch", path: "/livingEconomyMiningDemandWatchV2" },
].map(spec => ({
  ...spec, keyOnly: true, autoDiff: true, introducedLater: true, fallbackWins: true,
}));

// b29 L11: the event ring, 16 events a row (livingEconomyEventChunks.js). Compared in full on every
// write like the maps above, so only the chunk an event landed in is written. Its older layout is the
// flat events row, which the ring header row below reads back itself: no meta fallback.
const EVENT_CHUNK_SPEC = {
  stateKey: eventChunks.CHUNKS_STATE_KEY, path: eventChunks.CHUNKS_PATH,
  keyOnly: true, autoDiff: true, introducedLater: true,
};

const COLLECTION_SPECS = Object.freeze(
  [...ENTITY_COLLECTION_SPECS, ...AUTO_DIFF_COLLECTION_SPECS, EVENT_CHUNK_SPEC].map(completeCollectionSpec),
);
// The same collections, for the loader of a save from before the layout.
const META_FALLBACK_ROWS = Object.freeze(Object.fromEntries(
  AUTO_DIFF_COLLECTION_SPECS.map(spec => [spec.stateKey, "meta"]),
));
// Market lane B: the trade-war campaigns lived inside the faction-markets row until the 7 Dec split.
const COLLECTION_FALLBACK_ROWS = Object.freeze({
  ...META_FALLBACK_ROWS,
  tradeWarCampaigns: "metaFactionMarkets",
});

// Keys pulled out of the state into their own flat rows, so a write that only
// touches counters does not also carry the telemetry snapshots (666 KB on a
// played world) or the production clocks.
const EVENTS_KEYS = Object.freeze(["events"]);
const TELEMETRY_KEYS = Object.freeze(["telemetry"]);
const CLOCK_KEYS = Object.freeze(["productionClocks", "factionShipyardSeedCounters"]);
const MINERAL_POLICY_KEYS = Object.freeze(["mineralReservePolicy"]);
const CAREER_COVERAGE_KEYS = Object.freeze(["industryCareerCoverage"]);
const PROCUREMENT_KEYS = Object.freeze(["procurement"]);
const STOCK_INPUT_WATCH_KEYS = Object.freeze(["stockInputWatch"]);
const NPC_RESTOCK_KEYS = Object.freeze(["npcRestock"]);
// b29 L11 (b): the meta row was rewritten whole (24 KB at 5,000 pilots, ~74 times a minute, ~108 MB/h)
// because a key in it moved on nearly every save. Measured at 5k (perf l11a, 19 Nov, 1,521 saves): the
// clock 1,510 changes, metrics 723 (4.3 KB), the event counter 613, industryHistory 355 (5.9 KB), the
// ID counters and cursors tens to hundreds, factionMarkets 55 (29.6 KB), the station-trading maps
// 24..62 (8 KB together); everything else a handful. So: the clock, the counters and the cursors are
// one tiny row written by most saves; metrics, industryHistory, factionMarkets and station trading are
// a row each, written when they move; the meta row keeps the rest and is written rarely.
const META_HOT_KEYS = Object.freeze([
  "updatedAtMs", "lastPulseAtMs", "nextEventNumber", "nextJobNumber", "nextIndustryJobNumber",
  "nextIndustryPilotNumber", "nextIndustryBlueprintNumber", "nextReplacementDemandNumber",
  "nextCampaignDemandNumber", "nextSalvageJobNumber", "nextReprocessingRunNumber",
  "stockInputCursor", "reprocessingFactionCursor",
]);
const META_METRICS_KEYS = Object.freeze(["metrics"]);
const META_INDUSTRY_HISTORY_KEYS = Object.freeze(["industryHistory"]);
const META_FACTION_MARKETS_KEYS = Object.freeze(["factionMarkets"]);
// Market lane B: the trade-war state (`factionMarkets.tradeWars`) was inside the faction-markets row.
// The check stamp and the tension map get a small row here; each campaign gets its own entity row.
const TRADE_WAR_META_KEYS = Object.freeze(["tradeWars"]);
const META_STATION_TRADING_KEYS = Object.freeze([
  "stationTradingBuyingSkips", "stationTradingValuations", "stationTradingPlanningCursors",
  "stationTradingImportCursors", "stationTradingRecoveryCursor",
]);
const META_SPLIT_KEYS = Object.freeze([
  ...META_HOT_KEYS, ...META_METRICS_KEYS, ...META_INDUSTRY_HISTORY_KEYS, ...META_FACTION_MARKETS_KEYS,
  ...META_STATION_TRADING_KEYS,
]);
// Stamped into the meta row once those keys live in their own rows: that meta row without one of them
// is half a save (the counters would read as defaults and the event IDs restart), so it is refused as torn.
const META_HOT_LAYOUT = 1;

// The event ring header rides along with any write, because an economy event is what
// most writes are about (it is unchanged, and so not written, once the ring is full). The
// telemetry snapshots and the production clocks are asked for, because they change on their
// own slower cadence.
const FLAT_ROWS = Object.freeze([
  {
    name: "events", keys: EVENTS_KEYS, defaultDirty: true,
    build: state => eventChunks.buildHeaderRow(state, STORAGE_SCHEMA_VERSION),
    assemble: eventChunks.assembleHeaderRow,
    validate: eventChunks.validateHeaderRow,
  },
  { name: "telemetry", keys: TELEMETRY_KEYS, defaultDirty: false, keepOnRequestedRewrite: true },
  { name: "clocks", keys: CLOCK_KEYS, defaultDirty: false },
  { name: "mineralPolicy", keys: MINERAL_POLICY_KEYS, defaultDirty: false },
  // Compared with the stored row on every write (an unchanged row is not written), because
  // their owners change them in place without saying so.
  { name: "careerCoverage", keys: CAREER_COVERAGE_KEYS, defaultDirty: true, since: ROW_SPLIT_REVISION },
  { name: "stockInputWatch", keys: STOCK_INPUT_WATCH_KEYS, defaultDirty: true, since: ROW_SPLIT_REVISION },
  // b22 R2: written only when the stage says it changed (a restock, a prune or a table wrap). Not required: a world
  // saved before it simply has no row, and an older build reads the key out of the meta row it cannot exclude.
  { name: "npcRestock", keys: NPC_RESTOCK_KEYS, defaultDirty: false },
  // Compared on every write; written when a counter or the clock moved, which is most saves.
  { name: "metaHot", keys: META_HOT_KEYS, defaultDirty: true, validate: validateMetaSplitRow("metaHot") },
  { name: "metaMetrics", keys: META_METRICS_KEYS, defaultDirty: true, validate: validateMetaSplitRow("metaMetrics") },
  {
    name: "metaIndustryHistory", keys: META_INDUSTRY_HISTORY_KEYS, defaultDirty: true,
    validate: validateMetaSplitRow("metaIndustryHistory"),
  },
  {
    name: "metaFactionMarkets", keys: META_FACTION_MARKETS_KEYS, defaultDirty: true,
    validate: validateMetaSplitRow("metaFactionMarkets"), build: buildFactionMarketsRow,
  },
  // Market lane B: `factionMarkets.tradeWars` minus its campaigns. Its build excludes the campaigns
  // collection, so a growing basket updates one campaign row instead of the faction-markets row.
  {
    name: "tradeWarMeta", keys: TRADE_WAR_META_KEYS, defaultDirty: true,
    build: buildTradeWarMetaRow, assemble: assembleTradeWarMetaRow,
  },
  {
    name: "metaStationTrading", keys: META_STATION_TRADING_KEYS, defaultDirty: true,
    validate: validateMetaSplitRow("metaStationTrading"),
  },
  // The procurement review without its orders, which are a collection of their own.
  {
    name: "procurement", keys: PROCUREMENT_KEYS, defaultDirty: true, build: buildProcurementRow,
    since: ROW_SPLIT_REVISION,
  },
]);

function validateMetaSplitRow(name) {
  return (stored, components) => {
    const meta = components && components.meta;
    if (isRecord(meta) && meta.metaHotLayout === META_HOT_LAYOUT && !isRecord(stored)) {
      return { valid: false, reason: `${name} row missing`, torn: true };
    }
    return { valid: true };
  };
}

function buildProcurementRow(state) {
  const procurement = isRecord(state) && isRecord(state.procurement) ? state.procurement : null;
  const row = { storageSchemaVersion: STORAGE_SCHEMA_VERSION };
  if (procurement) {
    const rest = {};
    for (const key of Object.keys(procurement)) {
      if (key !== "orders") rest[key] = cloneValue(procurement[key]);
    }
    row.procurement = rest;
  }
  return row;
}

// Market lane B: the faction-markets row without the trade-war campaigns (and, since the same change,
// without the trade-war stamp/tension either — those moved to `tradeWarMeta`). Reading an old row still
// brings them back through the default flattening and the fallback, so an upgrade loses nothing.
function buildFactionMarketsRow(state) {
  const factionMarkets = isRecord(state) && isRecord(state.factionMarkets) ? state.factionMarkets : null;
  const row = { storageSchemaVersion: STORAGE_SCHEMA_VERSION };
  if (factionMarkets) {
    const rest = {};
    for (const key of Object.keys(factionMarkets)) {
      if (key === "tradeWars") continue;
      rest[key] = cloneValue(factionMarkets[key]);
    }
    row.factionMarkets = rest;
  }
  return row;
}

// Market lane B: the trade-war state with its campaign map removed (each campaign is its own row).
function buildTradeWarMetaRow(state) {
  const tradeWars = isRecord(state) && isRecord(state.factionMarkets) && isRecord(state.factionMarkets.tradeWars)
    ? state.factionMarkets.tradeWars : null;
  const row = { storageSchemaVersion: STORAGE_SCHEMA_VERSION };
  if (tradeWars) {
    const rest = {};
    for (const key of Object.keys(tradeWars)) {
      if (key === "campaigns") continue;
      rest[key] = cloneValue(tradeWars[key]);
    }
    row.tradeWars = rest;
  }
  return row;
}

// The stamp/tension row says whether trade wars exist at all: a row without `tradeWars` means the
// switch dropped the state, so a stale old-layout copy must not come back through the fallback. It must
// not invent an empty `factionMarkets` on a world that never had one, either (the state must round-trip).
function assembleTradeWarMetaRow(raw, stored) {
  if (!hasOwn(stored, "tradeWars")) {
    if (isRecord(raw.factionMarkets)) {
      const copy = { ...raw.factionMarkets };
      delete copy.tradeWars;
      raw.factionMarkets = copy;
    }
    return;
  }
  raw.factionMarkets = isRecord(raw.factionMarkets) ? { ...raw.factionMarkets } : {};
  raw.factionMarkets.tradeWars = stored.tradeWars;
}

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Everything that is not a split collection and not one of the broken-out flat
 * rows becomes the meta row. Built by deletion rather than by an allowlist on
 * purpose: a field added to the state later lands in meta and round-trips,
 * instead of being silently dropped by a list nobody remembered to update.
 */
const META_EXCLUDED_TOP_KEYS = new Set([
  ...EVENTS_KEYS,
  ...TELEMETRY_KEYS,
  ...CLOCK_KEYS,
  ...MINERAL_POLICY_KEYS,
  ...CAREER_COVERAGE_KEYS,
  ...PROCUREMENT_KEYS,
  ...STOCK_INPUT_WATCH_KEYS,
  ...NPC_RESTOCK_KEYS,
  ...META_SPLIT_KEYS,
  ...COLLECTION_SPECS.filter((spec) => !spec.container).map((spec) => spec.stateKey),
]);
const META_EXCLUDED_NESTED_KEYS = new Map();
for (const spec of COLLECTION_SPECS) {
  if (!spec.container) continue;
  if (!META_EXCLUDED_NESTED_KEYS.has(spec.container)) {
    META_EXCLUDED_NESTED_KEYS.set(spec.container, new Set());
  }
  META_EXCLUDED_NESTED_KEYS.get(spec.container).add(spec.containerKey);
}

function buildMeta(state) {
  const source = isRecord(state) ? state : {};
  const meta = { storageSchemaVersion: STORAGE_SCHEMA_VERSION, metaHotLayout: META_HOT_LAYOUT };
  for (const key of Object.keys(source)) {
    if (META_EXCLUDED_TOP_KEYS.has(key)) continue;
    const excludedNested = META_EXCLUDED_NESTED_KEYS.get(key);
    if (excludedNested) {
      const container = isRecord(source[key]) ? source[key] : {};
      const copy = {};
      for (const innerKey of Object.keys(container)) {
        if (excludedNested.has(innerKey)) continue;
        copy[innerKey] = cloneValue(container[innerKey]);
      }
      meta[key] = copy;
      continue;
    }
    meta[key] = cloneValue(source[key]);
  }
  return meta;
}

// The layout marker is the meta row's, not the state's.
function stripMetaHotLayout(normalizeState) {
  return raw => {
    if (!isRecord(raw) || !("metaHotLayout" in raw)) return normalizeState(raw);
    const copy = { ...raw };
    delete copy.metaHotLayout;
    return normalizeState(copy);
  };
}

// The state the split writer stores: the caller's, plus its event ring cut into chunk rows. A
// shallow copy, so the caller's state never carries the chunk map.
function withEventChunks(state, rowDatabase, tableName) {
  if (!isRecord(state)) return state;
  const readStoredChunk = key => {
    const result = rowDatabase.read(tableName, `${eventChunks.CHUNKS_PATH}/${key}`);
    return result && result.success === true ? result.data : null;
  };
  return { ...state, [eventChunks.CHUNKS_STATE_KEY]: eventChunks.buildEventChunks(state.events, readStoredChunk) };
}

function createSplitStorage({
  database,
  tableName,
  normalizeState,
  buildDefaultState,
  log = null,
}) {
  const rowDatabase = createPrefixedDocumentRows(
    require("../../../_secondary/industryHistoryRows").createIndustryHistoryRows(database, tableName),
    tableName, eventChunks.CHUNKS_PATH, eventChunks.CHUNK_ROW_PREFIX,
  );
  const storage = createGenericSplitStorage({
    database: rowDatabase,
    tableName,
    label: "Living Economy",
    errorNamespace: "LIVING_ECONOMY_STORAGE",
    batchTokenPrefix: "LEV2",
    storageSchemaVersion: STORAGE_SCHEMA_VERSION,
    legacyStorageSchemaVersions: LEGACY_STORAGE_SCHEMA_VERSIONS,
    rowKeySeparator: ROW_KEY_SEPARATOR,
    paths: V2_PATHS,
    collectionSpecs: COLLECTION_SPECS,
    collectionFallbackRows: COLLECTION_FALLBACK_ROWS,
    rowSplitRevision: ROW_SPLIT_REVISION,
    flatRows: FLAT_ROWS,
    normalizeState: eventChunks.wrapNormalizeState(stripMetaHotLayout(normalizeState), message => log?.warn?.(message)),
    stampRow: "metaHot",
    buildDefaultState,
    buildMeta,
    // Preserve an older policy from meta on the first save after upgrading.
    manifestExtras: { mineralPolicyRowRevision: 1, tradeWarRowsRevision: 1 },
    migrationManifestKeys: ["mineralPolicyRowRevision", "tradeWarRowsRevision"],
    // Force every row write. This state is written per economy event, often
    // while a flush is suspended around a batch, and a suppressed write there
    // would leave the manifest describing rows that never landed.
    rowWriteOptions: { force: true },
    // A per-event write must stay O(changed) rather than O(world): it reads only
    // the manifest, the flat rows it is dirtying and the entity rows it names.
    // The counts in the manifest are only authoritative after a full rewrite as
    // a result, which is what makes them worth checking when they claim to be.
    deltaFastPath: true,
    // Job completion, its daily total and its receipt are one checkpoint.
    stageManifestOnEveryWrite: true,
    validateSnapshotTimestamp: false,
    requireCollectionObject: false,
    log,
  });
  return {
    COLLECTION_SPECS,
    V2_PATHS,
    STORAGE_SCHEMA_VERSION,
    ROW_SPLIT_REVISION,
    assembleState: storage.assembleState,
    buildMeta,
    getPersistenceStatus: storage.getPersistenceStatus,
    inspectSnapshot: storage.inspectSnapshot,
    readComponents: storage.readComponents,
    readLegacySnapshot: storage.readLegacySnapshot,
    readSnapshot: storage.readSnapshot,
    removeSnapshot: storage.removeSnapshot,
    validateCollection: storage.validateCollection,
    validateComponents: storage.validateComponents,
    validateEntityKey: storage.validateEntityKey,
    writeState: require("../../../_secondary/industryHistoryCheckpoint").createIndustryHistoryCheckpoint({
      writeState: (state, options, legacyPath) => storage.writeState(
        withEventChunks(state, rowDatabase, tableName), options, legacyPath),
      suspend: reason => database.suspendTableFlush?.(tableName, reason),
      resume: () => database.resumeTableFlush?.(tableName),
      // IND-S3: a history row that cannot be written is deferred, never a held economy save.
      // The retry keeps the daily totals ALREADY stored (a full rewrite deletes every row its source lacks),
      // so a crash during a deferral loses at most the unsaved new totals, never the stored history.
      stripHistory: state => {
        if (!isRecord(state) || !isRecord(state.industryDailyTotals) ||
          Object.keys(state.industryDailyTotals).length === 0) return null;
        let stored = null;
        try { stored = storage.readComponents()?.groups?.industryDailyTotals; } catch { stored = null; }
        return { ...state, industryDailyTotals: isRecord(stored) ? { ...stored } : {} };
      },
      log: line => log?.warn?.(line),
    }),
  };
}

module.exports = {
  COLLECTION_SPECS,
  V2_PATHS,
  STORAGE_SCHEMA_VERSION,
  ROW_SPLIT_REVISION,
  META_EXCLUDED_TOP_KEYS,
  CLOCK_KEYS,
  MINERAL_POLICY_KEYS,
  TELEMETRY_KEYS,
  NPC_RESTOCK_KEYS,
  TRADE_WAR_META_KEYS,
  COLLECTION_FALLBACK_ROWS,
  createSplitStorage,
};
