"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const runtimeModule = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const config = require("../src/config");
const NOW = 1700000000000;

function fixture(roles = ["hauler"], family = "hauler", dynamic = true) {
  const good = { typeID: 34, name: "Tritanium", volume: 1, priceAnchor: 2,
    shipmentQuantity: 180, targetQuantity: 0, category: "mineral" };
  const source = { stationID: 60000001, systemID: 1, hubTier: "local" };
  const destination = { stationID: 60000002, systemID: 2, hubTier: "local" };
  const route = { routeID: "fixture-route", systemIDs: [1, 2],
    endpointStationIDs: [source.stationID, destination.stationID],
    allowedLogisticsClasses: ["feeder"], riskBand: "highsec", routeClass: "feeder", dynamic };
  const catalog = { GOODS: [good], getGood: () => good, getRoute: () => route,
    getStation: id => id === source.stationID ? source : destination,
    getTargetQuantity: station => station.stationID === source.stationID ? 0 : 180,
    getProducerCeiling: () => 0 };
  const actors = Object.fromEntries(roles.map((role, i) => [`a${i}`, { actorID: `a${i}`, role }]));
  const flight = { flightID: "flight", family, actorIDs: Object.keys(actors), phase: "docked",
    routeID: route.routeID, currentNodeIndex: 0, currentSystemID: 1, direction: 1,
    logisticsProfile: { capacityM3: 100, maximumCargoValueISK: 1000000, shipmentMultiplier: 1 } };
  const living = { actors, flights: { flight } };
  const stock = new Map([[`${source.stationID}:34`, { station_id: source.stationID, type_id: 34, quantity: 1000, price: 2 }],
    [`${destination.stationID}:34`, { station_id: destination.stationID, type_id: 34, quantity: 0, price: 2 }]]);
  const receipts = new Map(), calls = [];
  let loseReserveReply = false, loseCreditReply = false;
  require("./helpers/removeEconomyWorld")();
  const state = stateStore.buildDefaultState();
  const options = { catalog,
    config: { ...config, livingEconomyEnabled: true, xEveEnabled: false },
    marketDaemonClient: { call: async (method, input) => {
      assert.equal(method, "AdjustSeedStock"); calls.push(input);
      if (!receipts.has(input.adjustment_id)) {
        const row = stock.get(`${input.station_id}:${input.type_id}`);
        row.quantity += input.delta_quantity;
        receipts.set(input.adjustment_id, structuredClone(row));
      }
      if (loseReserveReply && input.delta_quantity < 0) {
        loseReserveReply = false;
        throw Error("simulated lost reserve reply after debit");
      }
      if (loseCreditReply && input.delta_quantity > 0) {
        loseCreditReply = false;
        throw Error("simulated lost origin-return reply after credit");
      }
      return structuredClone(receipts.get(input.adjustment_id));
    } } };
  const runtime = runtimeModule.createLivingEconomyRuntime(options);
  runtime._testing.setRuntimeStateForTest(state, NOW);
  runtime._testing.setFreightAdaptersForTest({ assignFreightRoute: (f, spec) => {
    f.routeID = spec.routeID; f.dynamicRouteSpec = structuredClone(spec); return true;
  }, markLivingStateDirty: () => {}, getActorByID: id => actors[id] });
  runtime._testing.setRoutePlanningOpportunitiesForTest(dynamic ? [{ sourceStation: source, destinationStation: destination,
    good, routeSpec: route, sourceAvailable: 1000, destinationNeeded: 180, sourceUnitPrice: 2,
    destinationUnitPrice: 3, score: 100, travelMinutes: 1 }] : [], NOW);
  return { runtime, state, living, flight, stock, calls, source, destination,
    reopen: () => runtimeModule.createLivingEconomyRuntime(options),
    loseReserveReply: () => { loseReserveReply = true; }, loseCreditReply: () => { loseCreditReply = true; } };
}

for (const dynamic of [true, false]) {
  for (const role of ["escort", "shuttle", "courier", "market_operator"]) {
    test(`${dynamic ? "regional" : "authored"} freight rejects ${role} without touching stock`, async () => {
      const f = fixture([role], role === "escort" ? "convoy" : "hauler", dynamic);
      await f.runtime._testing.createJobs(f.living, f.stock, NOW);
      assert.equal(Object.keys(f.state.jobs).length, 0);
      assert.equal(f.calls.length, 0);
      assert.deepEqual(f.runtime.getActorCargo(f.living.actors.a0, f.flight), []);
    });
  }
}

