"use strict";

const mainThreadBlockLedger = require("../utils/mainThreadBlockLedger");
const { performance } = require("node:perf_hooks");

/**
 * SQLITE PERSISTENCE BACKEND (proof-of-concept):
 *
 * A thin key/value-blob store used as the on-disk backend for selected
 * runtime tables, in place of one big data.json file per table.
 *
 * Each logical table maps to one SQL table with the shape:
 *     "<table>"(key TEXT PRIMARY KEY, json TEXT NOT NULL)
 * i.e. one row per top-level entity, with the entity record stored as a
 * JSON blob. This keeps the existing nested-object cache semantics in
 * server/src/gameStore/index.js completely intact — SQLite is only the
 * durable container — while giving us:
 *   - ACID writes (no more whole-file-rewrite corruption window), and
 *   - per-row upserts (a change to one character no longer rewrites the
 *     entire table file).
 *
 * The store is intentionally tiny and synchronous (better-sqlite3) so it
 * slots in behind the existing synchronous read/write/remove API without
 * forcing any consumer to become async.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const storeRoot = require("./storeRoot");
const persistenceLeasePolicy = require("./persistenceLeasePolicy");
const luWriterStartGuard = require("../_secondary/luWriterStartGuard");
const { APPLICATION_ID, SCHEMA_VERSION, TYPED_TABLES } = require("./shared-schema/version");
const { hasSubtreeDigests, subtreeDigests } = require("./shared-schema/subtreeDigests");
const { tryWriteCorporationCharge } = require("./shared-schema/walletChargeSql");
const miningRockSql = require("./shared-schema/miningRockSql"); // LU C50 F3: one mined rock as its own upsert

let Database = null;
let db = null;
let dbPath = null;
let dbReadOnly = false;
// Connection-lifetime pragma values, memoized for getStorageFootprint().
let storageLimitsCache = null;
let walCheckpointer = null;
let sharedSchema = false;

// SQL identifiers are interpolated into DDL/DML, so hard-fail on anything
// that is not a plain table name. Every real table name is camelCase ascii.
const SAFE_TABLE_NAME = /^[A-Za-z0-9_]+$/;
const INTERNAL_TABLE_NAMES = new Set([
  "_migrations",
  "_persistence_outbox",
  "_persistence_owners",
]);

const LEGACY_PERSISTENCE_OWNER_ROLE = "__legacy__";
const STANDALONE_PERSISTENCE_OWNER_ROLE = "standalone";
const DEFAULT_PERSISTENCE_OWNER_LEASE_MS =
  persistenceLeasePolicy.DEFAULT_LEASE_MS;
const MIN_PERSISTENCE_OWNER_LEASE_MS = persistenceLeasePolicy.MIN_LEASE_MS;
const PERSISTENCE_OWNER_ROLE_PATTERN = /^[A-Za-z0-9_.:-]+$/;
let standalonePersistenceOwnerFence = null;

// Connection tuning, overridable for memory experiments. Defaults reproduce the
// values these pragmas have always carried, so an unset environment changes
// nothing. EVEJS_SQLITE_CACHE_SIZE takes a raw pragma value (negative is a KiB
// budget, positive a page count); EVEJS_SQLITE_MMAP_SIZE takes bytes, 0 to
// disable memory-mapped I/O.
function readPragmaOverride(name, fallback) {
  const raw = String(process.env[name] || "").trim();
  if (raw === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    // console rather than the logger: this runs at module load, and the logger
    // pulls in config, which would risk a require cycle back through gameStore.
    // A typo here would silently invalidate a multi-hour experiment, so it must
    // be loud either way.
    console.warn(
      `[DATABASE] ignoring ${name}='${raw}': expected an integer, using ${fallback}`,
    );
    return fallback;
  }
  return parsed;
}

// b29 perf L7: 64 MB on the main connection and 32 MB on the persistence worker's (was 200 MB on each, two
// private caches of one 180 MB file; FIND-ram: -150 to -300 MB RSS). The mmap window below still serves hot
// reads. EVEJS_SQLITE_CACHE_SIZE / EVEJS_SQLITE_WORKER_CACHE_SIZE restore any value (-200000 = the old one).
const CACHE_SIZE_PRAGMA = readPragmaOverride("EVEJS_SQLITE_CACHE_SIZE", -65536);
const WORKER_CACHE_SIZE_PRAGMA = readPragmaOverride("EVEJS_SQLITE_WORKER_CACHE_SIZE", -32768);
const MMAP_SIZE_PRAGMA = readPragmaOverride("EVEJS_SQLITE_MMAP_SIZE", 268435456);

const ensuredTables = new Set();
const ITEM_UPSERT_BATCH_SIZE = 16;
const upsertStatements = new Map();
const deleteStatements = new Map();

function assertSafeTableName(table) {
  if (!SAFE_TABLE_NAME.test(String(table || ""))) {
    throw new Error(`unsafe sqlite table name: ${JSON.stringify(table)}`);
  }
  return table;
}

// ── Nested-row ("wrapper") tables ───────────────────────────────────
// Most tables are flat: each top-level key is an entity, stored one row per
// key. A few tables nest their entities one level under a named group (e.g.
// notifications.boxes[characterID], wormholeRuntimeState.pairsByID[pairID]).
// For those, storing the whole group as one row means a change to a single
// entity rewrites the entire group blob. Opt a table in here and its entities
// are stored one row per entity (key "group\u001fentityID"), so one change is
// one small row. Everything not listed is unchanged (flat).
const ROW_GROUPS = {
  livingCorporationStock: ["deploymentsByCorporationID", "factionBalancesByID", "factionCustodyByID", "factionMiningDropoffsByID", "factionMarketIntakesByID", "factionHullCustodyByID", "factionReceiptsByID", "factionBaseLossesByID", "factionUsageByID", "factionPlanetaryLanesByID", "factionPlanetaryReceiptsByID", "factionExoticSourcesByID", "factionCustodyRollupByID"],
  // b22 A2: split out of npcRuntimeState (which keeps the legacy groups as the read fallback).
  capsuleerRecoveryState: ["capsuleerPilotsV1", "capsuleerHoldsV1", "capsuleerGroupsV1", "capsuleerOutcomesV1", "capsuleerSafeReturnsV1"],
  items: [
    "__evejsInventoryGrantReceipts", "__evejsIncursionCombatOutcomes",
    "__evejsIncursionLogisticsHealth", "__evejsIncursionFactoryWithdrawals",
  ],
  achievements: ["characters"],
  dailyGoals: ["byCharacter", "monthly", "rewardSettlements"],
  fwOpenReplay: ["organizationEnlistments", "membershipWarnings"],
  freelanceProjects: ["projects", "deliveries"],
  notifications: ["boxes"],
  miningRuntimeState: ["systems"],
  npcRuntimeState: [
    "ambientTrafficRoutesV2",
    "livingUniverseActorsV2",
    "livingUniverseFlightsV2",
    // b29 L11 step 2c: the cold part of each actor and flight row (livingUniverseState.js coldFields).
    "livingUniverseActorsColdV1",
    "livingUniverseFlightsColdV1",
    "livingUniverseEncountersV2",
    "livingUniverseRetirementsV2",
    "livingUniverseOffgridKillsV2",
    "capsuleerPilotsV1",
    "capsuleerHoldsV1",
    "capsuleerGroupsV1",
    "capsuleerOutcomesV1",
    "capsuleerSafeReturnsV1",
    "livingEconomyJobsV2",
    "livingEconomyDepositsV2",
    "livingEconomyIndustryJobsV2",
    "livingEconomyIndustryPilotsV2",
    "livingEconomyIndustryBlueprintsV2",
    "livingEconomyReplacementDemandsV2",
    "livingEconomyCampaignDemandsV2",
    "livingEconomySalvageSitesV2",
    "livingEconomySalvageJobsV2",
    "livingEconomyProcurementOrdersV2",
    "livingEconomyReprocessingRunsV2",
    "livingEconomyMiningDemandsV2",
    "livingEconomyT1AccessGrantsV2",
    "livingEconomyRefineEarmarksV2",
    "livingEconomyMiningDemandWatchV2",
    // b22 R2 (Perf N10): one row per NPC line restocked in the last 48 h.
    "livingEconomyNpcRestockLinesV1",
    // Market lane B (7 Dec): one row per trade-war campaign. Sits beside the faction-markets row, so
    // a growing basket or a counted fill rewrites one campaign row instead of the whole faction state.
    "livingEconomyTradeWarCampaignsV1",
    "livingUniverseCurseSlotsV2",
    "livingUniversePirateSupplyV2",
    "livingUniversePirateHomeDepositsV2",
    "livingUniverseRoamingGroupsV2",
  ],
  industrialHirelingContracts: ["contracts", "archive"],
  playerCorpMembers: ["members", "wallets", "recruitment", "simulation", "treasury", "programs", "ops"],
  // LU Corp: keyed drops into a corp hangar (/hangarDrops/<corpID>:<key>), one row per drop.
  playerCorpHangarDrops: ["hangarDrops"],
  // LU Corp's planner state, every group keyed by corporation (/<group>/<corpID>/...): one row
  // per corp, so a flush writes the corps that changed, not the whole queue (#485 review 9).
  playerCorpPlanning: [
    "workQueue", "workQueueWaits", "memberLedger", "workTrips", "ammoUse", "industryUse", "reservations",
    "deliveries", "deliveryWaits", "deliveryLog", "couriers", "courierLog", "piColonies", "piPickups",
    "piPickupLog", "piPicks", "piSurplusWeeks", "stockpile", "stockReserve", "sales", "salesLog",
    "salesBlocked", "saleHeld", "walletFloor", "wages", "reprocessing", "progress", "researchLog",
    "researchOwed", "blueprintFund", "divisions", "walletLayout", "blockedNotices", "centers", "placements", "proposals", "scouting",
    "explore", "batchStations", "announced", "bottleneck", "bufferSeen", "stackSeen", "fuelSeen",
    "fuelLow", "opMails", "onGridSalvage", "onGridExplore",
    // The Copying tab's goals (owner 2 Dec), /copyGoals/<corpID>.
    "copyGoals",
    // The bulk stock refill latches (industry blueprints plan), /restocking/<corpID>.
    "restocking",
    // LU Corp selling (regional sales, corp selling v2): seen regions, sale runs, scout
    // cooldowns, no-buyer marks, the cost ledger, sale unit costs, sale goals and the stance,
    // each /<group>/<corpID>. A whole-group row saved before is converted by the next save.
    "marketSight", "saleRuns", "scoutCooldown", "salesNoBuyer", "costLedger", "saleCost", "saleGoals",
    "marketStance",
    // LU Corp member kits at cost (corp economy step 3a): the wage paid per unit built, by type,
    // /buildWages/<corpID>.
    "buildWages",
    // LU Corp member wallet cap: the wages held at a member's cap, by job, /wagesHeld/<corpID>.
    "wagesHeld",
  ],
  liveEventRuntime: ["events", "transactions", "archive"],
  livingEconomyEventJournal: ["eventsByID"],
  xEveRuntime: [
    "accountsByID",
    "transactionsByID",
    "inboxByID",
    "outboxByID",
    "workOrdersByID",
    "receiptsByOperationID",
    "sourceEventsByID",
  ],
  wormholeRuntimeState: ["pairsByID", "staticSlotsByKey", "polarizationByCharacter"],
  alliances: ["records", "affiliationChangesByCorporation"],
  corporations: ["records"],
  bookmarkFolders: ["records"],
  bookmarkGroups: ["records"],
  bookmarkKnownFolders: ["recordsByCharacterID"],
  bookmarks: ["records"],
  calendarEvents: ["events"],
  calendarResponses: ["responses"],
  characterEnergyState: ["characters"],
  characterNotes: ["characters"],
  contractSettlements: ["byContractID"],
  corporationBills: ["bills", "automaticPaySettingsByOwner"],
  corporationGoals: ["goalsByID", "records"],
  corporationFoundings: ["byCharacter"],
  allianceFoundings: ["byCorporation"],
  allianceDepartures: ["departuresByOperationID", "activeDepartureByCorporationID", "closuresByAllianceID", "pendingSovTransfersByAllianceID"],
  corporationLiquidations: ["pending"],
  corporationRuntime: [
    "corporations", "alliances", "wars", "warNegotiations",
    "mutualWarInvites", "mutualWarInviteBlocks", "peaceTreaties",
  ],
  dungeonRuntimeState: ["instancesByID"],
  homefrontReplay: ["operations", "receipts", "pending"],
  observatoryFlashpointReplay: ["receipts", "pending", "loot", "trades"],
  incursionReplay: ["operations", "receipts", "pending", "releases", "history", "closures", "terminalOutcomes"],
  incursionLifecycle: ["tales", "requests"],
  industryBlueprintState: ["records"],
  industryFacilityState: ["facilities"],
  industryJobs: ["jobs"],
  industryInstallSettlements: ["byCharacter"],
  industryRuntime: ["monitors"],
  jumpBridgeSettlements: ["byCharacter"],
  reprocessingFacilityState: ["facilities"],
  reprocessingSettlements: ["byCharacter"],
  insuranceContracts: ["contractsByShipID", "contractHistoryByID", "payoutLedgerByLossID", "pendingOperationsByID"],
  lpWallets: ["characterWallets", "corporationWallets", "operationReceipts"],
  evermarkPurchases: ["byCharacter"],
  lpStorePurchases: ["byCharacter"],
  miningLedger: ["characters", "observers", "events", "observerHeaders"],
  miningCustodyState: ["holdingsByEntityID", "deliveriesByManifestID", "cyclesByKey"],
  miningMissionState: ["missionsByID", "demandsByID"],
  phantomBidState: ["meta", "stations", "daily"],
  killRights: ["rights", "activations", "purchases"],
  contrabandPenalties: ["byOperationID"],
  customsInspectionCases: ["byCaseID"],
  killmails: ["records", "pending"],
  mail: ["messages", "mailboxes", "mailingLists"],
  mapTelemetry: ["visitsByCharacterID", "livingActivity"],
  missionRuntimeState: ["charactersByID"],
  missionRewardSettlements: ["byOperationID"],
  researchRuntimeState: ["charactersByID"],
  moduleGroupingState: ["ships"],
  moonExtractions: ["resourcesByStructureID", "extractions"],
  newEdenStoreRuntime: ["accounts"],
  newEdenStorePurchaseSettlements: ["byOperationID"],
  npcEntities: ["entities", "incursionOutcomes", "nativeAbilityState", "incursionSupportHealth"],
  npcControlState: ["startupRuleOverrides", "characterFlags", "systemGateControls"],
  npcModules: ["modules"],
  npcCargo: ["cargo", "miningTransfers"],
  npcRuntimeControllers: ["controllers"],
  npcWrecks: ["wrecks"],
  npcWreckItems: ["items"],
  overviewSharedPresets: ["entries"],
  planetOrbitalState: ["orbitalsByID", "replacementsByPlanet"],
  planetaryCustomsSettlements: ["byCharacter"],
  planetRuntimeState: [
    "customsOperationReceipts",
    "resourcesByPlanetID", "coloniesByKey", "launchesByID", "acceptedNetworkEditsByKey",
    "networkEditReceiptsByKey", "customsOperationReceipts",
  ],
  playerBounties: ["pools", "contributions", "hunterStats", "payoutsByID"],
  rafflesRuntime: ["reservations"],
  repairOperations: ["operationsByID"],
  savedFittings: ["owners"],
  sharedSettings: ["entries"],
  shipCosmetics: ["characters", "ships"],
  shipDirt: ["ships"],
  shipKillCounters: ["ships"],
  solarSystemInterferenceState: ["systems"],
  sovereignty: ["alliances", "systems", "hubs", "skyhooks", "mercenaryDens", "resources"],
  structures: ["structures"],
  structurePaintwork: ["catalogueByTypeID", "licensesByID", "structureAssignments"],
  structureProfiles: ["profilesByID"],
  structureTetherRestrictions: ["restrictions"],
  // Empty today; wrapper shapes confirmed from each owning service's defaults.
  bookmarkSubfolders: ["records", "recordsByCharacterID"],
  corporationVotes: ["corporations"],
  evermarkEntitlements: ["characters"],
  pendingNpcBounties: ["npcTypes", "__events"],
  dynamicResourceRuntime: ["systems", "funding", "settlements", "unlocks", "losses"],
  probeRuntimeState: ["charactersByID", "probesByID"],
  shipLogoFittings: ["ships"],
  shipSkinComponentRuntime: ["finite", "infinite", "activations", "reservations", "storeGrants"],
  shipSkinDraftRuntime: ["drafts", "designs", "requests"],
  shipSkinSequencingRuntime: ["jobs", "requests"],
  shipSkinThirdPartyRuntime: ["licenses", "grants", "mutations", "listings", "requests", "operations", "componentStock", "importedDesigns"],
  chatState: ["channels", "privateChannelByPair"],
  chatStaticContracts: ["observations"],
  chatBacklog: ["entriesByRoomName"],
  abyssalRecoveryTombstones: [
    "byCharacterID",
    "byShipID",
    "byHostLocationID",
  ],
};
const ROW_KEY_SEP = "\u001f";
// A second row level for tables whose entities are big maps (miningRuntimeState systems -> rocks).
const rowSubsplit = require("./rowSubsplit");

// One group map per store layout (port 261126.2, R28 ruling): the runtime asks for its open store's layout, the converter
// asks for the shared layout it writes. On a shared-schema (stock v35) store `structures` is ONE whole-root array row
// (typedArrayRootStore, structureSchema.js); the LU group split applies to legacy-layout stores only.
function rowGroupsForLayout(table, shared) {
  if (shared && table === "structures") return null;
  return ROW_GROUPS[table] || null;
}

function rowGroupsFor(table) {
  return rowGroupsForLayout(table, sharedSchema);
}
/**
 * Flatten a nested table object into the `{ rowKey: value }` map actually
 * stored as SQLite rows. For a configured group it emits one row per entity
 * (`group\u001fentityID`) plus a skeleton `group` row, so a group that is
 * present but empty still round-trips. Flat tables pass through unchanged.
 */
