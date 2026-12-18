"use strict";
// One "process" of the mining row split restart tests: a fresh game store process over the
// scratch store the parent made (the env it passes attests it).
//
//   node miningRowSplitRestart.js install <rows.json>   write those stored rows straight into the table
//   node miningRowSplitRestart.js load [mutate]        load the table (the server's restart), print the
//                                                      state and which rows the next save wrote
require("../helpers/testEnv")();
const fs = require("node:fs");
const crypto = require("node:crypto");
const database = require("../../src/gameStore");
const sqliteStore = require("../../src/gameStore/sqliteStore");
const T = "miningRuntimeState";
const [, , phase, arg] = process.argv;

function print(result) { console.log("RESULT " + JSON.stringify(result)); }

if (phase === "install") {
  database.ensureTable(T);
  const rows = JSON.parse(fs.readFileSync(arg, "utf8"));
  sqliteStore.applyChanges(T, Object.entries(rows).map(([key, value]) => [key, JSON.stringify(value)]), [],
    database._persistenceOwnerFenceForTests());
  print({ installed: Object.keys(rows).length, storeRoot: process.env.EVEJS_TEST_STORE_ROOT, dataDir: process.env.EVEJS_GAMESTORE_DATA_DIR });
} else if (phase === "load") {
  const writes = [];
  const original = sqliteStore.enqueuePersistenceOperation;
  sqliteStore.enqueuePersistenceOperation = (table, upserts, deletes, fence) => {
    writes.push({ table, upserts: upserts.map(([key, json]) => [key, Buffer.byteLength(json)]), deletes });
    return original(table, upserts, deletes, fence);
  };
  // b22 A2: the direct lane (default) hands the same batch to the worker; record it identically.
  const persistenceWorker = require("../../src/gameStore/persistenceWorker");
  const realSubmitDirect = persistenceWorker.submitDirect;
  persistenceWorker.submitDirect = (dbPath, table, upserts, deletes, ...rest) => {
    writes.push({ table, upserts: upserts.map(([key, json]) => [key, Buffer.byteLength(json)]), deletes });
    return realSubmitDirect(dbPath, table, upserts, deletes, ...rest);
  };
  let loadError = null, state = null;
  const started = process.hrtime.bigint();
  try { state = database.read(T, "/systems").data; } catch (error) { loadError = { code: error.code, message: error.message }; }
  if (!loadError && process.argv[3] === "mutate") {
    const system = Object.keys(state)[0];
    const id = Object.keys(state[system].entities || {})[0];
    if (id) database.write(T, `/systems/${system}/entities/${id}`, { ...state[system].entities[id], remainingQuantity: 1, revision: 9 });
  }
  const loadedMs = Number(process.hrtime.bigint() - started) / 1e6;
  const flushStarted = process.hrtime.bigint();
  const first = loadError ? null : database.flushTableSync(T);
  const flushMs = Number(process.hrtime.bigint() - flushStarted) / 1e6;
  const firstWrites = writes.splice(0);
  const second = loadError ? null : database.flushTableSync(T);
  print({ loadedMs, flushMs, loadError, state: process.env.MINING_ROWS_NO_STATE ? undefined : state, flushed: first && first.success, firstWrites, secondWrites: writes,
    hash: state && crypto.createHash("sha256").update(JSON.stringify(state)).digest("hex"), secondFlushed: second && second.success });
}
