"use strict";

// Shared Living Universe saved-population layout. The updater supplies a read-only
// repository and validates these same rows without loading the runtime or static data.
// Retain the format-6 declaration for historical migrations before introducing a new format.
const { createSplitStorage } = require("../../../gameStore/splitStorage");

const TABLE_NAME = "npcRuntimeState";
const ROOT_PATH = "/livingUniverse";
const SCHEMA_VERSION = 1;
// 3 = the row layout below (ROW_SPLIT_REVISION 2). A snapshot at 2 is the layout before it: it loads, and
// its first save converts it. An older build knows only 2 and refuses a 3 instead of loading it short.
// 4 (perf-minerows) = the same rows; the number is the world's stamp for the split mining rows
// (gameStore/rowSubsplit.js), which a build before it cannot read: it would see empty belts and refill
// them. A build that knows only 3 refuses a 4 here, so it will not start on that world. A snapshot at 3
// loads as it is and its first save restamps it.
// 5 (b29 L11 step 2c) = actor and flight rows keep their big, almost never changing fields in a cold
// sibling row (coldFields below). A build that knows only 4 would load pilots without skills or fits
// and flights without routes, so it refuses a 5. A snapshot at 4 loads as it is and its first save splits.
// 6 (b29 L11 lever A) = an actor row leaves out currentSystemID while it equals its flight's (mirrorFields
// below). A build that knows only 5 would load those pilots without a system, so it refuses a 6. A
// snapshot at 5 loads as it is and its first save (a full rewrite) converts it.
const STORAGE_SCHEMA_VERSION = 6;
const LEGACY_STORAGE_SCHEMA_VERSIONS = Object.freeze([2, 3, 4, 5]);
// The layout of the rows under that schema. 1 = the meta row carries everything that is not a
// collection or the roaming row, and the roaming row carries the whole roaming plan; 2 = the
// territory plan, the mining ledgers' collections, the population coverage and the roaming
// groups are rows of their own. The revision is also stamped into the manifest and the meta row,
// so a save torn between the two layouts reads as invalid rather than as one that lost them.
const ROW_SPLIT_REVISION = 2;
// The separator sqliteStore joins a row group's key on. An entity ID containing
// it would address a different row than the one it names, so it is rejected.
const ROW_KEY_SEPARATOR = "\u001f";

// The persisted territory plan rides in the meta row. It is named here because
// this file is where the row paths are declared, and because one subsystem --
// the corporation stock ledger -- reads it straight out of storage rather than
// off a loaded state. That read used to spell the path out for itself, so
// renaming the row here broke it silently: the read optional-chained to
// undefined and faction base access simply stopped authorizing anything.
const CORPORATE_TERRITORIES_KEY = "corporateTerritories";
const LEGACY_META_PATH = "/livingUniverseMetaV2";

const V2_PATHS = Object.freeze({
  manifest: "/livingUniverseStorageV2",
  meta: "/livingUniverseMetaV2",
  roaming: "/livingUniverseRoamingV2",
  actors: "/livingUniverseActorsV2",
  flights: "/livingUniverseFlightsV2",
  encounters: "/livingUniverseEncountersV2",
  retirements: "/livingUniverseRetirementsV2",
  offgridKills: "/livingUniverseOffgridKillsV2",
  roamingIndex: "/livingUniverseRoamingIndexV2",
  territories: "/livingUniverseTerritoriesV2",
  population: "/livingUniversePopulationV2",
  shipLosses: "/livingUniverseShipLossesV2",
  curseSites: "/livingUniverseCurseSitesV2",
  pirateSupply: "/livingUniversePirateSupplyRowV2",
  pirateHome: "/livingUniversePirateHomeRowV2",
});