function explodeToRows(table, object = {}) {
  const groups = rowGroupsFor(table);
  const rows = {};
  for (const key of Object.keys(object || {})) {
    const value = object[key];
    const isGroup =
      groups &&
      groups.includes(key) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value);
    if (isGroup) {
      rows[key] = {}; // skeleton: records that the group exists (even if empty)
      const spec = rowSubsplit.specFor(table, key);
      for (const entityKey of Object.keys(value)) {
        if (String(entityKey).includes(ROW_KEY_SEP)) {
          throw new Error(
            `entity key contains reserved separator: ${table}.${key}.${entityKey}`,
          );
        }
        if (spec && rowSubsplit.splittable(spec, value[entityKey])) {
          const split = rowSubsplit.splitRecord(spec, value[entityKey]);
          rows[`${key}${ROW_KEY_SEP}${entityKey}`] = split.remainder;
          for (const chunk of split.chunks) {
            rows[rowSubsplit.chunkRowKey(key, entityKey, chunk.field, chunk.bucket)] = chunk.value;
          }
          continue;
        }
        rows[`${key}${ROW_KEY_SEP}${entityKey}`] = value[entityKey];
      }
    } else {
      rows[key] = value;
    }
  }
  return rows;
}

/**
 * Inverse of explodeToRows: rebuild the nested table object from the flat
 * `{ rowKey: value }` row map. Order-independent and lossless.
 */
function assembleFromRows(table, rows = {}) {
  const groups = new Set(rowGroupsFor(table) || []);
  const object = {};
  const split = rowSubsplit.tableHasSplit(table);
  const chunkRows = split ? new Map() : null; // "group\u001fentity" -> Map(bucket -> rocks)
  for (const rowKey of Object.keys(rows)) {
    const sepIndex = rowKey.indexOf(ROW_KEY_SEP);
    if (split) {
      const chunk = rowSubsplit.parseChunkRowKey(rowKey);
      const spec = chunk && rowSubsplit.specFor(table, chunk.group);
      if (spec && rowSubsplit.fieldFor(spec, chunk.field)) {
        const owner = rowSubsplit.remainderRowKey(chunk.group, chunk.entityKey);
        let fields = chunkRows.get(owner);
        if (!fields) chunkRows.set(owner, fields = new Map());
        let buckets = fields.get(chunk.field);
        if (!buckets) fields.set(chunk.field, buckets = new Map());
        buckets.set(chunk.bucket, rows[rowKey]);
        continue;
      }
    }
    if (sepIndex >= 0) {
      const group = rowKey.slice(0, sepIndex);
      const entityKey = rowKey.slice(sepIndex + 1);
      if (!object[group] || typeof object[group] !== "object") {
        object[group] = {};
      }
      object[group][entityKey] = rows[rowKey];
    } else if (groups.has(rowKey)) {
      // Group container row. In the per-entity format this is an empty skeleton.
      // A not-yet-reconverted install may still hold the whole group blob here
      // (from before the split) — merge it in without clobbering per-entity rows,
      // so the first flush cleanly converts it.
      const blob =
        rows[rowKey] && typeof rows[rowKey] === "object" && !Array.isArray(rows[rowKey])
          ? rows[rowKey]
          : {};
      object[rowKey] = { ...blob, ...(object[rowKey] || {}) };
    } else {
      object[rowKey] = rows[rowKey];
    }
  }
  if (split) {
    // Rock rows are put back only now, so the result does not depend on the order the rows came in.
    for (const [owner, buckets] of chunkRows) {
      const [group, entityKey] = owner.split(ROW_KEY_SEP);
      const spec = rowSubsplit.specFor(table, group);
      const record = object[group] && object[group][entityKey];
      if (record === undefined) {
        throw rowSubsplit.tornError(
          `${table}.${group}.${entityKey}: stored split row(s) but no row for the record itself.`,
          { table, group, entityKey });
      }
    }
    for (const group of Object.keys(object)) {
      const spec = rowSubsplit.specFor(table, group);
      if (!spec || !object[group] || typeof object[group] !== "object") continue;
      for (const entityKey of Object.keys(object[group])) {
        object[group][entityKey] = rowSubsplit.joinRecord(spec, table, group, entityKey,
          object[group][entityKey], chunkRows.get(rowSubsplit.remainderRowKey(group, entityKey)));
      }
    }
  }
  return object;
}

/**
 * Resolve the value of a SINGLE stored row directly from a nested table object,
 * without exploding the whole table. This is the per-row counterpart to
 * explodeToRows used by the gameStore dirty-row flush fast path, and it MUST
 * mirror explodeToRows exactly:
 *   - `groupentity`  -> object[group][entity]   (the entity record)
 *   - bare group key       -> {}                       (the empty skeleton row)
 *   - flat / scalar key    -> object[key]
 *   - any absent key       -> undefined                (signals a deleted row)
 * The equivalence to explodeToRows()[rowKey] is pinned by a guard test.
 */
function rowValueForKey(table, object, rowKey) {
  const source = object && typeof object === "object" ? object : {};
  const sepIndex = String(rowKey).indexOf(ROW_KEY_SEP);
  if (sepIndex >= 0) {
    const group = rowKey.slice(0, sepIndex);
    const entityKey = rowKey.slice(sepIndex + 1);
    const chunk = rowSubsplit.tableHasSplit(table) ? rowSubsplit.parseChunkRowKey(rowKey) : null;
    const spec = chunk && rowSubsplit.specFor(table, chunk.group);
    if (spec && rowSubsplit.fieldFor(spec, chunk.field)) {
      const groupOf = source[chunk.group];
      return groupOf && typeof groupOf === "object" && !Array.isArray(groupOf) &&
        Object.prototype.hasOwnProperty.call(groupOf, chunk.entityKey)
        ? rowSubsplit.chunkOf(spec, groupOf[chunk.entityKey], chunk.field, chunk.bucket)
        : undefined;
    }
    const groupValue = source[group];
    if (
      groupValue &&
      typeof groupValue === "object" &&
      !Array.isArray(groupValue) &&
      Object.prototype.hasOwnProperty.call(groupValue, entityKey)
    ) {
      const recordSpec = rowSubsplit.specFor(table, group);
      return recordSpec ? rowSubsplit.remainderOf(recordSpec, groupValue[entityKey]) : groupValue[entityKey];
    }
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(source, rowKey)) {
    return undefined;
  }
  const value = source[rowKey];
  const groups = rowGroupsFor(table);
  const isGroup =
    groups &&
    groups.includes(rowKey) &&
    value &&
    typeof value === "object" &&
    !Array.isArray(value);
  return isGroup ? {} : value;
}

function persistenceOwnerError(message, code, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function normalizePersistenceOwnerRole(value, options = {}) {
  const role = String(value || "").trim();
  if (
    !role ||
    role.length > 128 ||
    !PERSISTENCE_OWNER_ROLE_PATTERN.test(role) ||
    (role === LEGACY_PERSISTENCE_OWNER_ROLE && options.allowLegacy !== true)
  ) {
    throw persistenceOwnerError(
      `invalid persistence owner role: ${JSON.stringify(value)}`,
      "PERSISTENCE_OWNER_ROLE_INVALID",
    );
  }
  return role;
}

function normalizePersistenceOwnerInstanceId(value) {
  const instanceId = String(value || "").trim();
  if (!instanceId || instanceId.length > 320) {
    throw persistenceOwnerError(
      "persistence owner instanceId must be a non-empty string no longer than 320 characters",
      "PERSISTENCE_OWNER_INSTANCE_INVALID",
    );
  }
  return instanceId;
}

function normalizePersistenceOwnerFence(value) {
  if (!value || typeof value !== "object") {
    throw persistenceOwnerError(
      "persistence operation requires an acquired owner fence",
      "PERSISTENCE_OWNER_FENCE_REQUIRED",
    );
  }
  const ownerRole = normalizePersistenceOwnerRole(
    value.ownerRole === undefined ? value.role : value.ownerRole,
  );
  const instanceId = normalizePersistenceOwnerInstanceId(
    value.instanceId === undefined ? value.ownerInstanceId : value.instanceId,
  );
  const epoch = Number(value.epoch === undefined ? value.ownerEpoch : value.epoch);
  if (!Number.isSafeInteger(epoch) || epoch <= 0) {
    throw persistenceOwnerError(
      "persistence owner epoch must be a positive safe integer",
      "PERSISTENCE_OWNER_EPOCH_INVALID",
    );
  }
  return { ownerRole, epoch, instanceId };
}

function copyPersistenceOwnerFence(value) {
  const fence = normalizePersistenceOwnerFence(value);
  const leaseExpiresAt = Number(value.leaseExpiresAt);
  return {
    ...fence,
    ...(Number.isSafeInteger(leaseExpiresAt) ? { leaseExpiresAt } : {}),
  };
}

function normalizePersistenceOwnerLeaseMs(value) {
  const leaseMs = value === undefined
    ? DEFAULT_PERSISTENCE_OWNER_LEASE_MS
    : Number(value);
  if (
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < MIN_PERSISTENCE_OWNER_LEASE_MS
  ) {
    throw persistenceOwnerError(
      `persistence owner leaseMs must be an integer of at least ${MIN_PERSISTENCE_OWNER_LEASE_MS}`,
      "PERSISTENCE_OWNER_LEASE_INVALID",
    );
  }
  return leaseMs;
}

function persistenceOutboxCreateSql(tableName = "_persistence_outbox") {
  assertSafeTableName(tableName);
  return `
    CREATE TABLE "${tableName}" (
      operation_id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL UNIQUE,
      owner_role TEXT NOT NULL,
      owner_epoch INTEGER NOT NULL CHECK (owner_epoch >= 0),
      owner_instance_id TEXT NOT NULL,
      upserts_json TEXT NOT NULL,
      deletes_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'applied')),
      created_at TEXT NOT NULL,
      applied_at TEXT,
      CHECK (
        (owner_role = '${LEGACY_PERSISTENCE_OWNER_ROLE}' AND owner_epoch = 0) OR
        (owner_role <> '${LEGACY_PERSISTENCE_OWNER_ROLE}' AND owner_epoch > 0)
      )
    )
  `;
}

function ensurePersistenceSchema() {
  const connection = requireWritableDb();
  // A persistence worker attaches while its peer may already be writing. A
  // current schema needs only WAL reads; requesting BEGIN IMMEDIATE here can
  // make that worker fail to open behind a long main-thread transaction.
  const columnsOf = (table) => new Set(connection.prepare(`PRAGMA table_info('${table}')`).all().map(column => column.name));
  const owners = columnsOf("_persistence_owners"), outbox = columnsOf("_persistence_outbox");
  if (["owner_role", "epoch", "instance_id", "active", "exclusive", "lease_expires_at", "acquired_at", "released_at"]
    .every(column => owners.has(column)) &&
    ["operation_id", "table_name", "owner_role", "owner_epoch", "owner_instance_id", "upserts_json", "deletes_json", "state", "created_at", "applied_at"]
      .every(column => outbox.has(column))) return;
  // Cluster peers can open the same database concurrently during startup.
  // Serialize inspection as well as DDL: checking the legacy columns before
  // acquiring the write lock would let a waiter rebuild the table a second
  // time after another process had already committed the migration.
  const ensure = diagnosticTransaction("ensurePersistenceSchema", {}, () => {
    connection.exec(`
      CREATE TABLE IF NOT EXISTS _persistence_owners (
        owner_role TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL CHECK (epoch > 0),
        instance_id TEXT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        exclusive INTEGER NOT NULL DEFAULT 0 CHECK (exclusive IN (0, 1)),
        lease_expires_at INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        released_at TEXT
      )
    `);
    const ownerColumns = new Set(
      connection
        .prepare("PRAGMA table_info('_persistence_owners')")
        .all()
        .map((column) => column.name),
    );
    if (!ownerColumns.has("exclusive")) {
      connection.exec(
        "ALTER TABLE _persistence_owners ADD COLUMN exclusive INTEGER NOT NULL DEFAULT 0 CHECK (exclusive IN (0, 1))",
      );
    }
    if (!ownerColumns.has("lease_expires_at")) {
      connection.exec(
        "ALTER TABLE _persistence_owners ADD COLUMN lease_expires_at INTEGER NOT NULL DEFAULT 0",
      );
    }

    const existing = connection
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_persistence_outbox'",
      )
      .get();
    if (!existing) {
      connection.exec(persistenceOutboxCreateSql());
      return;
    }

    const columns = new Set(
      connection
        .prepare("PRAGMA table_info('_persistence_outbox')")
        .all()
        .map((column) => column.name),
    );
    const outboxOwnerColumns = [
      "owner_role",
      "owner_epoch",
      "owner_instance_id",
    ];
    if (outboxOwnerColumns.every((column) => columns.has(column))) {
      return;
    }
    if (outboxOwnerColumns.some((column) => columns.has(column))) {
      throw persistenceOwnerError(
        "persistence outbox has a partially migrated owner schema",
        "PERSISTENCE_OUTBOX_SCHEMA_INVALID",
      );
    }

    // The July 2026 journal had no owner columns. Preserve operation IDs and
    // global table uniqueness. Rows stay quarantined until their table's
    // explicit owner adopts them.
    connection.exec(
      'ALTER TABLE "_persistence_outbox" RENAME TO "_persistence_outbox_legacy_migration"',
    );
    connection.exec(persistenceOutboxCreateSql());
    connection
      .prepare(
        `INSERT INTO _persistence_outbox(
           operation_id, table_name, owner_role, owner_epoch, owner_instance_id,
           upserts_json, deletes_json, state, created_at, applied_at
         )
         SELECT operation_id, table_name, ?, 0, ?, upserts_json, deletes_json,
                state, created_at, applied_at
         FROM _persistence_outbox_legacy_migration
         ORDER BY operation_id ASC`,
      )
      .run(LEGACY_PERSISTENCE_OWNER_ROLE, "legacy-schema-migration");
    connection.exec('DROP TABLE "_persistence_outbox_legacy_migration"');
  });
  ensure.immediate();
}

// The owner fence is checked several times per table flush (enqueue, apply,
// acknowledge, direct mutations). Prepare its SELECT once per connection.
const persistenceOwnerStatements = new WeakMap();

function getPersistenceOwnerStatement(connection) {
  let statement = persistenceOwnerStatements.get(connection);
  if (!statement) {
    statement = connection.prepare(
      `SELECT owner_role, epoch, instance_id, active, lease_expires_at
       FROM _persistence_owners WHERE owner_role = ?`,
    );
    persistenceOwnerStatements.set(connection, statement);
  }
  return statement;
}

function assertActivePersistenceOwner(ownerFence) {
  const fence = normalizePersistenceOwnerFence(ownerFence);
  const stored = getPersistenceOwnerStatement(requireDb()).get(fence.ownerRole);
  if (
    !stored ||
    stored.active !== 1 ||
    stored.epoch !== fence.epoch ||
    stored.instance_id !== fence.instanceId ||
    stored.lease_expires_at <= Date.now()
  ) {
    throw persistenceOwnerError(
      `persistence owner ${fence.ownerRole} epoch ${fence.epoch} is stale or inactive`,
      "PERSISTENCE_OWNER_STALE",
      {
        ownerRole: fence.ownerRole,
        ownerEpoch: fence.epoch,
        leaseExpiresAt: stored ? stored.lease_expires_at : null,
      },
    );
  }
  return { ...fence, leaseExpiresAt: stored.lease_expires_at };
}

