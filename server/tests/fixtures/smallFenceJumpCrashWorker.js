"use strict";
// F3 W2 crash fixture (go1q77bSmallFenceJumpCrash.test.js): a real persistence worker on a scratch store. An acknowledged batch
// lays the OLD npc state; then a 6-chunk npc train and a jumpable miningCargoCommits intent are posted together, so the intent
// is queued before the first boundary and the worker jumps it at that boundary. EVEJS_TEST_DIRECT_KILL names either an npc chunk
// boundary (after-chunk-k:npcRuntimeState) or the jumped fence's own commit (after-jump:miningCargoCommits); after the crash the
// parent reads the store: the intent row is on disk exactly when the jump committed, every npc row is whole old-or-new, the
// manifest is not final, and the store loads (integrity ok) - the crash prefix a jumped fence allows.
const SEP = "\u001f";
const NPC = "npcRuntimeState";
const CARGO = "miningCargoCommits";
const MANIFEST = "livingEconomyStorageV2";
const Database = require("better-sqlite3");
const sqliteStore = require("../../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../../src/gameStore/persistenceWorker");
const dbPath = process.env.F3_CRASH_DB;
sqliteStore.init(dbPath);
const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
const job = (i, pad, indicator) => [`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, indicator, pad })];
const manifest = stamp => [MANIFEST, JSON.stringify({ status: "complete", jobsCount: 6, stamp })];
function sync(table, rows, deletes = []) {
  const op = controller.submitDirect(dbPath, table, rows, deletes);
  const r = controller.waitDirect(op.seq, 30000);
  if (!r.durable) { console.log(`FIXTURE-FAIL ${table}`); process.exit(3); }
}
function calibrate(targetMs) {
  const db = new Database(":memory:");
  const run = n => { const t0 = performance.now(); db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT sum(x) FROM c").get(n); return performance.now() - t0; };
  run(200000);
  const ms = run(2000000);
  db.close();
  return Math.round(2000000 * targetMs / ms);
}
const old = [];
for (let i = 0; i < 6; i += 1) old.push(job(i, "o", i));
old.push(manifest("old"));
sync(NPC, old);
sync(CARGO, [["warm:0", JSON.stringify({ status: "warm" })]]);
// the train's rows are UPDATEs: the slow trigger makes each chunk ~250 ms, so the fence is queued well before boundary 1
const loop = calibrate(250);
const setup = new Database(dbPath);
setup.pragma("busy_timeout = 5000");
setup.exec(`CREATE TRIGGER slow_npc_upd AFTER UPDATE ON "${NPC}" WHEN new.key LIKE 'livingEconomyJobsV2${SEP}%' BEGIN
  SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${loop}) SELECT x FROM c); END`);
setup.close();
console.log("OLD-LAID");
const intent = ["player:9000001:9000002", JSON.stringify({ status: "pending",
  commandID: "player-mining:player:9000001:9000002:1000", actorID: 9000001, resourceID: 5000001, systemID: 30000162,
  cycleMs: 1000, transferred: 10, mined: 10, wasted: 0, critical: 0,
  previousState: { remainingQuantity: 1000, lastCargoCommit: "before" },
  state: { remainingQuantity: 990, lastCargoCommit: "player-mining:player:9000001:9000002:1000" },
  player: { characterID: 9000003, shipID: 9000001, flagID: 27, typeID: 1230, quantity: 10,
    receiptKey: "player-mining:player:9000001:9000002:1000" } })];
const train = controller.submitDirect(dbPath, NPC, Array.from({ length: 6 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
const fence = controller.submitDirect(dbPath, CARGO, [intent], [], { jumpable: true });
console.log("TRAIN+FENCE-SUBMITTED");
const r = controller.waitDirect(fence.seq, 30000);
const t = controller.waitDirect(train.seq, 60000);
console.log(`DONE ${JSON.stringify({ fence: r.durable === true, train: t.durable === true })}`);
process.exit(0);