// b29 L11 step 2c: the big fields of a pilot and a flight that (measured at 5,000 pilots, perf l11a,
// 19 Nov) changed on 0-0.2 % of row rewrites, yet were rewritten with every jump, phase or timer change:
// ~1.9 KB of a 3.8 KB actor row, ~1.5 KB of a 3.7 KB flight row. They live in a cold sibling row
// (gameStore/splitStorage.js `coldFields`). Nothing an outside reader reads straight from the saved
// rows is on these lists: the LU Monitor and the crew panel read the main rows (design:
// internal-docs/reviewers/perf-scale/DESIGN-L11-step2c-population-cold-rows-20261119.md).
const ACTOR_COLD_FIELDS = Object.freeze([
  "pilotSkills", "miningFits", "droneBay", "survivabilityProfile", "miningProfile", "miningSupportProfile",
  "coverageRoles", "loreFleetSubprofile", "loreFleetRole", "loreFleetPrimaryMiningFamily",
]);
const FLIGHT_COLD_FIELDS = Object.freeze([
  "dynamicRouteSpec", "roleWorkContracts", "roleSequence", "coverageRoles", "coverageKey",
  "logisticsProfile", "plannedSystemIDs",
]);

const COLLECTION_SPECS = Object.freeze([
  Object.freeze({
    stateKey: "actors",
    path: V2_PATHS.actors,
    idField: "actorID",
    countField: "actorCount",
    dirtyOption: "dirtyActorIDs",
    removedOption: "removedActorIDs",
    coldPath: "/livingUniverseActorsColdV1",
    coldFields: ACTOR_COLD_FIELDS,
    // b29 L11 lever A: at 5,000 pilots (perf l11a) almost every steady-state actor rewrite changed only
    // currentSystemID - a copy of its flight's, rewritten for every pilot of a flight on every jump.
    // While the two agree the actor row stores the marker instead and the load takes the flight's value.
    mirrorFields: Object.freeze([Object.freeze({
      field: "currentSystemID", from: "flights", via: "flightID", marker: "currentSystemFromFlight",
    })]),
  }),
  Object.freeze({
    stateKey: "flights",
    path: V2_PATHS.flights,
    idField: "flightID",
    countField: "flightCount",
    dirtyOption: "dirtyFlightIDs",
    removedOption: "removedFlightIDs",
    coldPath: "/livingUniverseFlightsColdV1",
    coldFields: FLIGHT_COLD_FIELDS,
  }),
  Object.freeze({
    stateKey: "encounters",
    path: V2_PATHS.encounters,
    idField: "encounterID",
    countField: "encounterCount",
    dirtyOption: "dirtyEncounterIDs",
    removedOption: "removedEncounterIDs",
    // An encounter can stop existing without the caller naming it in a removal
    // set, so that caller asks for the sweep by hand.
    reconcileOption: "reconcileEncounterRows",
  }),
  Object.freeze({
    stateKey: "retirements",
    path: V2_PATHS.retirements,
    idField: "operationID",
    countField: "retirementCount",
    dirtyOption: "dirtyRetirementIDs",
    removedOption: "removedRetirementIDs",
    // Added with the retirement custody work. A world saved before it has no
    // retirement rows and no count, and is still a complete world: without this
    // the save read as invalid and the population was rebuilt beside a ledger
    // that still held the old pilots' stock.
    introducedLater: true,
  }),
  // b28: one row per ship an off-grid fight destroyed (_secondary/offgridKills.js): victim, full fit, attackers.
  // A world saved before it has no rows and no count and is still whole; the first save adds the count.
  Object.freeze({
    stateKey: "offgridKills",
    path: V2_PATHS.offgridKills,
    idField: "killRef",
    countField: "offgridKillCount",
    dirtyOption: "dirtyOffgridKillIDs",
    removedOption: "removedOffgridKillIDs",
    introducedLater: true,
  }),
  // Records nobody names the changes of, compared with the stored rows on every write so only
  // the entries that differ are written (see splitStorage `autoDiff`). Each lives under a
  // container whose other fields are a flat row below; `nullableContainer` keeps a container
  // that is null/absent in the state exactly that when it holds nothing.
  ...[
    { stateKey: "curseMiningSlots", path: "/livingUniverseCurseSlotsV2", container: "curseMiningSites", containerKey: "slots" },
    { stateKey: "pirateSupplyFactions", path: "/livingUniversePirateSupplyV2", container: "pirateMiningSupply", containerKey: "byFaction" },
    { stateKey: "pirateHomeDepositRows", path: "/livingUniversePirateHomeDepositsV2", container: "pirateHomeDeposits", containerKey: "deposits" },
    { stateKey: "roamingGroups", path: "/livingUniverseRoamingGroupsV2", container: "roamingConflict", containerKey: "groups" },
  ].map(spec => Object.freeze({
    ...spec, keyOnly: true, autoDiff: true, introducedLater: true, fallbackWins: true, nullableContainer: true,
  })),
]);
// Where a save from before the layout kept each of them.
const FALLBACK_ROWS = Object.freeze({
  curseMiningSlots: "meta", pirateSupplyFactions: "meta", pirateHomeDepositRows: "meta", roamingGroups: "roaming",
});

function cloneValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Meta-row keys that are rows of their own since layout 2 (see ROW_SPLIT_REVISION). The collections
// inside them (curse slots, pirate supply by faction, pirate home deposits) are rows again.
const META_MOVED_KEYS = Object.freeze([
  "corporateTerritories", "populationCoverage", "miningKitMigration", "familyAllocation",
  "populationMigration", "shipLossLog", "curseMiningSites", "pirateMiningSupply", "pirateHomeDeposits",
]);
const ROAMING_INDEX_KEYS = Object.freeze(["deadlineHeap", "presenceIndex", "intersectionHistory", "intersectionIDIndex"]);

function buildDefaultState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    populationRevision: 1,
    populationSize: 0,
    stockGrantCapacityHighWater: 0,
    factionAllocationRevision: 0,
    coveragePolicyApplied: false,
    populationCoverage: null,
    familyAllocation: null,
    corporateTerritories: null,
    createdAtMs: 0,
    updatedAtMs: 0,
    nextEncounterNumber: 1,
    nextConflictAtMs: 0,
    roamingConflict: null,
    pendingRoamingContacts: [],
    pendingStockReturns: [],
    populationMigration: {
      status: "not_required",
      allocationPolicyMismatch: false,
      redistributionStatus: "not_required",
      allocationPolicyRevision: 0,
      pendingFlightKeys: [],
      grandfatheredBusyFlightIDs: [],
      pendingRetirementFlights: [],
      retiredFlightIDs: [],
      retiredActorIDs: [],
      lastReconciledAtMs: 0,
    },
    retiredFlightIDs: [],
    retiredActorIDs: [],
    actors: {},
    flights: {},
    encounters: {},
    retirements: {},
    // b28: the off-grid kills, by killRef; 30 days / 5,000 rows (_secondary/offgridKills.js).
    offgridKills: {},
    // The last 500 hull losses over 30 days, newest first -- what died, whose
    // it was, where and to what. Bounded by livingUniverseInspector's
    // recordShipLoss, so the meta row it rides in stays a fixed size.
    shipLossLog: [],
    metrics: {
      materializations: 0,
      virtualTransitions: 0,
      physicalGateJumps: 0,
      completedTrips: 0,
      shipLosses: 0,
      conflictShipLosses: 0,
      physicalShipLosses: 0,
      playerCreditedConflictLosses: 0,
      playerCreditedPhysicalLosses: 0,
      shipLossesByType: {},
      shipLossesByRole: {},
      shipLossesByFaction: {},
      replacements: 0,
      // What the corporation stock ledger did. A refusal is the one worth
      // watching: it counts the times a corporation could not supply a pilot the
      // hull it was entitled to, which is the shortage the economy is meant to
      // answer. Deficits are the subset of those where the pilot had no fallback
      // fit either and flew anyway.
      stockHullsLost: 0,
      stockReplacementsIssued: 0,
      stockFallbacksIssued: 0,
      stockRefusals: 0,
      stockDeficits: 0,
      // Pilots waiting for a hull right now, by why. A first hull is a pilot the
      // ledger never issued a ship to; a replacement is one whose ship was lost.
      // `stockGroundedPilots` counts pilots that started waiting, genesis included.
      stockAwaitingFirstHull: 0,
      stockAwaitingReplacement: 0,
      // Fits returned to a station's stock because the pilot they were issued to no
      // longer holds them, and the trips pilots made to fetch a ship from another
      // station of their faction.
      orphanIssuesReturned: 0,
      fetchDispatched: 0,
      fetchBoarded: 0,
      fetchCompleted: 0,
      fetchCancelled: 0,
      fetchInProgress: 0,
      fetchBlockedNoFit: 0,
      fetchBlockedNoRoute: 0,
      fetchBlockedNoSurplus: 0,
      fetchDemandsClosed: 0,
      encountersScheduled: 0,
      encountersObserved: 0,
      encountersResolved: 0,
      encountersResolvedOffGrid: 0,
      wreckEvidenceMaterialized: 0,
      distressSignalsActivated: 0,
      responsesDispatched: 0,
      responsesArrived: 0,
      responsesUnavailable: 0,
      roamingContactsScheduled: 0,
      roamingContactsRejected: 0,
      roamingContactsExpired: 0,
      roamingContactsDeferred: 0,
      roamingTransitionsProcessed: 0,
    },
  };
}

