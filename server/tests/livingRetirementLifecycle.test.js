"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const repoRoot = path.join(__dirname, "..", "..");
const config = require("../src/config");
const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
const worldData = require("../src/space/worldData");
const { createLivingUniverseRuntime } = require(
  "../src/space/npc/ambientTraffic/livingUniverseRuntime"
);

const T1 = 1_700_000_000_000;
const ROUTE = {
  routeID: "retirement-test-station-transfer",
  dynamic: true,
  systemIDs: [30000142, 30000142],
  endpointStationIDs: [60000361, 60000364],
  routeClass: "local",
  riskBand: "local",
  allowedLogisticsClasses: [],
};

function fixture({ returnStationID = 60000361, corporationStock = true } = {}) {
  let failReturn = true;
  let failFlush = false;
  let returnCalls = 0;
  let lossCalls = 0;
  let initializeCalls = 0;
  let drawCalls = 0;
  let allowDraw = false;
  let ledgerLost = false;
  let flushes = 0;
  const batches = [];
  let staged = null;
  let durable = null;
  const capsuleerRows = {};
  const lossIssues = new Map();
  const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock")
    .createCorporationStockLedger();
  const capsuleerLedger = {
    ...ledger,
    deployments: {
      ...ledger.deployments,
      lose(details) {
        let issue = lossIssues.get(details.token);
        if (!issue) {
          lossCalls += 1;
          issue = { status: "lost", actorID: details.actorID, stationID: returnStationID,
            items: [{ typeID: 100, quantity: 1 }, { typeID: 200, quantity: 4 }, { typeID: 300, quantity: 20 }],
            lossSettlement: { receiptID: `test-loss:${details.operationID}:${details.actorID}` } };
          lossIssues.set(details.token, issue);
        }
        return { success: true, receipt: issue.lossSettlement };
      },
      getIssue: (_corporationID, token) => lossIssues.get(token),
    },
  };
  const supply = {
    describeReturn(actor) {
      if (ledgerLost) {
        // The ledger settled this issue as lost; the retirement record never heard.
        return {
          success: true, status: "confirmed_lost", actorID: actor.actorID,
          corporationID: actor.corporationID, shipTypeID: actor.shipTypeID,
          token: actor.stockReservationID, stationID: returnStationID,
          issuedItems: [{ typeID: actor.shipTypeID, quantity: 1 }],
          survivingItems: [], missingItems: [{ typeID: actor.shipTypeID, quantity: 1 }],
          receipt: { receiptID: `ledger-loss:${actor.actorID}` },
        };
      }
      return {
        success: true,
        status: "issued",
        actorID: actor.actorID,
        corporationID: actor.corporationID,
        shipTypeID: actor.shipTypeID,
        token: actor.stockReservationID,
        stationID: returnStationID,
        issuedItems: [
          { typeID: actor.shipTypeID, quantity: 1 },
          { typeID: 200, quantity: 4 },
          { typeID: 300, quantity: 20 },
        ],
        survivingItems: [
          { typeID: actor.shipTypeID, quantity: 1 },
          { typeID: 200, quantity: 3 },
          { typeID: 300, quantity: 7 },
        ],
        missingItems: [
          { typeID: 200, quantity: 1 },
          { typeID: 300, quantity: 13 },
        ],
      };
    },
    returnHeldFit(actor, retirement) {
      returnCalls += 1;
      if (failReturn) return { success: false, errorMsg: "TEST_RETURN_FAILED" };
      const described = this.describeReturn(actor);
      return {
        ...described,
        status: "returned",
        receipt: {
          receiptID: `test-return:${retirement.operationID}:${actor.actorID}`,
          operationID: retirement.operationID,
          items: described.survivingItems,
          missingItems: described.missingItems,
        },
      };
    },
    initialize() {
      initializeCalls += 1;
      return { granted: 0, issued: 0, deficits: 0, rows: 0 };
    },
    canDepart: actors => actors.every(actor =>
      actor.stockDrawn === true && Boolean(actor.stockReservationID)),
    // H-1 tri-state (server/src/.../livingDeploymentSupply.js:519): the retirement rows prove the
    // identity/activation fences hold departure, not the stock gate, so every sortie counts as supplied.
    departureNow: () => "yes",
    holdRecovery: () => false,
    recover: () => true,
    draw(actor) {
      drawCalls += 1;
      if (!allowDraw) return "refused";
      actor.stockDrawn = true;
      actor.stockReservationID = `replacement:${actor.actorID}`;
      actor.awaitingStockShipTypeID = 0;
      return "drawn";
    },
    lose(actor, nowMs, retirement) {
      lossCalls += 1;
      actor.stockDrawn = false;
      actor.stockReservationID = null;
      return {
        receiptID: `test-loss:${retirement.operationID}:${actor.actorID}`,
        operationID: retirement.operationID,
        items: [{ typeID: actor.shipTypeID, quantity: 1 }],
      };
    },
    resolveFit: actor => ({ items: [{ typeID: actor.shipTypeID, quantity: 1 }] }),
  };
  const persistence = {
    readState: () => durable || stateStore.buildDefaultState(),
    writeState(state, batch) {
      batches.push(structuredClone(batch || null));
      staged = structuredClone(state);
      return { success: true, stats: {} };
    },
    flushDurably() {
      flushes += 1;
      if (failFlush) return { success: false, errorMsg: "TEST_FLUSH_FAILED" };
      durable = structuredClone(staged);
      return { success: true };
    },
    getPersistenceStatus: () => ({}),
  };
  const runtime = createLivingUniverseRuntime({
    config: {
      ...config,
      livingUniverseEnabled: true,
      livingUniverseCorporationStockEnabled: corporationStock,
      livingUniversePopulation: 400,
    },
    worldData,
    livingStateStore: persistence,
    deploymentSupply: supply,
    corporationStockLedger: capsuleerLedger,
    capsuleerStorage: {
      list: collection => structuredClone(capsuleerRows[collection] || {}),
      get: (collection, id) => structuredClone(capsuleerRows[collection]?.[id] || null),
      put(collection, id, row) {
        (capsuleerRows[collection] ||= {})[id] = structuredClone(row);
        return structuredClone(row);
      },
    },
    livingEconomyRuntime: {
      getAllocationRetirementBlockers: () => [],
      shouldHoldReplacementFlight: () => false,
      getStatus: () => ({}),
      registerReplacementLoss: () => ["replacement-demand-1"],
    },
    log: { info() {}, warn() {}, error() {} },
  });
  assert.ok(runtime.plan.registerDynamicFreightRoute(ROUTE));

  const operationID = "allocation-retirement:2:400:flight-1";
  const state = stateStore.buildDefaultState();
  state.populationSize = 400;
  state.factionAllocationRevision = 2;
  state.actors.actor_1 = {
    actorID: "actor_1",
    flightID: "flight-1",
    corporationID: 42,
    factionID: 500001,
    shipTypeID: 100,
    stockReservationID: "issued-fit-1",
    stockDrawn: true,
    retirementOperationID: operationID,
  };
  state.flights["flight-1"] = {
    flightID: "flight-1",
    actorIDs: ["actor_1"],
    family: "hauler",
    phase: runtime.PHASE.DOCKED,
    materialized: false,
    entityIDs: [],
    routeID: ROUTE.routeID,
    dynamicRouteSpec: ROUTE,
    currentNodeIndex: 0,
    currentSystemID: 30000142,
    direction: 1,
    homeFactionID: 500001,
    homeCorporationID: 42,
    homeStationID: 60000361,
    homeSystemID: 30000142,
    retirementOperationID: operationID,
    nextTransitionAtMs: T1 + 60_000,
  };
  state.retirements[operationID] = {
    operationID,
    allocationRevision: 2,
    targetPopulation: 400,
    outgoingFlightID: "flight-1",
    outgoingActorIDs: ["actor_1"],
    state: "custody_settlement_pending",
    blockers: [],
    heldEquipment: [{
      actorID: "actor_1",
      corporationID: 42,
      shipTypeID: 100,
      token: "issued-fit-1",
      status: "held",
    }],
    replacement: { status: "pending", flightIDs: [], actorIDs: [], supplyDemandIDs: [] },
    createdAtMs: T1,
    updatedAtMs: T1,
    equipmentSettledAtMs: 0,
    outgoingReleasedAtMs: 0,
  };
  runtime._testing.setRuntimeStateForTest(state, T1);
  return {
    runtime,
    state,
    operationID,
    failReturn(value) { failReturn = value; },
    failFlush(value) { failFlush = value; },
    ledgerLost(value) { ledgerLost = value; },
    flushes: () => flushes,
    batches: () => batches,
    returnCalls: () => returnCalls,
    lossCalls: () => lossCalls,
    initializeCalls: () => initializeCalls,
    allowDraw(value) { allowDraw = value; },
    drawCalls: () => drawCalls,
    durable: () => durable,
  };
}

