"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningSiteSearch, STEPS_PER_PASS, STEPS_PER_WING } = require("../src/_secondary/miningSiteSearch");
const { createMiningSitePermissions, savedMiningSiteRoute } = require("../src/_secondary/miningSitePermissions");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");
const { canContinueMiningJourney } = require("../src/_secondary/miningSiteJourney");

function fixture(edges = [[1, 2], [1, 3], [2, 4], [3, 5]]) {
  const graph = new Map();
  for (const [a, b] of edges) {
    if (!graph.has(a)) graph.set(a, []); if (!graph.has(b)) graph.set(b, []);
    graph.get(a).push(b); graph.get(b).push(a);
  }
  for (const row of graph.values()) row.sort((a, b) => a - b);
  const allowed = new Set(graph.keys()), sites = new Map(), surveyed = [], limits = { maximum: 32 };
  const flight = { flightID: "wing", family: "miner", miningManifest: { cycleID: "same-trip" } };
  const previous = { systemID: 1, anchorID: 11, dutyAnchorID: 11, resourceFamily: "ore", kind: "duty" };
  const dispatch = createMiningBeltDispatch({ belts: () => [], flights: () => ({}) });
  const permissions = () => ({ key: `same-policy:${limits.maximum}`, graph, home: 1, maximum: limits.maximum,
    homeSystemIDs: [1], passable: id => allowed.has(id), target: id => allowed.has(id),
    valid: ids => ids.every((id, i) => allowed.has(id) && (!i || graph.get(ids[i - 1]).includes(id))) });
  const search = createMiningSiteSearch({ permissions, candidates(_f, { systemID }) {
    surveyed.push(systemID); return sites.get(systemID) || [];
  } });
  const suitable = site => site.units > 0 && site.typeID === 7 && site.capable !== false;
  function source(systemID, units = 1, extra = {}) {
    const site = { ...previous, systemID, anchorID: systemID * 10 + 1, dutyAnchorID: systemID * 10 + 1,
      units, typeID: 7, ...extra };
    sites.set(systemID, [site]); return site;
  }
  function run(maximum = 10000) {
    for (let i = 0; i < maximum; i++) {
      const pass = dispatch.createPass([]), result = search.find(flight, previous, previous, i, pass, suitable);
      assert.ok(result.steps <= STEPS_PER_WING);
      if (!result.pending) return result;
    }
    assert.fail("finite permitted graph must finish");
  }
  return { graph, allowed, source, sites, flight, previous, search, dispatch, suitable, surveyed, limits, run };
}

test("neighbouring suitable free sources precede two-jump sources, including a nearer occupied branch", () => {
  const f = fixture(); f.source(4); f.source(3);
  const occupied = f.source(2), pass = f.dispatch.createPass([]);
  pass.claim({ flightID: "other" }, occupied);
  let result = f.search.find(f.flight, f.previous, f.previous, 0, pass, f.suitable);
  while (result.pending) {
    const nextPass = f.dispatch.createPass([]); nextPass.claim({ flightID: "other" }, occupied);
    result = f.search.find(f.flight, f.previous, f.previous, 1, nextPass, f.suitable);
  }
  assert.equal(result.site.systemID, 3);
  assert.deepEqual(result.site.miningSiteRoutes.systemIDs, [1, 3]);
  assert.ok(!f.surveyed.includes(4), "do not inspect a farther source after a free neighbour");
});

test("with no neighbour, the nearest permitted two-jump source is selected", () => {
  const f = fixture(); f.source(4); f.source(5);
  const result = f.run();
  assert.equal(result.site.systemID, 4);
  assert.deepEqual(result.site.miningSiteRoutes.systemIDs, [1, 2, 4]);
  assert.deepEqual(result.site.miningSiteRoutes.homeSystemIDs, [1, 2, 4]);
});

test("forbidden transit, incompatible fits and wrong requested ore do not become sources", () => {
  const f = fixture(); f.allowed.delete(2); f.source(4); f.source(3, 10, { typeID: 8 });
  f.source(5, 10, { capable: false });
  assert.equal(f.run().done, true);
  assert.ok(!f.surveyed.includes(2) && !f.surveyed.includes(4));
  assert.equal(f.flight.miningManifest.cycleID, "same-trip");
});

