"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createKnownSpaceIceDestructionRecorder } = require("../src/_secondary/miningMissions/knownSpaceIceDestruction");

function fixture(saved) {
  const state = saved || { actors: { pilot: { actorID: "pilot", flightID: "flight", liveEntityID: 42,
    hold: [{ typeID: 16265, quantity: 80 }] } }, flights: { flight: {
    flightID: "flight", actorIDs: ["pilot"], missionID: "mission",
    knownSpaceIceExpedition: { ownerID: "mission", typeID: 16265, startedAtMs: 1 },
  } } };
  let durable = true;
  const calls = [];
  const record = createKnownSpaceIceDestructionRecorder({ state: () => state,
    setActorHold(actor, ore) { actor.hold = ore; calls.push("hold"); },
    mark() { calls.push("mark"); }, checkpoint() { calls.push("checkpoint"); return durable; },
  });
  return { state, calls, record, fence: value => { durable = value; } };
}

const entity = { itemID: 42, livingUniverseActorID: "pilot", livingUniverseFlightID: "flight" };
const outcome = { kind: "destroyed-to-wreck", removalConfirmed: true, sourceEntityID: 42, wreckID: 900,
  cargo: [{ typeID: 16265, quantity: 125, volume: 1000 },
    { typeID: 16265, quantity: 4, moduleID: 77 }, { typeID: 1230, quantity: 500 }] };

test("a rejoined gas pilot owns new cargo and later losses settle each issued life once", () => {
  const { prepareKnownSpaceIceDeposit, hasRecordedMiningHullLoss } =
    require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");
  const f = fixture(), flight = f.state.flights.flight, actor = f.state.actors.pilot;
  const operation = flight.gasExpedition = { ...flight.knownSpaceIceExpedition, resourceFamily: "gas" };
  delete flight.knownSpaceIceExpedition;
  const record = createKnownSpaceIceDestructionRecorder({ state: () => f.state,
    setActorHold: (a, rows) => { a.hold = rows; }, mark() {}, checkpoint: () => true,
    settleEquipmentLoss: () => ({ success: true }) });
  Object.assign(actor, { stockReservationID: "first-life", stockGeneration: 1 });
  flight.missionJourney = { ownerID: "mission", hulls: {}, casualties: [], bookedCasualties: [] };
  assert.equal(record(entity, outcome, 100).success, true);
  assert.equal(hasRecordedMiningHullLoss(actor, operation), true);
  actor.stockReservationID = "second-life"; actor.stockGeneration = 2; actor.hold = [{ typeID: 16265, quantity: 50 }];
  // Transient native IDs can be reused by a fresh process. Issued life, rather
  // than the old physical ID alone, determines whether this cargo was lost.
  actor.liveEntityID = 42; actor.lastRecordedLossEntityID = 42; flight.missionJourney.casualties = [];
  assert.equal(hasRecordedMiningHullLoss(actor, operation), false);
  Object.assign(operation, { destinationSystemID: 30002781, destinationStationID: 60000880 });
  flight.currentSystemID = 30002781; flight.miningManifest = {};
  Object.assign(flight.missionJourney, { status: "arrived", destination: { systemID: 30002781, anchorID: 60000880 } });
  assert.equal(prepareKnownSpaceIceDeposit(flight, 60000880, operation, {
    actors: () => [actor], actorHolds: a => a.hold, clearActorHold: a => { a.hold = []; }, holds: () => actor.hold,
  }), true);
  assert.equal(operation.extractedUnits, 175); assert.equal(operation.minedUnits, 50);
  assert.equal(record({ ...entity, capsuleerIssueToken: "first-life", capsuleerStockGeneration: 1 }, outcome, 190).success, false);
  assert.equal(actor.hold[0].quantity, 50, "a stale outcome cannot consume a replacement's cargo even with a reused entity ID");
  const secondEntity = { ...entity, capsuleerIssueToken: "second-life", capsuleerStockGeneration: 2 }, secondOutcome = {
    ...outcome, sourceEntityID: 42, wreckID: 901, cargo: actor.hold };
  assert.equal(record(secondEntity, secondOutcome, 200).success, true);
  assert.equal(record(secondEntity, secondOutcome, 201).success, true);
  assert.equal(Object.keys(operation.cargoLossReceipts).length, 2);
  assert.equal(Object.values(operation.cargoLossReceipts).reduce((sum, units) => sum + units, 0), 175);
  assert.equal(actor.losses, 2); assert.equal(actor.stockGeneration, 3);
});

