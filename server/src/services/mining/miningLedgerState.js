"use strict";

const { cloneValue: walkCloneValue } = require("../../common/clone");
const path = require("path");

const config = require(path.join(__dirname, "../../config"));
const database = require(path.join(__dirname, "../../gameStore"));
// Phase 0 / 0.C: mining ledger state via an ownership-scoped repository.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const repo = createTableRepository("service:mining", { strict: true });
const {
  currentFileTime,
  normalizeBigInt,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  getStructureByID,
} = require(path.join(__dirname, "../structure/structureState"));

// Format 2 stores each extraction as its own row (`events/<key>`), a small
// header per observer and a lifetime ore total per pilot. Format 1 kept every
// pilot's and observer's whole history in one row, so each new extraction
// rewrote that history; a format 1 table is converted once when it is loaded.
const MINING_LEDGER_TABLE = "miningLedger";
const LEDGER_VERSION = 2;
const LEDGER_RETENTION_DAYS = 90;
const LEDGER_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const LEDGER_PRUNE_BUSY_INTERVAL_MS = 60 * 1000;
const PRUNE_ROW_LIMIT = 4096;
const FILETIME_TICKS_PER_MS = 10000n;
const FILETIME_EPOCH_OFFSET = 116444736000000000n;
const HOUR_TICKS = 60n * 60n * 1000n * FILETIME_TICKS_PER_MS;
const LEDGER_RETENTION_TICKS = BigInt(LEDGER_RETENTION_DAYS) * 24n * HOUR_TICKS;
const EXTRACTION_ID_PATTERN = /^[a-zA-Z0-9:._-]{1,160}$/;

let ledgerTableCache = null;
// In-memory indexes over `events`. Each Set holds the cached entry objects.
const eventsByCharacter = new Map();
const eventsByObserver = new Map();
const eventKeysByHour = new Map();
let ledgerMutationVersion = 0;
let nextPruneAtMs = 0;
const characterLogCache = new Map();
const observerLogCache = new Map();
const observerHeaderCache = new Map();
let lastVisibilityCacheSecond = -1;
let nowFileTimeOverride = null;

// Mining-ledger visibility is wall-clock based in production. The harness
// drives game time much faster than wall time, so keep a scoped override here
// rather than advancing process-wide Date.now(), which owns the persistence
// lease.
function currentMiningLedgerFileTime() {
  if (typeof nowFileTimeOverride === "function") {
    try {
      const override = nowFileTimeOverride();
      if (override !== null && override !== undefined) {
        return BigInt(override);
      }
    } catch (_error) {
      // ignored: a bad test clock must not change production ledger timing.
    }
  }
  return currentFileTime();
}

function setNowFileTimeOverride(fn) {
  nowFileTimeOverride = typeof fn === "function" ? fn : null;
}

function resetNowFileTimeOverride() {
  nowFileTimeOverride = null;
}

function cloneValue(value) {
  return value === undefined ? JSON.parse(JSON.stringify(value)) : walkCloneValue(value);
}

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function normalizePositiveInteger(value, fallback = 0) {
  const numeric = toInt(value, fallback);
  return numeric > 0 ? numeric : fallback;
}

function normalizeFiletimeString(value, fallback = null) {
  const normalized = normalizeBigInt(value, fallback === null ? currentMiningLedgerFileTime() : fallback);
  return normalized > 0n ? normalized.toString() : currentMiningLedgerFileTime().toString();
}

function filetimeFromUnixMs(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return currentMiningLedgerFileTime();
  }
  return BigInt(Math.trunc(numeric)) * FILETIME_TICKS_PER_MS + FILETIME_EPOCH_OFFSET;
}

function filetimeToUnixMs(value, fallback = Date.now()) {
  const normalized = normalizeBigInt(value, -1n);
  if (normalized <= FILETIME_EPOCH_OFFSET) {
    return fallback;
  }
  return Number((normalized - FILETIME_EPOCH_OFFSET) / FILETIME_TICKS_PER_MS);
}

function coerceEventDateMs(value, fallback = Date.now()) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  const normalized = normalizeBigInt(value, -1n);
  if (normalized > FILETIME_EPOCH_OFFSET) {
    return filetimeToUnixMs(normalized, fallback);
  }
  return fallback;
}

