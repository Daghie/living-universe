"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createResearchPlanner } = require("../src/_secondary/manufacturerTransport/researchPlanner");
const { createResearchRoutes } = require("../src/_secondary/manufacturerTransport/routePlanner");
const permission = require("../src/_secondary/manufacturerTransport/routePermission");

test("the cached faction basket plans only a wanted, skilled, complete source attempt missing at the worker's own station", () => {
  const workers = { a: { authoritativeActorID: "a", corporationID: 1, stationID: 100, systemID: 1, ready: true },
    b: { authoritativeActorID: "b", corporationID: 1, stationID: 101, systemID: 1, ready: true } };
  const goods = [{ typeID: 700, factionRecipe: { kind: "advanced" } }, { typeID: 701, factionRecipe: { kind: "advanced" } }];
  const stock = new Map([["200:10", 2], ["200:11", 3]]);
  let usageReads = 0, copies = [], enabled = true;
  const planner = createResearchPlanner({ goods, schedulable: (row, activityGroup) => {
    assert.equal(activityGroup, "science", "a collection needs the same facility eligibility as invention");
    return row.ready;
  }, factionOf: () => 500001,
    industry: { createBlueprintLookup: () => ({ factionCopies: () => copies }),
      planInvention: ({ available }) => ({ ok: available(10) >= 2 && available(11) >= 3,
        recipe: { datacores: [{ typeID: 10, quantity: 2 }, { typeID: 11, quantity: 3 }] } }) } });
  const args = { state: { industryPilots: workers, industryBlueprints: {} },
    usage: { state: "available", revision: 1, has: (_f, id) => { usageReads++; return id === 700; } },
    ledger: { factionAccess: { active: () => enabled, productionStations: () => [
      { factionID: 500001, stationID: 190, systemID: 1 }, { factionID: 500001, stationID: 200, systemID: 2, kind: "headquarters" }] },
      factionResources: { available: (_f, id, station) => stock.get(`${station}:${id}`) || 0 } } };
  assert.deepEqual(planner.plans(args).map(row => [row.actorID, row.sourceStationID, row.destinationStationID]),
    [["a", 200, 100], ["b", 200, 101]]);
  planner.plans(args); assert.equal(usageReads, 2, "one product basket per faction usage revision");
  stock.set("100:10", 2); stock.set("100:11", 3);
  assert.deepEqual(planner.plans(args).map(row => row.actorID), ["b"]);
  stock.set("200:11", 2); assert.deepEqual(planner.plans(args), []);
  stock.set("200:11", 3); copies = Array.from({ length: 3 }, () => ({ runsRemaining: 1 }));
  assert.deepEqual(planner.plans(args), [], "the existing invent-ahead ceiling applies");
  copies = []; enabled = false; assert.deepEqual(planner.plans(args), []);
  enabled = true; workers.b.ready = false; assert.deepEqual(planner.plans(args), []);
});

test("provisional pirate policy leaves cores at the source when a Manufacturer already works there", () => {
  const planner = createResearchPlanner({ goods: [{ typeID: 1, factionRecipe: { kind: "advanced" } }],
    schedulable: () => true, factionOf: () => 500010,
    industry: { createBlueprintLookup: () => ({ factionCopies: () => [] }), planInvention: () => assert.fail("HQ researcher needs no trip") } });
  assert.deepEqual(planner.plans({ state: { industryBlueprints: {}, industryPilots: {
    home: { corporationID: 1, stationID: 200 }, other: { corporationID: 1, stationID: 100 } } },
    usage: { state: "available", revision: 1 }, ledger: { factionResources: { readExoticSource: () => null }, factionAccess: { active: () => true,
      productionStations: () => [{ factionID: 500010, stationID: 200, kind: "headquarters" }] } } }), []);
});