test("a market shipment is aboard its hauler and destruction records the cargo loss once", async () => {
  const f = fixture();
  await f.runtime._testing.createJobs(f.living, f.stock, NOW);
  const [job] = Object.values(f.state.jobs);
  assert.ok(job);
  assert.equal(job.status, "in_transit");
  assert.equal(f.runtime.getActorCargo(f.living.actors.a0, f.flight)[0].quantity, job.quantity);
  const { createFlightLossRecovery } = require("../src/space/npc/ambientTraffic/livingFlightLossRecovery");
  f.flight.entityIDs = [42];
  f.living.actors.a0.liveEntityID = 42;
  f.living.metrics = { replacements: 0 };
  const losses = createFlightLossRecovery({ getState: () => f.living,
    getFlightActors: () => Object.values(f.living.actors), getLiveEntities: () => [],
    getEconomy: () => ({ ...f.runtime, registerReplacementLoss: () => [], registerSalvageOpportunity: null }),
    consumeKillCredit: () => 0, recordShipDestruction: () => {}, describeVictim: actor => ({ actorID: actor.actorID }),
    markActorDirty: () => {} });
  losses.handleLoss(null, f.flight, {}, NOW + 1, { preserveFlight: true });
  losses.handleLoss(null, f.flight, {}, NOW + 2, { preserveFlight: true });
  assert.equal(f.living.actors.a0.losses, 1);
  assert.equal(f.runtime.notifyFlightLoss(f.flight, ["a0"], NOW + 2), false);
  assert.equal(job.status, "lost");
  assert.equal(f.state.metrics.unitsLost, job.quantity);
  assert.equal(f.state.metrics.traderCargoLossValue, job.purchaseValue);
  assert.equal(f.stock.get(`${f.destination.stationID}:34`).quantity, 0);
});

test("an escorted carrier sizes and loads only real holds", async () => {
  const f = fixture(["hauler", "escort", "escort"], "convoy", false);
  await f.runtime._testing.createJobs(f.living, f.stock, NOW);
  const [job] = Object.values(f.state.jobs);
  assert.ok(job);
  assert.ok(job.cargoVolume <= 90, "escorts cannot enlarge the hauler's hold");
  const cargo = Object.values(f.living.actors).map(actor => f.runtime.getActorCargo(actor, f.flight));
  assert.equal(cargo.flat().reduce((sum, row) => sum + row.quantity, 0), job.quantity);
  assert.deepEqual(cargo.slice(1), [[], []]);
});
for (const interrupted of [false, true]) test(`surviving market cargo returns to origin after a full hour${interrupted ? " across an interrupted credit" : " and restart"}`, async () => {
  const f = fixture(["hauler", "hauler"]);
  // As in the existing multi-hold restart case, adopt an already reserved
  // two-hold shipment; the regional planner still dispatches one hold at a time.
  const job = { jobID: "return-multi-hold", kind: "station_freight", status: "in_transit",
    assignedFlightID: f.flight.flightID, typeID: 34, quantity: 180, cargoVolume: 180,
    sourceStationID: f.source.stationID, destinationStationID: f.destination.stationID,
    cargoCapacityM3: 100, cargoActorIDs: ["a0", "a1"], purchaseValue: 360 };
  f.state.jobs[job.jobID] = job; f.flight.freightJobID = job.jobID;
  f.stock.get(`${f.source.stationID}:34`).quantity -= job.quantity;
  f.runtime.getActorCargo(f.living.actors.a0, f.flight);
  const quantity = job.carrierCargoByActorID.a1.items[0].quantity;
  f.runtime.notifyFlightLoss(f.flight, ["a0"], NOW + 1);
  assert.equal(f.runtime.getFlightCargo(f.flight)[0].quantity, quantity);
  const group = { id: "cancel-crew", task: { freightJobID: job.jobID } };
  assert.equal(f.runtime.cancelFreightForRecovery(f.flight, group, NOW + 2), true);
  assert.equal(f.runtime.returnFreightForRecovery(f.flight, group, f.source, NOW + 100), false);
  await f.runtime._testing.processPendingDeliveries(f.living, f.stock, NOW + 100);
  assert.equal(f.runtime.returnFreightForRecovery(f.flight, group, f.source, NOW + 101), true);
  assert.equal(stateStore.writeState(f.state, { durable: true }).success, true);
  let saved = stateStore.readState({ strict: true }), reopened = f.reopen();
  reopened._testing.setRuntimeStateForTest(saved, NOW + 102);
  const hold = { freightJobID: job.jobID }, deadline = NOW + 100 + 3600000;
  assert.equal(reopened.releaseReturnedFreight(hold, deadline - 1), false);
  assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity, 1000 - job.quantity);
  assert.equal(reopened.releaseReturnedFreight(hold, deadline), false);
  if (interrupted) f.loseCreditReply();
  await reopened._testing.processPendingDeliveries(f.living, f.stock, deadline);
  if (interrupted) {
    assert.equal(saved.jobs[job.jobID].status, "return_release_pending");
    assert.equal(stateStore.writeState(saved, { durable: true }).success, true);
    saved = stateStore.readState({ strict: true }); reopened = f.reopen();
    reopened._testing.setRuntimeStateForTest(saved, deadline + 1);
    await reopened._testing.processPendingDeliveries(f.living, f.stock, deadline + 1);
  }
  assert.equal(saved.jobs[job.jobID].status, "cancelled");
  assert.equal(reopened.releaseReturnedFreight(hold, deadline + 2), true);
  await reopened._testing.processPendingDeliveries(f.living, f.stock, deadline + 3);
  assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity, 1000 - job.quantity + quantity);
  assert.equal(f.stock.get(`${f.destination.stationID}:34`).quantity, 0);
  assert.deepEqual(reopened.getActorCargo(f.living.actors.a0, f.flight), []);
});