// LU lease safety (port 261126.2, W15 DESIGN sec 19 L1; R35 C1-C4). The lease keeper is a timer INSIDE the persistence worker, which runs every write txn synchronously on the
// same thread: a txn longer than lease - renewMs (80 s of 120 s in production) can end with the lease expired although no renewal ever failed (the 84 s npcRuntimeState txn of the
// rehearse). So a fenced write txn that ran the owner assert refreshes the lease as its LAST statement when a renewal is due (the txn's opening assert proved the lease live under
// BEGIN IMMEDIATE and no acquirer can commit while we hold the writer lock: the same proof as the accepted reclaim path). The new expiry is handed to the worker only AFTER the
// commit (takeInTxnLeaseRefresh); a rollback leaves the stored lease and the published one untouched. Unset (standalone, injected journals, main-thread connections) = byte-identical.
let inTxnLease = null;               // { leaseMs, renewMs, isStopped } - set by the persistence worker for production roles only
let pendingInTxnLease = 0;           // the expiry a COMMITTED refresh wrote, until the worker takes it
const inTxnLeaseStats = { refreshes: 0 };
function setInTxnLeaseRefresh(config) {
  const leaseMs = Number(config && config.leaseMs), renewMs = Number(config && config.renewMs);
  if (!config || !Number.isSafeInteger(leaseMs) || !Number.isSafeInteger(renewMs) || renewMs <= 0 || renewMs >= leaseMs) { inTxnLease = null; return false; }
  inTxnLease = { leaseMs, renewMs, isStopped: typeof config.isStopped === "function" ? config.isStopped : () => false };
  return true;
}
// `fence` = the result of the txn's own assertActivePersistenceOwner (its stored lease_expires_at). Returns the new expiry, or 0 (disabled / stopping / renewal not due).
function refreshOwnerLeaseInTxn(fence) {
  if (!inTxnLease || inTxnLease.isStopped()) return 0;                      // C1: nothing once the keeper is stopping
  if (!(Number(fence.leaseExpiresAt) - Date.now() < inTxnLease.leaseMs - inTxnLease.renewMs)) return 0;
  const leaseExpiresAt = Date.now() + inTxnLease.leaseMs;
  const result = requireDb().prepare(
    `UPDATE _persistence_owners SET lease_expires_at = ?
     WHERE owner_role = ? AND epoch = ? AND instance_id = ? AND active = 1`,
  ).run(leaseExpiresAt, fence.ownerRole, fence.epoch, fence.instanceId);
  if (result.changes !== 1) {
    throw persistenceOwnerError(
      `failed to refresh persistence owner ${fence.ownerRole} inside its write transaction`,
      "PERSISTENCE_OWNER_STALE",
      { ownerRole: fence.ownerRole, ownerEpoch: fence.epoch },
    );
  }
  return leaseExpiresAt;
}
function noteCommittedLeaseRefresh(leaseExpiresAt) {
  if (!leaseExpiresAt) return;
  pendingInTxnLease = Math.max(pendingInTxnLease, leaseExpiresAt);
  inTxnLeaseStats.refreshes += 1;
}
function takeInTxnLeaseRefresh() {
  const value = pendingInTxnLease;
  pendingInTxnLease = 0;
  return value;
}
function getInTxnLeaseStats() { return { ...inTxnLeaseStats }; }

// Test-only (b22 A2 pattern): inside an attested isolated test store only. EVEJS_TEST_DIRECT_HOLD = '<point>:<table>:<ms>' blocks the worker thread inside the txn for <ms>;
// EVEJS_TEST_DIRECT_THROW = '<point>:<table>' throws there. Inert everywhere else (R35 C4).
function directTestPoint(point, table) {
  if (process.env.EVEJS_TEST_STORE_ISOLATED !== "1") return;
  const hold = String(process.env.EVEJS_TEST_DIRECT_HOLD || "").split(":");
  if (hold.length === 3 && hold[0] === point && hold[1] === table && Number(hold[2]) > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(hold[2]));
  }
  if (process.env.EVEJS_TEST_DIRECT_THROW === `${point}:${table}`) throw new Error(`test throw at ${point}:${table}`);
}

function assertPersistenceOwner(ownerFence) {
  return copyPersistenceOwnerFence(assertActivePersistenceOwner(ownerFence));
}

