"use strict";

const {
  cloneValue,
} = require("../../../common/clone");
const {
  toFiniteNumber,
} = require("../../../common/numbers");

const path = require("path");

const database = require(path.join(__dirname, "../../../gameStore"));
const { noteLocationDogmaChanged } = require(path.join(__dirname, "../../character/locationDogmaVersion"));

const CHARACTER_EXPERT_SYSTEMS_TABLE = "characterExpertSystems";

let expertSystemMutationVersion = 1;
const characterCache = new Map();

// Expiry timer. An install runs out by the clock with nothing written, and the
// cached skill maps (skillState.getCachedCharacterSkillMap) key on
// expertSystemMutationVersion. Upstream's durable expiry job
// (expertSystemExpiryScheduler) removes an expired install through
// removeCharacterExpertSystem at expiresAt + 25 ms, and that write moves the
// version; until it runs (those 25 ms plus any scheduler or event-loop lag, or
// for ever where no durable scheduler is bound) the maps keep the expired
// skills. This timer closes that window. One per-process timer sits at the earliest future
// expiresAtMs (modelled on boosterRuntime's expiry timer): when it fires it
// moves the version once, stamps every character whose install just ran out,
// and re-arms for the next one. It is re-armed on every write and on the first
// read (installs persisted over a restart). unref()'d: it never keeps the
// process alive.
const MAX_TIMER_DELAY_MS = 2147483647;
let expiryTimer = null;
let expiryTimerAtMs = Infinity;
let expiryScannedToMs = 0;
let expiryTimerArmedOnce = false;

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function forEachInstallEntry(table, visit) {
  for (const [characterKey, characterState] of Object.entries(table)) {
    // Keys like _campaignInstallReceipts are not characters.
    if (characterKey.startsWith("_") || !characterState || typeof characterState !== "object") {
      continue;
    }
    for (const entry of Object.values(characterState)) {
      visit(toInt(characterKey, 0), toFiniteNumber(entry && entry.expiresAtMs, 0));
    }
  }
}

function armExpiryTimer(table) {
  const firstArm = !expiryTimerArmedOnce;
  expiryTimerArmedOnce = true;
  const nowMs = Date.now();
  let earliestMs = Infinity;
  // Installs that ran out in (scannedTo, now] and are not stamped yet: the
  // timer may not have fired (event-loop lag), and this arm is about to move
  // scannedTo past them, so stamp them here. Installs already expired when the
  // process first reads the table are not stamped: nothing cached predates them.
  const expired = new Set();
  forEachInstallEntry(table, (characterID, expiresAtMs) => {
    if (expiresAtMs > nowMs && expiresAtMs < earliestMs) {
      earliestMs = expiresAtMs;
    }
    if (!firstArm && characterID > 0 && expiresAtMs > expiryScannedToMs && expiresAtMs <= nowMs) {
      expired.add(characterID);
    }
  });
  expiryScannedToMs = nowMs;
  for (const characterID of expired) {
    noteLocationDogmaChanged(characterID);
  }
  if (expiryTimer && expiryTimerAtMs === earliestMs) {
    return;
  }
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
  expiryTimerAtMs = earliestMs;
  if (!Number.isFinite(earliestMs)) {
    return;
  }
  expiryTimer = setTimeout(
    onExpiryTimer,
    Math.min(Math.max(0, earliestMs - nowMs), MAX_TIMER_DELAY_MS),
  );
  if (expiryTimer && typeof expiryTimer.unref === "function") {
    expiryTimer.unref();
  }
}

function onExpiryTimer() {
  expiryTimer = null;
  const dueMs = expiryTimerAtMs;
  expiryTimerAtMs = Infinity;
  const nowMs = Date.now();
  const table = readStateTable();
  // A delay past Node's maximum timer delay fires early: wait again.
  if (nowMs < dueMs) {
    armExpiryTimer(table);
    return;
  }
  // The version moves first, then the re-arm stamps every character whose
  // install ran out since the last scan.
  expertSystemMutationVersion += 1;
  armExpiryTimer(table);
}

function readStateTable() {
  const result = database.read(CHARACTER_EXPERT_SYSTEMS_TABLE, "/");
  if (!result.success || !result.data || typeof result.data !== "object") {
    return {};
  }
  return result.data;
}