test("exhausting the entire permitted graph reports completion for the owner's partial return", () => {
  const f = fixture(); f.source(2, 0); f.source(4, 0);
  assert.equal(f.run().done, true);
  assert.equal(new Set(f.surveyed).size, 4);
});

test("a source and transit outside the original home radius cannot extend an escorted trip", () => {
  const f = fixture(); f.limits.maximum = 1; f.source(4); f.source(5);
  assert.equal(f.run().done, true);
  assert.ok(!f.surveyed.includes(4) && !f.surveyed.includes(5));
});

test("large permitted space examines at most 64 steps per pass, 16 per wing, including refused edges", () => {
  const f = fixture(Array.from({ length: 5000 }, (_, i) => [1, i + 2]));
  f.allowed.delete(2);
  const pass = f.dispatch.createPass([]);
  for (let i = 0; i < 8; i++) {
    const result = f.search.find({ ...f.flight, flightID: `wing-${i}` }, f.previous, f.previous, i, pass, f.suitable);
    assert.equal(result.pending, true);
    assert.ok(result.steps <= STEPS_PER_WING);
  }
  const work = pass.catalog("mining-site-search-work", () => assert.fail("budget must exist"));
  assert.equal(work.steps, STEPS_PER_PASS);
  assert.equal(work.remaining, 0);
  assert.equal(f.surveyed.length, 0, "a large adjacency list is not expanded in one pass");
  assert.equal(f.run().done, true, "later passes finish the finite search");
});

function permissionFixture() {
  const graph = new Map([[1, [2]], [2, [1, 3, 4, 5]], [3, [2]], [4, [2]], [5, [2]], [6, []]]);
  const bands = new Map([[1, "nullsec"], [2, "nullsec"], [3, "lowsec"], [4, "highsec"], [5, "nullsec"]]);
  const corridor = { pirateFactionID: 99, homeSystemIDs: [1, 2], admitted: [{ systemID: 3 }],
    limits: { maxStagingJumps: 2 } };
  const authority = { graph, corridors: [corridor], excludes: id => id === 6,
    classify: id => bands.get(id), corridorsFor: id => id === 3 ? [{ entries: [{ factionID: 1 }] }] : [] };
  const base = { stationID: 10, systemID: 1, operatingSystemIDs: [1, 2, 3] };
  const plan = { baseFor: () => base, empireCorporation: id => id === 1,
    empireRevision: () => 1 };
  const permissions = createMiningSitePermissions({ world: { getStationByID: () => ({ solarSystemID: 1 }) },
    state: () => ({}), territories: { forState: () => plan,
      authority: () => ({ permits: (faction, id) => faction === 1 && id === 1 }) },
    corridors: { forWorld: () => authority }, moon: typeID => typeID === 8 });
  const pass = createMiningBeltDispatch({}).createPass([]);
  return { permissions, pass, base, bands, graph };
}

test("pirate home, supply and moon trips keep their existing destinations, escort requirement and staging radius", () => {
  const f = permissionFixture(), flight = { homeFactionID: 99, homeCorporationID: 99,
    pirateMining: { resource: "ore" }, lowsecExpedition: { pirate: true, homeStationID: 10, systemIDs: [1] } };
  let p = f.permissions.context(flight, { systemID: 1 }, f.pass);
  assert.equal(p.target(2), true); assert.equal(p.target(3), false); assert.equal(p.passable(5), false);
  flight.lowsecExpedition.supply = true;
  p = f.permissions.context(flight, { systemID: 1 }, f.pass);
  assert.equal(p.maximum, 2); assert.equal(p.target(3), false); assert.equal(p.passable(4), false);
  flight.lowsecExpedition.escortFlightID = "escort";
  p = f.permissions.context(flight, { systemID: 1 }, f.pass);
  assert.equal(p.target(3), true); assert.equal(p.target(5), false); assert.equal(p.passable(6), false);
  flight.pirateMining.resource = "moon";
  p = f.permissions.context(flight, { systemID: 1 }, f.pass);
  assert.equal(p.target(1), false); assert.equal(p.target(3), true);
});

