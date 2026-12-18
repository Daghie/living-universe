"use strict";

const path = require("node:path");

// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "service:account"; reads pass through unrestricted.
// The repository's processRole reads the store's _processRole; the raw gameStore
// exports only that name, so binding it directly left OWNS_TABLE false in the
// wallet process (it read the empty mirror, and seedOwnedRecords could overwrite
// saved balances).
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("service:account", { strict: true });
const persistenceRoles = require(path.join(
  __dirname,
  "../../gameStore/persistenceRoles",
));

const TABLE_NAME = "walletAuthorityState";

// Only the wallet authority process owns walletAuthorityState. Other processes read their
// in-memory copy of it (walletAuthorityMirror.js), which the wallet process keeps current: the
// mission reward startup heal in `world` decides from those receipts whether a payout leg already
// committed. Nothing reads the saved table; it is only the game's save.
//
// The wallet process never reads the game's tables either. The game sends it each character and
// corporation it has not seen yet, from the game's memory (seedOwnedRecords), before the command
// that needs it.
const walletAuthorityMirror = require(path.join(__dirname, "./walletAuthorityMirror"));
const OWNS_TABLE = persistenceRoles.roleMayMutateTable(
  database.processRole,
  TABLE_NAME,
);
const CHARACTER_FIELDS = Object.freeze([
  "balance",
  "aurBalance",
  "plexBalance",
  "balanceChange",
  "walletJournal",
  "marketTransactions",
  "plexVaultTransactions",
  "walletOperationReceipts",
  "nodeGraphWalletReceipts",
  "incursionWalletReceipts",
  "observatoryFlashpointWalletReceipts",
  "freelanceWalletReceipts",
  "contractWalletReceipts",
  "campaignWalletReceipts",
  "discoveryWalletReceipts",
  "achievementWalletReceipts",
  "walletAuthorityReceipts",
]);

function cloneValue(value) {
  if (value === undefined || value === null) {
    return value;
  }
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function normalizeOwnerID(value) {
  const ownerID = Math.trunc(Number(value) || 0);
  return ownerID > 0 ? ownerID : 0;
}

function characterKey(characterID) {
  return `character:${normalizeOwnerID(characterID)}`;
}

function corporationKey(corporationID) {
  return `corporation:${normalizeOwnerID(corporationID)}`;
}

/**
 * Read one path out of walletAuthorityState: the owner reads its own memory, every other
 * process its copy (walletAuthorityMirror). An absent record reads as null, the safe direction:
 * a missing receipt makes the heal replay the leg, and replays are keyed by commandID, so the
 * authority returns the committed result instead of paying twice.
 */
function readOwnedPath(pth) {
  if (OWNS_TABLE) {
    database.ensureTable(TABLE_NAME);
    return database.read(TABLE_NAME, pth);
  }
  return walletAuthorityMirror.read(pth);
}

function readOwnedRecord(key) {
  const result = readOwnedPath(`/${key}`);
  return result && result.success ? cloneValue(result.data) : null;
}

function listOwnedRecords() {
  const result = readOwnedPath("/");
  const table = result && result.success && result.data &&
    typeof result.data === "object" && !Array.isArray(result.data)
    ? result.data
    : {};
  return Object.values(table).map((record) => cloneValue(record));
}

// LU: the LIVE root of the table (the store's own cached object, not a copy),
// for the wallet worker's boot receipt trim
// (corpWalletReceiptTrim.trimOwnedCorporations), which looks at every
// corporation row and clones only the rows it trims, through
// updateCorporationRuntime; listOwnedRecords would clone every row first.
// READ ONLY: an edit to what this returns changes the cache with no write, is
// lost at restart, and trips the test lanes' lost-write detector.
function peekOwnedTableUnsafe() {
  const result = readOwnedPath("/");
  return result && result.success && result.data &&
    typeof result.data === "object" && !Array.isArray(result.data)
    ? result.data
    : null;
}

function writeOwnedRecord(key, record) {
  database.ensureTable(TABLE_NAME);
  const detached = cloneValue(record);
  const result = database.write(TABLE_NAME, `/${key}`, detached);
  return result && result.success
    ? { success: true, data: detached }
    : { success: false, errorMsg: result && result.errorMsg || "WRITE_ERROR" };
}

// The wallet fields of a character the game holds in memory: what the wallet process starts a new
// character's record from.
function buildCharacterSeed(characterID, characterRecord) {
  if (!characterRecord || typeof characterRecord !== "object") return null;
  const record = { characterID: normalizeOwnerID(characterID) };
  for (const field of CHARACTER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(characterRecord, field)) {
      record[field] = cloneValue(characterRecord[field]);
    }
  }
  return record;
}