function normalizeState(rawState, compactTerritories = (audit) => audit) {
  const defaults = buildDefaultState();
  const raw = isRecord(rawState) ? cloneValue(rawState) : {};
  return {
    ...defaults,
    ...raw,
    schemaVersion: SCHEMA_VERSION,
    stockGrantCapacityHighWater: Math.max(0, Math.trunc(Number(raw.stockGrantCapacityHighWater) || 0)),
    coveragePolicyApplied: raw.coveragePolicyApplied === true,
    populationCoverage: isRecord(raw.populationCoverage) ? raw.populationCoverage : null,
    familyAllocation: isRecord(raw.familyAllocation) ? raw.familyAllocation : null,
    roamingConflict: isRecord(raw.roamingConflict)
      ? raw.roamingConflict
      : null,
    pendingRoamingContacts: Array.isArray(raw.pendingRoamingContacts)
      ? raw.pendingRoamingContacts
      : [],
    pendingStockReturns: Array.isArray(raw.pendingStockReturns)
      ? raw.pendingStockReturns
      : [],
    populationMigration: isRecord(raw.populationMigration)
      ? { ...defaults.populationMigration, ...raw.populationMigration,
          pendingFlightKeys: Array.isArray(raw.populationMigration.pendingFlightKeys)
            ? raw.populationMigration.pendingFlightKeys : [],
          grandfatheredBusyFlightIDs: Array.isArray(raw.populationMigration.grandfatheredBusyFlightIDs)
            ? raw.populationMigration.grandfatheredBusyFlightIDs : [],
          pendingRetirementFlights: Array.isArray(raw.populationMigration.pendingRetirementFlights)
            ? raw.populationMigration.pendingRetirementFlights : [],
          retiredFlightIDs: Array.isArray(raw.populationMigration.retiredFlightIDs)
            ? raw.populationMigration.retiredFlightIDs : [],
          retiredActorIDs: Array.isArray(raw.populationMigration.retiredActorIDs)
            ? raw.populationMigration.retiredActorIDs : [],
        }
      : { ...defaults.populationMigration },
    retiredFlightIDs: Array.isArray(raw.retiredFlightIDs) ? raw.retiredFlightIDs : [],
    retiredActorIDs: Array.isArray(raw.retiredActorIDs) ? raw.retiredActorIDs : [],
    corporateTerritories: isRecord(raw.corporateTerritories) ? compactTerritories(raw.corporateTerritories) : null,
    actors: isRecord(raw.actors) ? raw.actors : {},
    flights: isRecord(raw.flights) ? raw.flights : {},
    encounters: isRecord(raw.encounters) ? raw.encounters : {},
    retirements: isRecord(raw.retirements) ? raw.retirements : {},
    offgridKills: isRecord(raw.offgridKills) ? raw.offgridKills : {},
    shipLossLog: Array.isArray(raw.shipLossLog) ? raw.shipLossLog : [],
    nextEncounterNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextEncounterNumber) || 1),
    ),
    nextConflictAtMs: Math.max(0, Number(raw.nextConflictAtMs) || 0),
    metrics: {
      ...defaults.metrics,
      ...(isRecord(raw.metrics) ? raw.metrics : {}),
    },
  };
}

