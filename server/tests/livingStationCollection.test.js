"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createStationCollection, publicRouteAllowed } = require("../src/space/npc/ambientTraffic/livingStationCollection");
const roleWorkContracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");
const owner = EMPLOYERS.find(row => row.specialty === "industry");
const home = 60000001, foreign = 60000002;
function fixture(overrides = {}) {
  const state = { jobs: {}, stationTrades: {} }, living = { actors: { carrier: { role: "hauler" } }, flights: {
    hauler: { flightID: "hauler", family: "hauler", actorIDs: ["carrier"], phase: "docked", stationID: home, currentSystemID: 1, homeCorporationID: owner.corporationID },
  } };
  const flight = living.flights.hauler;
  const funds = { factionID: owner.factionID, cashISK: 100, escrowISK: 0 };
  const credits = new Map(); let fills = 0, lowsec = false;
  const world = { getStationByID: id => [home, foreign].includes(id) ? { stationID: id,
    solarSystemID: id === home ? 1 : 2, corporationID: id === home ? owner.corporationID : 1000045 } : null,
    getSolarSystemByID: id => ({ security: lowsec && id === 2 ? 0.4 : 1 }) };
  const routePlanner = { buildRouteSpec: (from, to) => ({ systemIDs: [from.systemID, to.systemID],
    endpointStationIDs: [from.stationID, to.stationID], allowedLogisticsClasses: ["feeder"] }),
    routeSupportsProfile: () => true };
  const pool = { credit: input => { credits.set(input.token, structuredClone(input)); return { success: true }; } };
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool, market: async () => {}, canUseStation: (_, id) => id === home,
    purchase: async row => { fills++; return { quantity: row.quantity, price: row.price }; } });
  const collection = createStationCollection({ state, world, routePlanner,
    ledger: { factionAccess: { authorize: (_, stationID) => stationID === home } },
    getDockedStationID: f => f.stationID, getFlightLogisticsProfile: () => ({ capacityM3: 20, maximumCargoValueISK: 100 }),
    assignRoute: (f, route, _now, options) => { f.route = route; f.routeID = route.routeID; f.restoreOptions = options; return true; }, markFlight: () => {}, checkpoint: () => {},
    completeJob: (job, f, status) => { job.status = status; if (f) f.freightJobID = null; }, exchange: () => exchange, ...overrides });
  const input = { corporationID: owner.corporationID, stationID: foreign, destinationStationID: home,
    quantity: 10, typeID: 34, typeName: "Tritanium", volume: 2, price: 3, orderID: "offer" };
  return { state, living, flight, funds, credits, world, collection, exchange, input,
    get fills() { return fills; }, lowsec: () => { lowsec = true; } };
}
async function reserve(f) {
  const reserved = f.collection.reserve(f.input, f.living, 1);
  assert.ok(reserved);
  const row = await f.exchange.buy({ ...f.input, quantity: reserved.quantity, collection: { jobID: reserved.jobID } });
  return { row, job: f.state.jobs[reserved.jobID] };
}
function arrive(f, job, stationID) { f.flight.stationID = stationID; job.status = "delivery_pending"; }

function courierWork(f) {
  const actor = { actorID: "courier", role: "courier", flightID: f.flight.flightID };
  const evidenceIndex = roleWorkContracts.buildEvidenceIndex({
    livingState: f.living,
    economyState: f.state,
  });
  return roleWorkContracts.evaluateActor({ actor, flight: f.flight,
    flightActors: [actor], legallyBased: true, evidenceIndex });
}

test("remote trade reserves a real hauler before buying and credits only physical home arrival", async () => {
  const f = fixture(), { row, job } = await reserve(f);
  assert.equal(courierWork(f).blocker, "COLLECTION_PICKUP_ASSIGNMENT_PENDING");
  assert.equal(f.fills, 0); assert.equal(f.funds.cashISK, 70);
  assert.equal(f.collection.reserve(f.input, f.living, 2), null);
  f.collection.reconcile(f.living, 2); assert.equal(job.status, "in_transit");
  assert.equal(courierWork(f).workStage, "assigned_pickup");
  await f.exchange.recover(); assert.equal(f.fills, 0);
  arrive(f, job, foreign); f.collection.reconcile(f.living, 3);
  assert.equal(courierWork(f).blocker, "COLLECTION_PURCHASE_PENDING");
  await f.exchange.recover(); assert.equal(f.fills, 1); assert.equal(f.credits.size, 0);
  assert.equal(row.status, "awaiting_collection");
  f.collection.reconcile(f.living, 4); assert.equal(job.destinationStationID, home);
  assert.equal(courierWork(f).workStage, "cargo_in_custody");
  arrive(f, job, home); f.collection.reconcile(f.living, 5); f.collection.reconcile(f.living, 6);
  assert.equal(row.status, "settled"); assert.equal(f.credits.size, 1);
  assert.equal([...f.credits.values()][0].stationID, home);
  assert.equal(f.flight.freightJobID, null);
});

