"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");

// Resize at restart, shrink half (DESIGN-resize-at-restart-20261119.md 2.3 and 2.5, test rows 3 and 4), on the
// retirement runtime alone with a fake stock ledger behind the real deployment supply:
//   3. at a server start an idle shrink flight hands every held fit back exactly once (counted by token); a lost ship
//      is confirmed_lost; a kill -9 between the ledger and the state write credits nothing twice on the replay;
//   4. at runtime a settled shrink record is never released by a reconcile (that waits for the next start).
const { createRetirementRuntime } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");

const HOME = 60000001;
const ELSEWHERE = 60000002;
const SYSTEM = 30000001;
const HULL = 587;

function fakeLedger() {
  const issues = new Map();
  const credits = new Map();
  const deployments = {
    getIssue: (corporationID, token) => issues.get(token) || null,
    returnFit({ token, remainingItems }) {
      const issue = issues.get(token);
      if (!issue || issue.status !== "issued") return { success: false, errorMsg: "DEPLOYMENT_ISSUE_NOT_HELD" };
      issue.status = "returned";
      issue.returnSettlement = { items: remainingItems };
      credits.set(token, (credits.get(token) || 0) + 1);
      return { success: true, receipt: { token } };
    },
  };
  let deferred = 0;
  return { issues, credits, deployments, deferFences: run => { deferred += 1; return run(); }, deferred: () => deferred };
}

function harness({ berth = HOME } = {}) {
  const ledger = fakeLedger();
  const state = { retirements: {}, actors: {}, flights: {} };
  const reconciles = [];
  const supply = createDeploymentSupply({
    getLedger: () => ledger, resolveFit: () => null, getReserveDepth: () => 0, getSkillTier: () => "", markActorDirty() {},
  });
  const runtime = createRetirementRuntime({
    getState: () => state, setState() {},
    markRetirementDirty() {}, markRetirementRemoved() {}, markFlightDirty() {}, markFullRewrite() {}, markMetaDirty() {},
    persistState: () => true, livingStateStore: { flushDurably: () => ({ success: true }) },
    log: { info() {}, warn() {}, error() {} },
    deploymentSupply: supply,
    getCorporationStockLedger: () => ledger, isCorporationStockEnabled: () => true,
    worldData: { getStationByID: id => ({ stationID: id, solarSystemID: SYSTEM }) },
    routeDefinitionsByID: new Map([["route_home", { routeID: "route_home" }]]),
    PHASE: { DOCKED: "docked" },
    toPositiveInt: (value, fallback = 0) => { const n = Math.trunc(Number(value) || 0); return n > 0 ? n : fallback; },
    getBerthStationID: () => berth,
    getPopulationTarget: () => 5000,
    retirementSettlementComplete: record => ["equipment_returned", "confirmed_lost", "replacement_not_required"]
      .includes(record.state) && record.equipmentSettledAtMs > 0,
    reconcilePopulationPlan: (...args) => { reconciles.push(args); return { retiredFlights: 0, state }; },
    logLadderOutcome() {},
    allocationRetirementBlockers: () => [],
    collectEncounterFlightIDs: () => [],
  });
  return { ledger, state, runtime, reconciles };
}

// One docked flight of `size` pilots, each holding an issued fit (or a lost one) under its own token.
function addFlight(h, flightID, { size = 3, lost = [] } = {}) {
  const actorIDs = [];
  for (let index = 0; index < size; index += 1) {
    const actorID = `${flightID}_pilot_${index}`;
    const token = `${actorID}:0:doctrine`;
    h.state.actors[actorID] = { actorID, flightID, corporationID: 1000001, shipTypeID: HULL, stockDrawn: true,
      stockReservationID: token };
    h.ledger.issues.set(token, { status: lost.includes(index) ? "lost" : "issued", actorID, shipTypeID: HULL,
      stationID: HOME, items: [{ typeID: HULL, quantity: 1 }] });
    actorIDs.push(actorID);
  }
  h.state.flights[flightID] = { flightID, actorIDs, phase: "docked", routeID: "route_home", currentSystemID: SYSTEM,
    currentNodeIndex: 0 };
  return h.state.flights[flightID];
}
function shrinkRecord(flight) {
  return { operationID: `allocation-retirement:x:5000:${flight.flightID}`, kind: "shrink", releaseAt: "restart",
    outgoingFlightID: flight.flightID, outgoingActorIDs: [...flight.actorIDs], state: "custody_settlement_pending",
    heldEquipment: [], replacement: { status: "not_required", flightIDs: [], actorIDs: [], supplyDemandIDs: [] },
    equipmentSettledAtMs: 0 };
}