test("empire duty, escorted ore/moon and idle requests preserve own territory, bands and reach", () => {
  const f = permissionFixture(), wing = { homeFactionID: 1, homeCorporationID: 1 };
  let p = f.permissions.context(wing, { systemID: 1 }, f.pass);
  assert.equal(p.passable(1), true); assert.equal(p.passable(2), false);
  f.bands.set(1, "highsec");
  wing.lowsecExpedition = { ownerID: "request", homeStationID: 10, typeID: 7, systemIDs: [1, 2, 3] };
  p = f.permissions.context(wing, { systemID: 3 }, f.pass);
  assert.equal(p.maximum, 32); assert.equal(p.passable(2), false); assert.equal(p.target(3), true);
  wing.lowsecExpedition.typeID = 8;
  p = f.permissions.context(wing, { systemID: 3 }, f.pass);
  assert.equal(p.passable(2), true); assert.equal(p.passable(4), false);
  wing.lowsecExpedition.idle = true;
  assert.equal(f.permissions.context(wing, { systemID: 3 }, f.pass).maximum, 5);
  wing.lowsecExpedition.maxJumps = 2;
  assert.equal(f.permissions.context(wing, { systemID: 3 }, f.pass).maximum, 2);
  wing.lowsecExpedition.maxJumps = 32;
  assert.equal(f.permissions.context(wing, { systemID: 3 }, f.pass).maximum, 5);
});

test("saved intersecting legs retain the old return, new destination and original escort berth", () => {
  const op = { miningSiteRoutes: { systemIDs: [3, 2, 4], homeSystemIDs: [1, 2, 4],
    previousHomeSystemIDs: [1, 2, 3] }, rendezvousSystemIDs: [5, 1] };
  assert.deepEqual(savedMiningSiteRoute(op, 3, 4), [3, 2, 4]);
  assert.deepEqual(savedMiningSiteRoute(op, 4, 5), [4, 2, 1, 5]);
  assert.equal(savedMiningSiteRoute(op, 4, 6), null);
});

test("gas continuation keeps both 32-jump legs and the agreed delivery route", () => {
  const f = permissionFixture();
  f.graph.clear();
  const chain = [1, ...Array.from({ length: 35 }, (_, i) => i + 10)];
  chain.forEach((id, i) => f.graph.set(id, [chain[i - 1], chain[i + 1]].filter(id => id != null)));
  const flight = { flightID: "gas-wing", family: "miner", homeFactionID: 99, homeCorporationID: 99,
    miningManifest: { cycleID: "gas-cargo" }, gasExpedition: { ownerID: "gas-trip", destinationSystemID: chain.at(-1) } };
  const previous = { systemID: 1, resourceFamily: "gas", siteID: 1, generatedResourceSite: true };
  const policy = f.permissions.context(flight, previous, f.pass);
  assert.equal(policy.maximum, 32); assert.equal(policy.outwardMaximum, 32);
  assert.equal(policy.valid(chain.slice(0, 33)), true);
  assert.equal(policy.valid(chain.slice(0, 34)), false);
  const read = [];
  const search = createMiningSiteSearch({ permissions: f.permissions.context, candidates(_wing, { systemID }) {
    read.push(systemID);
    return [{ ...previous, systemID, siteID: systemID * 100 }];
  } });
  let result;
  const dispatch = createMiningBeltDispatch({});
  for (let i = 0; i < 100 && (!result || result.pending); i++) {
    result = search.find(flight, previous, previous, i, dispatch.createPass([]), () => true);
    assert.ok(result.steps <= STEPS_PER_WING);
  }
  assert.equal(result.site.systemID, chain[3], "nearer sites cannot reach the agreed delivery within 32 jumps");
  assert.deepEqual(read, [chain[3]]);
  assert.equal(result.site.miningSiteRoutes.deliverySystemIDs.length - 1, 32);
  assert.deepEqual(savedMiningSiteRoute({ miningSiteRoutes: result.site.miningSiteRoutes }, chain[3], chain.at(-1)),
    chain.slice(3));
});