function normalizeDelayMs(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return Math.max(0, fallback);
  }
  return Math.max(0, Math.trunc(numeric));
}

function resolveCharacterLedgerDelayMs() {
  return normalizeDelayMs(config.miningCharacterLedgerDelayMs, 0);
}

function resolveObserverLedgerDelayMs() {
  return normalizeDelayMs(config.miningObserverLedgerDelayMs, 0);
}

function buildVisibleAfterFiletime(eventDate, delayMs = 0) {
  const normalizedDelayMs = normalizeDelayMs(delayMs, 0);
  const eventMs = coerceEventDateMs(eventDate);
  return filetimeFromUnixMs(eventMs + normalizedDelayMs).toString();
}

function getVisibilityCacheSecond(nowFiletime = currentMiningLedgerFileTime()) {
  const numericNowMs = filetimeToUnixMs(nowFiletime);
  const cacheSecond = Math.max(0, Math.trunc(numericNowMs / 1000));
  if (cacheSecond !== lastVisibilityCacheSecond) {
    characterLogCache.clear();
    observerLogCache.clear();
    observerHeaderCache.clear();
    lastVisibilityCacheSecond = cacheSecond;
  }
  return cacheSecond;
}

function buildDefaultMiningLedgerTable() {
  return {
    _meta: {
      version: LEDGER_VERSION,
      nextEntryID: 1,
      lastPrunedAtFiletime: null,
    },
    events: {},
    observerHeaders: {},
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ensureTableShape(table) {
  const nextTable = isPlainObject(table) ? table : buildDefaultMiningLedgerTable();
  nextTable._meta = isPlainObject(nextTable._meta) ? nextTable._meta : {};
  nextTable._meta.nextEntryID = Math.max(
    1,
    normalizePositiveInteger(nextTable._meta.nextEntryID, 1),
  );
  nextTable._meta.lastPrunedAtFiletime =
    nextTable._meta.lastPrunedAtFiletime || null;
  for (const group of ["events", "observerHeaders"]) {
    if (!isPlainObject(nextTable[group])) nextTable[group] = {};
  }
  return nextTable;
}

function entryDate(entry) {
  return normalizeBigInt(entry && entry.eventDate, 0n);
}

function addToIndex(index, key, value) {
  let values = index.get(key);
  if (!values) {
    values = new Set();
    index.set(key, values);
  }
  values.add(value);
}

function removeFromIndex(index, key, value) {
  const values = index.get(key);
  if (!values) return;
  values.delete(value);
  if (!values.size) index.delete(key);
}

function indexEvent(key, entry) {
  addToIndex(eventsByCharacter, String(entry.characterID), entry);
  if (entry.observerItemID > 0) addToIndex(eventsByObserver, String(entry.observerItemID), entry);
  addToIndex(eventKeysByHour, entryDate(entry) / HOUR_TICKS, key);
}

function unindexEvent(key, entry) {
  removeFromIndex(eventsByCharacter, String(entry.characterID), entry);
  if (entry.observerItemID > 0) removeFromIndex(eventsByObserver, String(entry.observerItemID), entry);
  removeFromIndex(eventKeysByHour, entryDate(entry) / HOUR_TICKS, key);
}

function clearIndexes() {
  eventsByCharacter.clear();
  eventsByObserver.clear();
  eventKeysByHour.clear();
}

function clearComputedCaches() {
  characterLogCache.clear();
  observerLogCache.clear();
  observerHeaderCache.clear();
  lastVisibilityCacheSecond = -1;
}

function bumpLedgerMutationVersion() {
  ledgerMutationVersion += 1;
  clearComputedCaches();
}

function clearMiningLedgerCaches() {
  ledgerTableCache = null;
  clearIndexes();
  ledgerMutationVersion = 0;
  nextPruneAtMs = 0;
  clearComputedCaches();
}

// Applies a set of row changes to the cached table and stages them as one
// GameStore write, so an extraction, its ID and the pilot's lifetime total
// reach the outbox together. A change with no `group` is a top-level row, and
// a change without `value` deletes its row. The cache is shared by reference,
// so a refused write puts every touched row back.
function writeLedgerRows(table, changes) {
  const previous = changes.map(({ group, key }) => {
    const rows = group ? table[group] : table;
    return { rows, key, had: Object.prototype.hasOwnProperty.call(rows, key), value: rows[key] };
  });
  const knownChangedPaths = changes.map(({ group, key }) => (group ? `/${group}/${key}` : `/${key}`));
  let written = null;
  try {
    changes.forEach(({ value }, index) => {
      const { rows, key } = previous[index];
      if (value === undefined) delete rows[key];
      else rows[key] = value;
    });
    written = repo.write(MINING_LEDGER_TABLE, "/", table, { knownChangedPaths });
    return written;
  } finally {
    if (!written || !written.success) {
      for (const { rows, key, had, value } of [...previous].reverse()) {
        if (had) rows[key] = value;
        else delete rows[key];
      }
    }
  }
}

function legacyEntries(bucket) {
  return isPlainObject(bucket) && Array.isArray(bucket.entries) ? bucket.entries : [];
}

// Converts a format 1 table: every retained extraction becomes an event row
// keyed by its entry ID (the copy in an observer's history is the same event)
// and each observer keeps its header. The old history rows are deleted in the
// same write, so a crash before the flush leaves the format 1 table intact.
function legacyFormatChanges(table) {
  const characters = isPlainObject(table.characters) ? table.characters : {};
  const observers = isPlainObject(table.observers) ? table.observers : {};
  if (table._meta.version === LEDGER_VERSION && !Object.keys(characters).length && !Object.keys(observers).length) {
    return [];
  }
  const changes = [];
  const byEntryID = new Map();
  const withoutID = [];
  for (const bucketMap of [characters, observers]) {
    for (const bucket of Object.values(bucketMap)) {
      for (const raw of legacyEntries(bucket)) {
        const entry = normalizeLedgerEntry(raw);
        if (entry.characterID <= 0 || entry.typeID <= 0) continue;
        if (entry.entryID <= 0) {
          withoutID.push(entry);
          continue;
        }
        if (!byEntryID.has(entry.entryID)) byEntryID.set(entry.entryID, entry);
      }
    }
  }
  let nextEntryID = table._meta.nextEntryID;
  for (const entry of byEntryID.values()) nextEntryID = Math.max(nextEntryID, entry.entryID + 1);
  // An entry that never had an ID gets one now.
  for (const entry of withoutID) {
    entry.entryID = nextEntryID;
    nextEntryID += 1;
    byEntryID.set(entry.entryID, entry);
  }
  for (const entry of byEntryID.values()) {
    const key = String(entry.entryID);
    if (!table.events[key]) changes.push({ group: "events", key, value: entry });
  }
  for (const [observerID, bucket] of Object.entries(observers)) {
    if (!table.observerHeaders[observerID]) {
      changes.push({ group: "observerHeaders", key: observerID, value: normalizeObserverHeader(observerID, bucket) });
    }
  }
  for (const key of Object.keys(characters)) changes.push({ group: "characters", key });
  for (const key of Object.keys(observers)) changes.push({ group: "observers", key });
  changes.push({ key: "_meta", value: { ...table._meta, version: LEDGER_VERSION, nextEntryID } });
  return changes;
}

function upgradeLegacyFormat(table) {
  const changes = legacyFormatChanges(table);
  if (!changes.length) return;
  if (!database.mayMutateTable(MINING_LEDGER_TABLE)) {
    // A reader that may not write converts its own copy only.
    for (const { group, key, value } of changes) {
      const rows = group ? table[group] : table;
      if (value === undefined) delete rows[key];
      else rows[key] = value;
    }
    return;
  }
  const written = writeLedgerRows(table, changes);
  if (!written || !written.success) {
    throw new Error((written && written.errorMsg) || "MINING_LEDGER_FORMAT_UPGRADE_FAILED");
  }
}

function ensureMiningLedgerTable() {
  if (ledgerTableCache) {
    return ledgerTableCache;
  }

  const readResult = repo.read(MINING_LEDGER_TABLE, "/");
  const normalizedTable = ensureTableShape(
    readResult && readResult.success ? readResult.data : null,
  );
  if (!readResult || !readResult.success) {
    repo.write(MINING_LEDGER_TABLE, "/", normalizedTable);
  }
  upgradeLegacyFormat(normalizedTable);

  clearIndexes();
  let nextEntryID = normalizedTable._meta.nextEntryID;
  for (const [key, entry] of Object.entries(normalizedTable.events)) {
    indexEvent(key, entry);
    nextEntryID = Math.max(nextEntryID, normalizePositiveInteger(entry.entryID) + 1);
  }
  normalizedTable._meta.nextEntryID = nextEntryID;
  ledgerTableCache = normalizedTable;
  return ledgerTableCache;
}

function normalizeLedgerEntry(entry, overrides = {}) {
  const normalized = {
    entryID: normalizePositiveInteger(
      overrides.entryID ?? entry.entryID,
      0,
    ),
    eventDate: normalizeFiletimeString(
      overrides.eventDate ?? entry.eventDate,
    ),
    characterID: normalizePositiveInteger(
      overrides.characterID ?? entry.characterID,
      0,
    ),
    corporationID: normalizePositiveInteger(
      overrides.corporationID ?? entry.corporationID,
      0,
    ),
    solarSystemID: normalizePositiveInteger(
      overrides.solarSystemID ?? entry.solarSystemID,
      0,
    ),
    typeID: normalizePositiveInteger(overrides.typeID ?? entry.typeID, 0),
    quantity: Math.max(0, toInt(overrides.quantity ?? entry.quantity, 0)),
    quantityWasted: Math.max(
      0,
      toInt(overrides.quantityWasted ?? entry.quantityWasted, 0),
    ),
    quantityCritical: Math.max(
      0,
      toInt(overrides.quantityCritical ?? entry.quantityCritical, 0),
    ),
    shipTypeID: normalizePositiveInteger(
      overrides.shipTypeID ?? entry.shipTypeID,
      0,
    ),
    moduleTypeID: normalizePositiveInteger(
      overrides.moduleTypeID ?? entry.moduleTypeID,
      0,
    ),
    yieldKind: String(
      (overrides.yieldKind ?? entry.yieldKind) || "",
    ).trim().toLowerCase(),
    observerItemID: normalizePositiveInteger(
      overrides.observerItemID ?? entry.observerItemID,
      0,
    ),
    characterVisibleAfter: normalizeFiletimeString(
      overrides.characterVisibleAfter ?? entry.characterVisibleAfter,
      overrides.eventDate ?? entry.eventDate,
    ),
    observerVisibleAfter: normalizeFiletimeString(
      overrides.observerVisibleAfter ?? entry.observerVisibleAfter,
      overrides.eventDate ?? entry.eventDate,
    ),
  };

  return normalized;
}

function normalizeObserverHeader(observerID, header = {}, fallbackCorporationID = 0) {
  const source = isPlainObject(header) ? header : {};
  return {
    itemID: normalizePositiveInteger(source.itemID ?? observerID, 0),
    corporationID: normalizePositiveInteger(
      source.corporationID,
      fallbackCorporationID,
    ),
    solarSystemID: normalizePositiveInteger(source.solarSystemID, 0),
    itemName: String(source.itemName || "").trim(),
  };
}

function compareEntriesDescending(left, right) {
  const leftFiletime = entryDate(left);
  const rightFiletime = entryDate(right);
  if (leftFiletime === rightFiletime) {
    return toInt(right && right.entryID, 0) - toInt(left && left.entryID, 0);
  }
  return rightFiletime > leftFiletime ? 1 : -1;
}

// Visible entries are inside the retention window (pruning runs in batches, so
// an expired row can outlive its cutoff briefly) and, unless hidden entries
// are requested, past their visibility delay.
function historyFilter(nowFiletime, visibilityField, includeHidden) {
  const cutoff = nowFiletime - LEDGER_RETENTION_TICKS;
  return (entry) => entryDate(entry) >= cutoff &&
    (includeHidden === true || normalizeBigInt(entry && entry[visibilityField], 0n) <= nowFiletime);
}

function visibleHistory(indexedEvents, visible) {
  const entries = [];
  for (const entry of indexedEvents || []) {
    if (visible(entry)) entries.push(entry);
  }
  return entries.sort(compareEntriesDescending);
}

function buildObserverDescriptor(observerID, header = null) {
  const numericObserverID = normalizePositiveInteger(observerID, 0);
  const structure = numericObserverID
    ? getStructureByID(numericObserverID, { refresh: false })
    : null;
  const normalizedHeader = normalizeObserverHeader(
    numericObserverID,
    header || {},
    normalizePositiveInteger(
      structure && (structure.ownerCorpID || structure.ownerID),
      0,
    ),
  );
  return {
    itemID: numericObserverID,
    corporationID: normalizedHeader.corporationID,
    solarSystemID: normalizePositiveInteger(
      normalizedHeader.solarSystemID || (structure && structure.solarSystemID),
      0,
    ),
    itemName:
      normalizedHeader.itemName ||
      String(structure && (structure.name || structure.itemName) || `Observer ${numericObserverID}`),
  };
}

// Up to PRUNE_ROW_LIMIT expired event rows, oldest hours first.
function expiredEventRows(table, cutoff) {
  const expired = [];
  const cutoffHour = cutoff / HOUR_TICKS;
  const hours = [...eventKeysByHour.keys()].filter((hour) => hour <= cutoffHour).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const hour of hours) {
    for (const key of eventKeysByHour.get(hour)) {
      const entry = table.events[key];
      if (hour < cutoffHour || entryDate(entry) < cutoff) expired.push([key, entry]);
      if (expired.length === PRUNE_ROW_LIMIT) return expired;
    }
  }
  return expired;
}

// Deletes extractions older than the retention window. Lifetime totals were
// updated in the same write as each extraction, so expiring the extraction
// never needs a durability barrier. An observer's header goes with its last
// extraction.
function maybePruneExpiredEntries(nowFiletime = currentMiningLedgerFileTime(), options = {}) {
  const nowMs = Date.now();
  if (options.force !== true && nextPruneAtMs > nowMs) {
    return false;
  }
  if (!database.mayMutateTable(MINING_LEDGER_TABLE)) {
    nextPruneAtMs = nowMs + LEDGER_PRUNE_INTERVAL_MS;
    return false;
  }

  const table = ensureMiningLedgerTable();
  const now = normalizeBigInt(nowFiletime, currentMiningLedgerFileTime());
  const cutoff = now - LEDGER_RETENTION_TICKS;
  const expired = expiredEventRows(table, cutoff);
  const changes = expired.map(([key]) => ({ group: "events", key }));
  const removedByObserver = new Map();
  for (const [, entry] of expired) {
    if (entry.observerItemID <= 0) continue;
    const key = String(entry.observerItemID);
    removedByObserver.set(key, (removedByObserver.get(key) || 0) + 1);
  }
  for (const [key, removed] of removedByObserver) {
    const remaining = eventsByObserver.get(key);
    if (table.observerHeaders[key] && (remaining ? remaining.size : 0) === removed) {
      changes.push({ group: "observerHeaders", key });
    }
  }

  if (changes.length) {
    const previousPrune = normalizeBigInt(table._meta.lastPrunedAtFiletime, 0n);
    const lastPrunedAtFiletime = (now > previousPrune ? now : previousPrune).toString();
    changes.push({ key: "_meta", value: { ...table._meta, lastPrunedAtFiletime } });
    const written = writeLedgerRows(table, changes);
    if (!written || !written.success) {
      throw new Error((written && written.errorMsg) || "MINING_LEDGER_PRUNE_WRITE_FAILED");
    }
    for (const [key, entry] of expired) unindexEvent(key, entry);
    bumpLedgerMutationVersion();
  }
  nextPruneAtMs = nowMs + (expired.length === PRUNE_ROW_LIMIT ? LEDGER_PRUNE_BUSY_INTERVAL_MS : LEDGER_PRUNE_INTERVAL_MS);
  return changes.length > 0;
}

function sameObserverHeader(left, right) {
  return Boolean(left) && left.itemID === right.itemID && left.corporationID === right.corporationID &&
    left.solarSystemID === right.solarSystemID && left.itemName === right.itemName;
}

// `extractionID` names one mining cycle (ship or drone, module, target and
// cycle boundary). A cycle replayed after recovery returns its existing entry
// instead of recording and counting the ore again.
function recordMiningLedgerEvent(payload = {}) {
  const characterID = normalizePositiveInteger(payload.characterID, 0);
  const corporationID = normalizePositiveInteger(payload.corporationID, 0);
  const typeID = normalizePositiveInteger(payload.typeID, 0);
  const quantity = Math.max(0, toInt(payload.quantity, 0));
  const quantityWasted = Math.max(0, toInt(payload.quantityWasted, 0));
  if (characterID <= 0 || typeID <= 0 || (quantity <= 0 && quantityWasted <= 0)) {
    return {
      success: false,
      errorMsg: "INVALID_EVENT",
    };
  }
  const { extractionID } = payload;
  if (extractionID !== undefined && extractionID !== null &&
      (typeof extractionID !== "string" || !EXTRACTION_ID_PATTERN.test(extractionID))) {
    return { success: false, errorMsg: "INVALID_MINING_EXTRACTION_ID" };
  }
  const extractionKey = extractionID === undefined || extractionID === null ? null : `cycle:${extractionID}`;
  const eventDate = normalizeFiletimeString(
    payload.eventDate || filetimeFromUnixMs(payload.eventDateMs),
  );

  const existingTable = ensureMiningLedgerTable();
  if (extractionKey && existingTable.events[extractionKey]) {
    return { success: true, duplicate: true, data: cloneValue(existingTable.events[extractionKey]) };
  }
  // A cycle older than the last prune's cutoff may already have been counted
  // and then expired. Counting it again would credit its ore twice.
  const lastPruned = normalizeBigInt(existingTable._meta.lastPrunedAtFiletime, 0n);
  if (extractionKey && lastPruned > 0n && normalizeBigInt(eventDate, 0n) < lastPruned - LEDGER_RETENTION_TICKS) {
    return { success: true, duplicate: true, data: null };
  }

  maybePruneExpiredEntries(eventDate);
  const table = ensureMiningLedgerTable();
  const entryID = table._meta.nextEntryID;
  if (!Number.isSafeInteger(entryID + 1)) {
    return { success: false, errorMsg: "MINING_LEDGER_ID_EXHAUSTED" };
  }
  const eventKey = extractionKey || String(entryID);
  const entry = normalizeLedgerEntry(payload, {
    entryID,
    eventDate,
    characterID,
    corporationID,
    typeID,
    quantity,
    quantityWasted,
    characterVisibleAfter: buildVisibleAfterFiletime(
      eventDate,
      resolveCharacterLedgerDelayMs(),
    ),
    observerVisibleAfter: buildVisibleAfterFiletime(
      eventDate,
      resolveObserverLedgerDelayMs(),
    ),
  });

  const changes = [
    { key: "_meta", value: { ...table._meta, nextEntryID: entryID + 1 } },
    { group: "events", key: eventKey, value: entry },
  ];

  if (entry.observerItemID > 0) {
    const key = String(entry.observerItemID);
    const header = normalizeObserverHeader(entry.observerItemID, buildObserverDescriptor(entry.observerItemID, {
      corporationID,
      solarSystemID: entry.solarSystemID,
      itemName: payload.observerItemName,
    }));
    if (!sameObserverHeader(table.observerHeaders[key], header)) {
      changes.push({ group: "observerHeaders", key, value: header });
    }
  }

  const written = writeLedgerRows(table, changes);
  if (!written || !written.success) return written || { success: false, errorMsg: "MINING_LEDGER_WRITE_FAILED" };
  indexEvent(eventKey, entry);
  bumpLedgerMutationVersion();
  return {
    success: true,
    data: cloneValue(entry),
  };
}

function getCharacterMiningLogs(characterID, options = {}) {
  const numericCharacterID = normalizePositiveInteger(characterID, 0);
  if (!numericCharacterID) {
    return [];
  }

  const nowFiletime = normalizeBigInt(
    options.nowFiletime,
    currentMiningLedgerFileTime(),
  );
  const visibilityToken = `${getVisibilityCacheSecond(nowFiletime)}:${options.includeHidden === true}`;
  maybePruneExpiredEntries(nowFiletime);
  const bucketKey = String(numericCharacterID);
  const cacheKey = `${bucketKey}:${visibilityToken}`;
  const cached = characterLogCache.get(cacheKey);
  if (cached && cached.version === ledgerMutationVersion) {
    return cached.entries;
  }

  ensureMiningLedgerTable();
  const visibleEntries = visibleHistory(
    eventsByCharacter.get(bucketKey),
    historyFilter(nowFiletime, "characterVisibleAfter", options.includeHidden),
  );

  characterLogCache.set(cacheKey, {
    version: ledgerMutationVersion,
    entries: visibleEntries,
  });
  return visibleEntries;
}

function getObserverMiningLedger(observerItemID, corporationID = 0, options = {}) {
  const numericObserverID = normalizePositiveInteger(observerItemID, 0);
  const numericCorporationID = normalizePositiveInteger(corporationID, 0);
  if (!numericObserverID) {
    return [];
  }

  const nowFiletime = normalizeBigInt(
    options.nowFiletime,
    currentMiningLedgerFileTime(),
  );
  const visibilityToken = `${getVisibilityCacheSecond(nowFiletime)}:${options.includeHidden === true}`;
  maybePruneExpiredEntries(nowFiletime);
  const cacheKey = `${numericCorporationID}:${numericObserverID}:${visibilityToken}`;
  const cached = observerLogCache.get(cacheKey);
  if (cached && cached.version === ledgerMutationVersion) {
    return cached.entries;
  }

  const table = ensureMiningLedgerTable();
  const key = String(numericObserverID);
  const header = table.observerHeaders[key];
  const visibleEntries = header &&
    (!numericCorporationID || normalizeObserverHeader(numericObserverID, header).corporationID === numericCorporationID)
    ? visibleHistory(eventsByObserver.get(key), historyFilter(nowFiletime, "observerVisibleAfter", options.includeHidden))
    : [];

  observerLogCache.set(cacheKey, {
    version: ledgerMutationVersion,
    entries: visibleEntries,
  });
  return visibleEntries;
}

function listObserverHeadersForCorporation(corporationID, options = {}) {
  const numericCorporationID = normalizePositiveInteger(corporationID, 0);
  if (!numericCorporationID) {
    return [];
  }

  const nowFiletime = normalizeBigInt(
    options.nowFiletime,
    currentMiningLedgerFileTime(),
  );
  const visibilityToken = `${getVisibilityCacheSecond(nowFiletime)}:${options.includeHidden === true}`;
  maybePruneExpiredEntries(nowFiletime);
  const cacheKey = `${numericCorporationID}:${visibilityToken}`;
  const cached = observerHeaderCache.get(cacheKey);
  if (cached && cached.version === ledgerMutationVersion) {
    return cached.headers;
  }

  const table = ensureMiningLedgerTable();
  const visible = historyFilter(nowFiletime, "observerVisibleAfter", options.includeHidden);
  const headers = [...eventsByObserver.entries()]
    .filter(([, entries]) => entries.values().some(visible))
    .map(([observerID]) => buildObserverDescriptor(observerID, table.observerHeaders[observerID]))
    .filter((entry) => entry.corporationID === numericCorporationID)
    .sort(
      (left, right) =>
        String(left.itemName || "").localeCompare(String(right.itemName || "")) ||
        left.itemID - right.itemID,
    );

  observerHeaderCache.set(cacheKey, {
    version: ledgerMutationVersion,
    headers,
  });
  return headers;
}

module.exports = {
  MINING_LEDGER_TABLE,
  LEDGER_RETENTION_DAYS,
  buildVisibleAfterFiletime,
  buildDefaultMiningLedgerTable,
  clearMiningLedgerCaches,
  ensureMiningLedgerTable,
  filetimeFromUnixMs,
  filetimeToUnixMs,
  getCharacterMiningLogs,
  getObserverMiningLedger,
  listObserverHeadersForCorporation,
  maybePruneExpiredEntries,
  recordMiningLedgerEvent,
  _testing: {
    setNowFileTimeOverride,
    resetNowFileTimeOverride,
    PRUNE_ROW_LIMIT,
  },
};