test("failed return and failed completion fence retain the whole flight without drawing spare stock", { skip }, () => {
  const f = fixture();
  f.runtime._testing.setRetirementDurabilityForTest(f.operationID, { plan: false });
  f.failFlush(true);
  f.runtime._testing.progressRetirements(T1 + 1);
  assert.equal(f.returnCalls(), 0, "an unfenced plan cannot touch the deployment ledger");
  assert.ok(f.runtime.inspect.getFlightByID("flight-1"));

  f.failFlush(false);
  f.runtime._testing.progressRetirements(T1 + 2);
  assert.equal(f.returnCalls(), 0, "the durable plan gets its own pass boundary");
  f.runtime._testing.progressRetirements(T1 + 3);
  let record = f.runtime.inspect.listRetirements()[0];
  assert.equal(record.state, "custody_settlement_pending");
  assert.deepEqual(record.blockers, ["TEST_RETURN_FAILED"]);
  assert.ok(f.runtime.inspect.getFlightByID("flight-1"));
  assert.ok(f.runtime.inspect.getActorByID("actor_1"));
  assert.equal(f.initializeCalls(), 0,
    "unrelated spare stock cannot start a replacement after a failed return");

  f.failReturn(false);
  f.failFlush(true);
  f.runtime._testing.progressRetirements(T1 + 4);
  record = f.runtime.inspect.listRetirements()[0];
  assert.equal(record.state, "equipment_returned");
  assert.equal(record.heldEquipment[0].returnReceipt.items[2].quantity, 7);
  assert.notEqual(f.durable().retirements[f.operationID].state,
    "equipment_returned", "a failed universe fence is not completion");
  assert.ok(f.runtime.inspect.getFlightByID("flight-1"));
  assert.equal(f.initializeCalls(), 0);

  f.failFlush(false);
  f.runtime._testing.progressRetirements(T1 + 5);
  assert.equal(f.durable().retirements[f.operationID].state, "equipment_returned");
  assert.ok(f.runtime.inspect.getFlightByID("flight-1"),
    "the durable receipt gets its own pass before outgoing identity release");
  assert.equal(f.initializeCalls(), 0);
});