test("saved ice/gas legs guide only their own active journey and preserve the agreed destination", () => {
  const { pathFor } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  for (const key of ["gasExpedition", "knownSpaceIceExpedition"]) {
    const flight = { [key]: { ownerID: "own-trip", status: "outbound", miningSiteRoutes: {
      systemIDs: [2, 3], homeSystemIDs: [1, 2, 3], previousHomeSystemIDs: [1, 2], deliverySystemIDs: [4, 3] } },
      missionJourney: { ownerID: "own-trip" } };
    let fallback = 0;
    const route = (source, target) => pathFor({}, flight, source, target, {}, () => { fallback++; return [90]; });
    assert.deepEqual(route(2, 3), [2, 3]);
    assert.deepEqual(route(3, 4), [3, 4]);
    assert.equal(fallback, 0);
    flight.missionJourney.ownerID = "different-trip";
    assert.deepEqual(route(2, 3), [90]);
    flight.missionJourney.ownerID = "own-trip"; flight[key].status = "complete";
    assert.deepEqual(route(2, 3), [90]);
    assert.equal(fallback, 2);
  }
});

test("ice continuation saves a route to its agreed delivery even when that station is away from home", () => {
  const f = permissionFixture(), dispatch = createMiningBeltDispatch({});
  const flight = { flightID: "ice-wing", family: "miner", homeFactionID: 99, homeCorporationID: 99,
    miningManifest: { cycleID: "ice-cargo" }, knownSpaceIceExpedition: { ownerID: "ice-trip", destinationSystemID: 5 } };
  const previous = { systemID: 1, resourceFamily: "ice", siteID: 1, generatedResourceSite: true };
  const search = createMiningSiteSearch({ permissions: f.permissions.context,
    candidates: (_wing, { systemID }) => [{ ...previous, systemID, siteID: systemID * 100 }] });
  let result;
  for (let i = 0; i < 20 && (!result || result.pending); i++) {
    result = search.find(flight, previous, previous, i, dispatch.createPass([]), () => true);
    assert.ok(result.steps <= STEPS_PER_WING);
  }
  assert.equal(result.site.systemID, 2);
  assert.deepEqual(result.site.miningSiteRoutes.deliverySystemIDs, [5, 2]);
  assert.deepEqual(savedMiningSiteRoute({ miningSiteRoutes: result.site.miningSiteRoutes }, 2, 5), [2, 5]);
  assert.equal(flight.knownSpaceIceExpedition.destinationSystemID, 5);
});

test("ordinary cargo may only start its own continuation journey, with every competing reservation refused", () => {
  const flight = { family: "miner", miningSiteTransition: { moving: true },
    miningManifest: { cycleID: "cargo-trip", siteTravelPending: true },
    miningSiteJourney: { ownerID: "cargo-trip", missionID: "", site: { systemID: 2, anchorID: 21 } } };
  const spec = { ownerID: "cargo-trip", kind: "mining_continuation", destination: { systemID: 2, anchorID: 21 } };
  assert.equal(canContinueMiningJourney(flight, spec), true);
  for (const key of ["missionJourney", "retirementOperationID", "encounterID", "freightJobID", "dutyRelocation",
    "knownSpaceIceExpedition", "gasExpedition", "lowsecExpedition"]) {
    flight[key] = { ownerID: "other" };
    assert.equal(canContinueMiningJourney(flight, spec), false, key); delete flight[key];
  }
  assert.equal(canContinueMiningJourney(flight, { ...spec, ownerID: "other" }), false);
  assert.equal(canContinueMiningJourney(flight, { ...spec, destination: { systemID: 3, anchorID: 31 } }), false);
  delete flight.miningSiteTransition;
  assert.equal(canContinueMiningJourney(flight, spec), false, "a saved operation without a source handoff is reserved");
});
