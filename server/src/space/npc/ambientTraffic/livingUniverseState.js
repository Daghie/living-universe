"use strict";

// The NPC population, stored as one SQLite row per actor, flight and encounter.
//
// The in-space owner supplies the actual repository and resolves the territory
// hosting plan. Offline update inspection uses the shared layout directly.

const path = require("path");

// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "in-space"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../../gameStore/tableRepository"));
const database = createTableRepository("in-space", { strict: true });
const log = require(path.join(__dirname, "../../../utils/logger"));

const {
  TABLE_NAME, ROOT_PATH, SCHEMA_VERSION, STORAGE_SCHEMA_VERSION, ROW_SPLIT_REVISION,
  CORPORATE_TERRITORIES_KEY, LEGACY_META_PATH, V2_PATHS, COLLECTION_SPECS,
  buildDefaultState, buildMetaV2, buildRoamingV2,
  normalizeState: normalizeStoredState, createStorage: createPopulationStorage,
} = require("./livingUniverseStorage");

// A plan saved before the empire hosting rule carries its 10,970-grant expansion.
// Reading it replaces that with the rule, which livingEmpireHosting only does when
// every hosting answer on this map stays the same; the next metadata write saves
// the smaller form. Already-compact plans come back as the same object.
let hostingWorld = null;
function compactTerritories(audit) {
  const empireHosting = require(path.join(__dirname, "livingEmpireHosting"));
  hostingWorld ||= require(path.join(__dirname, "../../worldData"));
  const rules = empireHosting.compact(audit.rules, hostingWorld);
  return rules === audit.rules ? audit : { ...audit, rules };
}

function normalizeState(rawState) {
  return normalizeStoredState(rawState, compactTerritories);
}

function createStorage(storageDatabase, storageLog) {
  return createPopulationStorage(storageDatabase, storageLog, normalizeState);
}

const splitStorage = createStorage(database, log);

function readState() {
  const snapshot = splitStorage.readSnapshot(ROOT_PATH);
  if (snapshot.source === "refused") {
    // A save torn between two row layouts. Building a world from defaults would let the next save
    // overwrite the real one: the population does not start (and writes nothing).
    const error = new Error(`LIVING_UNIVERSE_ROW_SPLIT_TORN: ${snapshot.reason}`);
    error.code = "LIVING_UNIVERSE_ROW_SPLIT_TORN";
    throw error;
  }
  if (snapshot.source === "v2") return snapshot.state;
  return snapshot.state ? normalizeState(snapshot.state) : buildDefaultState();
}

function writeState(state, options = {}) {
  pendingFlush = null;
  return splitStorage.writeState(state, options, ROOT_PATH);
}

// One already-stored flight row, without the snapshot pass writeState makes (see
// splitStorage.writeStoredEntityRow). `success: false` means use writeState.
function writeStoredFlight(flight) {
  return splitStorage.writeStoredEntityRow("flights", flight && flight.flightID, flight);
}

function removeState() {
  return splitStorage.removeSnapshot(ROOT_PATH);
}

function getPersistenceStatus() {
  return splitStorage.getPersistenceStatus();
}

// Durable on return by default: a handoff blocked behind the worker's in-flight
// batch pays for the synchronous reconcile (startup, migration, tests).
// Tick-path checkpoints pass { queue: true }: they wait behind the worker
// without reconciling on the tick thread. Success still means every staged row
// is in the durable journal. Pending is deliberately unsuccessful: loss/clone/
// stock callers must retry their existing fenced transition before proceeding.
let pendingFlush = null;
function flushDurably(options = {}) {
  pendingFlush = null;
  const queue = options.queue === true;
  if (typeof database.flushTableAsync === "function") {
    // #272: the journal epoch the staged rows wait past (see journalEpoch). b24: the mark.
    const epoch = journalMark();
    const handoff = database.flushTableAsync(TABLE_NAME, queue ? { queue: true } : undefined);
    if (handoff) {
      if (queue && handoff.success === true && (handoff.blocked === true || handoff.pendingDirty === true)) {
        pendingFlush = { ...handoff, success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING",
          completion: database.waitForTableFlush?.(TABLE_NAME), epoch };
        return pendingFlush;
      }
      pendingFlush = null;
      // Not queued: only a handoff the worker fully took is durable; a blocked one
      // pays for the synchronous reconcile below, as before.
      if (handoff.success === true && handoff.blocked !== true && handoff.pendingDirty !== true) {
        return splitStorage.markFlushResult(handoff);
      }
    }
  }
  // b24: a caller label only names the fence in the slow-wait WARN; the wait is unchanged.
  // #430: syncWaitMs (resumable tick-path callers only) takes the wait from the shared bounded
  // budget; a wait that runs out answers pending (FLUSH_PENDING), the batch stays queued.
  let syncOptions = typeof options.caller === "string" ? { caller: options.caller } : undefined;
  if (Number.isFinite(options.syncWaitMs)) syncOptions = { ...syncOptions, syncWaitMs: options.syncWaitMs };
  return splitStorage.markFlushResult(database.flushTableSync(TABLE_NAME, syncOptions));
}