test("terminal returned journey history permits empty-cargo equipment settlement", { skip }, () => {
  const f = fixture();
  const flight = f.state.flights["flight-1"];
  flight.lastMissionJourney = { ownerID: "returned-mission", status: "returned", arrivedAtMs: T1 };
  flight.journeyHullState = { actor_1: { typeID: 100, condition: { armorDamage: 2 },
    modules: [{ typeID: 200 }], cargo: [] } };
  flight.miningManifest = { depositStatus: "delivered", depositID: "receipt-1", ore: [] };
  f.state.actors.actor_1.miningHold = { ore: [], volumeM3: 0 };
  f.runtime._testing.setRuntimeStateForTest(f.state, T1);
  f.failReturn(false);
  f.runtime._testing.progressRetirements(T1 + 1);
  assert.equal(f.returnCalls(), 1);
  assert.equal(f.runtime.inspect.listRetirements()[0].state, "equipment_returned");
  const retained = f.runtime.inspect.getFlightByID("flight-1");
  assert.equal(retained.lastMissionJourney.ownerID, "returned-mission");
  assert.equal(retained.journeyHullState.actor_1.condition.armorDamage, 2);
});

test("terminal returned journey with loaded ore cannot retire", { skip }, () => {
  const f = fixture();
  const flight = f.state.flights["flight-1"];
  flight.lastMissionJourney = { status: "returned" };
  flight.journeyHullState = { actor_1: { cargo: [{ typeID: 16265, quantity: 2000 }], modules: [] } };
  f.state.actors.actor_1.miningHold = { ore: [{ typeID: 16265, quantity: 2000 }], volumeM3: 2000 };
  f.runtime._testing.setRuntimeStateForTest(f.state, T1);
  f.failReturn(false);
  f.runtime._testing.progressRetirements(T1 + 1);
  assert.equal(f.returnCalls(), 0);
  const record = f.runtime.inspect.listRetirements()[0];
  assert.equal(record.state, "retirement_pending_busy");
  assert.ok(record.blockers.includes("mining-hold-custody-pending:actor_1"));
});

