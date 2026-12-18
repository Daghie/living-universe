"use strict";

// Test-store isolation for node:test processes.
//
// server/src/gameStore/index.js refuses to load inside a node:test process
// unless the process attests that its game store lives in a throwaway
// directory (assertNodeTestIsolationBeforeOpen / verifyNodeTestStoreAttestation).
// The guard names this file as the only legitimate author of that attestation.
// The runner that used to ship it did not survive the 0.12.6 port, so tests
// that transitively touch gameStore -- and anything importing the item type
// registry does -- could not run at all.
//
// Require this module BEFORE any product import. It creates a scratch store
// root under the OS temp directory, writes the attestation the guard checks
// field for field, and points EVEJS_GAMESTORE_DATA_DIR into it. Everything the
// test process persists lands in the scratch directory and is deleted on exit;
// the tree's real _local store cannot be touched.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ATTESTATION_FILE = ".evejs-test-store-attestation.json";

// The persistence worker is unref'd, so a test file can finish while it is
// still opening the scratch database. Deleting the directory under that open
// makes better-sqlite3 abort the process during worker teardown (a fatal
// "ToLocalChecked Empty MaybeLocal" that fails whichever file it lands in).
// Wait for its open and any in-flight writes; never load it just to ask.
function settlePersistenceWorker() {
  try {
    const modulePath = require.resolve("../../src/gameStore/persistenceWorker");
    const persistence = require.cache[modulePath] && require.cache[modulePath].exports;
    if (!persistence || !persistence.isActive()) return;
    persistence.waitForStartup(5000);
    persistence.drain(5000);
  } catch {
    // Cleanup is best effort; the rmSync below still runs.
  }
}

// Opt-in v35 lane (EVEJS_TEST_STORE_V35=1, default OFF): stamp the throwaway
// store as a shared-schema (v35) database the way a real start does
// (startupSharedStore.prepareSharedStore -> installSharedSchema), so
// sqliteStore.init sees the application_id and applies TYPED_TABLES. Without it
// the scratch store has no application_id and the typed save layer never runs.
// Run via tools/v35-world-lane.sh.
function stampV35Store(storeRoot) {
  if (process.env.EVEJS_TEST_STORE_V35 !== "1") return;
  const file = path.join(storeRoot, "gamestore.sqlite");
  if (fs.existsSync(file)) return;
  require("../../src/gameStore/startupSharedStore").prepareSharedStore(file);
}

function prepareTestStore(storeRoot) {
  // The launcher reads the server PID from latest.json. Keep captures and
  // history pruning off the played checkout, even in a child sharing a store.
  process.env.EVEJS_RUNTIME_PERFORMANCE_DIR = path.join(storeRoot, "runtime-performance", String(process.pid));
  stampV35Store(storeRoot);
}

function setupIsolatedGameStore() {
  // Already attested (for example, the test runner set it up for a worker):
  // leave the existing isolation alone.
  if (process.env.EVEJS_TEST_STORE_ISOLATED === "1" &&
      process.env.EVEJS_TEST_STORE_ROOT &&
      process.env.EVEJS_GAMESTORE_DATA_DIR) {
    prepareTestStore(process.env.EVEJS_TEST_STORE_ROOT);
    return {
      storeRoot: process.env.EVEJS_TEST_STORE_ROOT,
      dataDir: process.env.EVEJS_GAMESTORE_DATA_DIR,
      reused: true,
    };
  }

  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-test-store-"));
  const dataDir = path.join(storeRoot, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const attestation = {
    schemaVersion: 1,
    kind: "evejs-test-store",
    createdBy: "server/tests/helpers/isolatedGameStore.js",
    storeRoot,
    dataDir,
    createdAtMs: Date.now(),
    pid: process.pid,
  };
  fs.writeFileSync(
    path.join(storeRoot, ATTESTATION_FILE),
    JSON.stringify(attestation, null, 2),
  );

  process.env.EVEJS_TEST_STORE_ISOLATED = "1";
  process.env.EVEJS_TEST_STORE_ROOT = storeRoot;
  process.env.EVEJS_GAMESTORE_DATA_DIR = dataDir;
  prepareTestStore(storeRoot);

  // tools/with-scratch-store.js --keep sets this so a one-off script's output
  // can be read back off disk after it exits. Tests never set it, so the lane
  // keeps cleaning up after itself.
  if (process.env.EVEJS_TEST_STORE_KEEP !== "1") {
    process.on("exit", () => {
      settlePersistenceWorker();
      try {
        fs.rmSync(storeRoot, { recursive: true, force: true });
      } catch {
        // A scratch directory in tmp that survives an unclean exit costs
        // nothing; the OS reclaims it.
      }
    });
  }

  return { storeRoot, dataDir, reused: false };
}

module.exports = { setupIsolatedGameStore, isolation: setupIsolatedGameStore() };
