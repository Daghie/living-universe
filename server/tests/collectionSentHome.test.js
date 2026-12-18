"use strict";
// b29 (Tidy 4 FIND-territory-refusals-planner item 3, coordinator GO): a pick-up hauler the territory check sends home
// (livingTerritoryGoHome) frees its station-collection job at once through the same refund branch the 30-min stall uses.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const collectionModule = require("../src/space/npc/ambientTraffic/livingStationCollection");
const { createStationCollection, COLLECTION_STALL_MS } = collectionModule;
const { createTerritoryGoHome } = require("../src/space/npc/ambientTraffic/livingTerritoryGoHome");
const owner = EMPLOYERS.find(row => row.specialty === "industry");
const home = 60000001, foreign = 60000002;
const MIN = 60_000;

function fixture() {
  const state = { jobs: {}, stationTrades: {} }, living = { actors: { carrier: { role: "hauler" } }, flights: {
    hauler: { flightID: "hauler", family: "hauler", actorIDs: ["carrier"], phase: "docked", stationID: home,
      currentSystemID: 1, currentNodeIndex: 0, homeCorporationID: owner.corporationID },
  } };
  const flight = living.flights.hauler;
  const funds = { factionID: owner.factionID, cashISK: 100, escrowISK: 0 };
  let fills = 0;
  const world = { getStationByID: id => [home, foreign].includes(id) ? { stationID: id,
    solarSystemID: id === home ? 1 : 2, corporationID: id === home ? owner.corporationID : 1000045 } : null,
    getSolarSystemByID: () => ({ security: 1 }) };
  const routePlanner = { buildRouteSpec: (from, to) => ({ systemIDs: [from.systemID, to.systemID],
    endpointStationIDs: [from.stationID, to.stationID], allowedLogisticsClasses: ["feeder"] }),
    routeSupportsProfile: () => true };
  const pool = { credit: () => ({ success: true }) };
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool, market: async () => {}, canUseStation: (_, id) => id === home,
    purchase: async row => { fills++; return { quantity: row.quantity, price: row.price }; } });
  const closed = [];
  const make = () => createStationCollection({ state, world, routePlanner,
    ledger: { factionAccess: { authorize: (_, stationID) => stationID === home } },
    getDockedStationID: f => f.stationID, getFlightLogisticsProfile: () => ({ capacityM3: 20, maximumCargoValueISK: 100 }),
    assignRoute: (f, route) => { f.route = route; f.routeID = route.routeID; return true; },
    markFlight: () => {}, checkpoint: () => {},
    completeJob: (job, f, status) => { closed.push(status); job.status = status; if (f) f.freightJobID = null; },
    exchange: () => exchange });
  const input = { corporationID: owner.corporationID, stationID: foreign, destinationStationID: home,
    quantity: 10, typeID: 34, typeName: "Tritanium", volume: 2, price: 3, orderID: "offer" };
  const saved = [], lines = [];
  // goHome as the runtime wires it (livingUniverseRuntime sendRefusedFlightHome -> economy noteCollectionSentHome).
  const goHome = createTerritoryGoHome({
    returnHome: () => null, baseFor: () => ({ stationID: home, systemID: 1, routeIDs: [] }), routeByID: () => null,
    allowsRoute: () => true, dockedPhase: "docked", dwellMs: () => 0, actors: () => [], syncActorSystem: () => {},
    markDirty: () => {}, schedule: () => {},
    onSentHome: (f, nowMs) => collectionModule.sentHome?.({ state, flight: f, nowMs,
      checkpoint: (jobID, tradeID) => saved.push([jobID, tradeID]), log: line => lines.push(line) }),
  });
  return { state, living, flight, funds, exchange, collection: make(), make, input, closed, goHome, saved, lines,
    get fills() { return fills; } };
}
async function reserve(f, nowMs = 1) {
  const reserved = f.collection.reserve(f.input, f.living, nowMs);
  assert.ok(reserved);
  const row = await f.exchange.buy({ ...f.input, quantity: reserved.quantity, collection: { jobID: reserved.jobID } });
  return { row, job: f.state.jobs[reserved.jobID] };
}
function assertBalanced(f) {
  assert.equal(f.funds.cashISK, 100, "cash fully restored");
  assert.equal(f.funds.escrowISK, 0, "nothing left in escrow");
}
// The hauler is out on its pick-up (left home, not docked) when the territory check sends it home.
function sendHome(f, nowMs) {
  f.flight.phase = "transit"; f.flight.stationID = null;
  assert.equal(f.goHome(f.flight, nowMs), true);
  f.flight.stationID = home;   // goHome docks it at its base
}