function assertNoExclusiveOwnerAtStartup(connection, ownRole = null) {
  if (!connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_persistence_owners'").get()) return;
  const columns = new Set(connection.prepare("PRAGMA table_info('_persistence_owners')").all().map(column => column.name));
  if (!columns.has("owner_role") || !columns.has("active")) {
    throw persistenceOwnerError("Persistence owner admission cannot inspect the existing owner schema", "PERSISTENCE_OWNER_SCHEMA_INVALID");
  }
  const exclusive = columns.has("exclusive") ? "(exclusive = 1 OR owner_role = 'maintenance')" : "owner_role = 'maintenance'";
  const expiry = columns.has("lease_expires_at") ? "AND (lease_expires_at > ? OR lease_expires_at IS NULL)" : "";
  const args = [...(expiry ? [Date.now()] : []), ...(ownRole ? [ownRole] : [])];
  const conflict = connection.prepare(`SELECT * FROM _persistence_owners WHERE active = 1 AND ${exclusive} ${expiry} ${ownRole ? "AND owner_role <> ?" : ""} LIMIT 1`).get(...args);
  if (conflict) throw persistenceOwnerError("SQLite writer admission conflicts with an active exclusive maintenance owner", "PERSISTENCE_OWNER_CONFLICT", { ownerRole: conflict.owner_role });
}

/**
 * Hold SQLite's immediate writer lock while revalidating an owner fence and
 * synchronously publishing already-staged sidecar files. A successor cannot
 * advance the durable epoch between the check and the final atomic rename.
 * Expiry is intentionally checked when the transaction begins; the lock then
 * prevents a takeover until the short publication callback completes.
 */
function withPersistenceOwnerPublicationSync(ownerFence, publish) {
  requireWritableDb();
  if (typeof publish !== "function") {
    throw new TypeError(
      "persistence owner publication requires a synchronous callback",
    );
  }
  const requestedFence = normalizePersistenceOwnerFence(ownerFence);
  const publication = diagnosticTransaction("withPersistenceOwnerPublicationSync", { fence: requestedFence }, () => {
    const activeFence = assertActivePersistenceOwner(requestedFence);
    return publish(copyPersistenceOwnerFence(activeFence));
  });
  return publication.immediate();
}

function acquirePersistenceOwner(ownerRole, instanceId, options = {}) {
  requireWritableDb();
  const role = normalizePersistenceOwnerRole(ownerRole);
  const normalizedInstanceId = normalizePersistenceOwnerInstanceId(instanceId);
  const exclusive = options.exclusive === true || role === "maintenance";
  const forceTakeover =
    options.forceTakeover === true || options.forceExclusive === true;
  const leaseMs = normalizePersistenceOwnerLeaseMs(options.leaseMs);
  const nowMs = Date.now();
  const leaseExpiresAt = nowMs + leaseMs;
  const acquiredAt = new Date().toISOString();
  const acquire = diagnosticTransaction("acquirePersistenceOwner", { ownerRole: role }, () => {
    luWriterStartGuard.assertLuWriterStartAllowed({ dbPath });
    const existing = requireDb()
      .prepare(
        `SELECT owner_role, epoch, instance_id, active, exclusive,
                lease_expires_at
         FROM _persistence_owners WHERE owner_role = ?`,
      )
      .get(role);
    const existingLeaseIsLive = Boolean(
      existing &&
      existing.active === 1 &&
      existing.lease_expires_at > nowMs,
    );
    const sameLiveInstance = Boolean(
      existingLeaseIsLive && existing.instance_id === normalizedInstanceId,
    );
    if (
      existingLeaseIsLive &&
      !sameLiveInstance &&
      !forceTakeover
    ) {
      throw persistenceOwnerError(
        `persistence owner ${role} is active in another instance`,
        "PERSISTENCE_OWNER_ACTIVE",
        {
          ownerRole: role,
          ownerEpoch: existing.epoch,
          ownerInstanceId: existing.instance_id,
          leaseExpiresAt: existing.lease_expires_at,
        },
      );
    }

    const conflictingOwners = exclusive
      ? requireDb()
        .prepare(
          `SELECT owner_role, epoch, instance_id, exclusive, lease_expires_at
           FROM _persistence_owners
           WHERE active = 1 AND lease_expires_at > ? AND owner_role <> ?
           ORDER BY owner_role ASC`,
        )
        .all(nowMs, role)
      : requireDb()
        .prepare(
          `SELECT owner_role, epoch, instance_id, exclusive, lease_expires_at
           FROM _persistence_owners
           WHERE active = 1 AND lease_expires_at > ?
             AND exclusive = 1 AND owner_role <> ?
           ORDER BY owner_role ASC`,
        )
        .all(nowMs, role);
    if (conflictingOwners.length > 0 && options.forceExclusive !== true) {
      throw persistenceOwnerError(
        `persistence owner ${role} conflicts with active ` +
          conflictingOwners.map((owner) => owner.owner_role).join(", "),
        "PERSISTENCE_OWNER_CONFLICT",
        { ownerRole: role, conflictingOwners },
      );
    }
    if (conflictingOwners.length > 0) {
      // Reserved for a proven-offline maintenance transition. Mark every
      // conflicting lease inactive in the same transaction so their epochs
      // fail closed if a stale process resumes.
      requireDb()
        .prepare(
          `UPDATE _persistence_owners
           SET active = 0, lease_expires_at = 0, released_at = ?
           WHERE active = 1 AND lease_expires_at > ? AND owner_role <> ?`,
        )
        .run(acquiredAt, nowMs, role);
    }
    // LU: a lapsed lease of an owner this one excludes is over for good. Left standing, a tool (or server) that
    // stood still past its lease would take it back after the new owner had the file.
    requireDb()
      .prepare(
        `UPDATE _persistence_owners
         SET active = 0, released_at = ?
         WHERE active = 1 AND lease_expires_at <= ? AND owner_role <> ?
           AND (? = 1 OR exclusive = 1 OR owner_role = 'maintenance')`,
      )
      .run(acquiredAt, nowMs, role, exclusive ? 1 : 0);
    const epoch = sameLiveInstance
      ? existing.epoch
      : existing
        ? existing.epoch + 1
        : 1;
    requireDb()
      .prepare(
        `INSERT INTO _persistence_owners(
           owner_role, epoch, instance_id, active, exclusive,
           lease_expires_at, acquired_at, released_at
         ) VALUES (?, ?, ?, 1, ?, ?, ?, NULL)
         ON CONFLICT(owner_role) DO UPDATE SET
           epoch = excluded.epoch,
           instance_id = excluded.instance_id,
           active = 1,
           exclusive = excluded.exclusive,
           lease_expires_at = excluded.lease_expires_at,
           acquired_at = excluded.acquired_at,
           released_at = NULL`,
      )
      .run(
        role,
        epoch,
        normalizedInstanceId,
        exclusive ? 1 : 0,
        leaseExpiresAt,
        acquiredAt,
      );
    return {
      ownerRole: role,
      epoch,
      instanceId: normalizedInstanceId,
      leaseExpiresAt,
    };
  });
  return copyPersistenceOwnerFence(acquire.immediate());
}

function renewPersistenceOwner(ownerFence, options = {}) {
  const connection = requireWritableDb();
  const leaseMs = normalizePersistenceOwnerLeaseMs(options.leaseMs);
  const checkpointOnCommit = options.checkpointOnCommit === true;
  const renew = diagnosticTransaction("renewPersistenceOwner", { fence: ownerFence }, () => {
    const fence = assertActivePersistenceOwner(ownerFence);
    const leaseExpiresAt = Date.now() + leaseMs;
    const result = connection
      .prepare(
        `UPDATE _persistence_owners
         SET lease_expires_at = ?
         WHERE owner_role = ? AND epoch = ? AND instance_id = ?
           AND active = 1 AND lease_expires_at > ?`,
      )
      .run(
        leaseExpiresAt,
        fence.ownerRole,
        fence.epoch,
        fence.instanceId,
        Date.now(),
      );
    if (result.changes !== 1) {
      throw persistenceOwnerError(
        `failed to renew persistence owner ${fence.ownerRole}`,
        "PERSISTENCE_OWNER_STALE",
        { ownerRole: fence.ownerRole, ownerEpoch: fence.epoch },
      );
    }
    if (checkpointOnCommit) {
      connection.pragma("wal_autocheckpoint = 1000");
    }
    return { ...fence, leaseExpiresAt };
  });
  const originalBusyTimeout = Number.isSafeInteger(options.busyTimeoutMs) && options.busyTimeoutMs >= 0
    ? connection.pragma("busy_timeout", { simple: true })
    : null;
  if (originalBusyTimeout !== null) connection.pragma(`busy_timeout = ${options.busyTimeoutMs}`);
  try {
    return copyPersistenceOwnerFence(renew.immediate());
  } finally {
    if (originalBusyTimeout !== null) {
      connection.pragma(`busy_timeout = ${originalBusyTimeout}`);
    }
    if (checkpointOnCommit) {
      disableWalAutoCheckpoint();
    }
  }
}

// A lapsed lease is not evidence that someone else took over.
//
// renewPersistenceOwner refuses once lease_expires_at has passed, which is the
// right steady-state rule: a fenced authority must stop writing. Applying it to
// the shutdown flush is what turns a slow checkpoint into permanent state loss.
// A 64 s WAL checkpoint once starved the lease renewals of three roles at once,
// and the shutdown flush that followed failed for all five dirty tables inside
// the same millisecond -- too fast to have attempted a single write, because the
// lease check rejected each table before its flush ran.
//
// _persistence_owners is keyed by owner_role, so our own epoch and instance_id
// still standing in that row proves no one else claimed the role:
// acquirePersistenceOwner bumps the epoch and rewrites instance_id, and
// releasePersistenceOwner clears active. Extending the lease on exactly that row
// is safe in the only case that matters and still fails closed against a second
// live server.
//
// This is the recovery path for both the lease keeper and the shutdown flush, so
// the lease fences against a takeover rather than against slow storage. It is
// race-safe against a genuine takeover because both sides run BEGIN IMMEDIATE:
// whichever commits second finds the epoch already moved and fails.
// The connection's lock wait. #628's short write-path reclaim sets less and restores this.
const DEFAULT_BUSY_TIMEOUT_MS = 5000;

function reclaimPersistenceOwnerIfUnclaimed(ownerFence, options = {}) {
  requireWritableDb();
  const leaseMs = normalizePersistenceOwnerLeaseMs(options.leaseMs);
  const reclaim = diagnosticTransaction(
    "reclaimPersistenceOwnerIfUnclaimed",
    { fence: ownerFence },
    () => {
      const fence = normalizePersistenceOwnerFence(ownerFence);
      luWriterStartGuard.assertLuWriterStartAllowed({ dbPath });
      assertNoExclusiveOwnerAtStartup(requireDb(), fence.ownerRole);
      const leaseExpiresAt = Date.now() + leaseMs;
      const result = requireDb()
        .prepare(
          `UPDATE _persistence_owners
           SET lease_expires_at = ?
           WHERE owner_role = ? AND epoch = ? AND instance_id = ?
             AND active = 1`,
        )
        .run(leaseExpiresAt, fence.ownerRole, fence.epoch, fence.instanceId);
      if (result.changes !== 1) {
        throw persistenceOwnerError(
          `persistence owner ${fence.ownerRole} epoch ${fence.epoch} was superseded`,
          "PERSISTENCE_OWNER_SUPERSEDED",
          { ownerRole: fence.ownerRole, ownerEpoch: fence.epoch },
        );
      }
      return { ...fence, leaseExpiresAt };
    },
  );
  // #628: the write-path reclaim asks for a short lock wait so a busy database
  // refuses it in 250 ms instead of holding the caller for the 5 s default.
  // better-sqlite3 is synchronous: nothing else runs on this connection between
  // setting the timeout and restoring it, so no other statement sees the short wait.
  const busyTimeoutMs = Math.trunc(Number(options.busyTimeoutMs)) || 0;
  if (busyTimeoutMs > 0) requireDb().pragma(`busy_timeout = ${busyTimeoutMs}`);
  try {
    return copyPersistenceOwnerFence(reclaim.immediate());
  } finally {
    if (busyTimeoutMs > 0) requireDb().pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
  }
}

// B8: the direct-lane worker retries a BUSY batch under ONE total budget, so each attempt's own lock wait is capped at what is
// left of it. better-sqlite3 is synchronous: nothing else runs on this connection between set and restore.
function setBusyTimeoutMs(ms) {
  const requested = Math.trunc(Number(ms));
  // <= 0 (the budget is spent) clamps to 1 ms, never to the 5 s default; NaN/undefined = the default.
  const value = Number.isFinite(requested) ? Math.max(1, Math.min(DEFAULT_BUSY_TIMEOUT_MS, requested)) : DEFAULT_BUSY_TIMEOUT_MS;
  requireDb().pragma(`busy_timeout = ${value}`);
  return value;
}

function releasePersistenceOwner(ownerFence) {
  requireWritableDb();
  const release = diagnosticTransaction("releasePersistenceOwner", { fence: ownerFence }, () => {
    const fence = assertActivePersistenceOwner(ownerFence);
    const result = requireDb()
      .prepare(
        `UPDATE _persistence_owners
         SET active = 0, lease_expires_at = 0, released_at = ?
         WHERE owner_role = ? AND epoch = ? AND instance_id = ? AND active = 1`,
      )
      .run(
        new Date().toISOString(),
        fence.ownerRole,
        fence.epoch,
        fence.instanceId,
      );
    if (result.changes !== 1) {
      throw persistenceOwnerError(
        `failed to release persistence owner ${fence.ownerRole}`,
        "PERSISTENCE_OWNER_RELEASE_FAILED",
      );
    }
    return true;
  });
  return release.immediate();
}

function ensureStandalonePersistenceOwner() {
  if (standalonePersistenceOwnerFence) {
    return assertActivePersistenceOwner(standalonePersistenceOwnerFence);
  }
  const implicitLiveDbPath = path.join(
    storeRoot.resolveStoreRoot(),
    "gamestore.sqlite",
  );
  if (
    process.env.EVEJS_TEST_STORE_ISOLATED !== "1" &&
    dbPath &&
    path.resolve(dbPath) === path.resolve(implicitLiveDbPath)
  ) {
    throw persistenceOwnerError(
      "refusing implicit standalone persistence ownership of the live gameStore; configure an explicit owner role",
      "PERSISTENCE_OWNER_FENCE_REQUIRED",
    );
  }
  standalonePersistenceOwnerFence = acquirePersistenceOwner(
    STANDALONE_PERSISTENCE_OWNER_ROLE,
    `standalone:${process.pid}:${crypto.randomUUID()}`,
    { forceTakeover: true },
  );
  return copyPersistenceOwnerFence(standalonePersistenceOwnerFence);
}

function resolvePersistenceOwnerFence(ownerFence) {
  return ownerFence === undefined || ownerFence === null
    ? ensureStandalonePersistenceOwner()
    : normalizePersistenceOwnerFence(ownerFence);
}

function adoptLegacyPersistenceOperations(ownerFence, tableNames) {
  requireWritableDb();
  if (!Array.isArray(tableNames)) {
    throw new TypeError(
      "legacy persistence adoption requires an explicit table-name array",
    );
  }
  const normalizedTables = [...new Set(
    tableNames.map((table) => normalizePersistenceTable(table)),
  )];
  const adopt = diagnosticTransaction("adoptLegacyPersistenceOperations", { fence: ownerFence }, () => {
    const fence = assertActivePersistenceOwner(ownerFence);
    if (normalizedTables.length === 0) {
      return [];
    }
    const placeholders = normalizedTables.map(() => "?").join(", ");
    const rows = requireDb()
      .prepare(
        persistenceOperationSelectSql(
          `WHERE owner_role = ? AND table_name IN (${placeholders}) ` +
            "ORDER BY operation_id ASC",
        ),
      )
      .all(LEGACY_PERSISTENCE_OWNER_ROLE, ...normalizedTables);
    if (rows.length === 0) {
      return [];
    }
    requireDb()
      .prepare(
        `UPDATE _persistence_outbox
         SET owner_role = ?, owner_epoch = ?, owner_instance_id = ?
         WHERE owner_role = ? AND table_name IN (${placeholders})`,
      )
      .run(
        fence.ownerRole,
        fence.epoch,
        fence.instanceId,
        LEGACY_PERSISTENCE_OWNER_ROLE,
        ...normalizedTables,
      );
    return rows.map((row) => parsePersistenceOperationRow({
      ...row,
      owner_role: fence.ownerRole,
      owner_epoch: fence.epoch,
      owner_instance_id: fence.instanceId,
    }));
  });
  return adopt.immediate();
}

/**
 * Open the backing SQLite database. Writable owners create/migrate the file
 * and use WAL. A lease worker attaches after the owner has initialized it.
 * Passive readers use an existing file in SQLite's readonly plus query_only modes.
 */
let writeDiagnostics = null;
let npcInPlaceCounters = null;

function diagnosticTransaction(operation, details, callback) {
  // Keep phase attribution even when the optional disk diagnostic observer is
  // disabled. Timings are context only and cannot change a transaction's result.
  let enteredAt = 0, bodyEndedAt = 0;
  const body = () => {
    enteredAt = performance.now();
    try { return callback(); }
    finally { bodyEndedAt = performance.now(); }
  };
  const fence = details.fence || {};
  const transaction = writeDiagnostics ? writeDiagnostics.transaction(requireDb(), operation, {
    ...details,
    ownerRole: details.ownerRole || fence.ownerRole,
    ownerEpoch: fence.epoch,
    leaseExpiresAt: fence.leaseExpiresAt,
  }, body) : requireDb().transaction(body);
  return {
    immediate() {
      const started = performance.now();
      try { return transaction.immediate(); }
      finally {
        const ended = performance.now();
        if (operation === "enqueuePersistenceOperation") {
          mainThreadBlockLedger.recordPhase("journal INSERT", details.table, started,
            (bodyEndedAt || ended) - started);
        }
        if (enteredAt && bodyEndedAt) {
          mainThreadBlockLedger.recordPhase("COMMIT", details.table || operation, bodyEndedAt, ended - bodyEndedAt);
        }
      }
    },
  };
}

function recordSaveDiagnostic(kind, table, elapsedMs, phases) {
  writeDiagnostics?.recordSave(kind, table, elapsedMs, phases);
}

// A persistence worker opens beside the main thread that owns the file: that very lease is not a foreign one. The
// fence must still be the active row (same role, epoch and instance), so a taken-over fence is refused. A lapsed
// lease on that row is still ours: a new owner would have changed the row. Every write checks the lease itself.
function assertNoForeignExclusiveOwner(connection, ownerFence) {
  if (!ownerFence) return assertNoExclusiveOwnerAtStartup(connection);
  const fence = normalizePersistenceOwnerFence(ownerFence);
  const stored = getPersistenceOwnerStatement(connection).get(fence.ownerRole);
  const own = stored?.active === 1 && stored.epoch === fence.epoch && stored.instance_id === fence.instanceId;
  if (!own) assertPersistenceOwner(ownerFence); // throws the typed refusal
  return assertNoExclusiveOwnerAtStartup(connection, fence.ownerRole);
}

function init(targetPath, options = {}) {
  const normalizedPath = storeRoot.assertOutsideSourceStore(targetPath);
  const readOnly = options.readOnly === true;
  const initialized = options.initialized === true;
  // PR #696: refuse a SQLite writer while an LU update/restore journal exists. The check runs
  // again under the writer lock at admission, so a process that stalled before opening SQLite
  // cannot write a store the updater is swapping.
  if (!readOnly) luWriterStartGuard.assertLuWriterStartAllowed({ dbPath: normalizedPath });
  if (db && dbPath === normalizedPath && dbReadOnly === readOnly) {
    return db;
  }
  if (db) {
    close();
  }
  if (!Database) {
    Database = require("better-sqlite3");
  }
  if (!readOnly && !initialized) {
    fs.mkdirSync(path.dirname(normalizedPath), { recursive: true });
  }
  try {
    db = new Database(
      normalizedPath,
      { readonly: readOnly, fileMustExist: readOnly || initialized },
    );
    dbPath = normalizedPath;
    dbReadOnly = readOnly;
    sharedSchema = db.pragma("application_id", { simple: true }) === APPLICATION_ID;
    if (sharedSchema && db.pragma("user_version", { simple: true }) !== SCHEMA_VERSION) {
      throw new Error("Unsupported shared game database schema version");
    }
    db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    if (readOnly) {
      db.pragma("query_only = ON");
      return db;
    }
    const admit = diagnosticTransaction("admitPersistenceStartup", {}, () => {
      luWriterStartGuard.assertLuWriterStartAllowed({ dbPath });
      assertNoForeignExclusiveOwner(db, options.ownerFence);
      require("../_secondary/luWorldLevelGate").assertWorldLevelBeforeUpgrade(db); // LU hook: before WAL and any upgrade
    });
    admit.immediate();
    luWriterStartGuard.assertLuWriterStartAllowed({ dbPath });
    // Install the lock wait before the WAL-setting PRAGMA itself can contend
    // with another process opening this shared database during cluster startup.
    if (!initialized) db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("foreign_keys = ON");
    if (initialized) return db;
    // Large page cache keeps the working set in SQLite's own memory instead of
    // relying on the OS page cache, which matters on FUSE-backed volumes (Docker
    // Desktop on WSL2) where every page miss costs ~100-500 us through the
    // translation layer. Default -2000 (8 MB) is far too small for the combined
    // SDE static data + X-Eve + Living Universe runtime state (~200-800 MB).
    //
    // Both this and mmap_size are overridable so a run can be A/B'd against the
    // long-run RSS growth without a code edit. getStorageFootprint() reports the
    // values actually in force, so every runtime-performance snapshot records
    // which configuration produced it. Negative cache_size is a KiB budget.
    db.pragma(`cache_size = ${Number.isInteger(options.cacheSize) ? options.cacheSize : CACHE_SIZE_PRAGMA}`);
    // Memory-mapped I/O lets the kernel map database pages directly into the
    // process address space. Hot-page access bypasses the read() syscall and
    // avoids the FUSE round-trip entirely for pages that are already faulted in.
    // 256 MB covers the frequently-read SDE reference tables and active runtime
    // state without risking swap on memory-constrained Docker nodes. Zero
    // disables mmap entirely.
    db.pragma(`mmap_size = ${MMAP_SIZE_PRAGMA}`);
    // The WAL checkpoint threshold is raised from the default 1000 pages (~4 MB)
    // to 10 000 pages (~40 MB). The patch adds multiple continuous-write loops
    // (Living Universe persist 5-30 s, Living Economy 15 s, X-Eve 2 s). With the
    // default threshold every ~4 MB of writes triggers a full checkpoint scan,
    // which on a FUSE-backed volume can take seconds and never catch up, creating
    // a permanent I/O storm of 2 GB/s+ sustained reads.
    // b29 perf L2: behind the world process's single background checkpointer (and the helpers that rely on it)
    // this is only a safety net (walCheckpoint.SAFETY_PAGES); everywhere else it stays 10 000.
    db.pragma(`wal_autocheckpoint = ${require("./walCheckpoint").autocheckpointPages()}`);
    // Runtime roles hand this off only when the background worker is ready.
    // Retained WAL size after recycling, not a cap while readers pin old pages.
    db.pragma("journal_size_limit = 67108864");
    // The persistence worker (when enabled) opens a SECOND connection to this
    // same WAL database. WAL serializes writers; busy_timeout waits through a
    // momentary peer transaction instead of surfacing SQLITE_BUSY.
    const initializeSchema = diagnosticTransaction("initializePersistenceSchema", {}, () => {
      luWriterStartGuard.assertLuWriterStartAllowed({ dbPath });
      assertNoForeignExclusiveOwner(db, options.ownerFence);
      db.exec(
        "CREATE TABLE IF NOT EXISTS _migrations (table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)",
      );
      // Durable handoff journal for asynchronous persistence writes. Operation
      // identities stay global and table_name remains globally UNIQUE.
      writeDiagnostics = require(path.join(__dirname, "writeDiagnostics")).createWriteDiagnostics(dbPath);
      ensurePersistenceSchema();
      if (sharedSchema) {
        require("./shared-schema/upgrades").applySharedSchemaUpgrades(db, Database);
      }
    });
    initializeSchema.immediate();
    // W5 B-1 (R31 C3): fastPath/stockPath counters of the npc value-in-place trigger, diag runs only (this connection's TEMP triggers).
    npcInPlaceCounters = null;
    if (sharedSchema && process.env.EVEJS_NPC_INPLACE_COUNTERS === "1") {
      const counters = require("./shared-schema/npcInPlaceCounters");
      if (counters.installNpcInPlaceCounters(db)) npcInPlaceCounters = { db, read: () => counters.readNpcInPlaceCounters(db) };
    }
    // A typed table is one row per entity: LU's rowSubsplit chunk layout must not be written to it (see rowSubsplit.js).
    for (const table of Object.keys(rowSubsplit.SPLITS)) rowSubsplit.setTableDisabled(table, sharedSchema && TYPED_TABLES.has(table));
    walCheckpointer = require("./walCheckpoint").createWalCheckpointer(db, dbPath, {
      enabled: options.backgroundCheckpoint,
      // 93 P2: the fold gate the persistence worker of this same path raises (foldGate.js). No worker = the slot
      // stays 0 and folds run exactly as before.
      foldGate: require("./foldGate").foldGateFor(dbPath),
    });
    return db;
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * On-disk and page-cache footprint of the open database, for native-memory
 * attribution. Each writable connection is configured for a ~195 MB page cache
 * plus a 256 MB mmap window, so the same file opened by both the main thread
 * and the persistence worker can account for most of a gigabyte of RSS before
 * anything has leaked. Reported per connection; never throws.
 */
function getStorageFootprint() {
  if (!db || !dbPath) {
    return { open: false };
  }
  const footprint = { open: true, path: dbPath, readOnly: dbReadOnly };
  for (const [key, suffix] of [
    ["databaseBytes", ""],
    ["walBytes", "-wal"],
    ["shmBytes", "-shm"],
  ]) {
    try {
      footprint[key] = fs.statSync(`${dbPath}${suffix}`).size;
    } catch (error) {
      footprint[key] = 0;
    }
  }
  // The page/cache/mmap pragmas are fixed for the life of the connection, so
  // they are read once. Telemetry samples this on the simulation thread every
  // few seconds and must not touch the database on that cadence.
  if (!storageLimitsCache || storageLimitsCache.path !== dbPath) {
    const limits = { path: dbPath };
    try {
      // pragma(..., { simple: true }) returns the bare scalar rather than a row.
      limits.pageSizeBytes = db.pragma("page_size", { simple: true });
      // Negative cache_size is a KiB budget; positive is a page count.
      const cacheSize = db.pragma("cache_size", { simple: true });
      limits.cacheLimitBytes = cacheSize < 0
        ? Math.abs(cacheSize) * 1024
        : cacheSize * (limits.pageSizeBytes || 0);
      limits.mmapLimitBytes = db.pragma("mmap_size", { simple: true });
    } catch (error) {
      limits.pragmaError = error.message;
    }
    storageLimitsCache = limits;
  }
  return { ...footprint, ...storageLimitsCache,
    checkpoint: walCheckpointer?.getStatus() || { mode: dbReadOnly ? "read-only" : "automatic" } };
}

function disableWalAutoCheckpoint() {
  requireWritableDb().pragma("wal_autocheckpoint = 0");
}

function isMigrated(table) {
  assertSafeTableName(table);
  return Boolean(
    requireDb().prepare("SELECT 1 FROM _migrations WHERE table_name = ?").get(table),
  );
}

function resolveDirectMutationFence(ownerFence) {
  // Legacy sqliteStore-only tests use disposable attested roots and predate
  // GameStore's controller fence. Production/offline callers must provide a
  // fence (or pass through the guarded implicit-standalone path, which refuses
  // the live store).
  if (
    (ownerFence === undefined || ownerFence === null) &&
    process.env.EVEJS_TEST_STORE_ISOLATED === "1"
  ) {
    return null;
  }
  return resolvePersistenceOwnerFence(ownerFence);
}

function assertDirectMutationOwner(requestedFence) {
  return requestedFence
    ? assertActivePersistenceOwner(requestedFence)
    : null;
}

function createSqlTable(table) {
  assertSafeTableName(table);
  const connection = requireWritableDb();
  if (sharedSchema && TYPED_TABLES.has(table)) {
    existingTableConnection(table);
    return;
  }
  connection.exec(
    `CREATE TABLE IF NOT EXISTS "${table}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  );
}

function markMigrated(table, ownerFence) {
  assertSafeTableName(table);
  const requestedFence = resolveDirectMutationFence(ownerFence);
  const mark = diagnosticTransaction("markMigrated", { table, fence: requestedFence }, () => {
    assertDirectMutationOwner(requestedFence);
    createSqlTable(table);
    requireWritableDb()
      .prepare(
        `INSERT INTO _migrations(table_name, migrated_at) VALUES (?, ?)
         ON CONFLICT(table_name) DO NOTHING`,
      )
      .run(table, new Date().toISOString());
  });
  mark.immediate();
  ensuredTables.add(table);
}

function requireDb() {
  if (!db) {
    throw new Error("sqliteStore.init(dbPath) must be called before use");
  }
  return db;
}

function requireWritableDb() {
  const connection = requireDb();
  if (dbReadOnly) {
    throw persistenceOwnerError(
      "SQLite store is open read-only; persistence mutation is forbidden",
      "SQLITE_STORE_READ_ONLY",
      { dbPath },
    );
  }
  return connection;
}

function ensureSqlTable(table) {
  assertSafeTableName(table);
  if (ensuredTables.has(table)) {
    return;
  }
  createSqlTable(table);
  ensuredTables.add(table);
}

// A typed table is a view whose write trigger reads the row document in every one of
// its statements. Handed over as JSONB, the document is parsed once instead of once per
// statement, and what the view stores and reads back is unchanged. A change-aware
// table (dungeon instances) also gets digests of the row's parts, so its triggers
// skip the parts that did not change.
function getUpsertStatement(table) {
  if (!upsertStatements.has(table)) {
    upsertStatements.set(
      table,
      requireDb().prepare(
        sharedSchema && TYPED_TABLES.has(table)
          ? hasSubtreeDigests(table)
            ? `INSERT INTO "${table}"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))`
            : `INSERT INTO "${table}"(key, json) VALUES (?, jsonb(?))`
          : `INSERT INTO "${table}"(key, json) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET json = excluded.json`,
      ),
    );
  }
  return upsertStatements.get(table);
}

// I pad unused slots with NULL to reuse the prepared statement for shorter chunks.
// I order by the input ordinal so repeated keys reach the view in sequence.
function runItemUpsertBatch(upserts, offset, count) {
  const cacheKey = "items:batch";
  let statement = upsertStatements.get(cacheKey);
  if (!statement) {
    const slots = Array.from({ length: ITEM_UPSERT_BATCH_SIZE }, (_, i) => `(${i}, ?, ?)`);
    statement = requireDb().prepare(`
      WITH changes(ordinal, key, document) AS (VALUES ${slots.join(", ")})
      INSERT INTO items(key, json)
      SELECT key, jsonb(document) FROM changes WHERE key IS NOT NULL ORDER BY ordinal
    `);
    upsertStatements.set(cacheKey, statement);
  }
  const parameters = new Array(ITEM_UPSERT_BATCH_SIZE * 2).fill(null);
  for (let i = 0; i < count; i++) {
    const [key, json] = upserts[offset + i];
    parameters[2 * i] = String(key);
    parameters[2 * i + 1] = json;
  }
  statement.run(parameters);
}

function getDeleteStatement(table) {
  if (!deleteStatements.has(table)) {
    deleteStatements.set(
      table,
      requireDb().prepare(`DELETE FROM "${table}" WHERE key = ?`),
    );
  }
  return deleteStatements.get(table);
}

function normalizePersistenceOperationId(operationId) {
  if (!Number.isSafeInteger(operationId) || operationId <= 0) {
    throw new Error(
      `invalid persistence operation ID: ${JSON.stringify(operationId)}`,
    );
  }
  return operationId;
}

function normalizePersistenceTable(table, label = "persistence table") {
  if (typeof table !== "string") {
    throw new Error(`${label} must be a string`);
  }
  assertSafeTableName(table);
  if (INTERNAL_TABLE_NAMES.has(table.toLowerCase()) || /^sqlite_/i.test(table)) {
    throw new Error(`${label} may not name an internal SQLite table`);
  }
  return table;
}

function validatePersistenceUpserts(upserts, label = "persistence upserts") {
  if (!Array.isArray(upserts)) {
    throw new Error(`${label} must be an array`);
  }
  return upserts.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new Error(`${label}[${index}] must be a [key, json] pair`);
    }
    const [key, json] = entry;
    if (typeof key !== "string") {
      throw new Error(`${label}[${index}][0] must be a string key`);
    }
    if (typeof json !== "string") {
      throw new Error(`${label}[${index}][1] must be a JSON string`);
    }
    try {
      JSON.parse(json);
    } catch (error) {
      throw new Error(
        `${label}[${index}][1] is not valid JSON: ${error.message}`,
      );
    }
    return [key, json];
  });
}

function validatePersistenceDeletes(deletes, label = "persistence deletes") {
  if (!Array.isArray(deletes)) {
    throw new Error(`${label} must be an array`);
  }
  return deletes.map((key, index) => {
    if (typeof key !== "string") {
      throw new Error(`${label}[${index}] must be a string key`);
    }
    return key;
  });
}

function parsePersistencePayload(raw, label, operationId) {
  if (typeof raw !== "string") {
    throw new Error(
      `persistence operation ${operationId} has a non-string ${label} payload`,
    );
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `persistence operation ${operationId} has malformed ${label} JSON: ${error.message}`,
    );
  }
}

function parsePersistenceOperationRow(row) {
  return parseOperationRow(row, true);
}

// The same checks, except the payload, for callers that need only identity,
// owner, table and state. A large batch's JSON is then parsed only where it is
// applied.
function parsePersistenceOperationStatusRow(row) {
  return parseOperationRow(row, false);
}

function parseOperationRow(row, withPayload) {
  if (!row) {
    return null;
  }
  const operationId = normalizePersistenceOperationId(row.operation_id);
  const table = normalizePersistenceTable(
    row.table_name,
    `persistence operation ${operationId} table`,
  );
  const ownerRole = normalizePersistenceOwnerRole(row.owner_role, {
    allowLegacy: true,
  });
  const ownerEpoch = Number(row.owner_epoch);
  const ownerInstanceId = normalizePersistenceOwnerInstanceId(
    row.owner_instance_id,
  );
  if (
    !Number.isSafeInteger(ownerEpoch) ||
    ownerEpoch < 0 ||
    (ownerRole === LEGACY_PERSISTENCE_OWNER_ROLE && ownerEpoch !== 0) ||
    (ownerRole !== LEGACY_PERSISTENCE_OWNER_ROLE && ownerEpoch <= 0)
  ) {
    throw new Error(
      `persistence operation ${operationId} has invalid owner epoch ${JSON.stringify(row.owner_epoch)}`,
    );
  }
  const upserts = withPayload ? validatePersistenceUpserts(
    parsePersistencePayload(row.upserts_json, "upserts", operationId),
    `persistence operation ${operationId} upserts`,
  ) : undefined;
  const deletes = withPayload ? validatePersistenceDeletes(
    parsePersistencePayload(row.deletes_json, "deletes", operationId),
    `persistence operation ${operationId} deletes`,
  ) : undefined;
  if (row.state !== "pending" && row.state !== "applied") {
    throw new Error(
      `persistence operation ${operationId} has invalid state: ${JSON.stringify(row.state)}`,
    );
  }
  if (typeof row.created_at !== "string" || row.created_at.length === 0) {
    throw new Error(`persistence operation ${operationId} has invalid created_at`);
  }
  if (row.state === "pending" && row.applied_at !== null) {
    throw new Error(
      `pending persistence operation ${operationId} unexpectedly has applied_at`,
    );
  }
  if (
    row.state === "applied" &&
    (typeof row.applied_at !== "string" || row.applied_at.length === 0)
  ) {
    throw new Error(
      `applied persistence operation ${operationId} is missing applied_at`,
    );
  }
  if (!withPayload) {
    return {
      operationId,
      table,
      ownerRole,
      ownerEpoch,
      ownerInstanceId,
      state: row.state,
      createdAt: row.created_at,
      appliedAt: row.applied_at,
    };
  }
  return {
    operationId,
    table,
    ownerRole,
    ownerEpoch,
    ownerInstanceId,
    upserts,
    deletes,
    state: row.state,
    createdAt: row.created_at,
    appliedAt: row.applied_at,
  };
}

function persistenceOperationSelectSql(whereClause = "") {
  return `SELECT operation_id, table_name, owner_role, owner_epoch,
                 owner_instance_id, upserts_json, deletes_json,
                 state, created_at, applied_at
          FROM _persistence_outbox ${whereClause}`;
}

function persistenceOperationStatusSelectSql(whereClause = "", extraColumns = "") {
  return `SELECT operation_id, table_name, owner_role, owner_epoch,
                 owner_instance_id, state, created_at, applied_at${extraColumns}
          FROM _persistence_outbox ${whereClause}`;
}

// Exact batch strings this process journaled, keyed by the enqueue receipt.
// Only enqueuePersistenceOperation adds entries, so a receipt proves which
// strings were inserted for its operation without parsing them back.
const journaledPayloads = new WeakMap();

function batchPartsEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
        return false;
      }
      for (let part = 0; part < a.length; part += 1) {
        if (a[part] !== b[part]) {
          return false;
        }
      }
    } else if (a !== b) {
      return false;
    }
  }
  return true;
}

function assertPersistenceOperationOwner(operation, ownerFence) {
  if (operation.ownerRole !== ownerFence.ownerRole) {
    throw persistenceOwnerError(
      `persistence operation ${operation.operationId} belongs to ${operation.ownerRole}, not ${ownerFence.ownerRole}`,
      "PERSISTENCE_OPERATION_OWNER_MISMATCH",
      {
        operationId: operation.operationId,
        ownerRole: operation.ownerRole,
        expectedOwnerRole: ownerFence.ownerRole,
      },
    );
  }
  return operation;
}

function getPersistenceOperation(operationId, ownerFence) {
  const normalizedId = normalizePersistenceOperationId(operationId);
  const fence = assertActivePersistenceOwner(
    resolvePersistenceOwnerFence(ownerFence),
  );
  const row = requireDb()
    .prepare(persistenceOperationSelectSql("WHERE operation_id = ?"))
    .get(normalizedId);
  const operation = parsePersistenceOperationRow(row);
  return operation ? assertPersistenceOperationOwner(operation, fence) : null;
}

// Identity, owner, table and state of a journaled batch, under the same owner
// fence as getPersistenceOperation. The result carries no upserts/deletes.
function getPersistenceOperationStatus(operationId, ownerFence) {
  const normalizedId = normalizePersistenceOperationId(operationId);
  const fence = assertActivePersistenceOwner(
    resolvePersistenceOwnerFence(ownerFence),
  );
  const row = requireDb()
    .prepare(persistenceOperationStatusSelectSql("WHERE operation_id = ?"))
    .get(normalizedId);
  const operation = parsePersistenceOperationStatusRow(row);
  return operation ? assertPersistenceOperationOwner(operation, fence) : null;
}

// Status of a journaled batch plus whether its stored payload is byte-identical
// to `upserts`/`deletes`. SQLite compares the stored text, so nothing is parsed.
// With this process's enqueue receipt for the same batch the inserted strings
// are reused; otherwise the batch is serialized as enqueue serializes it.
function matchPersistenceOperationBatch(operationId, upserts, deletes, receipt, ownerFence) {
  const normalizedId = normalizePersistenceOperationId(operationId);
  const fence = assertActivePersistenceOwner(
    resolvePersistenceOwnerFence(ownerFence),
  );
  const journaled = receipt && journaledPayloads.get(receipt);
  const reuse = journaled && receipt.operationId === normalizedId &&
    batchPartsEqual(journaled.upserts, upserts) && batchPartsEqual(journaled.deletes, deletes);
  const upsertsJson = reuse ? journaled.upsertsJson : JSON.stringify(upserts);
  const deletesJson = reuse ? journaled.deletesJson : JSON.stringify(deletes);
  const row = requireDb()
    .prepare(persistenceOperationStatusSelectSql(
      "WHERE operation_id = ?",
      ", upserts_json = ? AS upserts_match, deletes_json = ? AS deletes_match",
    ))
    .get(upsertsJson, deletesJson, normalizedId);
  const operation = parsePersistenceOperationStatusRow(row);
  if (!operation) {
    return null;
  }
  assertPersistenceOperationOwner(operation, fence);
  return {
    ...operation,
    batchMatches: row.upserts_match === 1 && row.deletes_match === 1,
  };
}

function listPersistenceOperations(ownerFence) {
  const fence = assertActivePersistenceOwner(
    resolvePersistenceOwnerFence(ownerFence),
  );
  return requireDb()
    .prepare(
      persistenceOperationSelectSql(
        "WHERE owner_role = ? ORDER BY operation_id ASC",
      ),
    )
    .all(fence.ownerRole)
    .map(parsePersistenceOperationRow);
}

function listAllPersistenceOperations() {
  return requireDb()
    .prepare(persistenceOperationSelectSql("ORDER BY operation_id ASC"))
    .all()
    .map(parsePersistenceOperationRow);
}

/**
 * An exclusive maintenance owner may recover its own prior/adopted batches,
 * but it must never edit application rows while another logical owner's exact
 * batch remains journaled. That owner must recover the batch with its own
 * callback/baseline semantics first.
 */
function assertNoForeignPersistenceOperations(ownerFence) {
  requireWritableDb();
  const requestedFence = normalizePersistenceOwnerFence(ownerFence);
  const inspect = diagnosticTransaction("assertNoForeignPersistenceOperations", { fence: requestedFence }, () => {
    const fence = assertActivePersistenceOwner(requestedFence);
    const storedOwner = requireDb()
      .prepare(
        `SELECT exclusive FROM _persistence_owners
         WHERE owner_role = ? AND epoch = ? AND instance_id = ?`,
      )
      .get(fence.ownerRole, fence.epoch, fence.instanceId);
    if (
      fence.ownerRole !== "maintenance" ||
      !storedOwner ||
      storedOwner.exclusive !== 1
    ) {
      throw persistenceOwnerError(
        "foreign persistence operation inspection requires the active exclusive maintenance owner",
        "PERSISTENCE_MAINTENANCE_FENCE_REQUIRED",
        { ownerRole: fence.ownerRole, ownerEpoch: fence.epoch },
      );
    }
    const foreignOperations = requireDb()
      .prepare(
        `SELECT operation_id, table_name, owner_role, owner_epoch,
                owner_instance_id, state
         FROM _persistence_outbox
         WHERE owner_role <> ?
         ORDER BY operation_id ASC`,
      )
      .all(fence.ownerRole)
      .map((row) => ({
        operationId: Number(row.operation_id),
        table: row.table_name,
        ownerRole: row.owner_role,
        ownerEpoch: Number(row.owner_epoch),
        ownerInstanceId: row.owner_instance_id,
        state: row.state,
      }));
    if (foreignOperations.length > 0) {
      const diagnostic = foreignOperations
        .map((operation) =>
          `${operation.ownerRole}:${operation.table}#${operation.operationId}`)
        .join(", ");
      throw persistenceOwnerError(
        `exclusive maintenance is blocked by ${foreignOperations.length} ` +
          `foreign persistence operation${foreignOperations.length === 1 ? "" : "s"}: ` +
          diagnostic,
        "PERSISTENCE_FOREIGN_OPERATIONS_PENDING",
        {
          ownerRole: fence.ownerRole,
          ownerEpoch: fence.epoch,
          foreignOperations,
        },
      );
    }
    return true;
  });
  return inspect.immediate();
}