test("collection waits for a hauler and recovers an old escort reservation without buying", async () => {
  const f = fixture();
  f.flight.family = "convoy";
  assert.equal(f.collection.reserve(f.input, f.living, 1), null);
  assert.equal(f.funds.cashISK, 100);
  f.flight.family = "hauler";
  const { row, job } = await reserve(f);
  f.collection.reconcile(f.living, 2);
  f.flight.family = "convoy";
  f.collection.reconcile(f.living, 3);
  assert.equal(job.collectionError, "HAULER_REQUIRED");
  assert.equal(job.status, "lost");
  assert.equal(row.status, "rejected");
  assert.equal(f.funds.cashISK, 100);
  assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.fills, 0);
  assert.equal(f.flight.freightJobID, null);
});

test("a shuttle in the hauler family cannot carry a market purchase", async () => {
  const f = fixture();
  f.living.actors.carrier.role = "shuttle";
  assert.equal(f.collection.reserve(f.input, f.living, 1), null);
  f.living.actors.carrier.role = "hauler";
  const { row, job } = await reserve(f);
  f.collection.reconcile(f.living, 2);
  f.living.actors.carrier.role = "shuttle";
  f.collection.reconcile(f.living, 3);
  assert.equal(job.collectionError, "HAULER_REQUIRED");
  assert.equal(row.status, "rejected");
  assert.equal(f.funds.cashISK, 100);
  assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.fills, 0);
});

test("a hauler lost before buying releases cash without acquiring any goods", async () => {
  const f = fixture(), { row, job } = await reserve(f);
  job.status = "lost"; f.collection.reconcile(f.living, 2); await f.exchange.recover();
  assert.equal(row.status, "rejected"); assert.equal(f.funds.cashISK, 100);
  assert.equal(f.funds.escrowISK, 0); assert.equal(f.fills, 0); assert.equal(f.credits.size, 0);
});

test("a lagging flight checkpoint restores the saved route without restarting its journey", async () => {
  const f = fixture(), { job } = await reserve(f);
  f.collection.reconcile(f.living, 2);
  f.flight.routeID = "old-world-checkpoint";
  f.collection.reconcile(f.living, 3);
  assert.equal(f.flight.routeID, job.routeID);
  assert.equal(f.flight.restoreOptions.preserveProgress, true);
  assert.equal(f.fills, 0); assert.equal(f.credits.size, 0);
});

test("loss after purchase spends the money and cannot later credit home stock", async () => {
  const f = fixture(), { row, job } = await reserve(f);
  f.collection.reconcile(f.living, 2); arrive(f, job, foreign);
  f.collection.reconcile(f.living, 3); await f.exchange.recover(); f.collection.reconcile(f.living, 4);
  job.status = "lost"; f.collection.reconcile(f.living, 5);
  assert.equal(row.status, "lost"); assert.equal(f.funds.cashISK, 70); assert.equal(f.funds.spentISK, 30);
  arrive(f, job, home); f.collection.reconcile(f.living, 6);
  assert.equal(f.credits.size, 0);
});

test("foreign warehouse access remains forbidden and unsafe collection routes are refused", async () => {
  const f = fixture();
  await assert.rejects(f.exchange.buy(f.input), /COLLECTION_REQUIRED/);
  await assert.rejects(f.exchange.buy({ ...f.input, destinationStationID: foreign }), /STATION_FORBIDDEN/);
  f.lowsec(); assert.equal(f.collection.reserve(f.input, f.living, 1), null);
  assert.equal(f.funds.cashISK, 100);
});

test("public travel permission is bound to the reserved flight, endpoints and war policy", () => {
  const f = fixture(), route = { collectionJobID: "job", systemIDs: [1, 2], endpointStationIDs: [home, foreign] };
  const flight = { ...f.flight, freightJobID: "job" };
  assert.equal(publicRouteAllowed({ world: f.world, flight, route, atWar: () => false }), true);
  assert.equal(publicRouteAllowed({ world: f.world, flight, route, atWar: () => true }), false);
  assert.equal(publicRouteAllowed({ world: f.world, flight: f.flight, route, atWar: () => false }), false);
  assert.equal(publicRouteAllowed({ world: f.world, flight, route: { ...route, systemIDs: [2, 1] }, atWar: () => false }), false);
});

test("collection requires the loading lead to be a hauler", () => {
  const f = fixture();
  f.living.actors.shuttle = { role: "shuttle" };
  f.flight.actorIDs = ["shuttle", "carrier"];
  assert.equal(f.collection.reserve(f.input, f.living, 1), null);
  assert.equal(f.funds.cashISK, 100);
});

