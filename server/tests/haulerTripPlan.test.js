"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createHaulerTripPlan } = require("../src/_secondary/haulerTripPlan");
const { createShipmentEscort, awaitingPickup, pickupOffer } = require("../src/_secondary/shipmentEscort");
const { createFreightSourceSelector } = require("../src/_secondary/freightSourceSelector");
function fixture() {
  const stations = new Map([1, 2, 3, 4].map(id => [id, { stationID: id, systemID: id }]));
  const outbound = { routeID: "empty", systemIDs: [1, 2] }, delivery = { systemIDs: [2, 3] };
  const f = { phase: "docked", currentSystemID: 1, currentNodeIndex: 0, routeID: "empty",
    operationalBaseStationID: 1, homeFactionID: 1, freightReposition: {} };
  const jobs = {}, assigned = [];
  let risk = { reposition: true, sourceStationID: 1, pickupStationID: 2, destinationStationID: 3,
    typeID: 34, deliveryRouteSpec: delivery, factionLogistics: true };
  const home = new Set([1, 2]);
  const routes = new Map([["empty", outbound]]);
  const describe = createHaulerTripPlan({ state: () => ({}), world: {},
    territory: { planFor: () => ({ baseFor: () => ({ stationID: 1 }) }),
      freightScope: () => ({ domestic: (_f, route) => route.systemIDs.every(id => home.has(id)) }) },
    catalog: { getStation: id => stations.get(id) }, route: id => routes.get(id),
    routePlanner: { buildRouteSpec: (a, b) => ({ routeID: `${a.stationID}-${b.stationID}`, systemIDs: [a.systemID, b.systemID],
      endpointStationIDs: [a.stationID, b.stationID] }) } }).describe;
  const escort = createShipmentEscort({ risk: () => risk, tripPlan: describe, route: id => routes.get(id),
    hauler: () => true, hasCargo: () => Boolean(f.freightJobID), homeTrip: () => true,
    mark() {}, job: id => jobs[id], dockedStation: () => f.phase === "docked" ? f.currentSystemID : 0,
    returnRoute: (_f, source, target) => ({ routeID: `${source}-${target}`, systemIDs: [source, target], endpointStationIDs: [source, target] }),
    assignRoute: (_f, route) => { assigned.push(route); routes.set(route.routeID, route); f.routeID = route.routeID; return true; } });
  return { f, jobs, assigned, escort, home, describe, setRisk: row => { risk = row; } };
}

test("an empty home leg waits for cover when its later delivery leaves home, through pickup and return", () => {
  const { f, jobs, assigned, escort, setRisk } = fixture();
  assert.equal(escort.sync(f, 1), true);
  const trip = f.shipmentEscort;
  assert.equal(trip.pickupStationID, 2); assert.equal(trip.sourceStationID, 1);
  assert.equal(trip.requiresEscort, true);
  f.phase = "virtual_transit"; escort.sync(f, 2);
  f.currentSystemID = 2; f.phase = "docked"; delete f.freightReposition; setRisk(null);
  assert.equal(escort.sync(f, 3), true); assert.equal(f.shipmentEscort, trip);
  assert.equal(awaitingPickup(f, 2), true);
  assert.equal(pickupOffer(f, { sourceStation: { stationID: 2 }, destinationStation: { stationID: 3 }, good: { typeID: 34 } }), true);
  assert.equal(pickupOffer(f, { sourceStation: { stationID: 2 }, destinationStation: { stationID: 4 }, good: { typeID: 34 } }), true,
    "pickup forecasts do not override a more urgent delivery at the same source");
  assert.equal(pickupOffer(f, { sourceStation: { stationID: 4 }, destinationStation: { stationID: 3 }, good: { typeID: 34 } }), false);
  f.freightJobID = "cargo"; jobs.cargo = { status: "in_transit" };
  escort.sync(f, 4); assert.equal(f.shipmentEscort, trip); assert.equal(trip.jobID, "cargo");
  assert.equal(trip.pickupStationID, undefined);
  f.currentSystemID = 3; jobs.cargo.status = "delivered"; f.freightJobID = null;
  escort.sync(f, 5); assert.equal(trip.returning, true);
  assert.deepEqual(assigned[0].systemIDs, [3, 1]); assert.equal(trip.returnRouteAssigned, true);
  escort.sync(f, 6); assert.equal(assigned.length, 1, "return replay cannot reassign the route");
  f.currentSystemID = 1; escort.sync(f, 7); assert.equal(f.shipmentEscort, undefined);
});

test("a trip wholly at home keeps its existing unescorted behavior", () => {
  const { f, escort, home } = fixture(); home.add(3);
  assert.equal(escort.sync(f, 1), false); assert.equal(f.shipmentEscort, undefined);
});

test("a foreign return alone requires cover before departure and an outside pickup returns to the operational home", () => {
  const ctx = fixture(); ctx.home.add(3);
  // Only the reverse path leaves home: every leg is tested, not just endpoints.
  const plan = createHaulerTripPlan({ state: () => ({}), world: {},
    territory: { planFor: () => ({ baseFor: () => ({ stationID: 1 }) }),
      freightScope: () => ({ domestic: (_f, r) => r.systemIDs.every(id => id !== 4) }) },
    catalog: { getStation: id => ({ stationID: id, systemID: id }) },
    route: () => ({ systemIDs: [1, 2] }),
    routePlanner: { buildRouteSpec: () => ({ systemIDs: [2, 4, 1] }) } });
  assert.equal(plan.describe(ctx.f, { sourceStationID: 1, destinationStationID: 2 }).requiresEscort, true);
  const outside = ctx.describe(ctx.f, { routeSpec: { systemIDs: [4, 3] }, sourceStationID: 4, destinationStationID: 3 });
  assert.equal(outside.requiresEscort, true); assert.equal(outside.sourceStationID, 1);
});

