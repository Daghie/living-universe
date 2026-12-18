"use strict";
require("../helpers/testEnv")({ durableFenceQueue: true });
const fs = require("node:fs"), { setTimeout: delay } = require("node:timers/promises");
const { performance } = require("node:perf_hooks");
const store = require("../../src/gameStore");
const pw = require("../../src/gameStore/persistenceWorker");
const { createVirtualMiningTransactionService } = require("../../src/services/mining/virtualMiningTransactions");
const lu = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const ledger = require("../../src/utils/mainThreadBlockLedger");
const mining = process.env.SAVEFIX_DOMAIN === "mining";
const table = mining ? "miningRuntimeState" : "npcRuntimeState";
// SAVEFIX_ROCKS=2: a second rock a whole 32-rock row away, so the transaction changes two rock rows + its receipt.
const twoRocks = process.env.SAVEFIX_ROCKS === "2";
const request = { transactionID: "crash-cycle", eventID: "crash-flight", systemID: 30000001, beltID: 40000001,
  allocations: [{ entityID: 91, requestedQuantity: 11 }, ...(twoRocks ? [{ entityID: 5091, requestedQuantity: 7 }] : [])] };
const service = createVirtualMiningTransactionService({ repository: store, tableName: table });
const mine = () => service.applyPersistedMiningBatch(request, { isSystemSceneLoaded: () => false, nowMs: 123 });
function send(row) { process.send?.(row); }
async function waitFor(file) {
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(file) && Date.now() < deadline) await delay(5);
  if (!fs.existsSync(file)) throw Error("SLOW_COMMIT_FIXTURE_NOT_ENTERED");
}
(async () => {
  if (process.env.SAVEFIX_RECOVER === "1") {
    // Opening the store replays any journaled batch before this new attempt.
    // what the replayed store holds BEFORE this attempt mines again: all of the transaction or none of it
    const found = mining ? store.read(table, "/systems/30000001").data : null;
    const result = mining ? mine() : { success: true, data: store.read(table, "/checkpointFixture").data };
    send({ phase: "recovered", result, found, source: mining ? store.read(table, "/systems/30000001").data : null });
    store.flushAllSync(); process.disconnect?.(); return;
  }
  store.ensureTable(table);
  store.write(table, "/", mining ? { systems: { 30000001: { entities: {
    91: { entityID: 91, beltID: 40000001, remainingQuantity: 100, revision: 0 },
    ...(twoRocks ? { 5091: { entityID: 5091, beltID: 40000001, remainingQuantity: 100, revision: 0 } } : {}) } } } } : { checkpointFixture: { losses: 0 } });
  if (!store.flushTableSync(table).success) throw Error("SEED_FLUSH_FAILED");
  store.write(table, "/warm", 1); store.flushTableAsync(table);
  pw.waitForStartup(5000); pw.drain(5000); await delay(20);
  fs.writeFileSync(process.env.SAVEFIX_COMMIT_ARM, String(Number(process.env.SAVEFIX_SLOW_COUNT || 1)));
  store.write(table, "/holding", 1);
  store.flushTableAsync(table);
  await waitFor(process.env.SAVEFIX_COMMIT_SIGNAL + ".1");
  if (!mining) store.write(table, "/checkpointFixture", { losses: 1 });
  let sync = 0;
  const original = store.flushTableSync;
  store.flushTableSync = (...args) => { sync++; return original(...args); };
  ledger.beginWindow(performance.now());
  let heartbeats = 0; const heartbeat = setInterval(() => heartbeats++, 10);
  const started = performance.now();
  const result = mining ? mine() : lu.flushDurably({ queue: true });
  const callMs = performance.now() - started;
  const blockedMs = ledger.summarizeWindow().totalMs;
  send({ phase: "staged", result, callMs, blockedMs, sync, heartbeats, database: store._sqliteDbPath });
  if (process.env.SAVEFIX_STOP_AT === "staged") return;
  if (process.env.SAVEFIX_STOP_AT === "journaled") {
    await waitFor(process.env.SAVEFIX_COMMIT_SIGNAL + ".2");
    send({ phase: "journaled" }); return;
  }
  if (store.waitForTableFlush) await store.waitForTableFlush(table);
  else { pw.drain(5000); await delay(20); }
  clearInterval(heartbeat);
  const completed = mining ? mine() : lu.flushDurably({ queue: true });
  send({ phase: "complete", result: completed, callMs, blockedMs, sync, heartbeats,
    source: mining ? store.read(table, "/systems/30000001").data : store.read(table, "/checkpointFixture").data });
  store.flushAllSync(); process.disconnect?.();
})().catch(error => { console.error(error.stack); process.exitCode = 1; process.disconnect?.(); });