test("a receipted accrual station remains the source after a new headquarters is added", () => {
  const planner = createResearchPlanner({ goods: [{ typeID: 1, factionRecipe: { kind: "advanced" } }],
    schedulable: () => true, factionOf: () => 500001,
    industry: { createBlueprintLookup: () => ({ factionCopies: () => [] }),
      planInvention: ({ available }) => ({ ok: available(10) === 2,
        recipe: { datacores: [{ typeID: 10, quantity: 2 }] } }) } });
  let sourceReads = 0;
  const result = planner.plans({ state: { industryBlueprints: {}, industryPilots: {
    m: { authoritativeActorID: "m", corporationID: 1, stationID: 100, systemID: 1 } } },
    usage: { state: "available", revision: 1, has: () => true }, ledger: {
      factionAccess: { active: () => true, productionStations: () => [
        { factionID: 500001, stationID: 190, systemID: 2, kind: "headquarters" },
        { factionID: 500001, stationID: 200, systemID: 3, kind: "headquarters" }] },
      factionResources: { readExoticSource: id => { sourceReads++; assert.equal(id, "500001:datacore"); return { stationID: 200 }; },
        // b22 C3 3b: the sale pile reads the row through the clone-free peek (as the real pool offers); the one
        // counted readExoticSource above is still the only clone per review.
        peekExoticSource: () => ({ stationID: 200 }),
        available: (_f, _t, station) => station === 200 ? 2 : 0 } } });
  assert.equal(sourceReads, 1);
  assert.equal(result[0].sourceStationID, 200);
  assert.equal(result[0].sourceSystemID, 3);
});

test("a collection has a cached permitted gate corridor, with no access to off-route systems", () => {
  let reads = 0;
  const graph = new Map([[1, [2, 9]], [2, [1, 3]], [3, [2]], [9, [1, 3]]]);
  const world = { getStargatesForSystem: id => { reads++; return graph.get(id).map(destinationSolarSystemID => ({ destinationSolarSystemID })); } };
  const planner = createResearchRoutes({ world, permitsSystem: (_factionID, id) => id !== 9 });
  assert.deepEqual(planner.path(500001, 1, 3), [1, 2, 3]);
  const count = reads; assert.deepEqual(planner.path(500001, 1, 3), [1, 2, 3]); assert.equal(reads, count);
  const flight = { manufacturerTrip: { revision: 1, id: "owned", systemIDs: [1, 2, 3] },
    missionJourney: { ownerID: "owned", kind: "manufacturer_research" } };
  assert.deepEqual(permission.route(flight, 3, 1), [3, 2, 1]);
  assert.equal(permission.permits(flight, [1, 2, 3], world), true);
  assert.equal(permission.permits(flight, [1, 9, 3], world), false);
  flight.missionJourney.ownerID = "somebody-else"; assert.equal(permission.route(flight, 1, 3), null);
  assert.equal(planner.path(500001, 9, 3), null);
});

test("collection prepares copies with full stock or premium spares, retaining workplace rights and replacement priority", () => {
  let ceiling = 100, finished = 0, spareAllowed = true;
  const worker = { authoritativeActorID: "m", corporationID: 1, stationID: 100, systemID: 1 };
  const args = { state: { industryPilots: { m: worker }, industryBlueprints: {}, replacementDemands: {} },
    usage: { state: "available", revision: 1, has: () => true }, ledger: {
      factionAccess: { active: () => true, productionStations: () => [
        { factionID: 500001, stationID: 100, systemID: 1 },
        { factionID: 500001, stationID: 200, systemID: 2, kind: "headquarters" }] },
      factionResources: { available: (_f, typeID, station) => typeID === 700 ? finished : station === 200 ? 2 : 0 } } };
  const planner = createResearchPlanner({ goods: [{ typeID: 700, factionRecipe: { kind: "advanced" } }],
    schedulable: () => true, factionOf: () => 500001, producerCeiling: () => ceiling, activeJobs: () => [],
    industry: { createBlueprintLookup: () => ({ factionCopies: () => [] }), premiumSpares: () => 0,
      premiumGate: candidate => ({ allowed: candidate.demandDriven || spareAllowed }),
      planInvention: ({ available }) => ({ ok: available(10) >= 2,
        recipe: { datacores: [{ typeID: 10, quantity: 2 }] } }) } });
  assert.equal(planner.plans(args).length, 1);
  finished = 70; assert.equal(planner.plans(args).length, 1, "full finished stock still needs ready copies");
  finished = 0; ceiling = 0; assert.deepEqual(planner.plans(args), [], "this workplace cannot produce the product");
  ceiling = 100; spareAllowed = false; assert.equal(planner.plans(args).length, 1, "premium spares stop building, never invention");
  args.state.replacementDemands.r = { status: "pending", corporationID: 1,
    requirements: [{ typeID: 700, quantity: 1 }], fulfilledQuantities: {} };
  finished = 100; assert.equal(planner.plans(args).length, 1, "replacement demand overrides the normal stock/spare gates");
  ceiling = 0; assert.deepEqual(planner.plans(args), [], "a replacement still needs a workplace that can make the product");
  ceiling = 100;
  args.state.replacementDemands.r.fulfilledQuantities[700] = 1;
  assert.equal(planner.plans(args).length, 1, "a filled replacement still permits ordinary invention ahead");
});

