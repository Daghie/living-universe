#!/usr/bin/env node
"use strict";

/**
 * prune-xeve-receipts.js  (offline maintenance command)
 *
 * Bring an existing world's X-Eve receipts ledger down to its retention policy
 * in one pass, instead of waiting days for the live scheduler to drain it.
 *
 * A world that ran before retention existed can be holding hundreds of
 * thousands of observed event receipts -- 240,164 of them, 516.7 MB, was the
 * measurement that prompted the policy. The world process loads all of it at
 * boot and keeps it live in its heap, which is what a fifteen-second table load
 * and multi-second tick stalls were queued behind.
 *
 * THE ECONOMY TOTALS ARE NOT LOST. This drives the runtime's own
 * `pruneReceipts`, which folds each receipt into the persisted observation
 * aggregate before deleting its row, so the panel's "what has the economy done"
 * numbers come out the same on the far side -- and the script proves that by
 * rebuilding them from the durable image before it reports success.
 * Reimplementing the policy here would be a second policy to keep in step;
 * there is deliberately only one, and even --dry-run runs the real thing
 * against an in-memory copy rather than describing it.
 *
 *   node tools/Maintenance/prune-xeve-receipts.js --dry-run
 *   node tools/Maintenance/prune-xeve-receipts.js
 *   node tools/Maintenance/prune-xeve-receipts.js --max-rows 60000 --max-age-hours 168
 *   node tools/Maintenance/prune-xeve-receipts.js --vacuum
 *
 * --dry-run claims the passive `reader` role, which opens SQLite read-only,
 * takes no journal lease and recovers nobody's outbox. It is safe to run
 * against a world that is being played.
 *
 * EVERY OTHER MODE NEEDS THE SERVER STOPPED AND A FRESH BACKUP TAKEN --
 * docs/RUNNING.md § Backups. They claim `maintenance`, because the store
 * refuses `standalone` outside an attested test store.
 *
 * --vacuum is a pass of its own -- it prunes nothing and opens no GameStore,
 * because releasing the pages means flipping the journal mode and SQLite wants
 * the database to itself for that. Run it after a prune: SQLite keeps freed
 * pages for reuse otherwise, so a 1.1 GB file does not shrink on deletes alone.
 * It rewrites the whole database and wants room for a second copy beside it
 * while it does.
 */

const path = require("path");

const REPO_ROOT = path.join(__dirname, "..", "..");
const TABLE_NAME = "xEveRuntime";

