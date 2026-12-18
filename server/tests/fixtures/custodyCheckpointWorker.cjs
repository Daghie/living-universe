"use strict";
require("../helpers/testEnv")({ durableFenceQueue: true });
const fs = require("node:fs"), assert = require("node:assert/strict");
const database = require("../../src/gameStore");
const store = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const { createRetirementRuntime } = require("../../src/space/npc/ambientTraffic/livingRetirementRuntime");
const { createMiningRefits } = require("../../src/_secondary/multiRoleMiningRefits");
const { createDeploymentStock } = require("../../src/space/npc/ambientTraffic/livingDeploymentStock");
const NOW = 1800000000000, CORP = 1000035, STATION = 60000001;
// Synthetic ledger units isolate finite stock and durability, without a doctrine
// or fit-legality claim: one shared hull unit, one old module, one new module.
const HULL = 1, OLD = 2, NEW = 3;
const oldItems = [{ typeID: HULL, quantity: 1 }, { typeID: OLD, quantity: 1 }];
const newItems = [{ typeID: HULL, quantity: 1 }, { typeID: NEW, quantity: 1 }];
assert.equal(database.ensureTable("livingCorporationStock"), true);
const ledger = createDeploymentStock({
  read: (key, fallback) => database.read("livingCorporationStock", key).data ?? fallback,
  write: (key, value) => database.write("livingCorporationStock", key, value).success &&
    database.flushTableSync("livingCorporationStock").success,
  now: () => NOW,
});
let state;
if (process.env.CUSTODY_RECOVER === "1") state = store.readState();
else {
  state = store.buildDefaultState(); state.createdAtMs = NOW;
  state.actors.pilot = { actorID: "pilot", corporationID: CORP, stockReservationID: "old",
    stockGeneration: 0, shipTypeID: HULL, flightID: "wing" };
  state.flights.wing = { flightID: "wing", actorIDs: ["pilot"], phase: "docked", miningRefitIntent: {
    id: "refit-crash", stationID: STATION, flightID: "wing", family: "ice",
    rows: [{ actorID: "pilot", corporationID: CORP, oldToken: "old", newToken: "new", generation: 1,
      oldItems, items: newItems, next: { shipTypeID: HULL } }],
  } };
  assert.equal(ledger.credit({ corporationID: CORP, stationID: STATION, token: "genesis",
    items: [HULL, OLD, NEW].map(typeID => ({ typeID, quantity: 3 })), nowMs: NOW }).success, true);
  const issue = { corporationID: CORP, stationID: STATION, token: "old", actorID: "pilot",
    shipTypeID: HULL, items: oldItems, nowMs: NOW };
  assert.equal(ledger.reserve(issue).success, true); assert.equal(ledger.issue(issue).success, true);
  assert.equal(store.writeState(state, { fullRewrite: true }).success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
}
const actor = state.actors.pilot, flight = state.flights.wing;
const persist = createRetirementRuntime({
  persistState: () => store.writeState(state, { fullRewrite: true }).success,
  livingStateStore: store, markFullRewrite() {}, log: { warn: line => assert.fail(line) },
}).persistStateDurably;
function freeze(boundary) {
  fs.writeFileSync(process.env.CUSTODY_SIGNAL, JSON.stringify({ boundary,
    issueToken: actor.stockReservationID, hasIntent: Boolean(flight.miningRefitIntent) }));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
let checkpoints = 0;
const refits = createMiningRefits({ actor: () => actor, flight: () => flight, ledger: () => ({ deployments: ledger }),
  markActor() {}, markFlight() {}, checkpoint(now) {
    // W89: #1 is applyIntent's durable-intent fence; #2 the projection save; #3 the completion save.
    checkpoints++;
    if (process.env.CUSTODY_STOP_AT === "stock" && checkpoints === 2) freeze("stock");
    const result = persist(now);
    if (result && process.env.CUSTODY_STOP_AT === "projection" && checkpoints === 2) freeze("projection");
    if (result && process.env.CUSTODY_STOP_AT === "complete" && checkpoints === 3) freeze("complete");
    return result;
  },
});
(async () => {
  assert.equal(refits.applyIntent(flight, NOW).success, true);
  assert.equal(database.flushAllSync().success, true);
  process.send?.({ phase: "recovered", actor: store.readState().actors.pilot,
    hasIntent: Boolean(store.readState().flights.wing.miningRefitIntent), stock: ledger.get(CORP) });
  await database._shutdownPersistenceWorkerForTests();
  database._closeSqliteForTests(); process.disconnect?.();
})().catch(error => { console.error(error.stack); process.exitCode = 1; process.disconnect?.(); });