function assertExpectedPersistenceTable(operation, expectedTable) {
  const normalizedTable = normalizePersistenceTable(
    expectedTable,
    "expected persistence table",
  );
  if (operation.table !== normalizedTable) {
    throw new Error(
      `persistence operation ${operation.operationId} targets ${operation.table}, not ${normalizedTable}`,
    );
  }
  return normalizedTable;
}

function enqueuePersistenceOperation(
  table,
  upserts = [],
  deletes = [],
  ownerFence,
) {
  return enqueuePersistenceOperations([{ table, upserts, deletes }], ownerFence)[0];
}

function runWalletTimedTransaction(db, phase, enabled, operation) {
  if (!enabled) return db.transaction(operation).immediate();
  const start = performance.now();
  let entered;
  let finished;
  let outcome = "error";
  try {
    const result = db.transaction(() => {
      entered = performance.now();
      try { return operation(); }
      finally { finished = performance.now(); }
    }).immediate();
    outcome = "ok";
    return result;
  } finally {
    const end = performance.now();
    if (end - start >= 100) {
      require("../utils/logger").warn(`[WalletSqliteTiming] phase=${phase} outcome=${outcome}` +
        ` beginMs=${((entered ?? end) - start).toFixed(2)}` +
        ` bodyMs=${(entered === undefined ? 0 : finished - entered).toFixed(2)}` +
        ` finishMs=${(finished === undefined ? 0 : end - finished).toFixed(2)}`);
    }
  }
}

