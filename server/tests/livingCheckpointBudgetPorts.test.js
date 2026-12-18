"use strict";

// #272 b20 commit 3, IPL A4 rows: real lent ports behind the per-tick checkpoint
// budget. A refused port changes nothing it cannot replay, and once it holds the
// token its whole step (two or three checkpoints) lands in that one tick: the
// move-up leaves its hold and the journey projects once, no livelock.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCheckpointBudget } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");
const { createDeploymentStock, normalizeItems } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const loadout = require("../src/space/npc/governance/actorLoadout");
const condition = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const { createHaulerMoveup } = require("../src/_secondary/haulerMoveup");
const { createJourneyRecovery } = require("../src/_secondary/manufacturerTransport/journeyRecovery");

// Another port holds this tick's token (20 sheltering wings in front of us).
function occupy(budget, tick) {
  budget.beginTick();
  budget.note("miningSiteFence", `wing-${tick}`);
  assert.equal(budget.checkpoint("miningSiteFence", tick), true);
}

// The haulerMoveupStock fixture, its checkpoint and mark wired as LUR wires them.
function moveupFixture(budget) {
  const rows = new Map(), ledger = {};
  const actor = { actorID: "pilot", flightID: "wing", corporationID: 42, factionID: 500001,
    role: "hauler", homeStationID: 100, stockLocationStationID: 200, haulerMixVersion: 1,
    doctrineID: "small", haulerSmallDoctrineID: "small", shipTypeID: 101, primaryDoctrineID: "large",
    primaryProfileID: "large", primaryShipTypeID: 102, primaryDroneBay: [], primaryEquipmentBand: "standard",
    stockGeneration: 0, stockReservationID: "pilot:0:small", stockDrawn: true,
    droneBay: [{ typeID: 401, quantity: 2 }] };
  const flight = { phase: "docked", actorIDs: [actor.actorID] };
  const small = [{ typeID: 101, quantity: 1 }, { typeID: 201, quantity: 2 }, { typeID: 301, quantity: 10 }, { typeID: 401, quantity: 2 }];
  const large = [{ typeID: 102, quantity: 1 }, { typeID: 202, quantity: 3 }, { typeID: 302, quantity: 20 }];
  const resolveFit = row => ({ items: row.shipTypeID === 101 ? small : large });
  let checkpoints = 0, moved = 0, warnings = 0;
  ledger.deployments = createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
    write: (key, value) => { rows.set(key, structuredClone(value)); return true; } });
  const supply = createDeploymentSupply({ getLedger: () => ledger, resolveFit, getSkillTier: () => "", markActorDirty() {} });
  const owner = createHaulerMoveup({ loadout, condition, normalizeItems, ledger: () => ledger, resolveFit,
    describeReturn: supply.describeReturn, flight: () => flight, berth: () => 200, blocked: () => false, hasCargo: () => false,
    mark: row => budget.note("haulerMoveup", row.flightID),
    moved() { moved += 1; },
    warn() { if (!budget.isBudgetRefusal("haulerMoveup")) warnings += 1; },
    checkpoint: nowMs => { checkpoints += 1; return budget.checkpoint("haulerMoveup", nowMs); } });
  ledger.deployments.credit({ corporationID: 42, stationID: 100, token: "starter", items: small });
  const details = { corporationID: 42, stationID: 100, actorID: actor.actorID, token: actor.stockReservationID, shipTypeID: 101, items: small };
  assert.equal(ledger.deployments.reserve(details).success, true);
  assert.equal(ledger.deployments.issue(details).success, true);
  ledger.deployments.credit({ corporationID: 42, stationID: 200, token: "built", items: large });
  return { owner, actor, ledger, balances: () => structuredClone(ledger.deployments.get(42).bases),
    moved: () => moved, warnings: () => warnings, checkpoints: () => checkpoints };
}

test("A4 a refused move-up moves no stock; with the token it leaves its hold in that tick, once", () => {
  const budget = createCheckpointBudget({ persist: () => true, log: { info() {} } });
  const f = moveupFixture(budget);
  const before = f.balances();

  occupy(budget, 1);
  assert.equal(f.owner.recover(f.actor, 1), false, "refused this tick");
  assert.deepEqual(f.balances(), before, "a refused intent moves no stock");
  assert.equal(f.actor.shipTypeID, 101);
  assert.equal(f.warnings(), 0, "a budget refusal is quiet (IPL A5)");
  budget.endTick();

  budget.beginTick(); // the move-up heads the queue
  assert.equal(f.owner.recover(f.actor, 2), true, "the whole exchange lands with the token");
  assert.equal(f.actor.shipTypeID, 102);
  assert.equal(f.actor.haulerMoveupIntent, undefined, "nothing holds the flight any more");
  budget.endTick();

  budget.beginTick();
  assert.equal(f.owner.recover(f.actor, 3), false, "no second move-up");
  budget.endTick();
  assert.equal(f.moved(), 1);
  assert.equal(f.ledger.deployments.getIssue(42, "pilot:0:small").status, "returned", "the small ship returned once");
});

test("A4 journey recovery projects once per success and completes in the tick it holds the token", () => {
  const budget = createCheckpointBudget({ persist: () => true, log: { info() {} } });
  const actor = { actorID: "maker", liveEntityID: 9001, state: "materialized" };
  const flight = { flightID: "trip-flight", manufacturerTrip: { id: "trip-1" }, entityIDs: [9001], materialized: true,
    currentSystemID: 30000142 };
  let recovers = 0, released = 0;
  const recovery = createJourneyRecovery({
    actor: () => actor, flight: () => flight, pool: () => null,
    nativeCargo: () => [], nativeModules: () => [],
    journeys: { recover() { recovers += 1; } },
    // As LUR wires it (notePortFlight / notePortActor): a pilot without a flight
    // keys by its actorID, and no budgeted port changes a pilot's flightID, so a
    // step's checkpoints keep one key (IPL K1).
    mark: row => budget.note("journeyRecovery", row && row.flightID),
    markActor: row => budget.note("journeyRecovery", row && (row.flightID || row.actorID)),
    releaseBudget() { released += 1; },
    checkpoint: nowMs => budget.checkpoint("journeyRecovery", nowMs),
  });
  const row = { actorID: "maker", flightID: "trip-flight", entityID: 9001, atMs: 1,
    researchJourney: { tripID: "trip-1", systemID: 30000142, journey: { ownerID: "trip-1", stage: "travel" } } };
  const step = () => recovery.project(row) && recovery.complete(row);

  occupy(budget, 1);
  assert.equal(step(), false, "refused while another port holds the tick");
  budget.endTick();

  budget.beginTick();
  assert.equal(step(), true, "project and complete both land in the tick it holds the token");
  budget.endTick();
  assert.equal(recovers, 2, "one projection per attempt, one success");
  assert.equal(released, 1, "the physical budget is released once");
  assert.equal(flight.materialized, false);
  assert.deepEqual(flight.entityIDs, []);
});