test("remote docking cannot settle equipment until the issued base is actually reached", { skip }, () => {
  const f = fixture({ returnStationID: 60000364 });
  f.failReturn(false);
  f.runtime._testing.progressRetirements(T1 + 1);
  const record = f.runtime.inspect.listRetirements()[0];
  assert.equal(f.returnCalls(), 0);
  assert.notEqual(record.state, "equipment_returned");
  assert.equal(record.equipmentSettledAtMs, 0);
  assert.ok(f.runtime.inspect.getFlightByID("flight-1"));
});

test("retirement progress visits the active index, not completed audit history", { skip }, () => {
  const f = fixture();
  const state = stateStore.buildDefaultState();
  for (let index = 0; index < 5_000; index += 1) {
    const operationID = `completed-${index}`;
    state.retirements[operationID] = {
      operationID,
      state: "replacement_activated",
      outgoingFlightID: `old-flight-${index}`,
    };
  }
  state.retirements.active = {
    operationID: "active",
    state: "custody_settlement_pending",
    outgoingFlightID: "active-flight",
    outgoingActorIDs: ["missing-actor"],
    heldEquipment: [],
  };
  state.flights["active-flight"] = {
    flightID: "active-flight",
    actorIDs: ["missing-actor"],
    phase: "docked",
  };
  f.runtime._testing.setRuntimeStateForTest(state, T1);
  f.runtime._testing.progressRetirements(T1 + 1);
  const metrics = f.runtime._testing.getRetirementProgressMetrics();
  assert.equal(metrics.activeIndexSize, 1);
  assert.equal(metrics.lastActiveRowsVisited, 1);
});

test("a stalled intact ship remains recoverable until an explicit reconciled result", { skip }, () => {
  const f = fixture();
  f.state.flights["flight-1"].phase = "virtual_transit";
  const result = f.runtime.resolveRetirement(f.operationID, {
    outcome: "recovered",
  }, T1 + 1);
  assert.equal(result.success, true);
  const record = f.runtime.inspect.listRetirements()[0];
  assert.equal(record.state, "returning_to_base");
  assert.equal(record.equipmentSettledAtMs, 0);
  assert.equal(f.lossCalls(), 0);
  assert.ok(f.runtime.inspect.getActorByID("actor_1"));
});

test("confirmed unrecoverability records a loss receipt and exact supply demand without a timeout", { skip }, () => {
  const f = fixture();
  f.failReturn(false);
  const result = f.runtime.resolveRetirement(f.operationID, {
    outcome: "confirmed_lost",
    actorIDs: ["actor_1"],
    reason: "operator reconciled destroyed fixture",
    evidenceID: "fixture-loss-1",
  }, T1 + 1);
  assert.equal(result.success, true);
  assert.deepEqual(result.data.demandIDs, ["replacement-demand-1"]);
  const record = result.data.retirement;
  // internal-docs/DECISIONS-queue-20261002.md, Capsuleer respawn rule/design
  // (owner, 3 Oct): a retiring pilot remains a clone awaiting its finite fit.
  assert.equal(record.state, "retirement_pending_busy");
  assert.equal(record.equipmentSettledAtMs, 0);
  assert.equal(record.heldEquipment[0].status, "confirmed_lost");
  assert.match(record.heldEquipment[0].lossReceipt.receiptID, /^test-loss:/);
  assert.deepEqual(record.replacement.supplyDemandIDs, ["replacement-demand-1"]);
  assert.equal(record.lossEvidenceID, "fixture-loss-1");
  assert.equal(f.lossCalls(), 1);
  assert.equal(f.initializeCalls(), 0);
  assert.ok(f.runtime.inspect.getActorByID("actor_1"),
    "confirmed loss does not release the outgoing identity before its receipt is fenced");
  assert.equal(f.state.actors.actor_1.stockDrawn, false);
  assert.equal(f.runtime.capsuleers.get(f.state.actors.actor_1).phase, "home");
  f.runtime.resolveRetirement(f.operationID, { outcome: "confirmed_lost", actorIDs: ["actor_1"],
    reason: "operator reconciled destroyed fixture", evidenceID: "fixture-loss-1" }, T1 + 2);
  assert.equal(f.lossCalls(), 1, "replaying the evidence must not debit a second fit");
});