// For writers that change the table without writeStateTable (a character
// deletion removing its path directly): re-read the table and re-arm.
function rearmExpertSystemExpiryTimer() {
  armExpiryTimer(readStateTable());
}

function writeStateTable(stateTable) {
  const result = database.write(CHARACTER_EXPERT_SYSTEMS_TABLE, "/", stateTable);
  if (result && result.success) {
    expertSystemMutationVersion += 1;
    characterCache.clear();
    armExpiryTimer(stateTable);
  }
  return result;
}

function normalizeInstallEntry(characterID, rawEntry, fallbackTypeID = 0) {
  const typeID = toInt(rawEntry && rawEntry.typeID, fallbackTypeID);
  if (typeID <= 0) {
    return null;
  }
  const installedAtMs = Math.max(
    0,
    toFiniteNumber(rawEntry && rawEntry.installedAtMs, Date.now()),
  );
  const expiresAtMs = Math.max(
    installedAtMs,
    toFiniteNumber(rawEntry && rawEntry.expiresAtMs, installedAtMs),
  );

  return {
    characterID: toInt(characterID, 0),
    typeID,
    installedAtMs: Math.trunc(installedAtMs),
    expiresAtMs: Math.trunc(expiresAtMs),
    sourceItemID: toInt(rawEntry && rawEntry.sourceItemID, 0) || null,
    grantReason: String(rawEntry && rawEntry.grantReason || "unknown"),
    updatedAtMs: Math.max(0, toFiniteNumber(rawEntry && rawEntry.updatedAtMs, Date.now())),
  };
}

function normalizeCharacterState(characterID, rawState = {}) {
  const normalized = {};
  const source =
    rawState && typeof rawState === "object" && !Array.isArray(rawState)
      ? rawState
      : {};

  for (const [rawTypeID, rawEntry] of Object.entries(source)) {
    const entry = normalizeInstallEntry(characterID, rawEntry, rawTypeID);
    if (entry) {
      normalized[String(entry.typeID)] = entry;
    }
  }

  return normalized;
}

function getCharacterExpertSystemState(characterID, options = {}) {
  const numericCharacterID = toInt(characterID, 0);
  if (numericCharacterID <= 0) {
    return {};
  }

  if (!options.refresh && characterCache.has(numericCharacterID)) {
    return cloneValue(characterCache.get(numericCharacterID));
  }

  const table = readStateTable();
  if (!expiryTimerArmedOnce) {
    armExpiryTimer(table);
  }
  const normalized = normalizeCharacterState(
    numericCharacterID,
    table[String(numericCharacterID)] || {},
  );
  characterCache.set(numericCharacterID, normalized);
  return cloneValue(normalized);
}

function setCharacterExpertSystemState(characterID, nextState) {
  const numericCharacterID = toInt(characterID, 0);
  if (numericCharacterID <= 0) {
    return { success: false, errorMsg: "INVALID_CHARACTER" };
  }

  const table = readStateTable();
  const normalized = normalizeCharacterState(numericCharacterID, nextState);
  table[String(numericCharacterID)] = normalized;
  const writeResult = writeStateTable(table);
  // The character's skills (and so his fitting snapshots) change with his
  // install list. Every install, removal, clear and expiry removal comes here.
  if (writeResult && writeResult.success) {
    noteLocationDogmaChanged(numericCharacterID);
  }
  if (!writeResult || !writeResult.success) {
    return {
      success: false,
      errorMsg: writeResult && writeResult.errorMsg
        ? writeResult.errorMsg
        : "WRITE_ERROR",
    };
  }

  return { success: true, data: cloneValue(normalized) };
}

function getCharacterExpertSystemEntries(characterID, options = {}) {
  const nowMs = Math.max(0, toFiniteNumber(options.nowMs, Date.now()));
  const includeExpired = Boolean(options.includeExpired);
  const pruneExpired = options.pruneExpired === true;
  const state = getCharacterExpertSystemState(characterID, {
    refresh: Boolean(options.refresh),
  });
  const entries = Object.values(state)
    .map((entry) => cloneValue(entry))
    .sort((left, right) => left.typeID - right.typeID);
  const activeEntries = entries.filter((entry) => entry.expiresAtMs > nowMs);

  if (pruneExpired && activeEntries.length !== entries.length) {
    const nextState = Object.fromEntries(
      activeEntries.map((entry) => [String(entry.typeID), entry]),
    );
    setCharacterExpertSystemState(characterID, nextState);
  }

  return includeExpired ? entries : activeEntries;
}

