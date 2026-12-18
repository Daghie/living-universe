"use strict";
// R1 n1 crash fixture (portN1NpcChunkCrash.test.js): a real persistence worker on a scratch store. An acknowledged first batch
// lays down the OLD state (all adds -> one plain transaction); the second batch (chunked) is the one the worker is SIGKILLed in,
// right after its k-th transaction committed (EVEJS_TEST_DIRECT_KILL=after-chunk-<k>:npcRuntimeState), before any ack. The batch
// is 6 update-only job rows of ~300 KB (one chunk each), of which j4 names an added NUMBER id and j5 an added STRING id (F-C:
// both move to the FINAL txn), plus one add, one delete, one flight update (non-allowlisted) and the manifest
// -> 4 chunk transactions + 1 FINAL (k = 5 commits the final too).
const SEP = "\u001f";
const NPC = "npcRuntimeState";
const sqliteStore = require("../../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../../src/gameStore/persistenceWorker");
const dbPath = process.env.NPC_CRASH_DB;
sqliteStore.init(dbPath);
const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
const job = (i, pad, indicator) => [`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, indicator, pad })];
const flight = system => [`livingUniverseFlightsV2${SEP}f1`, JSON.stringify({ flightID: 1, system })];
const manifest = stamp => ["livingEconomyStorageV2", JSON.stringify({ status: "complete", jobsCount: 6, depositsCount: 1, stamp })];
function sync(table, rows, deletes = []) {
  const op = controller.submitDirect(dbPath, table, rows, deletes);
  const r = controller.waitDirect(op.seq, 30000);
  if (!r.durable) { console.log(`FIXTURE-FAIL ${table}`); process.exit(3); }
}
const old = [];
for (let i = 0; i < 6; i += 1) old.push(job(i, "o", i));
old.push([`livingEconomyDepositsV2${SEP}d0`, JSON.stringify({ depositID: "d0" })]);
old.push(flight(7));
old.push(manifest("old"));
sync(NPC, old);
console.log("OLD-LAID");
console.log("INTERRUPT chunked npc batch about to be submitted");
const batch = [];
for (let i = 0; i < 4; i += 1) batch.push(job(i, "x".repeat(300000), i + 100));
batch.push([`livingEconomyJobsV2${SEP}j4`, JSON.stringify({ jobID: "j4", indicator: 104, actorID: 424242, pad: "x".repeat(300000) })]);
batch.push([`livingEconomyJobsV2${SEP}j5`, JSON.stringify({ jobID: "j5", indicator: 105, depositID: "dSecretFc", pad: "x".repeat(300000) })]);
batch.push([`livingEconomyDepositsV2${SEP}dSecretFc`, JSON.stringify({ depositID: "dSecretFc" })]);
batch.push([`livingUniverseActorsV2${SEP}424242`, JSON.stringify({ actorID: 424242, flightID: 1 })]);
batch.push(manifest("final"));
const op = controller.submitDirect(dbPath, NPC, batch, [`livingEconomyDepositsV2${SEP}d0`]);
const r = controller.waitDirect(op.seq, 30000);
console.log(`DONE ${JSON.stringify({ durable: r.durable })}`);
process.exit(0);
