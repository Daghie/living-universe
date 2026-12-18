"use strict";

// The durable half of ore custody.
//
// Fleet records, holds, jetcan records and the whole ore ledger used to live in
// process-memory Maps. Stop the server mid-haul and the ore, the manifest and
// the fleet were gone with no write-off: custody had a careful path for a lost
// SHIP and none for a lost PROCESS, and the ledger came back up believing
// nothing had ever been mined.
//
// Two things live here. The first is that ledger, plus the per-entity holdings
// and the delivery receipts, so a restart can settle what it lost instead of
// forgetting it. The second is one row per mining cycle -- entity, target,
// type, requested, actual, sourceBefore, sourceAfter, keyed
// `entity:module:sequence`. That row is what turns "units mined equals units
// delivered" from an in-memory hope into something a query can prove after a
// crash. It is Dhaginator's `law33_c3_mining_transactions` with every IPC
// column removed: no request timers, no SHA-256 pins, no correlation IDs,
// because our planner is in this process and does not need to prove to itself
// that a message arrived.
//
// One gameStore table, per CLAUDE.md -- not a second SQLite file.

const path = require("path");

const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));

const CUSTODY_TABLE = "miningCustodyState";

// A cycle row is small but it is written per cycle per module, so the journal
// is a ring rather than a log. Twenty thousand rows covers roughly a day of a
// busy fleet at a strip miner's cycle time and is what a post-crash query has
// to work with; older rows fall off the front.
const DEFAULT_MAX_CYCLE_ROWS = 20_000;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function getDefaultLogger() {
  return require(path.join(__dirname, "../../utils/logger"));
}

// gameStore paths are slash-separated, so anything that could carry a slash is
// not safe as a segment. Manifest IDs and cycle keys are colon-joined integers
// today; this refuses rather than silently writing to the wrong path if that
// ever stops being true.
function isSafeSegment(value) {
  return /^[A-Za-z0-9_:.-]+$/.test(String(value || ""));
}