test("four retained source offers prefer home territory, then nearer gates, without enlarging the source cap", () => {
  const routes = new Map(); let routeReads = 0;
  const canHaul = () => true; canHaul.domestic = route => route.systemIDs[0] !== 2;
  const select = createFreightSourceSelector({ catalog: { getStation: id => ({ stationID: id }) },
    routePlanner: { buildRouteSpec: from => { routeReads++; return routes.get(from.stationID); } },
    isStationTransfer: () => false, canHaulRoute: canHaul });
  for (let id = 1; id <= 10; id++) routes.set(id, { systemIDs: Array.from({ length: id === 2 ? 2 : id + 2 }, () => id) });
  const request = { sources: [...routes.keys()].map(stationID => ({ stationID, available: 10 })),
    destinationStation: { stationID: 100 }, factionID: 1, lendable: r => r.available, authorize: () => ({}) };
  assert.deepEqual(select(request).candidates.map(r => r.source.stationID), [1, 3, 4, 5]);
  select(request); assert.equal(routeReads, 10, "one station-pair answer shared across repeated items");
});

test("only an unstarted home wait with no assigned wing may yield; away and enroute-cover trips retain custody", () => {
  const { unstartedHomeWait } = require("../src/_secondary/haulerWaitWork");
  const ctx = fixture(); ctx.escort.sync(ctx.f, 1);
  const check = () => unstartedHomeWait(ctx.f, 1, r => r.systemIDs.every(id => ctx.home.has(id)));
  assert.equal(check(), true);
  ctx.f.securityAssignment = { flightIDs: ["enroute-wing"] }; assert.equal(check(), false);
  ctx.f.securityAssignment = null;
  ctx.f.shipmentEscort.departed = true; assert.equal(check(), false);
  ctx.f.shipmentEscort.departed = false;
  ctx.home.delete(1); assert.equal(check(), false);
});

test("ordinary market custody returns once across a lost refund reply, even if its old flight is gone", async () => {
  const { createMarketWaitRelease } = require("../src/_secondary/haulerWaitWork");
  const job = { sourceReservationStatus: "applied", quantity: 17, status: "in_transit" };
  let stock = 0, receipt = false, loseReply = true, completed = 0;
  const release = createMarketWaitRelease({ job: () => job, checkpoint() {}, mark() {},
    refund: async () => {
      if (!receipt) { receipt = true; stock += job.quantity; }
      if (loseReply) { loseReply = false; throw Error("LOST_REFUND_REPLY"); }
      return { success: true };
    },
    complete: row => { row.status = "cancelled"; completed++; }, closePickup() {} });
  await assert.rejects(release(null, 1, new Map(), null, job), /LOST_REFUND_REPLY/);
  assert.ok(job.homeWorkReleaseAtMs); assert.equal(stock, 17); assert.equal(job.status, "in_transit");
  assert.equal(await release(null, 2, new Map(), null, job), true);
  assert.equal(stock, 17); assert.equal(job.status, "cancelled"); assert.equal(completed, 1);
  assert.equal(await release(null, 3, new Map(), null, job), true);
  assert.equal(stock, 17); assert.equal(completed, 1);
});

test("an outside-home local planet trip waits for its wing before the timer and before pickup after a loss", () => {
  const { arrive } = require("../src/_secondary/planetaryOperators/planetTrip");
  const job = { status: "planet_trip", sourceReservationStatus: "pending", factionID: 1, planetID: 4,
    typeID: 34, sourceStationID: 2, quantity: 3, cargoVolume: 3,
    planetTrip: { departedAtMs: 1, returnAtMs: 601, tripMs: 600 } };
  const flight = { shipmentEscort: {}, securityStatus: "waiting-for-escort" };
  let reads = 0;
  const pool = { listPlanetaryHoldings: () => { reads++; return [{ factionID: 1, planetID: 4, typeID: 34, berthStationID: 2, available: 3 }]; } };
  const at = nowMs => arrive(job, { pool, flight, nowMs, checkpoint() {} });
  assert.equal(at(1000), false); assert.equal(reads, 0); assert.equal(job.planetTrip.escortDepartedAtMs, undefined);
  flight.securityStatus = "protection-on-station";
  assert.equal(at(2000), false); assert.equal(job.planetTrip.returnAtMs, 2600); assert.equal(flight.shipmentEscort.departed, true);
  flight.securityStatus = "waiting-for-escort";
  assert.equal(at(3000), false); assert.equal(reads, 0); assert.equal(job.status, "planet_trip");
  flight.securityStatus = "protection-on-station";
  assert.equal(at(3001), true); assert.equal(reads, 1); assert.equal(job.status, "reserving");
});

test("a delivery changed from home to another station builds the missing explicit home return", () => {
  const { f, jobs, assigned, escort } = fixture();
  escort.sync(f, 1);
  Object.assign(f.shipmentEscort, { returnRouteSpec: null, departed: true, jobID: "changed" });
  delete f.shipmentEscort.pickupStationID;
  f.currentSystemID = 3; f.freightJobID = null; jobs.changed = { status: "delivered" };
  escort.sync(f, 2);
  assert.equal(f.shipmentEscort.returning, true);
  assert.deepEqual(assigned[0].systemIDs, [3, 1]);
  assert.equal(f.shipmentEscort.returnRouteAssigned, true);
});
