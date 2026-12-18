require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkReferenceData();
const skip = linked.available ? false : linked.reason;
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const creditLedger = require("../src/space/npc/ambientTraffic/livingKillCreditLedger");
const world = require("./helpers/livingWorld");
const { finishPending, waitForSave } = require("./helpers/finishPending");

// The ice casualty path replaces the physical-loss sweep that normally consumes
// a player's kill credit, so the runtime wiring has to consume it itself.
function lossFixture() {
  const runtime = createLivingUniverseRuntime({ spaceRuntime: { scenes: new Map() },
    log: { warn() {}, info() {}, debug() {} }, livingEconomyRuntime: { getStatus: () => ({}) } });
  const actor = world.actor("ice-pilot", { role: "miner", flightID: "ice-flight", liveEntityID: 4242,
    shipTypeID: 648, corporationID: 98190101, homeStationID: 60000880, currentSystemID: 30000142 });
  const flight = world.flight("ice-flight", [actor], { family: "miner", missionID: "MM-kill",
    currentSystemID: 30000142, entityIDs: [4242],
    knownSpaceIceExpedition: { ownerID: "MM-kill", typeID: 16265, startedAtMs: 1, status: "failed" } });
  const { state } = world.installUniverse({ runtime, actors: [actor], flights: [flight], nowMs: 1_000 });
  state.metrics.playerCreditedPhysicalLosses = 0;
  const entity = { itemID: 4242, systemID: 30000142, livingUniverseActorID: actor.actorID,
    livingUniverseFlightID: flight.flightID };
  const outcome = { kind: "destroyed-to-wreck", removalConfirmed: true, sourceEntityID: 4242, wreckID: 900,
    cargo: [{ typeID: 16265, quantity: 10, volume: 1000 }] };
  return { runtime, state, actor, flight, entity, outcome };
}

test("an ice casualty books the player's kill credit exactly once, even when the killmail follows the receipt", { skip }, async () => {
  creditLedger._reset();
  const f = lossFixture();
  const receipt = await finishPending(() => f.runtime.missions.recordKnownSpaceIceDestruction(f.entity, f.outcome, 2_000),
    result => result.success === true);
  assert.equal(receipt.success, true, JSON.stringify(receipt));
  const booked = () => f.state.shipLossLog.filter(row => row.actorID === f.actor.actorID);
  assert.equal(booked().length, 1);
  assert.equal(booked()[0].killerCharacterID, 0, "no credit had been staged when the wreck was made");
  assert.equal(f.state.metrics.playerCreditedPhysicalLosses, 0);

  // The killmail tracker stages the credit just after the destruction returns.
  creditLedger.recordPlayerKillCredit(f.actor.actorID, 90001, 2_001);
  f.runtime.expeditions.tick(3_000);
  assert.equal(booked().length, 1, "the loss is not booked a second time");
  assert.equal(booked()[0].killerCharacterID, 90001);
  assert.equal(f.state.metrics.playerCreditedPhysicalLosses, 1);

  f.runtime.expeditions.tick(4_000);
  f.runtime.expeditions.tick(5_000);
  assert.equal(f.state.metrics.playerCreditedPhysicalLosses, 1, "credit is consumed once");
  assert.equal(creditLedger.peekKillCredit(f.actor.actorID), 0);
});

test("credit staged before the receipt is booked with the loss itself", { skip }, async () => {
  creditLedger._reset();
  const f = lossFixture();
  creditLedger.recordPlayerKillCredit(f.actor.actorID, 90002, 1_999);
  // b22 A2: the capsuleer records are their own table now, so their fence waits for the
  // universe table's in-flight batch to land (one shared writer). The fixture waits for it.
  assert.equal((await finishPending(async () => {
    await waitForSave("npcRuntimeState", "capsuleerRecoveryState");
    return f.runtime.missions.recordKnownSpaceIceDestruction(f.entity, f.outcome, 2_000);
  }, result => result.success === true)).success, true);
  const rows = f.state.shipLossLog.filter(row => row.actorID === f.actor.actorID);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].killerCharacterID, 90002);
  assert.equal(f.state.metrics.playerCreditedPhysicalLosses, 1);
  f.runtime.expeditions.tick(3_000);
  assert.equal(f.state.metrics.playerCreditedPhysicalLosses, 1);
});