test("loss telemetry shares the equipment fence and replays once from the last durable snapshot", () => {
  let state = fixture().state;
  state.metrics = { losses: 0 };
  state.actors.pilot.shipTypeID = 123;
  let snapshot;
  let checkpoints = 0;
  let allow = false;
  const reports = [];
  const build = () => createKnownSpaceIceDestructionRecorder({
    state: () => state, mark() {}, markActor() {},
    setActorHold(actor, ore) { actor.hold = ore; },
    recordLossTelemetry(pending) {
      state.metrics.losses++;
      reports.push(pending.telemetryActor.shipTypeID);
    },
    checkpoint() {
      checkpoints++;
      if (checkpoints === 1 || allow) {
        snapshot = JSON.parse(JSON.stringify(state));
        return true;
      }
      return false;
    },
  });
  let recorder = build();
  assert.equal(recorder(entity, outcome, 100).success, false);
  assert.equal(state.metrics.losses, 1);
  assert.equal(recorder.replayPending(state.flights.flight, 101), false);
  assert.equal(state.metrics.losses, 1, "same-process fence retry double-counted loss");
  state = JSON.parse(JSON.stringify(snapshot));
  state.actors.pilot.shipTypeID = 999;
  allow = true;
  recorder = build();
  assert.equal(recorder.replayPending(state.flights.flight, 102), true);
  assert.equal(state.metrics.losses, 1);
  assert.deepEqual(reports, [123, 123], "replay used a changed hull instead of destruction identity");
  state = JSON.parse(JSON.stringify(snapshot));
  recorder = build();
  assert.equal(recorder.replayPending(state.flights.flight, 103), true);
  assert.equal(state.metrics.losses, 1);
  assert.equal(reports.length, 2, "durable telemetry was emitted again after reload");
});

test("exact destruction cargo replaces the older observation and records wreck custody, not consumption", () => {
  const f = fixture();
  const beforeLoot = JSON.stringify(outcome);
  const result = f.record(entity, outcome, 100);
  assert.equal(result.success, true);
  assert.equal(result.units, 125);
  assert.equal(JSON.stringify(outcome), beforeLoot);
  const operation = f.state.flights.flight.knownSpaceIceExpedition;
  assert.deepEqual(operation.cargoDestructionEvidence.pilot,
    { entityID: 42, wreckID: 900, units: 125, custody: "wreck", globallyDestroyedUnits: 0, observedAtMs: 100 });
  assert.equal(f.state.actors.pilot.hold[0].quantity, 125);
  f.state.actors.pilot.hold = [];
  const reloaded = fixture(JSON.parse(JSON.stringify(f.state)));
  assert.equal(reloaded.record(entity, outcome, 101).success, true);
  assert.deepEqual(reloaded.state.actors.pilot.hold, [], "duplicate callback recreated cleared cargo");
  assert.equal(Object.values(reloaded.state.flights.flight.knownSpaceIceExpedition.cargoLossReceipts)[0], 125);
});

test("unconfirmed removal, wrong actor, stale entity, wrong owner and off-ship deposits cannot acquire a receipt", () => {
  for (const mutate of [
    f => { f.inputOutcome.removalConfirmed = false; },
    f => { f.inputEntity.livingUniverseActorID = "other"; },
    f => { f.inputEntity.itemID = 99; },
    f => { f.state.flights.flight.missionID = "other"; },
    f => { f.state.flights.flight.knownSpaceIceExpedition.depositID = "station-owned"; },
  ]) {
    const f = fixture(); f.inputEntity = { ...entity }; f.inputOutcome = { ...outcome };
    mutate(f);
    const before = JSON.stringify(f.state);
    assert.equal(f.record(f.inputEntity, f.inputOutcome, 100).success, false);
    assert.equal(JSON.stringify(f.state), before);
    assert.deepEqual(f.calls, []);
  }
});

test("a failed destruction receipt checkpoint retains exact cargo and a pending fence across reconstruction", () => {
  const f = fixture(); f.fence(false);
  assert.equal(f.record(entity, outcome, 100).errorMsg, "ICE_DESTRUCTION_RECEIPT_PERSISTENCE_PENDING");
  const operation = f.state.flights.flight.knownSpaceIceExpedition;
  assert.equal(operation.pendingDurabilityBoundary, "cargo-destruction-observed");
  assert.equal(f.state.actors.pilot.hold[0].quantity, 125);
  const reloaded = fixture(JSON.parse(JSON.stringify(f.state)));
  assert.equal(reloaded.record(entity, outcome, 101).success, true);
  assert.equal(reloaded.state.flights.flight.knownSpaceIceExpedition.pendingDurabilityBoundary, undefined);
  assert.equal(Object.keys(reloaded.state.flights.flight.knownSpaceIceExpedition.cargoLossReceipts).length, 1);
});