// Everything that is not a collection and not the roaming row. Built from the
// defaults up rather than from the state down, so the meta row always carries
// every scalar the state declares even when the caller handed in a partial one.
function buildMetaV2(state) {
  const meta = {
    ...buildDefaultState(),
    ...(isRecord(state) ? state : {}),
    schemaVersion: SCHEMA_VERSION,
  };
  delete meta.roamingConflict;
  delete meta.pendingRoamingContacts;
  for (const key of META_MOVED_KEYS) delete meta[key];
  delete meta.actors;
  delete meta.flights;
  delete meta.encounters;
  delete meta.retirements;
  delete meta.offgridKills;
  return cloneValue(meta);
}

// The roaming plan is three kinds of rows: one per group (the collection above), the small part that
// changes with every transition (counters, seed, timestamps) here, and the indexes over the groups
// (deadline heap, presence index, intersection history) in a row of their own. The plan is the only
// part of the state that is a null-or-record rather than a container, so it carries its own
// normalization rather than the generic keyed-row copy.
function slimRoaming(roamingConflict) {
  const slim = {};
  for (const key of Object.keys(roamingConflict)) {
    if (key !== "groups" && !ROAMING_INDEX_KEYS.includes(key)) slim[key] = cloneValue(roamingConflict[key]);
  }
  return slim;
}

function buildRoamingV2(state) {
  const source = isRecord(state) ? state : {};
  return {
    storageSchemaVersion: STORAGE_SCHEMA_VERSION,
    // This row held the groups in the older layout: it says which layout it is in (see splitStorage).
    rowSplitRevision: ROW_SPLIT_REVISION,
    roamingConflict: isRecord(source.roamingConflict) ? slimRoaming(source.roamingConflict) : null,
    pendingRoamingContacts: Array.isArray(source.pendingRoamingContacts)
      ? cloneValue(source.pendingRoamingContacts)
      : [],
  };
}

function buildRoamingIndexV2(state) {
  const plan = isRecord(state) && isRecord(state.roamingConflict) ? state.roamingConflict : null;
  const index = {};
  if (plan) {
    for (const key of ROAMING_INDEX_KEYS) {
      if (plan[key] !== undefined) index[key] = cloneValue(plan[key]);
    }
  }
  return { storageSchemaVersion: STORAGE_SCHEMA_VERSION, roamingIndex: plan ? index : null };
}

// A row holding a container's fields except the one nested collection that is rows of its own.
function remainderRow(key, nestedKey) {
  return (state) => {
    const row = { storageSchemaVersion: STORAGE_SCHEMA_VERSION };
    const value = isRecord(state) ? state[key] : undefined;
    if (isRecord(value)) {
      const rest = {};
      for (const name of Object.keys(value)) if (name !== nestedKey) rest[name] = cloneValue(value[name]);
      row[key] = rest;
    } else if (value !== undefined) {
      row[key] = cloneValue(value);
    }
    return row;
  };
}

// What the older roaming row held for these two rows, for the conversion log.
function oldRoamingBytes(components, bytes, wantIndex) {
  const plan = components.roaming && components.roaming.roamingConflict;
  if (!isRecord(plan)) return 0;
  return wantIndex
    ? bytes(buildRoamingIndexV2({ roamingConflict: plan }).roamingIndex)
    : bytes(slimRoaming(plan)) + bytes(components.roaming.pendingRoamingContacts);
}