test("a hauler behind an escort cannot be loaded by the front-slice sortie", async () => {
  const f = fixture(["escort", "hauler"], "convoy");
  await f.runtime._testing.createJobs(f.living, f.stock, NOW);
  assert.equal(Object.keys(f.state.jobs).length, 0);
  assert.equal(f.calls.length, 0);
});

test("legacy freight freezes only its own real crew once, independent of world size", () => {
  const f = fixture(["hauler", "escort", "hauler"], "convoy");
  for (let i = 0; i < 11000; i++) f.living.actors[`other:${i}`] = { actorID: `other:${i}`, role: "hauler" };
  f.living.actors.a0.stockReservationID = "original:a0";
  f.living.actors.a2.stockReservationID = "original:a2";
  const job = { jobID: "legacy-two-holds", status: "in_transit", assignedFlightID: f.flight.flightID,
    typeID: 34, quantity: 180, cargoVolume: 180, cargoCapacityM3: 100 };
  f.state.jobs[job.jobID] = job; f.flight.freightJobID = job.jobID;
  let reads = 0;
  f.runtime._testing.setFreightAdaptersForTest({ getActorByID: id => { reads++; return f.living.actors[id]; } });
  assert.equal(f.runtime.getActorCargo(f.living.actors.a0, f.flight)[0].quantity, 90);
  assert.equal(reads, 2);
  assert.deepEqual(job.cargoActorIDs, ["a0", "a2"]);
  assert.equal(job.carrierCargoByActorID.a2.issueToken, "original:a2");
  assert.equal(f.runtime.getActorCargo(f.living.actors.a2, f.flight)[0].quantity, 90);
  assert.equal(reads, 2, "frozen manifests need no further roster reads");
  assert.deepEqual(f.runtime.getActorCargo(f.living.actors.a1, f.flight), []);
  f.runtime.notifyFlightLoss(f.flight, ["a0"], NOW + 1);
  assert.equal(f.runtime.getActorCargo(f.living.actors.a2, f.flight)[0].quantity, 90);
  assert.equal(reads, 2);
});

