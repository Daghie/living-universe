"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
const { createFactionLogistics, buildTargets, buildOpportunities } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { createFreightPickupLoads } = require("../src/_secondary/freightPickupLoads");
const { fixture, employer, NOW } = require("./helpers/factoryFreight");

const profile = { logisticsClass: "feeder", capacityM3: 4680, maximumCargoValueISK: 1e9 };
function offer(extra = {}) {
  return { factionLogistics: true, factionID: employer.factionID, corporationID: employer.corporationID,
    sourceStation: { stationID: 10 }, destinationStation: { stationID: 20 },
    good: { typeID: 34, name: "Tritanium", category: "mineral", shipmentQuantity: 1000, volume: 0.01 },
    routeSpec: { allowedLogisticsClasses: ["feeder"], riskBand: "highsec", routeClass: "feeder" },
    sourceAvailable: 1e7, destinationNeeded: 1e7, sourceUnitPrice: 1, score: 1, jumps: 1, travelMinutes: 1,
    ...extra };
}
const choose = (row, prof = profile) => planner.chooseForFlight({}, 10, [row], prof);

test("one Badger fills its usable hold instead of the old thousand-unit batch", () => {
  const load = choose(offer(), { ...profile, wingHulls: 3, shipmentMultiplier: 2 });
  assert.equal(load.quantity, 421200);
  assert.equal(load.cargoVolume, 4212);
  assert.equal(load.capacityM3, 4680);
  assert.equal(load.capacityUtilization, 0.9);
});

test("remaining destination need binds before hold or source", () => {
  assert.equal(choose(offer({ destinationNeeded: 123456 })).quantity, 123456);
});

test("legal source stock binds before hold or destination", () => {
  assert.equal(choose(offer({ sourceAvailable: 65432 })).quantity, 65432);
});

test("the existing per-class value cap binds before hold", () => {
  const load = choose(offer({ sourceUnitPrice: 10000 }), { ...profile, maximumCargoValueISK: 2e7, wingHulls: 3 });
  assert.equal(load.quantity, 2000);
  assert.equal(load.quantity * load.sourceUnitPrice, 2e7);
});

test("sub-batch final cargo still makes a trip and a zero limit refuses it", () => {
  assert.equal(choose(offer({ destinationNeeded: 7 })).quantity, 7);
  assert.equal(choose(offer({ destinationNeeded: 0 })), null);
  assert.equal(choose(offer({ sourceAvailable: 0 })), null);
  assert.equal(choose(offer({ sourceUnitPrice: 2e9 })), null);
});

// #287: special bays now keep their native flags through frozen custody.
// #291's cargo-only expectation (9,000 / 100 m3) is superseded deliberately.
test("a fleet hangar and cargo together enlarge correctly placed custody", () => {
  const fittedProfile = { source: "fitted", cargoCapacityM3: 100,
    fleetHangarM3: 10000, holdCapacities: {}, alignTimeSeconds: 10, warpSpeedAU: 3 };
  const load = choose(offer(), { ...profile, capacityM3: 10100, fittedProfile });
  assert.equal(load.quantity, 909000);
  assert.equal(load.capacityM3, 10100);
  assert.deepEqual(load.cargoBays.map(row => [row.flagID, row.quantity]), [[155, 900000], [5, 9000]]);
});

test("several packaged hulls of one type fill one hold; the priority single-hull exception stays", () => {
  const good = { typeID: 587, name: "fixture hull", category: "ship", shipmentQuantity: 1, volume: 2500 };
  const row = offer({ good, sourceAvailable: 20, destinationNeeded: 20, sourceUnitPrice: 1e6, priorityDemandUnits: 20 });
  assert.equal(choose(row, { ...profile, capacityM3: 10000 }).quantity, 3);
  assert.equal(choose({ ...row, sourceUnitPrice: 2e9 }, { ...profile, capacityM3: 10000 }).quantity, 1);
});