// Rows the layout of ROW_SPLIT_REVISION introduced (`since`) are compared with the stored row on every
// write, like the roaming row always was: this caller reads every row on every write anyway.
const flatRows = [{
  name: "roaming",
  keys: ["roamingConflict", "pendingRoamingContacts"],
  defaultDirty: true,
  required: true,
  since: ROW_SPLIT_REVISION,
  build: buildRoamingV2,
  oldBytes: (components, bytes) => oldRoamingBytes(components, bytes, false),
}, {
  name: "roamingIndex",
  keys: ["roamingIndex"],
  defaultDirty: true,
  since: ROW_SPLIT_REVISION,
  build: buildRoamingIndexV2,
  oldBytes: (components, bytes) => oldRoamingBytes(components, bytes, true),
  assemble: (raw, stored) => {
    if (isRecord(raw.roamingConflict) && isRecord(stored.roamingIndex)) {
      raw.roamingConflict = { ...raw.roamingConflict, ...stored.roamingIndex };
    }
  },
}, {
  name: "territories", keys: ["corporateTerritories"], defaultDirty: true, since: ROW_SPLIT_REVISION,
}, {
  name: "population",
  keys: ["populationCoverage", "miningKitMigration", "familyAllocation", "populationMigration"],
  defaultDirty: true, since: ROW_SPLIT_REVISION,
}, {
  name: "shipLosses", keys: ["shipLossLog"], defaultDirty: true, since: ROW_SPLIT_REVISION,
}, {
  name: "curseSites", keys: ["curseMiningSites"], defaultDirty: true, since: ROW_SPLIT_REVISION,
  build: remainderRow("curseMiningSites", "slots"),
}, {
  name: "pirateSupply", keys: ["pirateMiningSupply"], defaultDirty: true, since: ROW_SPLIT_REVISION,
  build: remainderRow("pirateMiningSupply", "byFaction"),
}, {
  name: "pirateHome", keys: ["pirateHomeDeposits"], defaultDirty: true, since: ROW_SPLIT_REVISION,
  build: remainderRow("pirateHomeDeposits", "deposits"),
}];

// A function so the tests can put the same declaration over an image of the rows (a crash point).
function createStorage(storageDatabase, storageLog, normalize = normalizeState) {
  return createSplitStorage({
  database: storageDatabase,
  tableName: TABLE_NAME,
  label: "Living Universe",
  errorNamespace: "LIVING_UNIVERSE_STORAGE",
  batchTokenPrefix: "LUV2",
  storageSchemaVersion: STORAGE_SCHEMA_VERSION,
  legacyStorageSchemaVersions: LEGACY_STORAGE_SCHEMA_VERSIONS,
  rowSplitRevision: ROW_SPLIT_REVISION,
  rowKeySeparator: ROW_KEY_SEPARATOR,
  paths: V2_PATHS,
  collectionSpecs: COLLECTION_SPECS,
  collectionFallbackRows: FALLBACK_ROWS,
  flatRows,
  normalizeState: normalize,
  buildDefaultState,
  buildMeta: buildMetaV2,
  manifestExtras: { stateSchemaVersion: SCHEMA_VERSION },
  // The population is written a few times a minute, not a few times a second, so
  // it re-reads every row on every write and can hold the manifest's counts to
  // what is actually stored. The Living Economy writes per event and cannot.
  deltaFastPath: false,
  stageManifestOnEveryWrite: true,
  validateSnapshotTimestamp: true,
  requireCollectionObject: true,
  log: storageLog,
  });
}

module.exports = {
  TABLE_NAME, ROOT_PATH, SCHEMA_VERSION, STORAGE_SCHEMA_VERSION, ROW_SPLIT_REVISION,
  ROW_KEY_SEPARATOR, CORPORATE_TERRITORIES_KEY, LEGACY_META_PATH, V2_PATHS, COLLECTION_SPECS, flatRows,
  buildDefaultState, buildMetaV2, buildRoamingV2, normalizeState, createStorage,
};