test("exact destruction receipt plus its uncleared victim hold is not counted twice in extraction baseline", () => {
  const { prepareKnownSpaceIceDeposit } = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");
  const f = fixture();
  const flight = f.state.flights.flight;
  const operation = flight.knownSpaceIceExpedition;
  Object.assign(operation, { destinationSystemID: 30002781, destinationStationID: 60000880 });
  flight.currentSystemID = 30002781;
  flight.miningManifest = {};
  flight.actorIDs.push("survivor");
  f.state.actors.survivor = { actorID: "survivor", flightID: "flight", liveEntityID: 43,
    hold: [{ typeID: 16265, quantity: 1200, volume: 1000 }] };
  flight.missionJourney = { ownerID: "mission", status: "arrived", casualties: ["pilot"],
    destination: { systemID: 30002781, anchorID: 60000880 } };
  const loss = { ...outcome, cargo: [{ typeID: 16265, quantity: 800, volume: 1000 }] };
  assert.equal(f.record(entity, loss, 100).success, true);
  assert.equal(f.state.actors.pilot.hold[0].quantity, 800);
  const actors = Object.values(f.state.actors);
  assert.equal(prepareKnownSpaceIceDeposit(flight, 60000880, operation, {
    actors: () => actors, actorHolds: actor => actor.hold,
    clearActorHold: actor => { actor.hold = []; }, holds: () => actors.flatMap(actor => actor.hold),
  }), true);
  assert.equal(operation.extractedUnits, 2000);
  assert.equal(operation.minedUnits, 1200);
  assert.equal(Object.values(operation.cargoLossReceipts).reduce((sum, units) => sum + units, 0), 800);
});

test("durable destruction snapshot recovers the real journey without spawning its dead pilot", () => {
  const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
  const { createMissionHullState } = require("../src/space/npc/ambientTraffic/livingMissionHullState");
  const f = fixture();
  const flight = f.state.flights.flight;
  Object.assign(f.state.actors.pilot, { stockReservationID: "issued-token", stockDrawn: true,
    stockGeneration: 4, corporationID: 1000009, shipTypeID: 1 });
  f.state.actors.survivor = { actorID: "survivor", flightID: "flight", profileID: "survivor-profile",
    hold: [{ typeID: 16265, quantity: 50 }] };
  flight.actorIDs.push("survivor");
  flight.currentSystemID = 30000142;
  flight.missionJourney = { ownerID: "mission", status: "outbound", stage: "travel",
    physicalStage: "warping", revision: 1, casualties: [], bookedCasualties: [],
    hulls: { pilot: { modules: [{ moduleID: 7, typeID: 8 }], cargo: [{ typeID: 16265, quantity: 80 }] } } };
  let durableSnapshot;
  const first = createKnownSpaceIceDestructionRecorder({ state: () => f.state,
    setActorHold: (actor, ore) => { actor.hold = ore; }, mark: () => {},
    checkpoint: () => { durableSnapshot = JSON.parse(JSON.stringify(f.state)); return true; },
    settleEquipmentLoss: () => ({ success: false, errorMsg: "SIMULATED_CRASH_BEFORE_FIT_LOSS" }),
  });
  assert.equal(first(entity, outcome, 100).success, false);
  const restored = durableSnapshot.flights.flight;
  assert.deepEqual(restored.missionJourney.casualties, ["pilot"]);
  assert.deepEqual(restored.missionJourney.bookedCasualties, []);
  assert.equal(restored.missionJourney.hulls.pilot, undefined);
  assert.equal(restored.knownSpaceIceExpedition.destroyedHullEvidence.pilot.snapshot.modules[0].moduleID, 7);
  durableSnapshot.actors.pilot.liveEntityID = 0;
  createMissionJourneys({}).recover(restored, 101);
  const spawned = [];
  const scene = { getCurrentSimTimeMs: () => 101, dynamicEntities: new Map() };
  const hulls = createMissionHullState({
    getFlightActors: row => row.actorIDs.map(id => durableSnapshot.actors[id]),
    canMaterialize: () => true, getCargo: (_row, actor) => actor.hold,
    getService: () => ({ spawnNativeNpcEntityInSystem(_systemID, spec) {
      spawned.push(spec);
      return { success: true, data: { entity: { itemID: 100 + spawned.length, typeID: 1,
        position: { x: 1, y: 0, z: 0 } } } };
    } }), adopt: () => true,
  });
  assert.equal(hulls.spawn({ scenes: new Map([[30000142, scene]]) }, restored,
    { position: { x: 1, y: 0, z: 0 } }), true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].profileQuery, "survivor-profile");
  assert.equal(spawned[0].cargoOverride[0].quantity, 50);
  const tokens = new Set();
  const settle = pending => { tokens.add(pending.stockToken); return { success: true, receipt: { id: pending.stockToken } }; };
  const replay = createKnownSpaceIceDestructionRecorder({ state: () => durableSnapshot,
    setActorHold: () => {}, mark: () => {}, checkpoint: () => true, settleEquipmentLoss: settle });
  assert.equal(replay.replayPending(restored, 102), true);
  assert.equal(replay.replayPending(restored, 103), true);
  assert.deepEqual([...tokens], ["issued-token"]);
  assert.equal(durableSnapshot.actors.pilot.stockGeneration, 5);
  assert.equal(durableSnapshot.actors.pilot.stockReservationID, null);
  assert.equal(durableSnapshot.actors.pilot.pendingIceDestruction, undefined);
  assert.deepEqual(restored.missionJourney.bookedCasualties, ["pilot"]);
  assert.deepEqual(restored.missionJourney.casualties, ["pilot"]);
});