function parseArguments(argv) {
  const options = { dryRun: false, vacuum: false, maxRows: null, maxAgeHours: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run") {
      options.dryRun = true;
    } else if (argument === "--vacuum") {
      options.vacuum = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--max-rows" || argument === "--max-age-hours") {
      const value = Number(argv[index + 1]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${argument} needs a positive number`);
      }
      if (argument === "--max-rows") options.maxRows = Math.trunc(value);
      else options.maxAgeHours = Math.trunc(value);
      index += 1;
    } else {
      throw new Error(`unrecognised argument: ${argument}`);
    }
  }
  if (options.dryRun && options.vacuum) {
    throw new Error("--vacuum rewrites the database, so it cannot be combined with --dry-run");
  }
  if (options.vacuum && (options.maxRows !== null || options.maxAgeHours !== null)) {
    throw new Error("--vacuum is a pass of its own and prunes nothing, so a policy override does nothing");
  }
  return options;
}

const USAGE = [
  "Usage: node tools/Maintenance/prune-xeve-receipts.js [options]",
  "",
  "  --dry-run             Report what would be pruned. Read-only; safe while playing.",
  "  --vacuum              Prune nothing; rewrite the database to release pages a prune freed.",
  "  --max-rows N          Override xEveReceiptMaxRows for this run.",
  "  --max-age-hours N     Override xEveReceiptMaxAgeHours for this run.",
  "",
  "Anything other than --dry-run needs the game server stopped and a fresh backup.",
  "",
].join("\n");

// The process role decides whether SQLite opens read-only, and it has to be set
// before anything can import the gameStore transitively -- so the arguments are
// parsed before the first require of any game module.
const OPTIONS = (() => {
  try {
    return parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    process.exit(1);
  }
})();

if (OPTIONS.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

if (!process.env.EVEJS_GAMESTORE_DATA_DIR) {
  process.env.EVEJS_GAMESTORE_DATA_DIR = path.join(
    REPO_ROOT,
    "_local",
    "gameStore",
    "data",
  );
}
process.env.EVEJS_GAMESTORE_OWNER_ROLE = OPTIONS.dryRun ? "reader" : "maintenance";
// Requiring the X-Eve runtime must not start a world or a scheduler; this
// drives the prune by hand.
process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";

const XEVE_PATH = path.join(REPO_ROOT, "server", "src", "services", "xEve");

function requireSuccess(result, operation) {
  if (!result || result.success !== true) {
    const error = new Error(
      `${operation} failed: ${result && (result.errorMsg || result.code) || "unknown error"}`,
    );
    error.code = result && (result.code || result.errorMsg) ||
      "XEVE_RECEIPT_PRUNE_OPERATION_FAILED";
    throw error;
  }
  return result;
}

function formatBytes(bytes) {
  const megabytes = bytes / (1024 * 1024);
  return megabytes >= 1024
    ? `${(megabytes / 1024).toFixed(2)} GB`
    : `${megabytes.toFixed(1)} MB`;
}

function measureReceiptBytes(receipts) {
  let bytes = 0;
  for (const receipt of receipts) {
    bytes += Buffer.byteLength(JSON.stringify(receipt), "utf8");
  }
  return bytes;
}

/** Run the policy to a standstill, reporting what it took. */
function drain(runtime) {
  let pruned = 0;
  let announced = 0;
  for (;;) {
    const pass = runtime.pruneReceipts(Date.now(), { budgetMs: 1_000 });
    requireSuccess(pass, "prune X-Eve receipts");
    if (pass.data.prunedReceipts === 0) return pruned;
    pruned += pass.data.prunedReceipts;
    if (pruned - announced >= 20_000) {
      announced = pruned;
      process.stdout.write(`  pruned ${pruned}...\n`);
    }
  }
}

/**
 * A state store that reads the real one and swallows every write.
 *
 * This is what lets --dry-run run the actual policy rather than a description
 * of it. Copying the collection into createMemoryRepository was the obvious
 * approach and does not work: it deep-clones its seed through JSON, and 518 MB
 * of receipts is past V8's maximum string length. Shadowing costs one Set.
 */
function createDryRunStateStore(liveStore) {
  const removed = new Set();
  let observationState = liveStore.getObservationState();
  return {
    getObservationState: () => observationState,
    saveObservationState(state) {
      observationState = state;
      return { success: true };
    },
    getReceipt: (operationID) => (
      removed.has(operationID) ? null : liveStore.getReceipt(operationID)
    ),
    removeReceipt(operationID) {
      removed.add(operationID);
      return { success: true };
    },
    listReceipts: () => liveStore.listReceipts()
      .filter((receipt) => !removed.has(receipt.operationID)),
    countReceipts: () => liveStore.countReceipts() - removed.size,
    getWorkOrder: (workOrderID) => liveStore.getWorkOrder(workOrderID),
    listWorkOrders: () => liveStore.listWorkOrders(),
    getInboxMessage: (messageID) => liveStore.getInboxMessage(messageID),
    getMeta: () => liveStore.getMeta(),
  };
}

function buildRuntime(XEveRuntime, stateStore, config) {
  return new XEveRuntime({
    options: {
      enabled: true,
      // A generous slice. This is an offline pass rather than a scheduler pass,
      // so the only bound that matters is the batch ceiling in pruneReceipts.
      schedulerBudgetMs: 10,
      receiptMaxRows: OPTIONS.maxRows == null ? config.xEveReceiptMaxRows : OPTIONS.maxRows,
      receiptMaxAgeHours: OPTIONS.maxAgeHours == null
        ? config.xEveReceiptMaxAgeHours
        : OPTIONS.maxAgeHours,
    },
    stateStore,
  });
}

// Its own pass, with no GameStore behind it. Releasing the pages means flipping
// the journal mode, and SQLite refuses that while any other connection is open
// on the database -- including one this process opened and shut down, because a
// GameStore shutdown does not close the underlying handle.
function vacuumOnly() {
  const fs = require("fs");
  const Database = require(path.join(REPO_ROOT, "server", "node_modules", "better-sqlite3"));
  const databasePath = path.resolve(process.env.EVEJS_GAMESTORE_DATA_DIR, "..", "gamestore.sqlite");
  const before = fs.statSync(databasePath).size;
  process.stdout.write("Vacuuming; this rewrites the whole database.\n");
  const handle = new Database(databasePath);
  try {
    // No GameStore here, so this pass asks itself whether the world still waits for LU's migrate.
    require(path.join(REPO_ROOT, "server", "src", "_secondary", "luWorldLevelGate")).assertWorldLevelBeforeUpgrade(handle);
    // VACUUM in WAL mode rebuilds the page image but never truncates the main
    // file below its high-water mark -- a checkpoint is not a truncation, so a
    // 1.1 GB file whose live pages now fit in 190 MB stays 1.1 GB on disk.
    // Dropping to the rollback journal for the rewrite is what frees the tail;
    // the file goes back to WAL before the server sees it again.
    try {
      handle.pragma("journal_mode = delete");
    } catch (error) {
      const locked = new Error(
        "could not take the database exclusively -- something else has it open. " +
        "Stop the game server and the market server and try again.",
        { cause: error },
      );
      locked.code = "XEVE_RECEIPT_VACUUM_DATABASE_BUSY";
      throw locked;
    }
    handle.exec("VACUUM");
    handle.pragma("journal_mode = WAL");
  } finally {
    handle.close();
  }
  process.stdout.write(
    `Database file ${formatBytes(before)} -> ${formatBytes(fs.statSync(databasePath).size)}.\n`,
  );
}

async function main() {
  if (OPTIONS.vacuum) {
    vacuumOnly();
    return;
  }
  const config = require(path.join(REPO_ROOT, "server", "src", "config"));
  if (typeof config.initializeConfigFiles === "function") {
    config.initializeConfigFiles();
  }
  const { XEveRuntime, RECEIPT_IDENTITY_FLOOR_ROWS } = require(
    path.join(XEVE_PATH, "xEveRuntime"),
  );
  const { createStateStore } = require(path.join(XEVE_PATH, "xEveState"));
  const { getObservationSnapshot } = require(path.join(XEVE_PATH, "xEveObservation"));

  let database = null;
  let failure = null;
  const report = { dryRun: OPTIONS.dryRun };
  try {
    database = require(path.join(REPO_ROOT, "server", "src", "gameStore"));
    if (!OPTIONS.dryRun) {
      database.acquirePersistenceOwnerLease({ recover: true });
    }

    const liveStore = createStateStore();
    if (!OPTIONS.dryRun) {
      requireSuccess(liveStore.ensureInitialized(Date.now()), "initialise X-Eve state");
    }
    const receiptsBefore = liveStore.listReceipts();
    report.receiptsBefore = receiptsBefore.length;
    report.receiptBytesBefore = measureReceiptBytes(receiptsBefore);

    if (OPTIONS.dryRun) {
      const shadow = createDryRunStateStore(liveStore);
      const runtime = buildRuntime(XEveRuntime, shadow, config);
      runtime._rebuildObservation(receiptsBefore);
      report.observedEventsBefore = getObservationSnapshot(runtime.observation).observedEvents;
      report.maxRows = runtime.options.receiptMaxRows;
      report.maxAgeHours = runtime.options.receiptMaxAgeMs / 3_600_000;
      report.identityFloorRows = RECEIPT_IDENTITY_FLOOR_ROWS;
      report.pruned = drain(runtime);
      report.retained = runtime.getRetentionStatus().retainedReceipts;
      // Measured on the rows that would survive, without listing the whole
      // collection a second time.
      const survivors = new Set(
        runtime.receiptRing.slice(runtime.receiptRingHead)
          .filter(Boolean)
          .map((entry) => entry.operationID),
      );
      const retainedReceipts = receiptsBefore.filter(
        (receipt) => survivors.has(receipt.operationID),
      );
      report.receiptBytesAfter = measureReceiptBytes(retainedReceipts);

      // Rebuild the totals the way the next boot would -- the shadow aggregate
      // plus the rows that would survive -- rather than asserting they cannot
      // have moved. This is the check the whole policy rests on, so a dry run
      // that skipped it would be reporting the one thing it did not test.
      const reopened = buildRuntime(XEveRuntime, shadow, config);
      reopened._rebuildObservation(retainedReceipts);
      report.observedEventsAfter = getObservationSnapshot(reopened.observation).observedEvents;
      if (report.observedEventsAfter !== report.observedEventsBefore) {
        const error = new Error(
          `observed events would move from ${report.observedEventsBefore} ` +
          `to ${report.observedEventsAfter}`,
        );
        error.code = "XEVE_RECEIPT_PRUNE_TOTALS_MOVED";
        throw error;
      }
    } else {
      const runtime = buildRuntime(XEveRuntime, liveStore, config);
      runtime._rebuildObservation(receiptsBefore);
      const totalsBefore = getObservationSnapshot(runtime.observation);
      report.observedEventsBefore = totalsBefore.observedEvents;
      report.maxRows = runtime.options.receiptMaxRows;
      report.maxAgeHours = runtime.options.receiptMaxAgeMs / 3_600_000;
      report.identityFloorRows = RECEIPT_IDENTITY_FLOOR_ROWS;

      report.pruned = drain(runtime);
      report.retained = runtime.getRetentionStatus().retainedReceipts;
      requireSuccess(database.flushTablesSync([TABLE_NAME]), "flush X-Eve state");

      // Prove the durable image, not the cache. A prune that only happened in
      // memory would report a clean run and be back on the next boot.
      const persisted = requireSuccess(
        database.readPersisted(TABLE_NAME, "/"),
        "read back X-Eve state",
      ).data;
      const durableReceipts = Object.keys(
        (persisted && persisted.receiptsByOperationID) || {},
      ).length;
      if (durableReceipts !== report.retained) {
        const error = new Error(
          `durable receipts (${durableReceipts}) disagree with the retained count (${report.retained})`,
        );
        error.code = "XEVE_RECEIPT_PRUNE_DURABLE_VERIFICATION_FAILED";
        throw error;
      }
      if (report.pruned > 0 && !(persisted && persisted.observation)) {
        const error = new Error("the pruned observation aggregate was not persisted");
        error.code = "XEVE_RECEIPT_PRUNE_AGGREGATE_MISSING";
        throw error;
      }

      // The point of the exercise: rebuilding from the aggregate plus the rows
      // that survived has to reach the totals the panel showed before.
      const reopened = buildRuntime(XEveRuntime, createStateStore(), config);
      const receiptsAfter = liveStore.listReceipts();
      reopened._rebuildObservation(receiptsAfter);
      const totalsAfter = getObservationSnapshot(reopened.observation);
      if (totalsAfter.observedEvents !== totalsBefore.observedEvents) {
        const error = new Error(
          `observed events moved from ${totalsBefore.observedEvents} to ${totalsAfter.observedEvents}`,
        );
        error.code = "XEVE_RECEIPT_PRUNE_TOTALS_MOVED";
        throw error;
      }
      report.observedEventsAfter = totalsAfter.observedEvents;
      report.receiptBytesAfter = measureReceiptBytes(receiptsAfter);
    }
  } catch (error) {
    failure = error;
  } finally {
    if (database) {
      try {
        requireSuccess(await database.shutdown("prune-xeve-receipts"), "GameStore shutdown");
      } catch (shutdownError) {
        if (failure) {
          const combined = new Error(
            `${failure.message}; GameStore shutdown also failed: ${shutdownError.message}`,
            { cause: failure },
          );
          combined.code = failure.code || shutdownError.code;
          failure = combined;
        } else {
          failure = shutdownError;
        }
      }
    }
  }
  if (failure) throw failure;

  const lines = [
    `Policy: ${report.maxRows} rows / ${report.maxAgeHours} hours, ` +
    `identity floor ${report.identityFloorRows} rows.`,
    `${report.dryRun ? "Would prune" : "Pruned"} ${report.pruned} of ` +
    `${report.receiptsBefore} X-Eve receipts; ${report.retained} retained.`,
    `Receipt JSON: ${formatBytes(report.receiptBytesBefore)} -> ` +
    `${formatBytes(report.receiptBytesAfter)}.`,
    `Economy totals unchanged at ${report.observedEventsAfter} observed events.`,
  ];
  if (report.dryRun) {
    lines.push("Nothing was written; the database was open read-only.");
  } else if (report.pruned > 0) {
    lines.push(
      "The database file has not shrunk: SQLite keeps the freed pages for reuse.",
      "Re-run with --vacuum to return them to the filesystem.",
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);

}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exitCode = 1;
});