function enqueuePersistenceOperations(batches, ownerFence) {
  const db = requireWritableDb();
  const normalized = batches.map(({ table, upserts, deletes }) => ({
    table: normalizePersistenceTable(table),
    upserts: validatePersistenceUpserts(upserts),
    deletes: validatePersistenceDeletes(deletes),
  })).map((batch) => ({
    ...batch,
    // Serialized once: the journal INSERT and the private receipt copy share it.
    upsertsJson: JSON.stringify(batch.upserts),
    deletesJson: JSON.stringify(batch.deletes),
  }));
  const createdAt = new Date().toISOString();
  const requestedFence = resolvePersistenceOwnerFence(ownerFence);

  const walletTimed = !db.inTransaction && normalized.some(batch => batch.table === "walletAuthorityState");
  const runEnqueue = (body) => walletTimed
    ? runWalletTimedTransaction(db, "enqueue", true, body)
    : diagnosticTransaction("enqueuePersistenceOperation", {
      table: normalized.length === 1 ? normalized[0].table : `${normalized.length} tables`,
      fence: requestedFence,
      upsertCount: normalized.reduce((sum, batch) => sum + batch.upserts.length, 0),
      deleteCount: normalized.reduce((sum, batch) => sum + batch.deletes.length, 0),
    }, body).immediate();
  const operations = runEnqueue(() => {
    const fence = assertActivePersistenceOwner(requestedFence);
    const insert = db.prepare(
      `INSERT INTO _persistence_outbox(
         table_name, owner_role, owner_epoch, owner_instance_id,
         upserts_json, deletes_json, state, created_at, applied_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
    );
    return normalized.map(({ table, upserts, deletes, upsertsJson, deletesJson }) => {
      // A stale owner cannot create even an empty table. The table and its
      // replayable operation are published in the same fenced transaction.
      createSqlTable(table);
      const result = insert.run(
        table,
        fence.ownerRole,
        fence.epoch,
        fence.instanceId,
        upsertsJson,
        deletesJson,
        createdAt,
      );
      return {
        operationId: normalizePersistenceOperationId(result.lastInsertRowid),
        table,
        ownerRole: fence.ownerRole,
        ownerEpoch: fence.epoch,
        ownerInstanceId: fence.instanceId,
        upserts,
        deletes,
        state: "pending",
        createdAt,
        appliedAt: null,
      };
    });
  });
  for (const [index, operation] of operations.entries()) {
    ensuredTables.add(operation.table);
    // Private copies: a caller mutating the receipt cannot vouch for another batch.
    journaledPayloads.set(operation, {
      upserts: normalized[index].upserts.map((entry) => entry.slice()),
      deletes: normalized[index].deletes.slice(),
      upsertsJson: normalized[index].upsertsJson,
      deletesJson: normalized[index].deletesJson,
    });
  }
  return operations;
}

// A row the schema refuses (a CHECK, a key the typed view does not
// recognize, a field of the wrong shape) can never be applied, however often
// its batch is retried. Disk, lock and I/O errors are not refusals.
function isRowRefusal(error) {
  return Boolean(error) && typeof error.code === "string" &&
    /^SQLITE_(CONSTRAINT|MISMATCH)/.test(error.code);
}

let rejectedRowsListener = null;

// The main thread logs every set-aside row once. The worker records rows but
// has no listener; the main thread reports them when it acknowledges the batch.
function onRejectedRows(listener) {
  rejectedRowsListener = typeof listener === "function" ? listener : null;
}

function rejectedRowsTableExists() {
  return Boolean(requireDb()
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_persistence_rejected_rows'")
    .get());
}

// Created on the first refusal, inside the write transaction that needs it.
function ensureRejectedRowsTable() {
  requireDb().exec(`
    CREATE TABLE IF NOT EXISTS _persistence_rejected_rows (
      rejection_id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id INTEGER NOT NULL,
      table_name TEXT NOT NULL,
      row_key TEXT NOT NULL,
      change_kind TEXT NOT NULL CHECK (change_kind IN ('upsert', 'delete')),
      row_json TEXT,
      error TEXT NOT NULL,
      rejected_at TEXT NOT NULL,
      reported INTEGER NOT NULL DEFAULT 0 CHECK (reported IN (0, 1)),
      UNIQUE (operation_id, table_name, row_key, change_kind)
    )
  `);
}

function reportRejectedRows(rows) {
  if (!rejectedRowsListener || rows.length === 0) return false;
  try {
    rejectedRowsListener(rows.map((row) => ({ ...row })));
  } catch (_error) {
    // Reporting must never undo the save that set the rows aside.
  }
  return true;
}

function recordRejectedRows(table, operationId, rejected) {
  ensureRejectedRowsTable();
  const rejectedAt = new Date().toISOString();
  const reported = reportRejectedRows(rejected.map((row) => ({ ...row, table, operationId })));
  const insert = requireDb().prepare(
    `INSERT OR IGNORE INTO _persistence_rejected_rows (
       operation_id, table_name, row_key, change_kind, row_json, error, rejected_at, reported
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rejected) {
    insert.run(operationId, table, row.key, row.kind, row.json, row.error, rejectedAt, reported ? 1 : 0);
  }
}

// Reports, once, the rows the worker set aside for this batch.
function reportUnreportedRejectedRows(operationId) {
  if (!rejectedRowsListener || !rejectedRowsTableExists()) return;
  const rows = requireDb().prepare(
    `SELECT table_name, row_key, change_kind, row_json, error FROM _persistence_rejected_rows
     WHERE operation_id = ? AND reported = 0 ORDER BY rejection_id`,
  ).all(operationId);
  if (rows.length === 0) return;
  reportRejectedRows(rows.map((row) => ({
    table: row.table_name, operationId, key: row.row_key, kind: row.change_kind, json: row.row_json, error: row.error,
  })));
  requireDb().prepare("UPDATE _persistence_rejected_rows SET reported = 1 WHERE operation_id = ? AND reported = 0")
    .run(operationId);
}

// ── R0 diag (n1; EVEJS_DELETE_KEY_CLASSES=1, diag-only) ──────────────────────────────────────────────────────────────────
// Re-picked from X3 7136a876b and extended for R37's 02:20/02:27 R0: a slow-txn record names the top row-key prefixes of
// the batch (text before the row separator, else the key cut to 48 chars), each class's bytes and fast/stock/created
// document counts, and the 5 largest upserted documents {class, bytes, nodes, fast|stock|create, ms}. Class prefixes only:
// a row key is never logged. Off (no fields, no per-row timing) unless the env is "1"; never throws into the save path.
const R0_DIAG_ENV = "EVEJS_DELETE_KEY_CLASSES";
function r0DiagEnabled() {
  return process.env[R0_DIAG_ENV] === "1";
}
function keyClassOf(key) {
  const text = String(Array.isArray(key) ? key[0] : key);
  const cut = text.indexOf(ROW_KEY_SEP);
  return cut >= 0 ? text.slice(0, cut) : text.slice(0, 48);
}
function keyClassCounts(keys) {
  const counts = new Map();
  for (const entry of keys) {
    const prefix = keyClassOf(entry);
    const name = !counts.has(prefix) && counts.size >= 64 ? "other" : prefix;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, 8));
}
// json_tree nodes of a document: the root plus one per member, recursively (one row per node is what the stock body writes).
function jsonNodeCount(text) {
  let value;
  try { value = JSON.parse(text); } catch (_) { return 0; }
  const walk = (node) => {
    if (Array.isArray(node)) { let n = 1; for (const item of node) n += walk(item); return n; }
    if (node && typeof node === "object") { let n = 1; for (const key of Object.keys(node)) n += walk(node[key]); return n; }
    return 1;
  };
  return walk(value);
}
// Which path one npc document took, from this row's deltas of the in-place TEMP counters (npcInPlaceCounters.js): a stock
// rewrite bumps stock (and created), a first write bumps created, a same-shape write bumps fastPath.
function diagPathOf(before, after) {
  if (!before || !after) return "stock";
  if (after.stock > before.stock) return "stock";
  if (after.created > before.created) return "create";
  if (after.fastPath > before.fastPath) return "fast";
  return "other";
}
function r0RowSummary(rowDiag) {
  const groups = {};
  for (const row of rowDiag) {
    const name = keyClassOf(row.key);
    let group = groups[name];
    if (!group) group = groups[name] = { docs: 0, bytes: 0, fastDocs: 0, stockDocs: 0, createdDocs: 0 };
    group.docs += 1; group.bytes += row.bytes;
    if (row.path === "fast") group.fastDocs += 1;
    else if (row.path === "stock") group.stockDocs += 1;
    else if (row.path === "create") group.createdDocs += 1;
  }
  // R37 R-2: no node walk here - this runs INSIDE the held transaction. Nodes come from r0TopDocsWithNodes after the commit.
  const topDocs = rowDiag.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 5).map(row => ({
    class: keyClassOf(row.key), bytes: row.bytes, path: row.path || "n/a", ms: Math.round(row.ms),
  }));
  return { upsertGroupsDetail: groups, topDocs };
}
// R37 R-2: the JSON node walk of the 5 largest documents, run AFTER the commit (flushR0PostCommit) so a strict hour scores
// transaction holds net of diagnostics. Same {class, bytes, nodes, path, ms} shape R0 asked for.
function r0TopDocsWithNodes(rows) {
  return rows.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 5).map(row => ({
    class: keyClassOf(row.key), bytes: row.bytes, nodes: jsonNodeCount(row.json), path: row.path || "n/a", ms: Math.round(row.ms),
  }));
}
// The post-commit half of the R0 diag: set by the last slow/failed transaction's applyChangeStatements, consumed by the
// transaction wrapper AFTER its COMMIT (never inside). A non-direct caller that leaves one pending only costs that record.
let pendingR0TopDocs = null;
function flushR0PostCommit() {
  const pending = pendingR0TopDocs;
  pendingR0TopDocs = null;
  if (!pending || !writeDiagnostics) return;
  try {
    // R0b: the npc FINAL txn's record is marked, so the rows it carries (flat rows like the telemetry singleton included)
    // can be read without guessing which of a train's records is the final one.
    writeDiagnostics.record({ type: "r0-topdocs", table: pending.table, topDocs: r0TopDocsWithNodes(pending.rows),
      ...(pending.finalTxn ? { finalTxn: true } : {}) });
  } catch (_) { /* diag only: never into the save path */ }
}

const INVENTORY_RECEIPT_KEY_PREFIX = "__evejsInventoryGrantReceipts" + ROW_KEY_SEP;

// Every item a receipt's result names: an itemID or an itemIDs list at any
// depth (a grant's itemIDs, a move's or a consume's change records).
function collectReceiptItemIDs(value, ids, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectReceiptItemIDs(entry, ids, depth + 1);
    return;
  }
  for (const [name, entry] of Object.entries(value)) {
    if (name === "itemID" && Number.isSafeInteger(entry) && entry > 0) ids.add(String(entry));
    else if (name === "itemIDs" && Array.isArray(entry)) {
      for (const id of entry) if (Number.isSafeInteger(id) && id > 0) ids.add(String(id));
    } else collectReceiptItemIDs(entry, ids, depth + 1);
  }
}

// An inventory receipt and the item rows it names, in one items batch, are one
// mutation: a mining grant's ore stack and its idempotency receipt, say. Saving
// one half without the other grants the ore twice on a retry, or loses it. Maps
// each key of a group with more than one row to that group's key set.
function inventoryReceiptGroups(upserts, deletes) {
  const batchKeys = new Set([...upserts.map(([key]) => String(key)), ...deletes.map(String)]);
  const parent = new Map();
  const find = (key) => {
    while (parent.get(key) !== key) key = parent.get(key);
    return key;
  };
  const join = (left, right) => {
    for (const key of [left, right]) if (!parent.has(key)) parent.set(key, key);
    const a = find(left), b = find(right);
    if (a !== b) parent.set(b, a);
  };
  for (const [key, json] of upserts) {
    const receiptKey = String(key);
    if (!receiptKey.startsWith(INVENTORY_RECEIPT_KEY_PREFIX)) continue;
    let resultData;
    try { resultData = JSON.parse(json)?.resultData; } catch { continue; }
    const ids = new Set();
    collectReceiptItemIDs(resultData, ids);
    for (const id of ids) if (batchKeys.has(id)) join(receiptKey, id);
  }
  const members = new Map();
  for (const key of parent.keys()) {
    const root = find(key);
    if (!members.has(root)) members.set(root, new Set());
    members.get(root).add(key);
  }
  const groupOf = new Map();
  for (const group of members.values()) if (group.size > 1) for (const key of group) groupOf.set(key, group);
  return groupOf;
}

// Applies one batch inside the caller's transaction. With `setAside`, a batch
// the schema refuses is applied row by row instead: every row that applies is
// saved, and every refused row is recorded in _persistence_rejected_rows with
// its error, so one bad row cannot stop its table, other tables or the next
// start from saving. In the items table an inventory receipt and the rows it
// names are applied together and, if any of them is refused, set aside
// together, so no half of a grant is saved and nothing is left pending.
// Without it, any failure fails the batch.
function applyChangeStatements(table, upserts, deletes, setAside = null, deletesFirst = false, finalTxn = false) {
  const r0 = Boolean(writeDiagnostics) && r0DiagEnabled();
  let r0DiagMs = 0;      // R37 R-2: the diagnostics' own cost inside this transaction, reported so the hour scores holds net of it
  if (writeDiagnostics) {
    // upsertBytes: JSON text bytes of the batch (the per-MB cost of a typed write is what the slow-txn digests are read against).
    let upsertBytes = 0;
    for (const change of upserts) upsertBytes += typeof change[1] === "string" ? change[1].length : 0;
    writeDiagnostics.annotate({ table, upsertCount: upserts.length, deleteCount: deletes.length, upsertBytes });
    if (r0) {
      try {
        const groupsStartedAt = performance.now();
        const deleteGroups = keyClassCounts(deletes);
        writeDiagnostics.annotate({ deleteGroups, upsertGroups: keyClassCounts(upserts) });
        r0DiagMs += performance.now() - groupsStartedAt;
        if (deletes.length >= 500) console.warn(`[sqliteStore] delete-key-classes table=${table} deleteCount=${deletes.length} top=${JSON.stringify(deleteGroups)}`);
      } catch (_) { /* diag only: never into the save path */ }
    }
  }
  const inPlaceBefore = npcInPlaceCounters && writeDiagnostics ? npcInPlaceCounters.read() : null;
  const annotateInPlace = () => {
    if (writeDiagnostics && (upserts.length > 0 || deletes.length > 0)) writeDiagnostics.annotate({ upsertMs: Math.round(phases.upsertMs), deleteMs: Math.round(phases.deleteMs) });
    if (!inPlaceBefore) return;
    const after = npcInPlaceCounters.read();
    if (after.docs === inPlaceBefore.docs) return;
    writeDiagnostics.annotate({ inPlaceFastDocs: after.fastPath - inPlaceBefore.fastPath, inPlaceStockDocs: after.stockPath - inPlaceBefore.stockPath,
      inPlaceCreatedDocs: after.created - inPlaceBefore.created });
  };
  // X3 n2 (R35 C3): where the time of a batch goes - the upsert loop vs the delete loop - rides in the slow-txn record (upsertMs / deleteMs) beside upsertCount / deleteCount.
  const phases = { upsertMs: 0, deleteMs: 0 };
  const upsert = getUpsertStatement(table);
  const remove = getDeleteStatement(table);
  const digests = sharedSchema && TYPED_TABLES.has(table) && hasSubtreeDigests(table);
  const upsertRow = ([key, json]) => {
    if (sharedSchema && table === "walletAuthorityState" && tryWriteCorporationCharge(requireDb(), String(key), json)) return;
    if (digests) upsert.run(String(key), json, subtreeDigests(table, key, json));
    else upsert.run(String(key), json);
  };
  // LU C50 F3: a rock row (rockRowKey.js) is written alone. Only on the typed store's strict lanes; elsewhere it throws.
  const rocks = table === "miningRuntimeState"
    ? miningRockSql.writer(requireDb(), { allowed: digests && !setAside, upsertWhole: upsertRow }) : null;
  const runUpsert = (change) => {
    if (rocks && rocks.write(String(change[0]), change[1])) return;
    upsertRow(change);
  };
  const runDelete = (key) => remove.run(String(key));
  if (!setAside) {
    // Strict (LU direct lane, R23 ruling 28 Nov): a schema-refused row fails the whole batch and
    // the error names table, row key and schema error, so the log shows which row blocks saves.
    const named = (kind, key, run) => {
      try {
        run();
      } catch (error) {
        if (!isRowRefusal(error)) throw error;
        error.message = `save refused ${kind} of ${table} row ${JSON.stringify(String(key))}: ${error.message}`;
        error.rowKey = String(key);
        throw error;
      }
    };
    // R1 n1 (D2): the npc FINAL transaction runs its deletes BEFORE the upserts, so the split-storage manifest is the LAST
    // statement of the batch's last transaction (as splitStorage itself writes it: rows, then the manifest). One txn is
    // atomic either way; this is the order R37 asked for. Every other caller keeps upserts-then-deletes.
    const startedAt = performance.now();
    if (deletesFirst) for (const key of deletes) named("delete", key, () => runDelete(key));
    const upsertStartedAt = performance.now();
    // R0 diag: per-row timing and the npc fast/stock path, from this row's TEMP-counter deltas (no extra SQL on the docs).
    // The counter reads are themselves counted in r0DiagMs, so the strict hour can score the hold net of diagnostics.
    const rowDiag = r0 ? [] : null;
    const trackPath = r0 && npcInPlaceCounters && table === "npcRuntimeState";
    // stock 261130.2: item rows upsert 16 rows per statement on the shared schema; the batch
    // keeps the LU strict contract by failing under a named group key.
    if (!rowDiag && sharedSchema && table === "items" && !digests && upserts.length > 1) {
      for (let offset = 0; offset < upserts.length; offset += ITEM_UPSERT_BATCH_SIZE) {
        const count = Math.min(ITEM_UPSERT_BATCH_SIZE, upserts.length - offset);
        named("upsert", `batch@${offset}`, () =>
          (count === 1 ? runUpsert(upserts[offset]) : runItemUpsertBatch(upserts, offset, count)));
      }
    } else {
    for (const change of upserts) {
      if (!rowDiag) { named("upsert", change[0], () => runUpsert(change)); continue; }
      const countersStartedAt = trackPath ? performance.now() : 0;
      const before = trackPath ? npcInPlaceCounters.read() : null;
      if (trackPath) r0DiagMs += performance.now() - countersStartedAt;
      const rowStartedAt = performance.now();
      named("upsert", change[0], () => runUpsert(change));
      const json = typeof change[1] === "string" ? change[1] : "";
      let path = null;
      if (trackPath) {
        const pathStartedAt = performance.now();
        path = diagPathOf(before, npcInPlaceCounters.read());
        r0DiagMs += performance.now() - pathStartedAt;
      }
      rowDiag.push({ key: String(change[0]), bytes: json.length, ms: performance.now() - rowStartedAt, path, json });
    }
    }
    if (rocks) named("upsert", "rock-digests", () => rocks.finish());
    if (!deletesFirst) {
      const deleteStartedAt = performance.now();
      for (const key of deletes) named("delete", key, () => runDelete(key));
      // W44/R39 Item 4 P2 (design 1 Dec): upsertMs used to be `upsertStartedAt - startedAt`, the time
      // BEFORE the loop, so the post-boot digest read upsertMs=0 while this transaction held 2.7 s.
      // The delete loop starts exactly when the upsert loop ends, so its start is the loop's end.
      phases.upsertMs = deleteStartedAt - upsertStartedAt; phases.deleteMs = performance.now() - deleteStartedAt;
    } else {
      phases.upsertMs = performance.now() - upsertStartedAt; phases.deleteMs = upsertStartedAt - startedAt;
    }
    annotateInPlace();
    if (rowDiag) {
      // R37 R-2: the transaction record keeps the groups and the top docs' class/bytes/path/ms; the JSON node walk of those
      // documents runs AFTER the commit (flushR0PostCommit -> a standalone diag record).
      try {
        const summaryStartedAt = performance.now();
        const summary = r0RowSummary(rowDiag);
        r0DiagMs += performance.now() - summaryStartedAt;
        writeDiagnostics.annotate({ ...summary, r0DiagMs: Math.round(r0DiagMs) });
        pendingR0TopDocs = { table, rows: rowDiag.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 5), finalTxn };
      } catch (_) { /* diag only: never into the save path */ }
    }
    return upserts.length + deletes.length;
  }
  // Each nested better-sqlite3 transaction is a savepoint, so a refused
  // attempt rolls back only itself.
  const db = requireDb();
  try {
    db.transaction(() => {
      const phaseStartedAt = performance.now();
      for (const change of upserts) runUpsert(change);
      const phaseMiddleAt = performance.now();
      for (const key of deletes) runDelete(key);
      phases.upsertMs = phaseMiddleAt - phaseStartedAt; phases.deleteMs = performance.now() - phaseMiddleAt;
    })();
    annotateInPlace();
    return upserts.length + deletes.length;
  } catch (error) {
    if (!isRowRefusal(error)) throw error;
  }
  const rejected = [];
  const attempt = (run, key, kind, json) => {
    try {
      db.transaction(run)();
    } catch (error) {
      if (!isRowRefusal(error)) throw error;
      rejected.push({ key: String(key), kind, json, error: error.message || String(error) });
    }
  };
  const groupOf = table === "items" ? inventoryReceiptGroups(upserts, deletes) : new Map();
  const appliedGroups = new Set();
  const attemptGroup = (group) => {
    if (appliedGroups.has(group)) return;
    appliedGroups.add(group);
    const groupUpserts = upserts.filter(([key]) => group.has(String(key)));
    const groupDeletes = deletes.filter((key) => group.has(String(key)));
    try {
      db.transaction(() => {
        for (const change of groupUpserts) runUpsert(change);
        for (const key of groupDeletes) runDelete(key);
      })();
    } catch (error) {
      if (!isRowRefusal(error)) throw error;
      const message = `${error.message || String(error)} (set aside with its inventory receipt)`;
      for (const [key, json] of groupUpserts) rejected.push({ key: String(key), kind: "upsert", json, error: message });
      for (const key of groupDeletes) rejected.push({ key: String(key), kind: "delete", json: null, error: message });
    }
  };
  for (const change of upserts) {
    const group = groupOf.get(String(change[0]));
    if (group) attemptGroup(group);
    else attempt(() => runUpsert(change), change[0], "upsert", change[1]);
  }
  for (const key of deletes) {
    const group = groupOf.get(String(key));
    if (group) attemptGroup(group);
    else attempt(() => runDelete(key), key, "delete", null);
  }
  if (rejected.length) recordRejectedRows(table, setAside.operationId, rejected);
  return upserts.length + deletes.length - rejected.length;
}

