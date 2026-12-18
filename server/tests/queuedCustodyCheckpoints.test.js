"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
const { createRetirementRuntime } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");
const { createMiningRefits } = require("../src/_secondary/multiRoleMiningRefits");
const { createRecoveryStorage } = require("../src/_secondary/capsuleerRecovery/state");
const { createLivingSafeReturns } = require("../src/space/npc/ambientTraffic/livingSafeReturns");
const { waitForSave } = require("./helpers/finishPending");
const { startBusyFlush } = require("./helpers/busyFlush");

// The actual population checkpoint port used by refit/return/hold callers.
// No fake acknowledgment: the split writer, SQLite outbox and worker are real.
function checkpointFor(state) {
  return createRetirementRuntime({
    persistState: () => store.writeState(state, { fullRewrite: true }).success,
    livingStateStore: store, markFullRewrite() {},
    log: { warn: message => assert.fail(message) },
  }).persistStateDurably;
}

test("queued saves do not make a mining refit's projection/clear checkpoints livelock", async t => {
  const state = store.buildDefaultState();
  const actor = { actorID: "refit-pilot", corporationID: 1000035, stockReservationID: "old" };
  const flight = { flightID: "refit-wing", actorIDs: [actor.actorID], miningRefitIntent: {
    id: "refit-repro", stationID: 60000001, flightID: "refit-wing", family: "ice",
    rows: [{ actorID: actor.actorID, corporationID: actor.corporationID, oldToken: "old", newToken: "new",
      generation: 1, items: [], oldItems: [], next: { shipTypeID: 1 } }],
  } };
  state.actors[actor.actorID] = actor; state.flights[flight.flightID] = flight;
  const ok = () => ({ success: true });
  // Idempotent stock is not under test here; the crash cases use its real ledger.
  const refits = createMiningRefits({ actor: () => actor, flight: () => flight,
    ledger: () => ({ deployments: { batch: fn => fn(), returnFit: ok, reserve: ok, issue: ok } }),
    markActor() {}, markFlight() {}, checkpoint: checkpointFor(state),
  });
  assert.equal(store.writeState(state, { fullRewrite: true }).success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  let result;
  const attempts = [];
  for (let retry = 0; retry < 5; retry++) {
    result = refits.applyIntent(flight, 1800000000000);
    await waitForSave();
    attempts.push(result);
    if (result.success) break;
  }
  assert.equal(result.success, true, JSON.stringify(attempts));
  assert.equal(flight.miningRefitIntent, undefined);
  const saved = store.readState();
  assert.equal(saved.flights[flight.flightID].miningRefitIntent, undefined);
  assert.equal(saved.actors[actor.actorID].stockReservationID, "new");
  assert.equal(saved.actors[actor.actorID].miningFitRole, "ice");
});

test("queued saves release an acknowledged safe return instead of re-projecting it forever", async () => {
  const state = store.buildDefaultState(); state.createdAtMs = 1800000000000;
  const actor = { actorID: "return-pilot", corporationID: 1000035, stockReservationID: "issued",
    stockGeneration: 0, flightID: "return-wing", liveEntityID: 0 };
  const flight = { flightID: "return-wing", actorIDs: [actor.actorID], entityIDs: [] };
  state.actors[actor.actorID] = actor; state.flights[flight.flightID] = flight;
  const storage = createRecoveryStorage(database);
  const row = { id: "return-repro", phase: "prepared", worldCreatedAtMs: state.createdAtMs,
    actorID: actor.actorID, flightID: flight.flightID, entityID: 100, projectionID: "old-projection",
    issueToken: "issued", generation: 0, corporationID: actor.corporationID, stationID: 60000001,
    systemID: 30000140, atMs: state.createdAtMs, cargo: [], shipCondition: null, shipEquipment: null };
  storage.put("returns", row.id, row);
  // The original native custody is already removed: a supported crash replay.
  const returns = createLivingSafeReturns({ state: () => state, storage,
    ledger: () => ({ deployments: { getIssue: () => ({ status: "issued" }), safeReturnIssuedFit: () => ({ success: true }) } }),
    native: { getNativeEntity: () => null, flushNativeRemoval: () => ({ success: true }) },
    economy: () => ({}), pending: () => false, entity: () => null,
    releaseBudget() {}, markActor() {}, markFlight() {}, checkpoint: checkpointFor(state),
  });
  for (let retry = 0; retry < 5; retry++) {
    returns.tick(state.createdAtMs + retry * 2000, { limit: 1, budgetMs: 100 });
    await waitForSave();
    if (!returns.blocked(actor)) break;
  }
  assert.equal(returns.blocked(actor), false);
  assert.equal(storage.get("returns", row.id).phase, "complete");
  assert.equal(store.readState().actors[actor.actorID].state, "docked");
});

test("the population fence still queues when the proven loss batch explicitly opts in", async () => {
  const state = store.buildDefaultState();
  startBusyFlush(database, "npcRuntimeState");
  const before = { ...database._flushStatsForTests };
  assert.equal(checkpointFor(state)(1800000000000, { queue: true }), false);
  const pending = store.getPendingFlush();
  assert.equal(pending.pending, true);
  assert.equal(database._flushStatsForTests.partial, before.partial);
  assert.equal(database._flushStatsForTests.full, before.full);
  await pending.completion;
  assert.ok(store.readState());
});