test("returned recovery with no active journey keeps destroyed hull proof and does not erase a later replacement", () => {
  const f = fixture();
  const flight = f.state.flights.flight;
  const actor = f.state.actors.pilot;
  Object.assign(actor, { stockReservationID: "old-fit", stockGeneration: 2, corporationID: 1000009, shipTypeID: 1 });
  flight.knownSpaceIceExpedition.status = "recovery";
  flight.lastMissionJourney = { ownerID: "mission", status: "returned", casualties: [], bookedCasualties: [] };
  flight.journeyHullState = { pilot: { modules: [{ typeID: 10 }], cargo: [{ typeID: 16265, quantity: 80 }] } };
  let allowed = false;
  const recorder = createKnownSpaceIceDestructionRecorder({ state: () => f.state,
    setActorHold: (row, ore) => { row.hold = ore; }, mark: () => {}, checkpoint: () => true,
    settleEquipmentLoss: () => ({ success: allowed }),
  });
  assert.equal(recorder(entity, outcome, 100).success, false);
  assert.ok(actor.pendingIceDestruction);
  assert.equal(flight.journeyHullState.pilot, undefined);
  assert.equal(flight.knownSpaceIceExpedition.destroyedHullEvidence.pilot.snapshot.modules[0].typeID, 10);
  allowed = true;
  assert.equal(recorder.replayPending(flight, 101), true);
  assert.equal(actor.pendingIceDestruction, undefined);
  actor.stockReservationID = "legitimate-later-fit";
  actor.stockDrawn = true;
  actor.liveEntityID = 43;
  assert.equal(recorder(entity, outcome, 102).success, false);
  assert.equal(actor.stockReservationID, "legitimate-later-fit");
  assert.equal(actor.stockDrawn, true);
});

function creditFixture(credits) {
  const state = { metrics: { playerCreditedPhysicalLosses: 0 }, actors: { pilot: { actorID: "pilot",
    flightID: "flight", liveEntityID: 42, hold: [{ typeID: 16265, quantity: 80 }] } }, flights: { flight: {
    flightID: "flight", actorIDs: ["pilot"], missionID: "mission",
    knownSpaceIceExpedition: { ownerID: "mission", typeID: 16265, startedAtMs: 1 },
  } } };
  const booked = [];
  const credited = [];
  const consumed = [];
  const record = createKnownSpaceIceDestructionRecorder({ state: () => state,
    setActorHold(actor, ore) { actor.hold = ore; }, mark() {}, markActor() {},
    consumeKillCredit(actorID, nowMs) {
      consumed.push([actorID, nowMs]);
      const killer = credits.get(actorID) || 0;
      credits.delete(actorID);
      return killer;
    },
    recordLossTelemetry(pending, killerCharacterID) { booked.push(killerCharacterID); },
    creditPlayerKill(pending, killerCharacterID) { credited.push(killerCharacterID); },
    checkpoint: () => true });
  return { state, record, booked, credited, consumed };
}

test("kill credit already staged is consumed once and booked with the loss", () => {
  const f = creditFixture(new Map([["pilot", 777]]));
  assert.equal(f.record(entity, outcome, 100).success, true);
  assert.deepEqual(f.booked, [777]);
  const pending = f.state.flights.flight.knownSpaceIceExpedition.equipmentLossSettlements.pilot;
  assert.equal(pending.killerCharacterID, 777);
  assert.equal(pending.killCreditPending, false);
  f.record.replayPending(f.state.flights.flight, 200);
  f.record.replayPending(f.state.flights.flight, 300);
  assert.equal(f.consumed.length, 1, "credit must be consumed exactly once");
  assert.deepEqual(f.credited, [], "an already booked credit is not credited again");
});