// `exactBatch` ({ upserts, deletes }) is the batch the caller was asked to
// apply. It is compared with the journaled batch inside the same transaction,
// so the payload is parsed once for both the comparison and the apply.
function applyPersistenceOperation(operationId, expectedTable, ownerFence, exactBatch) {
  requireWritableDb();
  const normalizedId = normalizePersistenceOperationId(operationId);
  const requestedFence = resolvePersistenceOwnerFence(ownerFence);
  const normalizedExpectedTable =
    expectedTable === undefined
      ? undefined
      : normalizePersistenceTable(
        expectedTable,
        "expected persistence table",
      );
  let refreshedLease = 0;
  const txn = diagnosticTransaction("applyPersistenceOperation", { table: normalizedExpectedTable,
    operationId: normalizedId, fence: requestedFence }, () => {
    refreshedLease = 0;
    const fence = assertActivePersistenceOwner(requestedFence);
    const operation = getPersistenceOperation(normalizedId, fence);
    if (!operation) {
      // A stale worker may begin after synchronous reconciliation removed the
      // row. Treat the already-reconciled operation as a harmless no-op.
      return null;
    }
    if (exactBatch !== undefined) {
      if (operation.table !== normalizedExpectedTable) {
        throw new Error(
          `persistence operation ${normalizedId} table mismatch`,
        );
      }
      if (
        !batchPartsEqual(operation.upserts, exactBatch.upserts) ||
        !batchPartsEqual(operation.deletes, exactBatch.deletes)
      ) {
        throw new Error(
          `persistence operation ${normalizedId} payload mismatch`,
        );
      }
    }
    if (normalizedExpectedTable !== undefined) {
      assertExpectedPersistenceTable(operation, normalizedExpectedTable);
    }
    applyChangeStatements(
      operation.table,
      operation.upserts,
      operation.deletes,
      { operationId: operation.operationId },
    );
    const appliedAt = operation.appliedAt || new Date().toISOString();
    const updated = requireDb()
      .prepare(
        `UPDATE _persistence_outbox
         SET state = 'applied', applied_at = ?
         WHERE operation_id = ? AND table_name = ?`,
      )
      .run(appliedAt, operation.operationId, operation.table);
    if (updated.changes !== 1) {
      throw new Error(
        `failed to mark persistence operation ${operation.operationId} applied`,
      );
    }
    refreshedLease = refreshOwnerLeaseInTxn(fence);                // L1: the LAST statement of the txn
    return {
      ...operation,
      state: "applied",
      appliedAt,
    };
  });
  const operationResult = txn.immediate();
  noteCommittedLeaseRefresh(refreshedLease);                       // only after the COMMIT
  flushR0PostCommit();                                             // R37 R-2: the R0 node walk runs AFTER the commit
  return operationResult;
}

// b22 A2 step 3: the journal and the apply in ONE transaction, on the persistence
// worker's connection. Nothing is left in _persistence_outbox: the transaction
// either commits whole or rolls back, so a crash leaves exactly a prefix of the
// submitted batches. The owner fence is checked inside the transaction.
function applyDirectBatch(table, upserts = [], deletes = [], ownerFence, diagDetails = null, options = null) {
  requireWritableDb();
  const normalizedTable = normalizePersistenceTable(table);
  const normalizedUpserts = validatePersistenceUpserts(upserts);
  const normalizedDeletes = validatePersistenceDeletes(deletes);
  const requestedFence = resolvePersistenceOwnerFence(ownerFence);
  // 93 V3 (coord FINAL): the caller's npc path tag (plain-nochunk|plain-onechunk|overCap|fallback|chunk|final) rides in
  // the transaction's writeDiagnostics record, so every slow npc txn is attributed without the r0 diag env.
  const npcPath = diagDetails && typeof diagDetails.npcPath === "string" ? diagDetails.npcPath : undefined;
  let refreshedLease = 0;
  const txn = diagnosticTransaction("applyDirectBatch", { table: normalizedTable, fence: requestedFence,
    upsertCount: normalizedUpserts.length, deleteCount: normalizedDeletes.length, ...(npcPath ? { npcPath } : {}) }, () => {
    refreshedLease = 0;
    const fenced = assertActivePersistenceOwner(requestedFence);
    createSqlTable(normalizedTable);
    // R0 diag: the npc chunk train's own totals (T2) merge into this txn's record before its rows annotate.
    if (diagDetails) annotateDirectDiag(diagDetails);
    const applied = applyChangeStatements(normalizedTable, normalizedUpserts, normalizedDeletes, null, options?.deletesFirst === true, options?.finalTxn === true);
    directCrashPoint("in-txn", normalizedTable);
    directTestPoint("in-txn", normalizedTable);
    refreshedLease = refreshOwnerLeaseInTxn(fenced);                // L1: the LAST statement of the txn
    directTestPoint("after-refresh", normalizedTable);
    return applied;
  });
  const rows = txn.immediate();
  noteCommittedLeaseRefresh(refreshedLease);                       // only after the COMMIT
  flushR0PostCommit();                                             // R37 R-2: the R0 node walk runs AFTER the commit
  directCrashPoint("after-commit", normalizedTable);
  ensuredTables.add(normalizedTable);
  return rows;
}

// R1 (n1): does this table already hold the row key? One indexed lookup (the typed view's legacy_key, or a plain table's
// key), used per upsert by the npc chunk planner to tell an add (-> final txn, counts) from an update-only row (-> chunk).
// Measured ~3 us on a typed 1 MB npc document: the view's JSON projection is not computed for the lookup (W17 probe, 30 Nov).
const directExistsStatements = new Map();
function directKeyExists(table, key) {
  assertSafeTableName(table);
  // Test-only (attested isolated store, same guard as directCrashPoint): exercises the loud planner fallback (R37 R-1b).
  if (process.env.EVEJS_TEST_STORE_ISOLATED === "1" && process.env.EVEJS_TEST_NPC_LOOKUP_THROW === "1") {
    throw new Error("test npc lookup failure");
  }
  let statement = directExistsStatements.get(table);
  if (!statement) {
    statement = requireDb().prepare(`SELECT 1 AS present FROM "${table}" WHERE key = ?`);
    directExistsStatements.set(table, statement);
  }
  return Boolean(statement.get(String(key)));
}

// P2 (W5 30 Nov): one stored flight document (its actorIDs tell the closure planner whether an actor MOVED between flights;
// flight rows are ~6 KB, so one prepared lookup per flight in the batch is ~0.03-0.3 s on the worker thread, outside any txn).
const directRowStatements = new Map();
function directRowJson(table, key) {
  assertSafeTableName(table);
  let statement = directRowStatements.get(table);
  if (!statement) {
    statement = requireDb().prepare(`SELECT json FROM "${table}" WHERE key = ?`);
    directRowStatements.set(table, statement);
  }
  const row = statement.get(String(key));
  return row && typeof row.json === "string" ? row.json : null;
}

// R38 06:07 C-1 (P2, 30 Nov): every stored row of one key class in ONE read - the world worker's flight -> actorIDs warm map
// (npcRuntimeState has one writer, that worker). Read-only, no write txn; the range is the class prefix, so a plain table
// uses its key index and a typed view still returns only that class's rows. Boot-phase cost only (~4-5 s at 3.4k flights).
const directPrefixStatements = new Map();
function directRowsWithPrefix(table, prefix) {
  assertSafeTableName(table);
  let statement = directPrefixStatements.get(table);
  if (!statement) {
    statement = requireDb().prepare(`SELECT key, json FROM "${table}" WHERE key >= ? AND key < ?`);
    directPrefixStatements.set(table, statement);
  }
  const from = String(prefix);
  // The upper bound is the prefix followed by the highest UTF-16 code unit: every row of this class sorts below it.
  return statement.all(from, `${from}${String.fromCharCode(0xffff)}`);
}

// R0 diag: the world worker's own batch totals (chunk count, final txn rows/bytes/ms, add-id scan) ride in the LAST txn's
// slow-txn record, where the per-class groups and topDocs of that txn already are. Inert unless the diag env is set.
function annotateDirectDiag(details) {
  if (!writeDiagnostics || !r0DiagEnabled()) return;
  writeDiagnostics.annotate(details);
}

// Test-only crash point (b22 A2): only inside an attested isolated test store, and only when
// EVEJS_TEST_DIRECT_KILL names this point. Never active in a real server.
function directCrashPoint(point, table) {
  if (process.env.EVEJS_TEST_STORE_ISOLATED === "1" && process.env.EVEJS_TEST_DIRECT_KILL === `${point}:${table}`) {
    if (process.env.EVEJS_TEST_DIRECT_KILL_REPORT === "1") {
      fs.writeSync(1, `INTERRUPT direct SQLite ${point}:${table}\n`);
    }
    process.kill(process.pid, "SIGKILL");
  }
}

// X2 (test-only, same guard): kill the process right after chunk k (1-based) of a chunked direct batch committed, before it is acknowledged.
function directChunkCrashPoint(table, k) {
  if (process.env.EVEJS_TEST_STORE_ISOLATED === "1" && process.env.EVEJS_TEST_DIRECT_KILL === `after-chunk-${k}:${table}`) {
    process.kill(process.pid, "SIGKILL");
  }
}

// F3 W2 (test-only, same guard): kill the process right after a JUMPED small-fence batch committed, before its waiter is answered.
function directJumpCrashPoint(table) {
  if (process.env.EVEJS_TEST_STORE_ISOLATED === "1" && process.env.EVEJS_TEST_DIRECT_KILL === `after-jump:${table}`) {
    process.kill(process.pid, "SIGKILL");
  }
}

function getPersistenceOperationForTable(table, ownerFence) {
  const fence = assertActivePersistenceOwner(ownerFence);
  const operation = parsePersistenceOperationRow(requireDb()
    .prepare(persistenceOperationSelectSql("WHERE table_name = ?"))
    .get(normalizePersistenceTable(table)));
  return operation ? assertPersistenceOperationOwner(operation, fence) : null;
}

function acknowledgeDeferredOperation(table, operationId, ownerFence) {
  const operation = getPersistenceOperationForTable(table, ownerFence);
  if (operation?.operationId !== operationId || operation.state !== "applied") return;
  const acknowledge = requireDb().transaction(() => {
    const current = getPersistenceOperationForTable(table, ownerFence);
    if (current?.operationId === operationId && current.state === "applied") {
      acknowledgePersistenceOperation(operationId, table, ownerFence);
    }
  });
  acknowledge.immediate();
}

function journalDeferredBatches(batches, ownerFence) {
  const db = requireWritableDb();
  // Keep applied rows as proof until the caller accepts the result. If the
  // worker dies between commit and reply, only the exact same batch may adopt
  // that proof. The next batch may retire the previous accepted proof itself.
  const journal = db.transaction(() => {
    const pending = [];
    const operations = new Map();
    for (const batch of batches) {
      if (batch.previousOperationId) {
        acknowledgeDeferredOperation(batch.table, batch.previousOperationId, ownerFence);
      }
      const existing = getPersistenceOperationForTable(batch.table, ownerFence);
      if (!existing) {
        pending.push(batch);
      } else if (existing.ownerEpoch === ownerFence.epoch &&
                 existing.ownerInstanceId === ownerFence.instanceId &&
                 JSON.stringify(existing.upserts) === JSON.stringify(batch.upserts) &&
                 JSON.stringify(existing.deletes) === JSON.stringify(batch.deletes)) {
        operations.set(batch.table, existing);
      } else {
        throw new Error(`unexpected persistence operation ${existing.operationId} for ${batch.table}`);
      }
    }
    if (pending.length) {
      for (const operation of enqueuePersistenceOperations(pending, ownerFence)) {
        operations.set(operation.table, operation);
      }
    }
    return batches.map(({ table }) => operations.get(table));
  });
  return journal.immediate();
}

// Deleting an applied row needs its identity, owner, table and state only, so
// the result is the status without upserts/deletes; the caller holds the batch.
function acknowledgePersistenceOperation(operationId, expectedTable, ownerFence) {
  requireWritableDb();
  const normalizedId = normalizePersistenceOperationId(operationId);
  const requestedFence = resolvePersistenceOwnerFence(ownerFence);
  normalizePersistenceTable(expectedTable, "expected persistence table");
  const txn = diagnosticTransaction("acknowledgePersistenceOperation", { table: expectedTable,
    operationId: normalizedId, fence: requestedFence }, () => {
    const fence = assertActivePersistenceOwner(requestedFence);
    const operation = getPersistenceOperationStatus(normalizedId, fence);
    if (!operation) {
      throw new Error(`persistence operation ${normalizedId} does not exist`);
    }
    assertExpectedPersistenceTable(operation, expectedTable);
    if (operation.state !== "applied") {
      throw new Error(
        `persistence operation ${normalizedId} cannot be acknowledged from state ${operation.state}`,
      );
    }
    const removed = requireDb()
      .prepare(
        `DELETE FROM _persistence_outbox
         WHERE operation_id = ? AND table_name = ? AND state = 'applied'`,
      )
      .run(operation.operationId, operation.table);
    if (removed.changes !== 1) {
      throw new Error(
        `failed to acknowledge persistence operation ${operation.operationId}`,
      );
    }
    reportUnreportedRejectedRows(operation.operationId);
    return operation;
  });
  return txn.immediate();
}