test("a persisted multi-hold shipment preserves each hauler's share across a restart", () => {
  const f = fixture(["hauler", "hauler", "escort"], "convoy");
  // Seed an already reserved shipment: the regional planner currently
  // normalizes wingHulls away, so dispatch still sizes against one hold.
  const job = { jobID: "multi-hold", kind: "station_freight", status: "in_transit",
    assignedFlightID: f.flight.flightID, typeID: 34, quantity: 180, cargoVolume: 180,
    cargoCapacityM3: 100, cargoActorIDs: ["a0", "a1"] };
  f.state.jobs[job.jobID] = job;
  f.flight.freightJobID = job.jobID;
  f.stock.get(`${f.source.stationID}:34`).quantity -= job.quantity;
  assert.ok(job.cargoVolume > 90, "the shipment needs both real holds");
  assert.ok(job.cargoVolume <= 180, "the escort cannot add capacity");
  assert.equal(f.runtime.getFlightFreightHullCount(f.flight), 2);
  assert.deepEqual(job.cargoActorIDs, ["a0", "a1"]);
  const cargo = Object.values(f.living.actors).map(actor => f.runtime.getActorCargo(actor, f.flight));
  assert.equal(cargo.flat().reduce((sum, row) => sum + row.quantity, 0), job.quantity);
  assert.ok(cargo[0][0].quantity <= 90 && cargo[1][0].quantity <= 90);
  assert.deepEqual(cargo[2], []);
  assert.equal(stateStore.writeState(f.state, { durable: true }).success, true);
  const reopened = f.reopen();
  reopened._testing.setRuntimeStateForTest(stateStore.readState({ strict: true }), NOW + 1);
  assert.equal(reopened.getFlightFreightHullCount(f.flight), 2);
  assert.deepEqual(Object.values(f.living.actors).map(actor => reopened.getActorCargo(actor, f.flight)), cargo);
  assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity + job.quantity, 1000);
});

test("restart mid-delivery restores custody and credits the destination exactly once", async () => {
  const f = fixture();
  await f.runtime._testing.createJobs(f.living, f.stock, NOW);
  assert.equal(stateStore.writeState(f.state, { durable: true }).success, true);
  const saved = stateStore.readState({ strict: true });
  const [job] = Object.values(saved.jobs);
  const flight = structuredClone(f.flight);
  const living = { ...f.living, flights: { flight } };
  const reopened = f.reopen();
  reopened._testing.setRuntimeStateForTest(saved, NOW + 1);
  assert.equal(reopened.getActorCargo(living.actors.a0, flight)[0].quantity, job.quantity);
  assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity + job.quantity, 1000);
  assert.equal(reopened.notifyStationArrival(flight, f.destination.stationID, NOW + 2), true);
  await reopened._testing.processPendingDeliveries(living, f.stock, NOW + 3);
  await reopened._testing.processPendingDeliveries(living, f.stock, NOW + 4);
  assert.equal(job.status, "delivered");
  assert.equal(saved.metrics.traderSpend, job.purchaseValue);
  assert.equal(saved.metrics.traderRevenue, job.saleValue);
  assert.equal(saved.metrics.traderJobsValued, 1);
  assert.equal(saved.metrics.jobsDelivered, 1);
  assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity + f.stock.get(`${f.destination.stationID}:34`).quantity, 1000);
  assert.equal(f.stock.get(`${f.destination.stationID}:34`).quantity, job.quantity);
  assert.deepEqual(reopened.getActorCargo(living.actors.a0, flight), []);
});

for (const replaceCarrier of [false, true]) {
  test(`restart after a lost reservation reply ${replaceCarrier ? "refunds an incapable carrier" : "loads once without another debit"}`, async () => {
    const f = fixture();
    f.loseReserveReply();
    await f.runtime._testing.createJobs(f.living, f.stock, NOW);
    const [intent] = Object.values(f.state.jobs);
    assert.equal(intent.status, "reserving");
    assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity, 1000 - intent.quantity);
    assert.equal(stateStore.writeState(f.state, { durable: true }).success, true);
    const saved = stateStore.readState({ strict: true });
    const [job] = Object.values(saved.jobs);
    const reopened = f.reopen();
    reopened._testing.setRuntimeStateForTest(saved, NOW + 1);
    if (replaceCarrier) f.living.actors.a0.role = "courier";
    const recovery = reopened._testing.buildPulsePort().recoverReservingJobs;
    await recovery(f.living, f.stock, NOW + 2);
    await recovery(f.living, f.stock, NOW + 3);
    if (replaceCarrier) {
      assert.equal(job.status, "cancelled");
      assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity, 1000);
      assert.equal(f.flight.freightJobID, null);
      assert.deepEqual(reopened.getActorCargo(f.living.actors.a0, f.flight), []);
    } else {
      assert.equal(job.status, "in_transit");
      assert.equal(f.stock.get(`${f.source.stationID}:34`).quantity +
        reopened.getActorCargo(f.living.actors.a0, f.flight)[0].quantity, 1000);
    }
    assert.equal(f.stock.get(`${f.destination.stationID}:34`).quantity, 0);
  });
}