function createMiningCustodyStore(options = {}) {
  const repo = options.repo || createTableRepository("service:mining", { strict: true });
  const maxCycleRows = Math.max(
    100,
    toInt(
      options.maxCycleRows,
      toInt(
        require(path.join(__dirname, "../../config")).miningNpcCycleJournalMaxRows,
        DEFAULT_MAX_CYCLE_ROWS,
      ),
    ),
  );
  let log = options.logger || null;

  function getLog() {
    if (!log) log = getDefaultLogger();
    return log;
  }

  let ensured = false;
  function ensureTable() {
    if (ensured) return;
    repo.ensureTable(CUSTODY_TABLE);
    ensured = true;
  }

  function readPath(pathArg, fallback = null) {
    const result = repo.read(CUSTODY_TABLE, pathArg);
    return result && result.success && result.data !== undefined && result.data !== null
      ? result.data
      : fallback;
  }

  function writePath(pathArg, value) {
    ensureTable();
    const result = repo.write(CUSTODY_TABLE, pathArg, cloneValue(value));
    return Boolean(result && result.success === true);
  }

  function removePath(pathArg) {
    ensureTable();
    const result = repo.remove(CUSTODY_TABLE, pathArg);
    return Boolean(result && result.success === true);
  }

  function fenceCorpDelivery() {
    const { handoffFence } = require("../../gameStore/durableHandoff");
    const { getSyncWaitMs } = require("../../_secondary/persistenceSyncBudget");
    const ack = handoffFence(repo, CUSTODY_TABLE, { syncWaitMs: getSyncWaitMs(), caller: "mining.corp-delivery" });
    return ack.success && ack.durable;
  }

  const returnHolding = require("../../_secondary/capsuleerRecovery/miningSafeReturns").createMiningSafeReturns({
    read: readPath, write: writePath, remove: removePath,
    fenceCorpDelivery,
    flush() {
      if (repo.flushTableSync(CUSTODY_TABLE, { caller: "mining.custody" })?.success !== true) throw Error("SAFE_RETURN_MINING_FENCE_FAILED");
    },
  });

  // ── The ledger, the holdings and the receipts ──────────────────────

  function saveLedger(snapshot) {
    return writePath("/ledger", snapshot || {});
  }

  function saveRecoveredCorpExtraction(holdingID, holdings, ledger) {
    ensureTable();
    const loaded = repo.read(CUSTODY_TABLE, "/");
    if (!loaded?.success) return false;
    // Edit the two localized rows together on the main thread. Keeping the
    // root reference avoids copying every other hull's hold for each laser.
    const snapshot = loaded.data;
    const previousLedger = snapshot.ledger;
    const previousHoldings = snapshot.holdingsByEntityID;
    const entries = previousHoldings || {};
    const previous = entries[holdingID];
    const nextHold = cloneValue(holdings);
    const nextLedger = cloneValue(ledger);
    let saved = false;
    try {
      snapshot.holdingsByEntityID = entries;
      entries[holdingID] = nextHold;
      snapshot.ledger = nextLedger;
      saved = repo.write(CUSTODY_TABLE, "/", snapshot, {
        knownChangedPaths: ["/ledger", "/holdingsByEntityID/" + holdingID],
      })?.success === true;
      return saved;
    } finally {
      if (!saved) {
        if (previous === undefined) delete entries[holdingID];
        else entries[holdingID] = previous;
        if (previousHoldings === undefined) delete snapshot.holdingsByEntityID;
        if (previousLedger === undefined) delete snapshot.ledger;
        else snapshot.ledger = previousLedger;
      }
    }
  }

  function saveHolding(entityID, holdings) {
    const key = String(toInt(entityID, 0));
    if (key === "0") return false;
    return writePath(`/holdingsByEntityID/${key}`, holdings || {});
  }

  function removeHolding(entityID) {
    const key = String(toInt(entityID, 0));
    if (key === "0") return false;
    return removePath(`/holdingsByEntityID/${key}`);
  }

  // Item 23: ore taken from a member pilot's own can, until the op credits it.
  function saveExternalReceipt(key, receipt) {
    const segment = String(key || "");
    if (!isSafeSegment(segment)) return false;
    return writePath(`/externalReceiptsByKey/${segment}`, receipt);
  }

  function removeExternalReceipt(key) {
    const segment = String(key || "");
    if (!isSafeSegment(segment)) return false;
    return removePath(`/externalReceiptsByKey/${segment}`);
  }

  function saveDelivery(delivery) {
    const manifestID = String(delivery && delivery.manifestID || "");
    if (!isSafeSegment(manifestID)) return false;
    writePath("/meta/nextManifestSerial", toInt(delivery.serial, 0) + 1);
    return writePath(`/deliveriesByManifestID/${manifestID}`, delivery);
  }

  function removeDelivery(manifestID) {
    const key = String(manifestID || "");
    if (!isSafeSegment(key)) return false;
    return removePath(`/deliveriesByManifestID/${key}`);
  }

  function load() {
    // An unreadable receipt index cannot authorize treating old cargo as lost.
    function readSnapshot(pathArg, fallback) {
      const result = repo.read(CUSTODY_TABLE, pathArg);
      if (result?.success) return result.data ?? fallback;
      if (["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result?.errorMsg)) return fallback;
      throw new Error(result?.errorMsg || "MINING_CUSTODY_READ_FAILED");
    }
    const ledger = readSnapshot("/ledger", null);
    const holdingsByEntityID = readSnapshot("/holdingsByEntityID", {});
    const deliveriesByManifestID = readSnapshot("/deliveriesByManifestID", {});
    const externalReceipts = readSnapshot("/externalReceiptsByKey", {});
    const deliveries = Object.values(deliveriesByManifestID)
      .filter((entry) => entry && entry.manifestID)
      .sort((left, right) => toInt(left.serial, 0) - toInt(right.serial, 0));
    if (!ledger && deliveries.length <= 0 && Object.keys(holdingsByEntityID).length <= 0 &&
        Object.keys(externalReceipts).length <= 0) {
      return null;
    }
    return {
      ledger: ledger || {},
      holdingsByEntityID,
      deliveries,
      externalReceipts,
      nextManifestSerial: toInt(readSnapshot("/meta/nextManifestSerial", 1), 1),
    };
  }

  function clear() {
    removePath("/ledger");
    removePath("/holdingsByEntityID");
    removePath("/deliveriesByManifestID");
    removePath("/externalReceiptsByKey");
    removePath("/cyclesByKey");
    removePath("/meta");
    cycleKeyRing.length = 0;
    return true;
  }

  // ── The cycle journal ──────────────────────────────────────────────

  // Insert order, in memory, so the ring can be pruned without reading the
  // whole table back on every cycle. Seeded from disk on first use.
  const cycleKeyRing = [];
  let cycleRingSeeded = false;

  function seedCycleRing() {
    if (cycleRingSeeded) return;
    cycleRingSeeded = true;
    const rows = readPath("/cyclesByKey", {}) || {};
    cycleKeyRing.push(
      ...Object.keys(rows).sort((left, right) => (
        toFiniteNumber(rows[left] && rows[left].cycleAtMs, 0) -
        toFiniteNumber(rows[right] && rows[right].cycleAtMs, 0)
      )),
    );
  }

  /**
   * One row per cycle. `key` is `entity:module:sequence`, which is what makes a
   * replayed cycle recognisable rather than a second row: our cycle had no key
   * at all before this, so a crash could not be told from a duplicate.
   *
   * The three assertions are Dhaginator's, and they are recorded rather than
   * thrown. His commit throws on a mismatch because his is a research harness
   * running one mission at a time; ours is inside the 100 ms tick, where an
   * accounting discrepancy must become a query and a log line, not an outage.
   */
  function recordCycle(row = {}) {
    const key = String(row.key || "");
    if (!isSafeSegment(key)) return { success: false, errorMsg: "CYCLE_KEY_INVALID" };
    seedCycleRing();

    const sourceBefore = toInt(row.sourceBefore, 0);
    const sourceAfter = toInt(row.sourceAfter, 0);
    const normalQuantity = toInt(row.normalQuantity, 0);
    const wastedQuantity = toInt(row.wastedQuantity, 0);
    const criticalQuantity = toInt(row.criticalQuantity, 0);
    const transferredQuantity = toInt(row.transferredQuantity, 0);

    // The belt gave up exactly what the cycle took plus what it wasted. The
    // clamp is because remainingQuantity floors at zero: a cycle that finishes
    // a roid legitimately depletes less than it asked for.
    const expectedDepletion = Math.min(sourceBefore, normalQuantity + wastedQuantity);
    const depletionHolds = (sourceBefore - sourceAfter) === expectedDepletion;
    // What entered the hold is the normal yield plus the critical bonus, and
    // nothing else. Ours applied the delta and checked neither of these.
    const transferHolds = transferredQuantity === (normalQuantity + criticalQuantity);

    const record = {
      key,
      entityID: toInt(row.entityID, 0),
      moduleID: toInt(row.moduleID, 0),
      sequence: toInt(row.sequence, 0),
      targetID: toInt(row.targetID, 0),
      typeID: toInt(row.typeID, 0),
      requestedQuantity: toInt(row.requestedQuantity, 0),
      transferredQuantity,
      normalQuantity,
      criticalQuantity,
      wastedQuantity,
      sourceBefore,
      sourceAfter,
      availableVolumeM3: toFiniteNumber(row.availableVolumeM3, 0),
      capacityM3: toFiniteNumber(row.capacityM3, 0),
      depletionHolds,
      transferHolds,
      cycleAtMs: toInt(row.cycleAtMs, Date.now()),
    };

    if (!depletionHolds || !transferHolds) {
      getLog().warn(
        `[MiningCustody] cycle ${key} failed an accounting assertion: ` +
        `depletion ${sourceBefore}-${sourceAfter}=${sourceBefore - sourceAfter} ` +
        `expected ${expectedDepletion}; ` +
        `transferred ${transferredQuantity} expected ${normalQuantity + criticalQuantity}`,
      );
    }

    if (!writePath(`/cyclesByKey/${key}`, record)) {
      return { success: false, errorMsg: "CYCLE_WRITE_FAILED" };
    }
    cycleKeyRing.push(key);
    while (cycleKeyRing.length > maxCycleRows) {
      removePath(`/cyclesByKey/${cycleKeyRing.shift()}`);
    }
    return { success: true, data: record };
  }

  function getCycle(key) {
    const normalized = String(key || "");
    if (!isSafeSegment(normalized)) return null;
    return readPath(`/cyclesByKey/${normalized}`, null);
  }

  // Newest first, because the question a crash asks is "what was the last thing
  // that happened", not "what was the first".
  function listCycles(limit = 100) {
    const rows = readPath("/cyclesByKey", {}) || {};
    return Object.values(rows)
      .filter(Boolean)
      .sort((left, right) => toInt(right.cycleAtMs, 0) - toInt(left.cycleAtMs, 0))
      .slice(0, Math.max(1, toInt(limit, 100)));
  }

  // The audit the journal exists for: every cycle whose arithmetic did not add
  // up. An empty list is the answer you want.
  function listFailedAssertions(limit = 100) {
    const rows = readPath("/cyclesByKey", {}) || {};
    return Object.values(rows)
      .filter((row) => row && (row.depletionHolds === false || row.transferHolds === false))
      .sort((left, right) => toInt(right.cycleAtMs, 0) - toInt(left.cycleAtMs, 0))
      .slice(0, Math.max(1, toInt(limit, 100)));
  }

  return {
    CUSTODY_TABLE,
    fenceCorpDelivery,
    returnHolding,
    clear,
    getCycle,
    listCycles,
    listFailedAssertions,
    load,
    recordCycle,
    removeDelivery,
    removeExternalReceipt,
    removeHolding,
    saveDelivery,
    saveExternalReceipt,
    saveHolding,
    saveRecoveredCorpExtraction,
    saveLedger,
  };
}

let defaultStore = null;
function getDefaultMiningCustodyStore() {
  if (!defaultStore) defaultStore = createMiningCustodyStore();
  return defaultStore;
}

module.exports = {
  CUSTODY_TABLE,
  DEFAULT_MAX_CYCLE_ROWS,
  createMiningCustodyStore,
  getDefaultMiningCustodyStore,
  _testing: {
    isSafeSegment,
  },
};