test("a durable replacement identity retries stock and activates before departure", { skip }, () => {
  const f = fixture();
  const state = stateStore.buildDefaultState();
  state.populationSize = 400;
  state.actors.actor_2 = {
    actorID: "actor_2",
    flightID: "replacement-flight",
    corporationID: 42,
    shipTypeID: 100,
    stockDrawn: false,
    stockReservationID: null,
    awaitingStockShipTypeID: 100,
    retirementReplacementOperationID: f.operationID,
  };
  state.flights["replacement-flight"] = {
    flightID: "replacement-flight",
    actorIDs: ["actor_2"],
    family: "hauler",
    phase: f.runtime.PHASE.DOCKED,
    routeID: ROUTE.routeID,
    currentNodeIndex: 0,
    currentSystemID: 30000142,
    retirementReplacementOperationID: f.operationID,
  };
  state.retirements[f.operationID] = {
    operationID: f.operationID,
    outgoingFlightID: "flight-1",
    outgoingActorIDs: ["actor_1"],
    state: "replacement_demand_pending",
    equipmentSettledAtMs: T1,
    replacement: {
      status: "demand_pending",
      flightIDs: ["replacement-flight"],
      actorIDs: ["actor_2"],
      supplyDemandIDs: ["replacement-demand-1"],
    },
  };
  f.runtime._testing.setRuntimeStateForTest(state, T1);
  f.runtime._testing.setRetirementDurabilityForTest(f.operationID, {
    replacementIdentity: false,
  });
  f.failFlush(true);
  f.runtime._testing.progressRetirements(T1 + 1);
  assert.equal(f.drawCalls(), 0, "stock cannot be tried before the identity fence");

  f.failFlush(false);
  f.runtime._testing.progressRetirements(T1 + 2);
  assert.equal(f.drawCalls(), 0, "the identity fence gets its own pass boundary");
  f.allowDraw(true);
  assert.equal(f.runtime.machines.shouldHoldFlightAwaitingStock(
    state.flights["replacement-flight"], T1 + 3,
  ), true, "the successful retry still waits for its activation fence");
  assert.equal(f.drawCalls(), 1);
  assert.equal(state.actors.actor_2.stockDrawn, true);

  f.failFlush(true);
  f.runtime._testing.progressRetirements(T1 + 4);
  assert.equal(f.runtime.inspect.listRetirements()[0].state, "replacement_activated");
  assert.equal(f.runtime.machines.shouldHoldFlightAwaitingStock(
    state.flights["replacement-flight"], T1 + 5,
  ), true, "a failed activation fence still holds departure");

  f.failFlush(false);
  f.runtime._testing.progressRetirements(T1 + 6);
  assert.equal(f.runtime.machines.shouldHoldFlightAwaitingStock(
    state.flights["replacement-flight"], T1 + 7,
  ), false);
});

test("a loss the ledger settled before the record was saved is adopted, not left unreturnable", { skip }, () => {
  const f = fixture();
  f.failReturn(false);
  f.ledgerLost(true);
  f.runtime._testing.progressRetirements(T1 + 1);
  const record = f.runtime.inspect.listRetirements()[0];
  assert.equal(f.returnCalls(), 0, "a lost issue is not returned");
  assert.equal(record.state, "confirmed_lost");
  assert.ok(record.equipmentSettledAtMs > 0);
  assert.equal(record.heldEquipment[0].status, "confirmed_lost");
  assert.equal(record.heldEquipment[0].lossReceipt.receiptID, "ledger-loss:actor_1");
});

test("a retirement pass makes all of its settlements durable with one flush", { skip }, () => {
  const f = fixture();
  f.failReturn(false);
  for (const index of [2, 3]) {
    const flightID = `flight-${index}`, actorID = `actor_${index}`, operationID = `${f.operationID}-${index}`;
    f.state.actors[actorID] = { ...f.state.actors.actor_1, actorID, flightID,
      stockReservationID: `issued-fit-${index}`, retirementOperationID: operationID };
    f.state.flights[flightID] = { ...f.state.flights["flight-1"], flightID, actorIDs: [actorID],
      retirementOperationID: operationID };
    f.state.retirements[operationID] = { ...structuredClone(f.state.retirements[f.operationID]), operationID,
      outgoingFlightID: flightID, outgoingActorIDs: [actorID],
      heldEquipment: [{ actorID, corporationID: 42, shipTypeID: 100, token: `issued-fit-${index}`, status: "held" }] };
  }
  f.runtime._testing.setRuntimeStateForTest(f.state, T1);
  const before = f.flushes();
  f.runtime._testing.progressRetirements(T1 + 1);
  assert.deepEqual(f.runtime.inspect.listRetirements().map(row => row.state),
    ["equipment_returned", "equipment_returned", "equipment_returned"]);
  assert.equal(f.returnCalls(), 3);
  assert.equal(f.flushes() - before, 1, "one durable flush for the pass, not one per flight");
  for (const record of Object.values(f.durable().retirements)) {
    assert.equal(record.state, "equipment_returned", "and the flush carried every settlement");
  }
});