test("the collection manifest is empty outbound and aboard one real hauler on the paid return", async () => {
  const f = fixture(), { row, job } = await reserve(f);
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  runtime._testing.setRuntimeStateForTest(f.state);
  const actor = { actorID: "carrier", role: "hauler" };
  f.collection.reconcile(f.living, 2);
  assert.deepEqual(runtime.getActorCargo(actor, f.flight), []);
  arrive(f, job, foreign); f.collection.reconcile(f.living, 3);
  await f.exchange.recover(); f.collection.reconcile(f.living, 4);
  assert.equal(row.status, "awaiting_collection");
  assert.equal(runtime.getActorCargo(actor, f.flight)[0].quantity, job.quantity);
  assert.equal(runtime.getFlightFreightHullCount(f.flight), 1);
  job.status = "lost"; f.collection.reconcile(f.living, 5);
  assert.deepEqual(runtime.getActorCargo(actor, f.flight), []);
  assert.equal(f.credits.size, 0);
});

test("a collection job that throws is reported and the other jobs still reconcile", async () => {
  const reported = [];
  const f = fixture({
    reportFailure: (stage, item, error) => reported.push({ stage, item, error }),
    completeJob: (job, flight, status) => {
      if (job.jobID === "poisoned") throw new Error("POISONED_JOB");
      job.status = status; if (flight) flight.freightJobID = null;
    },
  });
  // Inserted first so it is visited before the healthy job.
  f.state.jobs.poisoned = { jobID: "poisoned", stationCollection: true, status: "in_transit", stationTradeID: "missing-trade" };
  const { job } = await reserve(f);
  assert.doesNotThrow(() => f.collection.reconcile(f.living, 2));
  assert.equal(job.status, "in_transit");
  assert.equal(reported.length, 1);
  assert.equal(reported[0].stage, "stationCollection");
  assert.equal(reported[0].item.jobID, "poisoned");
  assert.match(reported[0].error.message, /POISONED_JOB/);
});

test("a collection job that throws without a failure reporter still isolates and records the failure", async () => {
  const f = fixture({
    completeJob: (job) => { if (job.jobID === "poisoned") throw new Error("POISONED_JOB"); },
  });
  f.state.jobs.poisoned = { jobID: "poisoned", stationCollection: true, status: "in_transit", stationTradeID: "missing-trade" };
  assert.doesNotThrow(() => f.collection.reconcile(f.living, 2));
  assert.equal(f.state.stageFailures.stationCollection.failures, 1);
  assert.match(f.state.jobs.poisoned.lastError, /POISONED_JOB/);
});

test("finished station trades are pruned after their last reader is done with them, and nothing live is", async () => {
  const day = 24 * 60 * 60 * 1000, now = 1_800_000_000_000;
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  const old = (extra) => ({ kind: "buy", status: "settled", createdAtMs: now - 60 * day, settledAtMs: now - 40 * day, ...extra });
  state.stationTrades = {
    settledOld: old({ tradeID: "settledOld" }),
    settledInValuationWindow: old({ tradeID: "settledInValuationWindow", settledAtMs: now - 20 * day }),
    lostOld: old({ tradeID: "lostOld", status: "lost", collectedAtMs: now - 40 * day }),
    rejectedOld: old({ tradeID: "rejectedOld", status: "rejected", settledAtMs: undefined, createdAtMs: now - 8 * day }),
    rejectedRecent: old({ tradeID: "rejectedRecent", status: "rejected", settledAtMs: undefined, createdAtMs: now - 2 * day }),
    closedSaleOld: { tradeID: "closedSaleOld", kind: "sell", status: "filled", createdAtMs: now - 60 * day, closedAtMs: now - 9 * day },
    purchasing: old({ tradeID: "purchasing", status: "purchasing" }),
    awaiting: old({ tradeID: "awaiting", status: "awaiting_collection" }),
    openSale: { tradeID: "openSale", kind: "sell", status: "open", createdAtMs: now - 90 * day },
    heldFill: { tradeID: "heldFill", kind: "sell", status: "cancelled", holdReason: "unsettled-fill", createdAtMs: now - 90 * day, closedAtMs: now - 90 * day },
    openCollection: old({ tradeID: "openCollection", collection: { jobID: "job-open" } }),
    closedCollection: old({ tradeID: "closedCollection", collection: { jobID: "job-closed" } }),
  };
  state.jobs = { "job-open": { jobID: "job-open", stationCollection: true, collectionClosed: false },
    "job-closed": { jobID: "job-closed", stationCollection: true, collectionClosed: true } };
  runtime._testing.setRuntimeStateForTest(state, now);
  await runtime._testing.pruneOldState(now);
  assert.deepEqual(Object.keys(state.stationTrades).sort(), ["awaiting", "heldFill", "openCollection", "openSale",
    "purchasing", "rejectedRecent", "settledInValuationWindow"].sort());
  // The uncredited-custody scan reads only what survived.
  assert.equal(runtime._testing.listUncreditedCustodyStock().length, 2);
});
