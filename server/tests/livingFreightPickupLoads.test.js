"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createFreightPickupLoads } = require("../src/_secondary/freightPickupLoads");
const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");

function offer(source = 10, destination = 20, quantity = 30, need = 100, factionID = 500001) {
  return { factionLogistics: true, factionID, corporationID: factionID,
    sourceStation: { stationID: source }, destinationStation: { stationID: destination },
    good: { typeID: 34, name: "Tritanium", shipmentQuantity: 100, volume: 1 },
    routeSpec: { allowedLogisticsClasses: ["feeder"], riskBand: "highsec", routeClass: "feeder" },
    sourceAvailable: quantity, destinationNeeded: need, sourceUnitPrice: 1,
    score: 1, jumps: 1, travelMinutes: 1 };
}
function crew(id, stationID, capacity = 10, factionID = 500001, enroute = false) {
  return { flightID: id, actorIDs: [id], homeCorporationID: factionID, stationID,
    family: "hauler", phase: enroute ? "virtual_travel" : "docked",
    profile: { logisticsClass: "feeder", capacityM3: capacity / 0.9, maximumCargoValueISK: 1000000 },
    ...(enroute ? { freightReposition: { status: "enroute", targetStationID: stationID } } : {}) };
}
function build(opportunities, flights = [], extra = {}) {
  const livingState = { actors: Object.fromEntries(flights.map(flight => [flight.flightID, { role: "hauler" }])),
    flights: Object.fromEntries(flights.map(flight => [flight.flightID, flight])) };
  return createFreightPickupLoads({ opportunities, livingState, routePlanner: planner,
    employerOf: factionID => ({ factionID }), hasCargoHauler: flight => flight.family === "hauler",
    getDockedStationID: flight => flight.stationID, getFlightLogisticsProfile: flight => flight.profile,
    allowsRoute: () => true, reportFailure: (_flight, error) => { throw error; }, ...extra });
}
function take(plan, rows, flight) {
  const candidate = planner.chooseForFlight(flight, rows[0].sourceStation.stationID,
    rows.map(row => plan.remaining.get(row)), flight.profile);
  if (candidate) plan.reserve(flight, candidate);
  return candidate;
}

test("duplicate destinations cannot multiply one source's three loads", () => {
  const rows = [offer(), offer(10, 30)], plan = build(rows);
  for (let i = 0; i < 3; i++) assert.equal(take(plan, rows, crew(String(i), 40)).quantity, 10);
  assert.equal(take(plan, rows, crew("fourth", 40)), null);
  assert.deepEqual([...plan.remaining.values()].map(row => row.sourceAvailable), [0, 0]);
});

test("two sources cannot promise the same destination load twice", () => {
  const rows = [offer(10, 20, 30, 10), offer(30, 20, 30, 10)], plan = build(rows);
  assert.equal(take(plan, [rows[0]], crew("first", 40)).quantity, 10);
  assert.equal(take(plan, [rows[1]], crew("second", 40)), null);
});

test("different crews count the quantities their own real trip sizing would carry", () => {
  const row = offer(), rows = [row];
  const plan = build(rows, [crew("small", 10, 5, 500001, true), crew("large", 10, 20, 500001, true)]);
  assert.equal(plan.remaining.get(row).sourceAvailable, 5);
  assert.equal(take(plan, rows, crew("partial", 40)).quantity, 5);
  assert.equal(take(plan, rows, crew("extra", 40)), null);
});

test("a docked crew is counted ahead of an approaching crew at the same source", () => {
  const row = offer(10, 20, 10), plan = build([row], [
    crew("a-approaching", 10, 10, 500001, true), crew("z-docked", 10),
  ]);
  plan.release(crew("a-approaching", 10));
  assert.equal(plan.remaining.get(row).sourceAvailable, 0, "the docked crew owns the forecast");
  plan.release(crew("z-docked", 10));
  assert.equal(plan.remaining.get(row).sourceAvailable, 10);
});

test("goods at a shared station stay separate for each faction", () => {
  const own = offer(10, 20, 0), foreign = offer(10, 20, 100, 100, 500002);
  const plan = build([own, foreign], [crew("own", 10, 10, 500001, true)]);
  assert.equal(plan.remaining.get(own).sourceAvailable, 0);
  assert.equal(plan.remaining.get(foreign).sourceAvailable, 100);
  assert.equal(take(plan, [own], crew("another-own", 40)), null);
});

test("real loading replaces its forecast once and reflects in-place quantity changes", () => {
  const row = offer(), flight = crew("first", 10), plan = build([row], [flight]);
  const candidate = planner.chooseForFlight(flight, 10, [row], flight.profile);
  row.sourceAvailable -= candidate.quantity; row.destinationNeeded -= candidate.quantity;
  plan.loaded(flight, candidate);
  assert.equal(plan.remaining.get(row).sourceAvailable, 20);
  assert.equal(take(plan, [row], crew("second", 40)).quantity, 10);
  assert.equal(take(plan, [row], crew("third", 40)).quantity, 10);
  assert.equal(take(plan, [row], crew("fourth", 40)), null);
});

test("an incumbent counts only a load its profile and route rights allow", () => {
  const illegal = offer(10, 20, 10), legal = offer(10, 30, 10);
  const plan = build([illegal, legal], [crew("docked", 10)], {
    allowsRoute: (_flight, spec) => spec === legal.routeSpec,
  });
  assert.equal(plan.remaining.get(illegal).destinationNeeded, 100);
  assert.equal(plan.remaining.get(legal).destinationNeeded, 90);
  assert.equal(plan.remaining.get(illegal).sourceAvailable, 0, "both offers share the ten source units");
});

test("one forecast indexes 5,000 unrelated offers and never rereads them for later crews", () => {
  let unrelatedReads = 0, rosterReads = 0;
  const local = offer(), unrelated = Array.from({ length: 5000 }, (_, i) => {
    const row = offer(1000 + i, 10000 + i);
    Object.defineProperty(row, "sourceAvailable", { enumerable: true, get: () => { unrelatedReads++; return 30; } });
    return row;
  });
  const flights = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [String(i), { family: "miner" }]));
  const livingState = { flights: new Proxy(flights, { ownKeys: target => { rosterReads++; return Reflect.ownKeys(target); } }) };
  const plan = build([local, ...unrelated], [], { livingState });
  assert.equal(rosterReads, 1);
  assert.equal(unrelatedReads, 5000);
  for (let i = 0; i < 100; i++) take(plan, [local], crew(String(i), 40));
  assert.equal(rosterReads, 1);
  assert.equal(unrelatedReads, 5000, "local claims do not scan or clone unrelated offers");
});