test("sent home mid pick-up: the job is cancelled at once and the next reconcile refunds and frees the hauler, once", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  assert.equal(f.funds.cashISK, 70);
  sendHome(f, 3_000);
  assert.equal(job.status, "cancelled");
  assert.equal(job.collectionError, "COLLECTION_SENT_HOME");
  assert.deepEqual(f.saved, [[job.jobID, row.tradeID]], "saved once with its trade");
  assert.equal(f.lines.length, 1); assert.match(f.lines[0], /\[StationCollection\] sent-home job=/);
  f.collection.reconcile(f.living, 4_000);
  assert.equal(row.status, "rejected");
  assertBalanced(f);
  assert.equal(f.fills, 0);
  assert.equal(job.collectionClosed, true);
  assert.equal(f.flight.freightJobID, null, "the hauler is free for duty");
  assert.deepEqual(f.closed, ["lost"], "closed once");
});

test("after COLLECTION_SENT_HOME and its refund, the 30-min stall deadline never refunds the same job again", async () => {
  const f = fixture(), { job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  sendHome(f, 3_000);
  f.collection.reconcile(f.living, 4_000);
  for (let at = 5_000; at <= 5_000 + COLLECTION_STALL_MS + 10 * MIN; at += MIN) f.collection.reconcile(f.living, at);
  assert.equal(job.collectionError, "COLLECTION_SENT_HOME", "the stall never re-marks it");
  assertBalanced(f);
  assert.deepEqual(f.closed, ["lost"], "one close, one refund");
  // A second goHome of the same (now free) hauler changes nothing.
  sendHome(f, 6_000 + COLLECTION_STALL_MS);
  assert.equal(f.lines.length, 1);
});

test("the sent-home hauler is not re-reserved before its job is released (it still carries the job)", async () => {
  const f = fixture(), { job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  sendHome(f, 3_000);
  assert.equal(f.flight.freightJobID, job.jobID);
  assert.equal(f.collection.reserve({ ...f.input, orderID: "other" }, f.living, 3_500), null, "no second job on it");
  f.collection.reconcile(f.living, 4_000);
  assert.equal(f.flight.freightJobID, null);
});

test("a purchase the exchange owns (market saga) is left to the exchange, as the stall does", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  row.marketSaga = { id: "saga" };
  sendHome(f, 3_000);
  assert.notEqual(job.status, "cancelled");
  assert.equal(job.collectionError, undefined);
  assert.deepEqual(f.saved, []);
});

test("kill -9 after sent-home: the saved cancelled job refunds exactly once in a fresh service", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  sendHome(f, 3_000);
  assert.equal(job.status, "cancelled");
  const again = f.make();
  for (let i = 0; i < 4; i++) again.reconcile(f.living, 4_000 + i * MIN);
  assert.equal(row.status, "rejected");
  assertBalanced(f);
  assert.deepEqual(f.closed, ["lost"]);
});

test("a hauler with no station pick-up is sent home as before (no job touched, no line)", () => {
  const f = fixture();
  sendHome(f, 3_000);
  assert.deepEqual(f.saved, []); assert.equal(f.lines.length, 0);
});

test("a failing job release never blocks going home: one line says the stall deadline frees it instead", () => {
  const lines = [];
  const goHome = createTerritoryGoHome({
    returnHome: () => null, baseFor: () => ({ stationID: home, systemID: 1, routeIDs: [] }), routeByID: () => null,
    allowsRoute: () => true, dockedPhase: "docked", dwellMs: () => 0, actors: () => [], syncActorSystem: () => {},
    markDirty: () => {}, schedule: () => {}, onSentHome: () => { throw Error("boom"); }, log: line => lines.push(line) });
  const flight = { flightID: "x", phase: "transit", currentSystemID: 2 };
  assert.equal(goHome(flight, 1), true);
  assert.equal(flight.phase, "docked");
  assert.equal(lines.length, 1); assert.match(lines[0], /stall deadline frees it instead/);
});