function reconcilePersistenceOperation(operationId, expectedTable, ownerFence) {
  requireWritableDb();
  const normalizedId = normalizePersistenceOperationId(operationId);
  const requestedFence = resolvePersistenceOwnerFence(ownerFence);
  normalizePersistenceTable(expectedTable, "expected persistence table");
  const reconcileBody = () => {
    const fence = assertActivePersistenceOwner(requestedFence);
    const operation = getPersistenceOperation(normalizedId, fence);
    if (!operation) {
      return null;
    }
    assertExpectedPersistenceTable(operation, expectedTable);
    applyChangeStatements(
      operation.table,
      operation.upserts,
      operation.deletes,
      { operationId: operation.operationId },
    );
    const removed = requireDb()
      .prepare(
        "DELETE FROM _persistence_outbox WHERE operation_id = ? AND table_name = ?",
      )
      .run(operation.operationId, operation.table);
    if (removed.changes !== 1) {
      throw new Error(
        `failed to reconcile persistence operation ${operation.operationId}`,
      );
    }
    return {
      ...operation,
      state: "applied",
      appliedAt: operation.appliedAt || new Date().toISOString(),
    };
  };
  return expectedTable === "walletAuthorityState"
    ? runWalletTimedTransaction(requireDb(), "reconcile", true, reconcileBody)
    : diagnosticTransaction("reconcilePersistenceOperation", { table: expectedTable,
      operationId: normalizedId, fence: requestedFence }, reconcileBody).immediate();
}

function recoverPersistenceOperations(ownerFence) {
  requireWritableDb();
  const requestedFence = resolvePersistenceOwnerFence(ownerFence);
  // Read, validate, and replay only this logical owner's journal in one
  // transaction. Applied rows deliberately remain durable until the owner has
  // accepted the recovery callback and acknowledges the exact ordered batch.
  const txn = diagnosticTransaction("recoverPersistenceOperations", { fence: requestedFence }, () => {
    const fence = assertActivePersistenceOwner(requestedFence);
    const operations = listPersistenceOperations(fence);
    const recovered = [];
    for (const operation of operations) {
      applyChangeStatements(
        operation.table,
        operation.upserts,
        operation.deletes,
        { operationId: operation.operationId },
      );
      const appliedAt = operation.appliedAt || new Date().toISOString();
      const updated = requireDb()
        .prepare(
          `UPDATE _persistence_outbox
           SET state = 'applied', applied_at = ?
           WHERE operation_id = ? AND table_name = ? AND owner_role = ?`,
        )
        .run(
          appliedAt,
          operation.operationId,
          operation.table,
          fence.ownerRole,
        );
      if (updated.changes !== 1) {
        throw new Error(
          `failed to recover persistence operation ${operation.operationId}`,
        );
      }
      recovered.push({
        ...operation,
        state: "applied",
        appliedAt,
      });
    }
    return recovered;
  });
  return txn.immediate();
}

function acknowledgeRecoveredPersistenceOperations(operationIds, ownerFence) {
  requireWritableDb();
  const ids = [...new Set(
    (Array.isArray(operationIds) ? operationIds : [operationIds])
      .map(normalizePersistenceOperationId),
  )];
  const requestedFence = resolvePersistenceOwnerFence(ownerFence);
  const acknowledge = diagnosticTransaction("acknowledgeRecoveredPersistenceOperations", { fence: requestedFence }, () => {
    const fence = assertActivePersistenceOwner(requestedFence);
    const acknowledged = [];
    for (const operationId of ids) {
      const operation = getPersistenceOperation(operationId, fence);
      if (!operation) {
        throw persistenceOwnerError(
          `recovered persistence operation ${operationId} does not exist`,
          "PERSISTENCE_OPERATION_NOT_FOUND",
          { operationId },
        );
      }
      if (operation.state !== "applied") {
        throw new Error(
          `recovered persistence operation ${operationId} cannot be acknowledged from state ${operation.state}`,
        );
      }
      acknowledged.push(operation);
    }
    for (const operation of acknowledged) {
      const removed = requireDb()
        .prepare(
          `DELETE FROM _persistence_outbox
           WHERE operation_id = ? AND table_name = ? AND owner_role = ?
             AND state = 'applied'`,
        )
        .run(operation.operationId, operation.table, fence.ownerRole);
      if (removed.changes !== 1) {
        throw new Error(
          `failed to acknowledge recovered persistence operation ${operation.operationId}`,
        );
      }
    }
    return acknowledged;
  });
  return acknowledge.immediate();
}

// Raw `[{ key, json }]` rows as stored — index.js uses these to build both the
// in-memory cache (assembled) and its per-row flush baseline.
function loadRows(table) {
  ensureSqlTable(table);
  return requireDb().prepare(`SELECT key, json FROM "${table}"`).all();
}

// Passive readers must not manufacture an empty table or run migration DDL.
// Missing durable schema fails loudly: treating it as an empty baseline makes
// an under-covered read indistinguishable from a legitimately empty table.
function existingTableConnection(table) {
  const normalizedTable = normalizePersistenceTable(table);
  const connection = requireDb();
  const storageType = sharedSchema && TYPED_TABLES.has(normalizedTable) ? "view" : "table";
  const exists = connection
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?",
    )
    .get(storageType, normalizedTable);
  if (!exists) {
    const error = new Error(
      `SQLite table does not exist: ${normalizedTable}`,
    );
    error.code = "SQLITE_TABLE_NOT_FOUND";
    error.table = normalizedTable;
    error.dbPath = dbPath;
    throw error;
  }
  return connection;
}

function loadExistingRows(table) {
  const normalizedTable = normalizePersistenceTable(table);
  return existingTableConnection(normalizedTable)
    .prepare(`SELECT key, json FROM "${normalizedTable}"`)
    .all();
}

/**
 * Load an entire table into the nested object index.js caches in memory —
 * assembling wrapper tables back from their per-entity rows.
 */
function loadTableObject(table) {
  const parsed = {};
  for (const row of loadRows(table)) {
    parsed[row.key] = JSON.parse(row.json);
  }
  return assembleFromRows(table, parsed);
}

function loadExistingTableObject(table) {
  const parsed = {};
  for (const row of loadExistingRows(table)) {
    parsed[row.key] = JSON.parse(row.json);
  }
  return assembleFromRows(table, parsed);
}

// Whether SQLite serves this table through a typed view (rows read back by key).
function isSharedSchemaTable(table) {
  return sharedSchema && TYPED_TABLES.has(normalizePersistenceTable(table));
}

function selectPath(value, segments) {
  for (const segment of segments) {
    if (value === null || typeof value !== "object" || !(segment in value)) {
      return { exists: false, value: null };
    }
    value = value[segment];
  }
  return { exists: true, value };
}

// Match assembleFromRows while selecting only the durable row(s) that can own
// this path. An entity row overrides the legacy group blob even when it is null.
function loadExistingTablePath(table, segments = []) {
  const normalizedTable = normalizePersistenceTable(table);
  const connection = existingTableConnection(normalizedTable);
  if (segments.length === 0) return { exists: true, value: loadExistingTableObject(normalizedTable) };
  const [first, second] = segments;
  // LU rowSubsplit (miningRuntimeState systems): an entity row holds only its remainder with
  // split markers, so a per-row select would return markers instead of rocks. Assemble the
  // whole table as readPersisted did before 261108.1. That is MBs: never call readPersisted on
  // miningRuntimeState from a tick path (no production caller does; mining reads its cache).
  if (rowSubsplit.specFor(normalizedTable, first)) {
    return selectPath(loadExistingTableObject(normalizedTable), segments);
  }
  if (sharedSchema && normalizedTable === "characters" && segments.length === 2 &&
      second === "standingOperationReceipts") {
    const row = connection.prepare(`SELECT record.character_standing_receipts_kind AS kind,
      (SELECT json_group_object(receipt.member_key, json(receipt.json) ORDER BY receipt.member_order)
        FROM character_standing_receipts_legacy_rows AS receipt WHERE receipt.parent_id = record.row_id) AS receipts
      FROM character_records AS record WHERE record.legacy_key = ?`).get(first);
    if (row?.kind === 'object') return { exists: true, value: JSON.parse(row.receipts) };
  }
  const groups = rowGroupsFor(normalizedTable) || [];
  const readRow = (key) => connection.prepare(`SELECT json FROM "${normalizedTable}" WHERE key = ?`).get(key);
  if (groups.includes(first)) {
    if (segments.length === 1) {
      const rows = {};
      const prefix = `${first}${ROW_KEY_SEP}`;
      const order = sharedSchema && TYPED_TABLES.has(normalizedTable) ? "key" : "rowid";
      for (const row of connection.prepare(
        `SELECT key, json FROM "${normalizedTable}" WHERE key = ? OR (key >= ? AND key < ?) ORDER BY ${order}`,
      ).all(first, prefix, `${first} `)) rows[row.key] = JSON.parse(row.json);
      return selectPath(assembleFromRows(normalizedTable, rows), segments);
    }
    // Legacy conversion may commit between independent reads. Observe the
    // override and legacy container in one SQLite statement/snapshot.
    const entityKey = `${first}${ROW_KEY_SEP}${second}`;
    const rows = connection.prepare(`SELECT key, json FROM "${normalizedTable}" WHERE key IN (?, ?)`).all(entityKey, first);
    const row = rows.find((entry) => entry.key === entityKey);
    if (row) return selectPath(JSON.parse(row.json), segments.slice(2));
    const legacy = rows.find((entry) => entry.key === first);
    const value = legacy ? JSON.parse(legacy.json) : null;
    const group = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    return selectPath(group, segments.slice(1));
  }
  const row = readRow(first);
  return row ? selectPath(JSON.parse(row.json), segments.slice(1)) : { exists: false, value: null };
}

/**
 * Apply a batch of row changes in a single transaction.
 * @param {Array<[string, string]>} upserts  [key, jsonString] pairs to write.
 * @param {Array<string>} deletes            keys to remove.
 * @returns {number} number of rows touched.
 */
function applyChanges(table, upserts = [], deletes = [], ownerFence) {
  if (upserts.length === 0 && deletes.length === 0) {
    return 0;
  }
  const normalizedTable = normalizePersistenceTable(table);
  const requestedFence = resolveDirectMutationFence(ownerFence);
  const txn = diagnosticTransaction("applyChanges", { table: normalizedTable, fence: requestedFence,
    upsertCount: upserts.length, deleteCount: deletes.length }, () => {
    assertDirectMutationOwner(requestedFence);
    createSqlTable(normalizedTable);
    return applyChangeStatements(normalizedTable, upserts, deletes);
  });
  const changed = txn.immediate();
  ensuredTables.add(normalizedTable);
  return changed;
}

/**
 * Replace the full contents of a table from a plain object (used by the
 * one-shot JSON → SQLite importer).
 */
function replaceAll(table, object = {}, ownerFence) {
  requireWritableDb();
  const normalizedTable = normalizePersistenceTable(table);
  const requestedFence = resolveDirectMutationFence(ownerFence);
  const rows = explodeToRows(normalizedTable, object);
  const rowKeys = Object.keys(rows);
  const txn = diagnosticTransaction("replaceAll", { table: normalizedTable, fence: requestedFence, upsertCount: rowKeys.length }, () => {
    assertDirectMutationOwner(requestedFence);
    createSqlTable(normalizedTable);
    const upsert = getUpsertStatement(normalizedTable);
    requireDb().exec(`DELETE FROM "${normalizedTable}"`);
    for (const rowKey of rowKeys) {
      upsert.run(String(rowKey), JSON.stringify(rows[rowKey]));
    }
  });
  txn.immediate();
  ensuredTables.add(normalizedTable);
  return rowKeys.length;
}

function rowCount(table) {
  ensureSqlTable(table);
  return requireDb().prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
}

function getDatabasePath() {
  return dbPath;
}

// Pages that deletes and rewrites free stay inside the file until VACUUM, so
// the file never shrinks by itself.
function readPageUsage() {
  const database = requireDb();
  return {
    pageSize: database.pragma("page_size", { simple: true }),
    pageCount: database.pragma("page_count", { simple: true }),
    freePages: database.pragma("freelist_count", { simple: true }),
  };
}

// Below this much free space a mostly-empty file is not worth a message; a
// fresh or small store is often more than half free pages.
const FREE_SPACE_WARNING_MIN_BYTES = 64 * 1024 * 1024;

// The startup message when more than half the file is free pages, else null.
// Compacting is an offline job (tools/Maintenance/vacuum-gamestore.js); the
// server never does it at startup.
function freeSpaceWarning(usage) {
  const pageCount = Number(usage && usage.pageCount) || 0;
  const freePages = Number(usage && usage.freePages) || 0;
  const pageSize = Number(usage && usage.pageSize) || 0;
  const freeBytes = freePages * pageSize;
  if (freePages * 2 <= pageCount || freeBytes < FREE_SPACE_WARNING_MIN_BYTES) {
    return null;
  }
  const megabytes = (bytes) => Math.round(bytes / (1024 * 1024));
  return `gamestore.sqlite is ${Math.round((freePages / pageCount) * 100)}% free pages ` +
    `(${megabytes(freeBytes)} MB of ${megabytes(pageCount * pageSize)} MB). ` +
    'Stop the server and run "node tools/Maintenance/vacuum-gamestore.js" to compact it.';
}

function isReadOnly() {
  return Boolean(db && dbReadOnly);
}

function close() {
  if (walCheckpointer) {
    walCheckpointer.close();
    walCheckpointer = null;
  }
  if (writeDiagnostics) {
    writeDiagnostics.close();
    writeDiagnostics = null;
  }
  if (db) {
    db.close();
  }
  db = null;
  dbPath = null;
  dbReadOnly = false;
  storageLimitsCache = null;
  sharedSchema = false;
  rowSubsplit.resetDisabledTables();
  ensuredTables.clear();
  upsertStatements.clear();
  deleteStatements.clear();
  directExistsStatements.clear();
  directRowStatements.clear();
  directPrefixStatements.clear();
  standalonePersistenceOwnerFence = null;
}

module.exports = {
  WORKER_CACHE_SIZE_PRAGMA,
  init,
  getStorageFootprint,
  setBusyTimeoutMs,
  disableWalAutoCheckpoint,
  onRejectedRows,
  reportRejectedRows,
  ensureSqlTable,
  isMigrated,
  markMigrated,
  loadRows,
  loadExistingRows,
  loadTableObject,
  loadExistingTableObject,
  loadExistingTablePath,
  explodeToRows,
  assembleFromRows,
  isSharedSchemaTable,
  selectPath,
  rowValueForKey,
  rowGroupsFor,
  rowGroupsForLayout,
  ROW_KEY_SEP,
  LEGACY_PERSISTENCE_OWNER_ROLE,
  STANDALONE_PERSISTENCE_OWNER_ROLE,
  DEFAULT_PERSISTENCE_OWNER_LEASE_MS,
  recoveryRetainsPersistenceOperations: true,
  assertPersistenceOwner,
  withPersistenceOwnerPublicationSync,
  acquirePersistenceOwner,
  renewPersistenceOwner,
  setInTxnLeaseRefresh,
  directTestPoint,
  takeInTxnLeaseRefresh,
  getInTxnLeaseStats,
  reclaimPersistenceOwnerIfUnclaimed,
  releasePersistenceOwner,
  adoptLegacyPersistenceOperations,
  enqueuePersistenceOperation,
  recordSaveDiagnostic,
  getPersistenceOperation,
  getPersistenceOperationStatus,
  matchPersistenceOperationBatch,
  enqueuePersistenceOperations,
  journalDeferredBatches,
  acknowledgeDeferredOperation,
  listPersistenceOperations,
  listAllPersistenceOperations,
  assertNoForeignPersistenceOperations,
  applyPersistenceOperation,
  applyDirectBatch,
  directChunkCrashPoint,
  directJumpCrashPoint,
  directKeyExists,
  directRowJson,
  directRowsWithPrefix,
  annotateDirectDiag,
  _r0RowSummary: r0RowSummary,
  _r0TopDocsWithNodes: r0TopDocsWithNodes,
  _keyClassOf: keyClassOf,
  _diagPathOf: diagPathOf,
  acknowledgePersistenceOperation,
  acknowledgeRecoveredPersistenceOperations,
  reconcilePersistenceOperation,
  recoverPersistenceOperations,
  applyChanges,
  replaceAll,
  rowCount,
  getDatabasePath,
  _busyTimeoutMsForTests: () => requireDb().pragma("busy_timeout", { simple: true }),
  readPageUsage,
  freeSpaceWarning,
  FREE_SPACE_WARNING_MIN_BYTES,
  isReadOnly,
  close,
};