function replacementPriorityFixture() {
  const goods = [
    { typeID: 700, name: "Shelf item", factionRecipe: { kind: "advanced" } },
    { typeID: 701, name: "Replacement item", factionRecipe: { kind: "advanced" } },
  ];
  let used = true, usageReads = 0, replacementReady = true;
  const args = { state: { industryPilots: {
    m: { authoritativeActorID: "m", corporationID: 1, stationID: 100, systemID: 1 },
  }, industryBlueprints: {}, replacementDemands: {} },
  usage: { state: "available", revision: 1, has: (_f, id) => {
    usageReads++; return id === 700 || used;
  } }, ledger: {
    factionAccess: { active: () => true, productionStations: () => [
      { factionID: 500001, stationID: 100, systemID: 1 },
      { factionID: 500001, stationID: 200, systemID: 2, kind: "headquarters" },
    ] }, factionResources: { available: (_f, _type, station) => station === 200 ? 2 : 0 },
  } };
  const planner = createResearchPlanner({ goods, schedulable: () => true,
    factionOf: corporationID => corporationID === 1 ? 500001 : 500002,
    producerCeiling: () => 10, activeJobs: () => [],
    industry: { createBlueprintLookup: () => ({ factionCopies: () => [] }),
      planInvention: ({ candidate, available }) => ({
        ok: (candidate.good.typeID !== 701 || replacementReady) && available(10) >= 2,
        recipe: { datacores: [{ typeID: 10, quantity: 2 }] },
      }) },
  });
  return { planner, args, setUsed: value => { used = value; },
    setReady: value => { replacementReady = value; }, reads: () => usageReads };
}

test("ready replacement research is collected before shelf research and follows live request changes", () => {
  const f = replacementPriorityFixture();
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 700);
  f.args.state.replacementDemands.r = { status: "pending", corporationID: 1,
    requirements: [{ typeID: 701, quantity: 1 }], fulfilledQuantities: {} };
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 701,
    "a lower catalog position must not put shelf research ahead of a waiting replacement");
  f.setReady(false);
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 700,
    "a replacement lacking a complete attempt does not hold a ready shelf attempt");
  f.setReady(true);
  f.args.state.replacementDemands.r.fulfilledQuantities[701] = 1;
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 700);
  f.args.state.replacementDemands.r.fulfilledQuantities[701] = 0;
  f.args.state.replacementDemands.r.status = "fulfilled";
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 700);
  assert.equal(f.reads(), 2, "request changes do not rebuild the cached pilot usage basket");
});

test("an explicit replacement can collect research for an item outside the current usage basket", () => {
  const f = replacementPriorityFixture();
  f.setUsed(false);
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 700);
  f.args.state.replacementDemands.foreign = { status: "pending", corporationID: 2,
    requirements: [{ typeID: 701, quantity: 1 }], fulfilledQuantities: {} };
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 700,
    "another faction's request grants no collection demand");
  f.args.state.replacementDemands.own = { status: "pending", corporationID: 1,
    requirements: [{ typeID: 701, quantity: 1 }], fulfilledQuantities: {} };
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 701,
    "the factory's on-request exception must also reach its collection planner");
  f.args.state.replacementDemands.own.fulfilledQuantities[701] = 1;
  assert.equal(f.planner.plans(f.args)[0].productTypeID, 700,
    "a filled request cannot turn an unused item into shelf research");
  assert.equal(f.reads(), 2);
});