// The wallet of a corporation the game holds in memory (corporationRuntime).
function buildCorporationSeed(corporationID, corporationRuntime) {
  if (!corporationRuntime || typeof corporationRuntime !== "object") return null;
  return {
    corporationID: normalizeOwnerID(corporationID),
    wallet: cloneValue(corporationRuntime.wallet || { divisions: {} }),
  };
}

// Owners the game sent; a record the wallet already has is kept as it is. Returns the keys
// written.
function seedOwnedRecords({ characters = [], corporations = [] } = {}) {
  const written = [];
  for (const [key, record] of [
    ...characters.map((record) => [characterKey(record && record.characterID), record]),
    ...corporations.map((record) => [corporationKey(record && record.corporationID), record]),
  ]) {
    if (key.endsWith(":0") || !record || readOwnedRecord(key)) continue;
    const result = writeOwnedRecord(key, record);
    if (result.success) written.push(key);
  }
  return written;
}

function getCharacterRecord(characterID) {
  const ownerID = normalizeOwnerID(characterID);
  if (!ownerID) {
    return null;
  }
  return readOwnedRecord(characterKey(ownerID));
}

function updateCharacterRecord(characterID, updater) {
  const current = getCharacterRecord(characterID);
  if (!current) {
    return { success: false, errorMsg: "CHARACTER_NOT_FOUND" };
  }
  const next = typeof updater === "function"
    ? updater(cloneValue(current))
    : updater;
  return writeOwnedRecord(characterKey(characterID), {
    ...cloneValue(next || current),
    characterID: normalizeOwnerID(characterID),
  });
}

function getCorporationRuntime(corporationID) {
  const ownerID = normalizeOwnerID(corporationID);
  if (!ownerID) {
    return null;
  }
  return readOwnedRecord(corporationKey(ownerID));
}

function updateCorporationRuntime(corporationID, updater) {
  const current = getCorporationRuntime(corporationID);
  if (!current) {
    return { success: false, errorMsg: "CORPORATION_NOT_FOUND" };
  }
  const next = typeof updater === "function"
    ? updater(cloneValue(current)) || current
    : current;
  return writeOwnedRecord(corporationKey(corporationID), {
    ...cloneValue(next),
    corporationID: normalizeOwnerID(corporationID),
  });
}

// Every record with its key, for the wallet process's start snapshot.
function listOwnedEntries() {
  const result = readOwnedPath("/");
  const table = result && result.success && result.data && typeof result.data === "object" ? result.data : {};
  return Object.entries(table).map(([key, record]) => ({ key, record: cloneValue(record) }));
}

// LU: the corp wallet receipt trim's boot pass flushes the rows it trimmed
// through the owner, once, before the wallet reports READY.
function flushSync() {
  return database.flushTableSync(TABLE_NAME);
}

module.exports = {
  TABLE_NAME,
  flushSync,
  buildCharacterSeed,
  buildCorporationSeed,
  characterKey,
  corporationKey,
  getCharacterRecord,
  listOwnedEntries,
  seedOwnedRecords,
  getCorporationRuntime,
  listOwnedRecords,
  peekOwnedTableUnsafe,
  updateCharacterRecord,
  updateCorporationRuntime,
};