// #272: completed diffs of this table so far, or null without the API. Rows
// written before a pending flush are in the journal once this has moved past
// the pending result's epoch, even while later writes keep the table dirty.
function journalEpoch() {
  const epoch = database.getTableJournalEpoch?.(TABLE_NAME);
  return Number.isFinite(epoch) ? epoch : null;
}

// b24 epoch-ack window: what a pending fence stores. It counts batches already taken (an
// older in-flight batch included), so only a batch taken after the staged writes moves
// journalEpoch() past it.
function journalMark() {
  const mark = typeof database.getTableJournalMark === "function"
    ? database.getTableJournalMark(TABLE_NAME) : database.getTableJournalEpoch?.(TABLE_NAME);
  return Number.isFinite(mark) ? mark : null;
}

// Hand the staged batch to the persistence journal without reconciling the
// batch the persistence worker is already holding.
//
// A synchronous reconciliation used to wait on the only thread that runs
// game logic. On a played world the wait reached several seconds,
// which stalls the space tick and times the LU-Monitor bridge out along with
// it. A caller whose rows are reconstructible -- because the record that
// rebuilds them is durable in another table, and the operation they replay is
// idempotent -- wants this instead.
//
// A handoff arriving while a batch is in flight leaves the rows dirty for the
// next debounce, so it is reported as durable only when it actually landed.
function flushHandoff() {
  if (typeof database.flushTableAsync !== "function") return flushDurably({ caller: "lu.handoff-fallback" });
  const result = database.flushTableAsync(TABLE_NAME);
  if (!result) return flushDurably({ caller: "lu.handoff-fallback" });
  return result.blocked === true ? result : splitStorage.markFlushResult(result);
}

function suspendPersistence(reason) {
  return database.suspendTableFlush(TABLE_NAME, reason);
}

// Where the persisted territory plan lives, as one string, for a caller holding
// its own repository handle. Deriving it rather than writing it out is what keeps
// a row rename a compile-time move instead of a silent `undefined`.
const CORPORATE_TERRITORIES_PATH = `${V2_PATHS.territories}/${CORPORATE_TERRITORIES_KEY}`;

// Read that plan through any repository the caller already owns. The state module
// does not lend out its own strict in-space handle for this: the reader is the
// corporation stock ledger, which has its own, and reads pass through either.
function readPersistedCorporateTerritories(repo, table = TABLE_NAME) {
  const current = repo.read(table, CORPORATE_TERRITORIES_PATH);
  if (current && current.success === true) return current.data ?? null;
  // A save from before layout 2 still has the plan inside the meta row until its first save.
  return repo.read(table, `${LEGACY_META_PATH}/${CORPORATE_TERRITORIES_KEY}`)?.data ?? null;
}

module.exports = {
  CORPORATE_TERRITORIES_PATH,
  SCHEMA_VERSION,
  STORAGE_SCHEMA_VERSION,
  ROW_SPLIT_REVISION,
  V2_PATHS,
  buildDefaultState,
  readPersistedCorporateTerritories,
  writeStoredFlight,
  flushDurably,
  journalEpoch,
  journalMark,
  getPendingFlush: () => pendingFlush,
  flushHandoff,
  getPersistenceStatus,
  readState,
  removeState,
  suspendPersistence,
  writeState,
  _testing: {
    createStorage,
    COLLECTION_SPECS,
    V2_PATHS,
    assembleV2State: (components) => splitStorage.assembleState(components),
    buildMetaV2,
    buildRoamingV2,
    buildWritePlan: (state, options, currentV2, legacy) =>
      splitStorage._internals.buildWritePlan(state, options, currentV2, legacy),
    inspectV2Snapshot: (options) => splitStorage.inspectSnapshot(options),
    normalizeIDIterable: (value, optionName) =>
      splitStorage.normalizeIDIterable(value, optionName),
    normalizeState,
    readLegacySnapshot: () => splitStorage.readLegacySnapshot(ROOT_PATH),
    readV2Components: () => splitStorage.readComponents(),
    validateCollection: (collection, spec) =>
      splitStorage.validateCollection(collection, spec),
    validateEntityKey: (entityKey) => splitStorage.validateEntityKey(entityKey),
    validateV2Components: (components, options) =>
      splitStorage.validateComponents(components, options),
  },
};
