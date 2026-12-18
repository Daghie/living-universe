"use strict";
require("../helpers/testEnv")({ isolate: false });
const assert = require("node:assert/strict");
assert.equal(process.env.EVEJS_TEST_STORE_ISOLATED, "1", "requires parent attested disposable store");
const store = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const stock = require("../../src/space/npc/ambientTraffic/livingCorporationStock")
  .createCorporationStockLedger().deployments;
const { createKnownSpaceIceDestructionRecorder } = require("../../src/_secondary/miningMissions/knownSpaceIceDestruction");
const { createMissionJourneys } = require("../../src/space/npc/ambientTraffic/livingMissionJourney");
const { createMissionHullState } = require("../../src/space/npc/ambientTraffic/livingMissionHullState");
const stage = process.argv[2];
// Reuse a named, checked-in doctrine snapshot: no newly authored NPC fit or
// static catalog import. This fixture verifies custody of its hull/modules;
// it does not claim ice-fit eligibility or a complete ammunition grant.
const doctrine = Object.values(require("./doctrineFits.json").fits).find(row => row.hullName === "Venture");
assert.ok(doctrine);
const items = [{ typeID: doctrine.shipTypeID, quantity: 1 }, ...doctrine.modules];
const fit = { corporationID: 42, stationID: 10, token: "ice-issued-fit", actorID: "pilot",
  flightID: "flight", shipTypeID: doctrine.shipTypeID, items };
let state;
function checkpoint() {
  assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(store.flushDurably().success, true);
  return true;
}
if (stage === "seed") {
  assert.equal(stock.credit({ ...fit, token: "finite-supply" }).success, true);
  assert.equal(stock.reserve(fit).success, true);
  assert.equal(stock.issue(fit).success, true);
  state = store.buildDefaultState();
  state.createdAtMs = 1;
  state.metrics = { fixtureLosses: 0 };
  state.actors.pilot = { actorID: "pilot", flightID: "flight", liveEntityID: 42,
    corporationID: 42, shipTypeID: doctrine.shipTypeID, stockReservationID: fit.token,
    stockGeneration: 1, stockDrawn: true, homeStationID: 10,
    miningHold: [{ typeID: 16265, quantity: 80 }] };
  state.flights.flight = { flightID: "flight", actorIDs: ["pilot"], missionID: "mission",
    currentSystemID: 20, knownSpaceIceExpedition: { ownerID: "mission", typeID: 16265, startedAtMs: 1 },
    missionJourney: { ownerID: "mission", status: "outbound", stage: "travel", physicalStage: "warping",
      casualties: [], bookedCasualties: [], hulls: { pilot: { typeID: doctrine.shipTypeID,
        modules: doctrine.modules, cargo: [{ typeID: 16265, quantity: 80 }] } } } };
  checkpoint();
  process.exit(0);
}
state = store.readState();
const flight = state.flights.flight;
const actor = state.actors.pilot;
const operation = flight.knownSpaceIceExpedition;
const recorder = createKnownSpaceIceDestructionRecorder({
  state: () => state, mark() {}, markActor() {},
  setActorHold(target, ore) { target.miningHold = ore; },
  checkpoint() {
    checkpoint();
    if (stage === "after-casualty") process.exit(86);
    return true;
  },
  settleEquipmentLoss(pending) {
    const result = stock.lose({ corporationID: pending.corporationID, token: pending.stockToken,
      operationID: pending.operationID, actorID: pending.actorID, flightID: pending.flightID });
    assert.equal(result.success, true);
    if (stage === "after-stock") process.exit(87);
    return result;
  },
  recordLossTelemetry(pending) {
    assert.equal(pending.telemetryActor.shipTypeID, doctrine.shipTypeID);
    state.metrics.fixtureLosses++;
  },
});
if (stage === "after-casualty") {
  recorder({ itemID: 42, livingUniverseActorID: "pilot", livingUniverseFlightID: "flight" }, {
    kind: "destroyed-to-wreck", removalConfirmed: true, sourceEntityID: 42, wreckID: 900,
    cargo: [{ typeID: 16265, quantity: 125 }], fittedModules: doctrine.modules,
  }, 100);
  throw Error("casualty fence did not terminate the process");
}
assert.deepEqual(flight.missionJourney.casualties, ["pilot"]);
assert.equal(flight.missionJourney.hulls.pilot, undefined);
assert.equal(operation.cargoDestructionEvidence.pilot.units, 125);
assert.equal(operation.cargoDestructionEvidence.pilot.custody, "wreck");
assert.equal(operation.cargoDestructionEvidence.pilot.globallyDestroyedUnits, 0);
assert.deepEqual(Object.values(operation.cargoLossReceipts), [125]);
// The real recovery/spawn selectors must reject the dead pilot before ledger
// replay as well as afterward. The native engine is deliberately unreachable.
actor.liveEntityID = 0;
createMissionJourneys({}).recover(flight, 101);
let spawned = 0;
const hulls = createMissionHullState({ getFlightActors: () => [actor], canMaterialize: () => true,
  getService: () => ({ spawnNativeNpcEntityInSystem() { spawned++; throw Error("dead actor spawned"); } }) });
assert.equal(hulls.spawn({ scenes: new Map([[20, {}]]) }, flight, { itemID: 10 }), false);
assert.equal(spawned, 0);
assert.equal(recorder.replayPending(flight, 102), true);
assert.notEqual(stage, "after-stock", "stock fence did not terminate the process");
// The persistence worker is unref'd, so an awaited flush completion alone does not keep this process alive: if the
// checkpoint answered pending, the event loop could empty and Node exit 0 before the checks below - a silent pass for
// an exit-code-only parent. This ref'd timer holds the process until it exits; the parent also requires the DONE line.
setInterval(() => {}, 1_000);
(async () => {
// A checkpoint queued behind the worker's in-flight batch waits for its ack
// (owner decision 24 Oct 2026) instead of reconciling synchronously.
for (let attempt = 0; attempt < 1000; attempt++) {
  assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
  const flushed = store.flushDurably();
  if (flushed.success === true) break;
  assert.equal(flushed.pending, true, JSON.stringify(flushed));
  await flushed.completion;
  assert.ok(attempt < 999, "checkpoint stayed pending");
}
const row = stock.get(42);
assert.equal(row.hulls[doctrine.shipTypeID].issued, 0);
assert.equal(row.hulls[doctrine.shipTypeID].lost, 1);
assert.equal(row.operations[fit.token].status, "lost");
assert.equal(row.receipts.filter(receipt => receipt.kind === "lost" && receipt.token === fit.token).length, 1);
for (const item of items) {
  const loss = row.operations[fit.token].items.find(entry => entry.typeID === item.typeID)?.quantity || 0;
  assert.equal((row.bases[10][item.typeID] || 0) + loss, item.quantity,
    `finite inventory conservation for fixture type ${item.typeID}`);
}
assert.equal(actor.losses, 1);
assert.equal(actor.replacementCount, 1);
assert.equal(actor.stockGeneration, 2);
assert.equal(actor.stockReservationID, null);
assert.equal(actor.pendingIceDestruction, undefined);
assert.equal(state.metrics.fixtureLosses, 1);
assert.equal(Object.values(operation.equipmentLossSettlements)[0].status, "complete");
console.log(`ICE-STAGE-DONE ${stage}`);
process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