test("C1: a start settles an idle shrink flight: every held fit returns once, by token, in one stock flush", () => {
  const h = harness();
  const flight = addFlight(h, "living_flight_0900");
  const record = shrinkRecord(flight);
  const boot = h.runtime.withBootStockFences(() => h.runtime.settleShrinkAtBoot(flight, record, h.state, 1000));
  assert.deepEqual(boot, { value: true, fenced: true });
  assert.equal(h.ledger.deferred(), 1, "one deferred flush for the start");
  assert.equal(record.state, "equipment_returned");
  assert.equal(record.equipmentSettledAtMs, 1000);
  assert.equal(record.returnStationID, HOME);
  assert.deepEqual(record.heldEquipment.map(row => row.status), ["returned", "returned", "returned"]);
  assert.deepEqual([...h.ledger.credits.values()], [1, 1, 1], "each token credited once");
});

test("C2: a lost ship is recorded confirmed_lost and nothing is returned for it", () => {
  const h = harness();
  const flight = addFlight(h, "living_flight_0901", { lost: [1] });
  const record = shrinkRecord(flight);
  assert.equal(h.runtime.settleShrinkAtBoot(flight, record, h.state, 1000), true);
  assert.equal(record.state, "confirmed_lost");
  assert.deepEqual(record.heldEquipment.map(row => row.status), ["returned", "confirmed_lost", "returned"]);
  assert.equal(h.ledger.credits.size, 2);
});

test("C3: kill -9 after the ledger and before the state write: the replay credits nothing twice", () => {
  const h = harness();
  const flight = addFlight(h, "living_flight_0902");
  const savedRecord = JSON.stringify(shrinkRecord(flight));
  const first = JSON.parse(savedRecord);
  assert.equal(h.runtime.settleShrinkAtBoot(flight, first, h.state, 1000), true);
  // The state write never happened: the next start sees the record as it was saved, unsettled.
  const replay = JSON.parse(savedRecord);
  assert.equal(h.runtime.settleShrinkAtBoot(flight, replay, h.state, 2000), true);
  assert.equal(replay.state, "equipment_returned");
  assert.deepEqual(replay.heldEquipment.map(row => row.status), ["returned", "returned", "returned"]);
  assert.deepEqual([...h.ledger.credits.values()], [1, 1, 1], "still one credit per token");
});

test("C4: a flight not docked at its issue station settles nothing at the start (it flies home at runtime)", () => {
  const h = harness({ berth: ELSEWHERE });
  const flight = addFlight(h, "living_flight_0903");
  const record = shrinkRecord(flight);
  assert.equal(h.runtime.settleShrinkAtBoot(flight, record, h.state, 1000), false);
  assert.equal(record.equipmentSettledAtMs, 0);
  assert.equal(h.ledger.credits.size, 0);
});

test("C5: at runtime a settled shrink record is not released by a reconcile; it waits for the next start", () => {
  const h = harness();
  const flight = addFlight(h, "living_flight_0904");
  const record = { ...shrinkRecord(flight), state: "equipment_returned", equipmentSettledAtMs: 500 };
  h.state.retirements[record.operationID] = record;
  flight.retirementOperationID = record.operationID;
  h.runtime.rememberDurableRetirementPlans();
  h.runtime.durableRetirementSettlementIDs.add(record.operationID);
  h.runtime.rebuildActiveRetirementIndex();
  for (let pass = 0; pass < 3; pass += 1) h.runtime.progressRetirements(1000 + pass);
  assert.equal(h.reconciles.length, 0, "no runtime reconcile for a releaseAt:restart record");
  assert.ok(h.state.flights[flight.flightID], "the settled flight waits docked");
});

test("C6: a re-shape record (no releaseAt) is still released by the runtime reconcile, as before", () => {
  const h = harness();
  const flight = addFlight(h, "living_flight_0905");
  const record = { ...shrinkRecord(flight), state: "equipment_returned", equipmentSettledAtMs: 500,
    replacement: { status: "pending", flightIDs: [], actorIDs: [], supplyDemandIDs: [] } };
  delete record.kind;
  delete record.releaseAt;
  h.state.retirements[record.operationID] = record;
  h.runtime.rememberDurableRetirementPlans();
  h.runtime.durableRetirementSettlementIDs.add(record.operationID);
  h.runtime.rebuildActiveRetirementIndex();
  h.runtime.progressRetirements(1000);
  assert.equal(h.reconciles.length, 1);
});