// #338: replacement demand can move one expensive module; stock and reserves cannot.
for (const { name, extra, quantity } of [
  { name: "a needed replacement module above the 25M cap travels alone", extra: {}, quantity: 1 },
  { name: "stock-only and move-up modules cannot exceed the 25M cap",
    extra: { replacementPriorityUnits: 0 }, quantity: null },
  { name: "reserve top-ups cannot use the replacement module exception",
    extra: { reserveTopup: true }, quantity: null },
  { name: "replacement modules below the cap still obey the ordinary value limit",
    extra: { sourceUnitPrice: 10000000, sourceAvailable: 5, destinationNeeded: 5,
      priorityDemandUnits: 5, replacementPriorityUnits: 5 }, quantity: 2 },
]) {
  test(name, () => {
    const row = offer({
      good: { typeID: 26010, name: "fixture replacement module", category: "combat_module", shipmentQuantity: 1, volume: 20 },
      sourceAvailable: 2, destinationNeeded: 2, sourceUnitPrice: 95356568,
      priorityDemandUnits: 2, replacementPriorityUnits: 2, ...extra,
    });
    const load = choose(row, { ...profile, maximumCargoValueISK: 25000000 });
    assert.equal(load?.quantity ?? null, quantity);
  });
}

test("a crew chooses one item and one destination without adding other tasks to the manifest", () => {
  const first = offer({ sourceAvailable: 5, destinationNeeded: 5, score: 2 });
  const second = offer({ destinationStation: { stationID: 30 }, good: { ...first.good, typeID: 35 }, score: 1 });
  const load = planner.chooseForFlight({}, 10, [first, second], profile);
  assert.equal(load.quantity, 5);
  assert.equal(load.good.typeID, 34);
  assert.equal(load.destinationStation.stationID, 20);
});

test("the pickup forecast sends two fuller crews for 800000 units, then stops", () => {
  const row = offer({ sourceAvailable: 800000, destinationNeeded: 800000 });
  const plan = createFreightPickupLoads({ opportunities: [row], livingState: { flights: {} }, routePlanner: planner,
    employerOf: () => employer, hasCargoHauler: () => true, getDockedStationID: () => 10,
    getFlightLogisticsProfile: () => profile, allowsRoute: () => true, reportFailure: (_f, error) => { throw error; } });
  for (const [id, quantity] of [["first", 421200], ["second", 378800]]) {
    const load = choose(plan.remaining.get(row));
    assert.equal(load.quantity, quantity);
    plan.reserve({ flightID: id }, load);
  }
  assert.equal(choose(plan.remaining.get(row)), null);
});

test("factory bills, open needs and spare fits survive even a large earmarked factory withdrawal", () => {
  const f = fixture();
  f.credit(10, 34, 20000);
  f.catalog.PROCUREMENT_INPUT_GOODS = [f.catalog.getGood(34)];
  f.access.materialStations = () => [{ stationID: 10, corporationID: employer.corporationID }];
  f.livingState.actors.protected = { actorID: "protected", corporationID: employer.corporationID,
    homeStationID: 10, stockDrawn: true };
  const requirements = [f.request(10, 34, 500), f.request(20, 34, 50000)];
  const targets = buildTargets({ ...f, requirements, nowMs: NOW,
    resolveFit: actor => actor.actorID === "protected" ? { items: [{ typeID: 34, quantity: 1000 }] } : null });
  const factoryBatches = [f.batch(10, 100, [[34, 3000]])];
  const rows = buildOpportunities({ ...f, targets, requirements, factoryBatches, nowMs: NOW,
    earmarks: [{ dockStationID: 10, destStationID: 20, typeID: 34, quantity: 20000 }] });
  const row = rows.find(row => row.sourceStation.stationID === 10 && row.destinationStation.stationID === 20);
  assert.ok(row);
  const load = choose({ ...row, routeSpec: offer().routeSpec }, { ...profile, capacityM3: 1e6 });
  assert.equal(load.quantity, 14500);
  assert.equal(20000 - load.quantity, 5500, "two spare fits, the open request and the other selected bill stay");
});

