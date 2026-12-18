"use strict";
// B8-b: the startup wallet-authority preflight (flushAllSync) while the real persistence worker holds a slow COMMIT.
// A slow COMMIT (SAVEFIX_COMMIT_MS, longer than the 5 s per-wait fence) on the flush's own batch stands in for a converted world's first full save.
require("../helpers/testEnv")({ durableFenceQueue: true, persistenceDirect: true });
const fs = require("node:fs"), { setTimeout: delay } = require("node:timers/promises");
const store = require("../../src/gameStore");
const pw = require("../../src/gameStore/persistenceWorker");
const { createProductionWalletAuthorityRuntime } = require("../../src/services/account/productionWalletAuthorityRuntime");
const table = "miningRuntimeState";
async function waitFor(file) {
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(file) && Date.now() < deadline) await delay(5);
  if (!fs.existsSync(file)) throw Error("SLOW_COMMIT_FIXTURE_NOT_ENTERED");
}
(async () => {
  store.ensureTable(table);
  store.write(table, "/", { systems: { 30000001: { entities: { 91: { entityID: 91, beltID: 40000001, remainingQuantity: 100, revision: 0 } } } } });
  if (!store.flushTableSync(table).success) throw Error("SEED_FLUSH_FAILED");
  store.write(table, "/warm", 1); store.flushTableAsync(table);
  pw.waitForStartup(5000); pw.drain(5000); await delay(20);
  // The batch the startup flush itself submits is the slow one (as on a converted world: its first full save), not an earlier one.
  fs.writeFileSync(process.env.SAVEFIX_COMMIT_ARM, "1");
  store.write(table, "/startupDirty", 2);
  let enabled = 0;
  const runtime = createProductionWalletAuthorityRuntime({ database: store,
    walletCommandAuthority: { enableWalletAuthorityProcess: async () => { enabled += 1; }, disableWalletAuthorityProcess: async () => {} } });
  const started = Date.now();
  // W5 BT-1': the game thread's longest stall while the preflight runs (the loop is the game thread here).
  let maxGapMs = 0, last = Date.now();
  const beat = setInterval(() => { const now = Date.now(); maxGapMs = Math.max(maxGapMs, now - last); last = now; }, 20);
  let outcome;
  try { const result = await runtime.start(); outcome = { ok: true, preflightTables: result.preflightTables }; }
  catch (error) { outcome = { ok: false, code: error.code, message: error.message }; }
  maxGapMs = Math.max(maxGapMs, Date.now() - last);   // a stall that ended with the last turn has no later beat
  clearInterval(beat);
  process.send?.({ phase: "done", outcome, enabled, elapsedMs: Date.now() - started, maxGapMs });
  store.flushAllSync(); process.disconnect?.();
})().catch(error => { console.error(error.stack); process.exitCode = 1; process.disconnect?.(); });