test("kill credit staged by the killmail after the receipt is collected once on a later replay", () => {
  const credits = new Map();
  const f = creditFixture(credits);
  assert.equal(f.record(entity, outcome, 100).success, true);
  assert.deepEqual(f.booked, [0], "the killmail had not been written yet");
  const pending = f.state.flights.flight.knownSpaceIceExpedition.equipmentLossSettlements.pilot;
  assert.equal(pending.killCreditPending, true);

  credits.set("pilot", 888);
  f.record.replayPending(f.state.flights.flight, 150);
  assert.deepEqual(f.credited, [888]);
  assert.equal(pending.killerCharacterID, 888);
  assert.equal(pending.killCreditPending, false);
  f.record.replayPending(f.state.flights.flight, 160);
  f.record.replayPending(f.state.flights.flight, 170);
  assert.deepEqual(f.credited, [888]);
  assert.equal(f.booked.length, 1, "loss telemetry is not replayed");
});

test("kill credit that never arrives stops being polled after the grace window", () => {
  const f = creditFixture(new Map());
  assert.equal(f.record(entity, outcome, 100).success, true);
  const polled = () => f.consumed.length;
  f.record.replayPending(f.state.flights.flight, 200);
  assert.ok(polled() >= 2);
  f.record.replayPending(f.state.flights.flight, 100 + 60_001);
  const after = polled();
  f.record.replayPending(f.state.flights.flight, 100 + 70_000);
  assert.equal(polled(), after);
  assert.equal(f.state.flights.flight.knownSpaceIceExpedition.equipmentLossSettlements.pilot.killCreditPending, false);
});

test("a destruction whose actor row is gone still settles instead of staying pending for ever", () => {
  const f = fixture();
  let durable = false;
  let checkpoints = 0;
  const settled = [];
  const recorded = [];
  const state = f.state;
  const record = createKnownSpaceIceDestructionRecorder({ state: () => state,
    setActorHold(actor, ore) { actor.hold = ore; }, mark() {}, markActor() {},
    settleEquipmentLoss(pending) { settled.push(pending.operationID); return { success: true, receipt: { status: "settled" } }; },
    recordLossTelemetry(pending) { recorded.push(pending.actorID); },
    // The first fence is the destruction receipt; the equipment fence then fails.
    checkpoint: () => ++checkpoints === 1 || durable });
  state.actors.pilot.stockReservationID = "token-1";
  assert.equal(record(entity, outcome, 100).success, false);
  const operation = state.flights.flight.knownSpaceIceExpedition;
  assert.equal(operation.equipmentLossSettlements.pilot.status, "settled");

  delete state.actors.pilot;
  assert.equal(record.replayPending(state.flights.flight, 101), false, "still not durable");
  durable = true;
  assert.equal(record.replayPending(state.flights.flight, 102), true);
  assert.equal(operation.equipmentLossSettlements.pilot.status, "complete");
  assert.equal(operation.pendingDurabilityBoundary, undefined);
  assert.equal(recorded.length, 1);

  // A pending loss recorded while the actor row existed, replayed after it was
  // reassigned to another flight, settles the ledger without touching the actor.
  const g = fixture();
  g.state.actors.pilot.stockReservationID = "token-2";
  const reassigned = createKnownSpaceIceDestructionRecorder({ state: () => g.state,
    setActorHold(actor, ore) { actor.hold = ore; }, mark() {}, markActor() {},
    settleEquipmentLoss(pending) { settled.push(pending.operationID); return { success: true, receipt: {} }; },
    checkpoint: () => false });
  reassigned(entity, outcome, 100);
  g.state.actors.pilot.flightID = "another-flight";
  const reassignedDurable = createKnownSpaceIceDestructionRecorder({ state: () => g.state,
    setActorHold() {}, mark() {}, markActor() {}, checkpoint: () => true,
    settleEquipmentLoss(pending) { settled.push(pending.operationID); return { success: true, receipt: {} }; } });
  assert.equal(reassignedDurable.replayPending(g.state.flights.flight, 103), true);
  assert.equal(settled.length, 2, "the loss itself was still settled against the ledger");
  assert.equal(g.state.actors.pilot.stockReservationID, "token-2", "another flight's actor row is left alone");
});
