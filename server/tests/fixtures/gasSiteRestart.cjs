"use strict";
// Fresh process, inherited attested scratch paths; never run against a world.
if (process.env.EVEJS_TEST_STORE_ISOLATED !== "1") throw new Error("SCRATCH_STORE_REQUIRED");
const assert = require("node:assert/strict");
const runtime = require("../../src/services/dungeon/dungeonRuntime");
const universe = require("../../src/services/dungeon/dungeonUniverseRuntime");
const known = require("../../src/_secondary/knownSpaceGasSites");
const gasSites = require("../../src/_secondary/gasSites");
const items = require("../../src/services/inventory/itemStore");
const store = require("../../src/gameStore");
const [id, atMs, shipID, typeID] = process.argv.slice(2).map(Number);
(async () => {
  const before = runtime.getInstance(id);
  const recovery = gasSites.recover(id, atMs);
  assert.equal(recovery.success, true);
  const settled = runtime.getInstance(id);
  // Stock's clock must leave LU's site alone; LU's own, built from the saved rows as at a server start, moves it.
  // A change that is refused or has to wait fails here, it is not only logged.
  const service = known.createKnownSpaceGas({ ...known.defaults(), warn: line => { throw new Error(line); } });
  service.index();
  const outcome = universe.advanceUniversePersistentSites({ nowMs: atMs, refreshLoadedScenes: false });
  const changes = service.pass(atMs);
  const sites = runtime.listInstancesByFamily("gas", { full: true });
  const cargo = items.listContainerItems(null, shipID).filter(item => item.typeID === typeID)
    .reduce((sum, item) => sum + item.quantity, 0);
  const receiptPresent = items.getIdempotentGrantReceipt(`gas:${id}:2`, { requireDurable: false }).found;
  // Let import-time recovery finish while this process still owns the store.
  await new Promise(resolve => setImmediate(resolve));
  await require("../../src/services/killmail/killmailPostCommitPipeline").shutdown();
  const flush = store.flushAllSync();
  assert.equal(flush.success, true);
  await store._shutdownPersistenceWorkerForTests();
  store._closeSqliteForTests();
  process.stdout.write("GAS_RESTART_RESULT=" + JSON.stringify({ before, settled, outcome, changes, sites, cargo, receiptPresent }) + "\n");
})().catch(error => { console.error(error); process.exitCode = 1; });