function getCampaignInstallReceipt(id) {
  return cloneValue(readStateTable()._campaignInstallReceipts?.[id] || null);
}
function upsertCharacterExpertSystemOnce(characterID, installEntry, receipt) {
  const table = readStateTable(), existing = table._campaignInstallReceipts?.[receipt.id];
  if (existing && existing.fingerprint !== receipt.fingerprint) return { success: false, errorMsg: "IDEMPOTENCY_KEY_REUSED" };
  if (!existing) {
    const normalized = normalizeInstallEntry(characterID, installEntry, installEntry.typeID);
    if (!normalized || !/^campaign:[a-f0-9]{64}$/.test(receipt.id)) return { success: false, errorMsg: "INVALID_CAMPAIGN_INSTALL" };
    if (Object.keys(table._campaignInstallReceipts || {}).length >= 8192) return { success: false, errorMsg: "CAMPAIGN_EXPERT_RECEIPT_LIMIT" };
    table[String(characterID)] = { ...(table[String(characterID)] || {}), [String(installEntry.typeID)]: normalized };
    table._campaignInstallReceipts = { ...(table._campaignInstallReceipts || {}),
      [receipt.id]: { fingerprint: receipt.fingerprint, installEntry: normalized } };
    const written = writeStateTable(table);
    if (!written.success) return written;
    noteLocationDogmaChanged(toInt(characterID, 0));
  }
  // LU: the install and its receipt are on disk before the grant is answered.
  return require("../../../_secondary/tableSaveFence")
    .saved(CHARACTER_EXPERT_SYSTEMS_TABLE, { success: true, duplicate: Boolean(existing) });
}
function upsertCharacterExpertSystem(characterID, installEntry) {
  const numericCharacterID = toInt(characterID, 0);
  const normalizedEntry = normalizeInstallEntry(
    numericCharacterID,
    installEntry,
    installEntry && installEntry.typeID,
  );
  if (numericCharacterID <= 0 || !normalizedEntry) {
    return { success: false, errorMsg: "INVALID_EXPERT_SYSTEM_INSTALL" };
  }

  const state = getCharacterExpertSystemState(numericCharacterID, { refresh: true });
  state[String(normalizedEntry.typeID)] = normalizedEntry;
  return setCharacterExpertSystemState(numericCharacterID, state);
}

function removeCharacterExpertSystem(characterID, typeID) {
  const numericCharacterID = toInt(characterID, 0);
  const numericTypeID = toInt(typeID, 0);
  if (numericCharacterID <= 0 || numericTypeID <= 0) {
    return { success: false, errorMsg: "INVALID_EXPERT_SYSTEM_INSTALL" };
  }

  const state = getCharacterExpertSystemState(numericCharacterID, { refresh: true });
  const removedEntry = state[String(numericTypeID)] || null;
  if (!removedEntry) {
    return { success: true, removed: false, data: null };
  }
  delete state[String(numericTypeID)];
  const writeResult = setCharacterExpertSystemState(numericCharacterID, state);
  return {
    ...writeResult,
    removed: Boolean(writeResult && writeResult.success),
    data: cloneValue(removedEntry),
  };
}

function clearCharacterExpertSystems(characterID) {
  const previousState = getCharacterExpertSystemState(characterID, { refresh: true });
  const writeResult = setCharacterExpertSystemState(characterID, {});
  return {
    ...writeResult,
    previousEntries: Object.values(previousState).map((entry) => cloneValue(entry)),
  };
}

function getExpertSystemMutationVersion() {
  return expertSystemMutationVersion;
}

function resetExpertSystemStateForTests() {
  characterCache.clear();
  expertSystemMutationVersion += 1;
}

module.exports = {
  getCampaignInstallReceipt,
  upsertCharacterExpertSystemOnce,
  CHARACTER_EXPERT_SYSTEMS_TABLE,
  clearCharacterExpertSystems,
  getCharacterExpertSystemEntries,
  getCharacterExpertSystemState,
  getExpertSystemMutationVersion,
  rearmExpertSystemExpiryTimer,
  removeCharacterExpertSystem,
  resetExpertSystemStateForTests,
  setCharacterExpertSystemState,
  upsertCharacterExpertSystem,
};