test("completed retirements are kept to a recent window and pruned through the store's removal channel", { skip }, () => {
  const f = fixture();
  const state = stateStore.buildDefaultState();
  for (let index = 0; index < 260; index += 1) {
    const operationID = `completed-${String(index).padStart(3, "0")}`;
    state.retirements[operationID] = { operationID, state: "replacement_activated",
      outgoingFlightID: `old-${index}`, createdAtMs: T1 + index, updatedAtMs: T1 + index };
  }
  // A live replacement flight still names the oldest record: it must survive.
  state.retirements["completed-000"].updatedAtMs = 1;
  state.actors.keeper = { actorID: "keeper", flightID: "keeper-flight", retirementReplacementOperationID: "completed-000" };
  state.flights["keeper-flight"] = { flightID: "keeper-flight", actorIDs: ["keeper"], phase: "docked",
    retirementReplacementOperationID: "completed-000" };
  state.retirements.pending = { operationID: "pending", state: "custody_settlement_pending",
    outgoingFlightID: "pending-flight", outgoingActorIDs: [], heldEquipment: [], createdAtMs: 1, updatedAtMs: 1 };
  state.flights["pending-flight"] = { flightID: "pending-flight", actorIDs: [], phase: "docked" };
  f.runtime._testing.setRuntimeStateForTest(state, T1);
  f.runtime._testing.progressRetirements(T1 + 1);
  const kept = Object.keys(f.runtime._testing.getRuntimeStateForTest().retirements);
  assert.equal(kept.length, 200 + 1 + 1, "the newest 200 completed, the referenced one, and the pending one");
  assert.ok(kept.includes("completed-000"), "a record a live flight names is never pruned");
  assert.ok(kept.includes("pending"), "a non-terminal record is never pruned");
  assert.ok(!kept.includes("completed-001"), "an old unreferenced completed record is gone");
  assert.ok(kept.includes("completed-259"));
  assert.equal(f.runtime.persistence.checkpoint(T1 + 2), true);
  const removed = f.batches().at(-1).removedRetirementIDs;
  assert.equal(removed.length, 260 - 200 - 1);
  assert.ok(removed.includes("completed-001") && !removed.includes("completed-000"));
});

test("with the corporation stock ledger off, a replacement flight activates without a draw and is not held", { skip }, () => {
  const f = fixture({ corporationStock: false });
  const state = stateStore.buildDefaultState();
  state.populationSize = 400;
  state.actors.actor_2 = { actorID: "actor_2", flightID: "replacement-flight", corporationID: 42, shipTypeID: 100,
    stockDrawn: false, stockReservationID: null, awaitingStockShipTypeID: 100,
    retirementReplacementOperationID: f.operationID };
  state.flights["replacement-flight"] = { flightID: "replacement-flight", actorIDs: ["actor_2"], family: "hauler",
    phase: f.runtime.PHASE.DOCKED, routeID: ROUTE.routeID, currentNodeIndex: 0, currentSystemID: 30000142,
    retirementReplacementOperationID: f.operationID };
  state.retirements[f.operationID] = { operationID: f.operationID, outgoingFlightID: "flight-1",
    outgoingActorIDs: ["actor_1"], state: "grounded_stock_shortage", equipmentSettledAtMs: T1,
    replacement: { status: "grounded_stock_shortage", flightIDs: ["replacement-flight"], actorIDs: ["actor_2"],
      supplyDemandIDs: [] } };
  f.runtime._testing.setRuntimeStateForTest(state, T1);
  f.runtime._testing.progressRetirements(T1 + 1);
  assert.equal(f.runtime.inspect.listRetirements()[0].state, "replacement_activated");
  assert.equal(f.drawCalls(), 0, "nothing was drawn: the ledger is off");
  f.runtime._testing.progressRetirements(T1 + 2);
  assert.equal(f.runtime.machines.shouldHoldFlightAwaitingStock(
    state.flights["replacement-flight"], T1 + 3,
  ), false, "the replacement flight departs");
});