test("inbound cargo nets the request, and one larger new job loads only the lead hull", async () => {
  const f = fixture(); f.credit(10, 34, 90000);
  f.services.requirements = () => [f.request(20, 34, 50000)];
  f.state.jobs.inbound = { factionLogistics: true, factionID: employer.factionID, destinationStationID: 20,
    typeID: 34, quantity: 10000, status: "in_transit" };
  f.services.routePlanner = { ...planner, buildRouteSpec: (from, to) => ({ ...offer().routeSpec,
    routeID: `${from.stationID}-${to.stationID}`, systemIDs: [from.systemID, to.systemID], endpointStationIDs: [from.stationID, to.stationID] }) };
  f.services.getFlightLogisticsProfile = () => ({ ...profile, capacityM3: 1e6, wingHulls: 3 });
  const flight = f.livingState.flights["haul-0"];
  for (const id of ["extra-1", "extra-2"]) { flight.actorIDs.push(id); f.livingState.actors[id] = { actorID: id, role: "hauler" }; }
  assert.equal(await createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
  const job = f.state.jobs[flight.freightJobID];
  assert.equal(job.quantity, 40000);
  assert.equal(Object.keys(job.carrierCargoByActorID).length, 1);
  // #287 retains native bay identity; the same #291 lead-hull quantity remains.
  assert.deepEqual(job.carrierCargoByActorID[flight.actorIDs[0]].items,
    [{ typeID: 34, quantity: 40000, flagID: 5, hold: "cargo" }]);
  assert.equal(f.pool.available(employer.factionID, 34, 10), 50000);
});

test("same-station planetary trips also use one carrying hull and one value cap", () => {
  const trip = require("../src/_secondary/planetaryOperators/planetTrip");
  const row = offer({ sourceAvailable: 1e7, destinationNeeded: 1e7 });
  assert.equal(trip.tripQuantity(row, { ...profile, wingHulls: 3 }), 421200);
});

test("ordinary reserve lending retains the full source reserve after a fuller load", () => {
  const f = fixture(); f.credit(10, 34, 20000);
  f.catalog.PROCUREMENT_INPUT_GOODS = [f.catalog.getGood(34)];
  f.catalog.getTargetQuantity = station => station.stationID === 10 ? 12000 : 30000;
  f.access.materialStations = () => [10, 20].map(stationID => ({ stationID, corporationID: employer.corporationID }));
  const targets = buildTargets({ ...f, requirements: [], resolveFit: () => null, nowMs: NOW });
  const rows = buildOpportunities({ ...f, targets, nowMs: NOW });
  const load = choose({ ...rows[0], routeSpec: offer().routeSpec }, { ...profile, capacityM3: 1e6 });
  assert.equal(load.quantity, 8000);
  assert.equal(20000 - load.quantity, 12000);
});

test("current lead-carrier fit supplies capacity; later replacement is observed without scanning other actors", () => {
  const { createFactionFreightProfile } = require("../src/_secondary/singleTaskFreightLoad");
  let reads = 0, hull = 100;
  const actual = createFactionFreightProfile({ baseProfile: () => ({ ...profile, wingHulls: 3 }),
    getNpcProfile: () => ({ shipTypeID: hull, loadoutID: "carrier" }), getNpcLoadout: () => ({ modules: [] }),
    resolveFittedProfile: ({ shipTypeID }) => ({ source: "fitted", cargoCapacityM3: shipTypeID, holdCapacities: {} }) });
  const actor = { role: "hauler", profileID: "real", shipTypeID: hull };
  const actors = new Proxy({ lead: actor }, { get: (rows, id) => { reads++; return rows[id]; },
    ownKeys: () => { throw Error("WHOLE_ACTOR_SCAN"); } });
  const flight = { actorIDs: ["lead", "unrelated"] };
  assert.equal(choose(offer(), actual(flight, { actors })).quantity, 9000);
  hull = 50; actor.shipTypeID = hull;
  assert.equal(choose(offer(), actual(flight, { actors })).quantity, 4500);
  assert.equal(reads, 2);
  actor.shipTypeID = 999;
  assert.equal(choose(offer(), actual(flight, { actors })), null, "an unresolved carrier cannot borrow spawn-group capacity");
});

test("public-market batches retain their existing separate size rule", () => {
  assert.equal(choose(offer({ factionLogistics: false })).quantity, 1000);
});

test("a failed fit's bare-hull fallback cannot authorize cargo", () => {
  const { createFactionFreightProfile } = require("../src/_secondary/singleTaskFreightLoad");
  const actual = createFactionFreightProfile({ baseProfile: () => profile,
    getNpcProfile: () => ({ shipTypeID: 100, loadoutID: "bad-fit" }), getNpcLoadout: () => ({ modules: [] }),
    resolveFittedProfile: () => ({ source: "hull", cargoCapacityM3: 1e6 }) });
  const actualProfile = actual({ actorIDs: ["lead"] }, { actors: { lead: { role: "hauler", shipTypeID: 100 } } });
  assert.equal(choose(offer(), actualProfile), null);
});
