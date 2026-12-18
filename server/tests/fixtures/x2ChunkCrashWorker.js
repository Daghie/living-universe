"use strict";
// X2 crash fixture (portX2ChunkCrash.test.js): a real persistence worker on a scratch store. An acknowledged first batch lays down the
// OLD state; the second batch (chunked) is the one the worker is SIGKILLed in, right after chunk k committed
// (EVEJS_TEST_DIRECT_KILL=after-chunk-<k>:<table>), before anything is acknowledged. X2_MODE = mining | dungeon | jump | redraw.
const SEP = "\u001f";
const sqliteStore = require("../../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../../src/gameStore/persistenceWorker");
const dbPath = process.env.X2_DB;
const mode = process.env.X2_MODE;
sqliteStore.init(dbPath);
const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
// the OLD rows are small (one chunk: the kill point must not fire in the acknowledged first batch); the NEW rows are ~600 KB (one chunk each)
const sys = (i, ore) => [`systems${SEP}${i}`, JSON.stringify({ i, ore, pad: "x".repeat(ore === 100 ? 10 : 600000) })];
const inst = id => [`instancesByID${SEP}${id}`, JSON.stringify({ instanceID: id, pad: "y".repeat(100) })];
function sync(table, rows, deletes = []) {
  const op = controller.submitDirect(dbPath, table, rows, deletes);
  const r = controller.waitDirect(op.seq, 30000);
  if (!r.durable) { console.log(`FIXTURE-FAIL ${table}`); process.exit(3); }
  return op;
}
if (mode === "mining" || mode === "jump") {
  const old = []; for (let i = 0; i < 8; i += 1) old.push(sys(i, 100));
  sync("miningRuntimeState", old);
  sync("livingCorporationStock", [[`factionBalancesByID${SEP}1`, JSON.stringify({ stock: 0 })]]);
  sync("items", [[`held${SEP}1`, JSON.stringify({ ore: 0 })]]);
  console.log("OLD-LAID");
  console.log("INTERRUPT chunked batch about to be submitted");
  const debit = []; for (let i = 0; i < 8; i += 1) debit.push(sys(i, 0));
  const op = controller.submitDirect(dbPath, "miningRuntimeState", debit, []);
  if (mode === "jump") {
    const lcs = controller.submitDirect(dbPath, "livingCorporationStock", [[`factionBalancesByID${SEP}1`, JSON.stringify({ stock: 5 })]], []);
    const r = controller.waitDirect(lcs.seq, 30000);
    console.log(`LCS ${JSON.stringify({ durable: r.durable })}`);
  }
  const r = controller.waitDirect(op.seq, 30000);
  console.log(`DONE ${JSON.stringify({ durable: r.durable })}`);
} else if (mode === "redraw") {
  const table = "miningRuntimeState";
  const marker = "beltGenerationsKept";
  const systems = [0, 1, 2, 3].map(i => sys(i, 100));
  sync(table, [[marker, JSON.stringify({ version: 1, sinceMs: 1 })]]);
  for (const row of systems) sync(table, [row]);
  console.log("INTERRUPT chunked batch about to be submitted");
  sync(table, [[marker, JSON.stringify({ version: 2, sinceMs: 2 })]], systems.map(([key]) => key));
} else {
  sync("dungeonRuntimeState", [["version", "1"], ["nextInstanceSequence", "102"], inst(100), inst(101)]);
  sync("dungeonRuntimeState", [["universeReconcileMeta", JSON.stringify({ at: 1, count: 2 })]]);
  console.log("OLD-LAID");
  console.log("INTERRUPT chunked batch about to be submitted");
  const rows = [["universeReconcileMeta", JSON.stringify({ at: 2, count: 16 })], ["nextInstanceSequence", "114"]];
  for (let id = 102; id < 114; id += 1) rows.push(inst(id));
  const op = controller.submitDirect(dbPath, "dungeonRuntimeState", rows, [`instancesByID${SEP}100`]);
  const r = controller.waitDirect(op.seq, 30000);
  console.log(`DONE ${JSON.stringify({ durable: r.durable })}`);
}
process.exit(0);
