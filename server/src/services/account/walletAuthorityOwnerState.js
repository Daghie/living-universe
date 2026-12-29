"use strict";

const path = require("node:path");

const database = require(path.join(__dirname, "../../gameStore"));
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
// Chosen once, at load. Exported so the receipt ledger (walletAuthorityReceiptState.js) can answer
// its questions from the game's wallet copy's receipt index in the processes that read the copy.
const OWNS_TABLE = persistenceRoles.roleMayMutateTable(
  database._processRole,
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

// The stored record itself, not a copy: see the peek readers below.
function peekOwnedRecord(key) {
  const result = readOwnedPath(`/${key}`);
  return result && result.success ? result.data ?? null : null;
}

// The table object of the answer: in the wallet process the store's cached table, in other
// processes a new object holding the copy's frozen records.
function peekOwnedTable() {
  const result = readOwnedPath("/");
  return result && result.success && result.data &&
    typeof result.data === "object" && !Array.isArray(result.data)
    ? result.data
    : {};
}

function readOwnedRecord(key) {
  return cloneValue(peekOwnedRecord(key));
}

function listOwnedRecords() {
  return Object.values(peekOwnedTable()).map((record) => cloneValue(record));
}

// Stores `record` as it is: the caller hands over an object nothing else holds. The result carries
// no record, so holding it gives no way to change the stored one.
function writeOwnedRecord(key, record) {
  database.ensureTable(TABLE_NAME);
  const result = database.write(TABLE_NAME, `/${key}`, record);
  return result && result.success
    ? { success: true }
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
    if (key.endsWith(":0") || !record || peekOwnedRecord(key)) continue;
    // The seed is the sender's own object: store a copy of it.
    const result = writeOwnedRecord(key, cloneValue(record));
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

// An update copies the current record once (getCharacterRecord) and hands that private copy to
// the updater. What the updater returns is stored as written, stamped with the owner ID. An
// updater that returns nothing has its changes to the copy dropped: the record as it is in the
// store is written again unchanged, stamped with the owner ID, and not copied. The store's entry
// is replaced, not edited, so a record read through a peek reader before the update stays as it
// was. The result is `{ success: true }` or `{ success: false, errorMsg }`: no caller reads the
// written record from it, and holding it gives no way to change the stored one.
function updateCharacterRecord(characterID, updater) {
  const current = getCharacterRecord(characterID);
  if (!current) {
    return { success: false, errorMsg: "CHARACTER_NOT_FOUND" };
  }
  // A value in place of an updater is the caller's own object: store a copy of it.
  const next = typeof updater === "function"
    ? updater(current)
    : cloneValue(updater);
  return writeOwnedRecord(characterKey(characterID), {
    ...(next || peekCharacterRecord(characterID)),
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

// Non-copying, READ-ONLY views of the owner records, named after characterState's
// peekCharacterRecord. getCharacterRecord, getCorporationRuntime and listOwnedRecords deep-copy
// whole records, and a corporation's record carries up to 1,024 receipts plus its transaction
// history; read-only callers (receipt lookups, the startup sequence watermarks) paid that copy on
// every question. These return the record by reference instead, on purpose: in the game process
// the game's wallet copy's frozen record (walletAuthorityMirror.js; the same object on every read
// until a newer record arrives), in the wallet process the game store's cached record, neither
// copied nor frozen. Callers MUST NOT change what they return; a caller that changes a record
// uses the getX readers, which hand back a private copy. An absent owner reads as null.
function peekCharacterRecord(characterID) {
  const ownerID = normalizeOwnerID(characterID);
  return ownerID ? peekOwnedRecord(characterKey(ownerID)) : null;
}

function peekCorporationRuntime(corporationID) {
  const ownerID = normalizeOwnerID(corporationID);
  return ownerID ? peekOwnedRecord(corporationKey(ownerID)) : null;
}

// Every owner record, read-only and not copied, as peekCharacterRecord.
function peekOwnedRecords() {
  return Object.values(peekOwnedTable());
}

// As updateCharacterRecord. A value in place of an updater is ignored: the current record is
// stored again.
function updateCorporationRuntime(corporationID, updater) {
  const current = getCorporationRuntime(corporationID);
  if (!current) {
    return { success: false, errorMsg: "CORPORATION_NOT_FOUND" };
  }
  const next = typeof updater === "function" ? updater(current) : null;
  return writeOwnedRecord(corporationKey(corporationID), {
    ...(next || peekCorporationRuntime(corporationID)),
    corporationID: normalizeOwnerID(corporationID),
  });
}

// Every record with its key, each the caller's own copy.
function listOwnedEntries() {
  return peekOwnedEntries().map(({ key, record }) => ({ key, record: cloneValue(record) }));
}

// Every record with its key, read-only and not copied, as peekCharacterRecord: for the wallet
// process's start snapshot, which serialises the records on their way to the game.
function peekOwnedEntries() {
  return Object.entries(peekOwnedTable()).map(([key, record]) => ({ key, record }));
}

// LU: the wallet worker's own fence (_secondary/walletCommitFence.js, corpWalletReceiptTrim).
function flushSync() {
  return database.flushTableSync(TABLE_NAME);
}

module.exports = {
  OWNS_TABLE,
  TABLE_NAME,
  buildCharacterSeed,
  buildCorporationSeed,
  characterKey,
  corporationKey,
  getCharacterRecord,
  listOwnedEntries,
  seedOwnedRecords,
  getCorporationRuntime,
  listOwnedRecords,
  peekCharacterRecord,
  peekCorporationRuntime,
  peekOwnedEntries,
  peekOwnedRecords,
  peekOwnedTableUnsafe: peekOwnedTable, // LU: the live root for the boot receipt trim, READ ONLY
  flushSync,
  updateCharacterRecord,
  updateCorporationRuntime,
};
