"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  createMiningDutyRouteIndex,
} = require(path.join(repoRoot, "server/src/_secondary/miningMissions/miningDutyRouteIndex"));

function originalListDutyRoutes(routes, state, corporationID, allowsRoute, plan) {
  const miners = Object.values(state.flights || {}).filter(flight =>
    flight.family === "miner" && flight.homeCorporationID === corporationID);
  const result = [];
  for (const route of routes.values()) {
    if (!route || route.kind !== "duty") continue;
    if (!miners.some(flight => allowsRoute(state, flight, route, null, plan))) continue;
    result.push(route.routeID);
  }
  return result.sort();
}

test("the duty-route index preserves answers without routes-by-miners authorization work", () => {
  const corporationID = 98_190_101;
  const routeDefinitions = new Map();
  for (let index = 0; index < 1_647; index += 1) {
    const systemID = 10_000 + (index % 100);
    const routeID = `duty-${String(index).padStart(4, "0")}`;
    routeDefinitions.set(routeID, {
      routeID,
      kind: "duty",
      systemID,
      systemIDs: [systemID],
      stationID: 60_000_000 + index,
      dutyAnchorID: 40_000_000 + index,
      resourceFamily: "ore",
    });
  }
  const bases = new Map();
  const flights = {};
  for (let baseIndex = 0; baseIndex < 12; baseIndex += 1) {
    const stationID = 70_000_000 + baseIndex;
    bases.set(stationID, { stationID, systemID: 10_000 + baseIndex });
    for (let minerIndex = 0; minerIndex < 3; minerIndex += 1) {
      const flightID = `miner-${baseIndex}-${minerIndex}`;
      flights[flightID] = {
        flightID,
        family: "miner",
        homeCorporationID: corporationID,
        operationalBaseStationID: stationID,
      };
    }
  }
  const state = { flights };
  const plan = {
    present: true,
    empireCorporation: id => Number(id) === corporationID ? { corporationID } : null,
    base: (_id, stationID) => bases.get(Number(stationID)) || null,
  };
  let referenceAuthorizationChecks = 0;
  const allowsRoute = (_state, flight, route) => {
    referenceAuthorizationChecks += 1;
    return bases.get(Number(flight.operationalBaseStationID))?.systemID === route.systemID;
  };

  const expected = originalListDutyRoutes(
    routeDefinitions,
    state,
    corporationID,
    allowsRoute,
    plan,
  );
  const referenceChecks = referenceAuthorizationChecks;
  referenceAuthorizationChecks = 0;
  const index = createMiningDutyRouteIndex({
    listRouteDefinitions: () => routeDefinitions.values(),
    planFor: () => plan,
    allowsRoute,
  });
  const work = {};
  const actual = index.listDutyRoutes(state, corporationID, { work }).map(route => route.routeID).sort();

  assert.deepEqual(actual, expected);
  assert.ok(referenceChecks > 50_000, `reference performed only ${referenceChecks} checks`);
  assert.equal(work.routeIndexBuilds, 1);
  assert.equal(work.routeRowsVisited, 1_647);
  assert.equal(work.flightRowsVisited, 36);
  assert.equal(work.baseGroups, 12);
  assert.ok(work.authorizationChecks <= 220, `indexed lookup performed ${work.authorizationChecks} checks`);

  const repeatedWork = {};
  assert.deepEqual(
    index.listDutyRoutes(state, corporationID, { work: repeatedWork }).map(route => route.routeID).sort(),
    expected,
  );
  assert.equal(repeatedWork.routeIndexBuilds, undefined, "unchanged route topology rebuilt its index");
  assert.equal(repeatedWork.authorizationChecks, work.authorizationChecks);
});

test("live ownership and permission inputs stay fresh while route topology invalidates explicitly", () => {
  const corporationID = 7;
  const otherCorporationID = 8;
  const routeDefinitions = new Map([
    ["route-a", { routeID: "route-a", kind: "duty", systemID: 10, systemIDs: [10] }],
    ["route-b", { routeID: "route-b", kind: "duty", systemID: 20, systemIDs: [20] }],
    ["route-c", { routeID: "route-c", kind: "duty", systemID: 30, systemIDs: [30] }],
  ]);
  const bases = new Map([
    [100, { stationID: 100, systemID: 10 }],
    [200, { stationID: 200, systemID: 20 }],
    [300, { stationID: 300, systemID: 30 }],
  ]);
  const hostedBases = new Set([100, 200, 300]);
  const stationOwners = new Map([[100, 1], [200, 1], [300, 1]]);
  const plan = {
    present: true,
    empireCorporation: id => [corporationID, otherCorporationID].includes(Number(id)) ? { corporationID: id } : null,
    base: (_id, stationID) => bases.get(Number(stationID)) || null,
  };
  const allowsRoute = (_state, flight, route) => {
    const stationID = Number(flight.operationalBaseStationID);
    return hostedBases.has(stationID) && stationOwners.get(stationID) === 1 &&
      bases.get(stationID)?.systemID === route.systemID;
  };
  const index = createMiningDutyRouteIndex({
    listRouteDefinitions: () => routeDefinitions.values(),
    planFor: () => plan,
    allowsRoute,
  });
  let state = { flights: {
    miner: {
      flightID: "miner",
      family: "miner",
      homeCorporationID: corporationID,
      operationalBaseStationID: 100,
    },
  } };
  const ids = id => index.listDutyRoutes(state, id).map(route => route.routeID);

  assert.deepEqual(ids(corporationID), ["route-a"]);
  state.flights.miner.operationalBaseStationID = 200;
  assert.deepEqual(ids(corporationID), ["route-b"], "same-count base reassignment stayed stale");
  state.flights.miner.homeCorporationID = otherCorporationID;
  assert.deepEqual(ids(corporationID), [], "old employer retained a transferred miner");
  assert.deepEqual(ids(otherCorporationID), ["route-b"]);
  hostedBases.delete(200);
  assert.deepEqual(ids(otherCorporationID), [], "hosting revocation stayed stale");
  hostedBases.add(200);
  stationOwners.set(200, 2);
  assert.deepEqual(ids(otherCorporationID), [], "station ownership change stayed stale");
  stationOwners.set(200, 1);

  state = { flights: {
    replacement: {
      flightID: "replacement",
      family: "miner",
      homeCorporationID: otherCorporationID,
      operationalBaseStationID: 300,
    },
  } };
  assert.deepEqual(ids(otherCorporationID), ["route-c"], "population replacement stayed stale");

  routeDefinitions.delete("route-c");
  routeDefinitions.set("route-d", {
    routeID: "route-d",
    kind: "duty",
    systemID: 30,
    systemIDs: [30],
  });
  index.invalidate();
  assert.deepEqual(ids(otherCorporationID), ["route-d"], "same-count route replacement stayed stale");
  routeDefinitions.delete("route-d");
  index.invalidate();
  assert.deepEqual(ids(otherCorporationID), [], "route removal stayed stale");
});

test("a non-empire base keeps its wider operating-area routes", () => {
  const routes = new Map([
    ["home", { routeID: "home", kind: "duty", systemID: 10 }],
    ["neighbor", { routeID: "neighbor", kind: "duty", systemID: 20 }],
    ["outside", { routeID: "outside", kind: "duty", systemID: 30 }],
  ]);
  const base = { stationID: 100, systemID: 10, operatingSystemIDs: [10, 20] };
  const plan = {
    present: true,
    empireCorporation: () => null,
    base: () => base,
  };
  const state = { flights: {
    miner: {
      family: "miner",
      homeCorporationID: 7,
      operationalBaseStationID: 100,
    },
  } };
  const allowsRoute = (_state, _flight, route) => base.operatingSystemIDs.includes(route.systemID);
  const index = createMiningDutyRouteIndex({
    listRouteDefinitions: () => routes.values(),
    planFor: () => plan,
    allowsRoute,
  });

  const expected = originalListDutyRoutes(routes, state, 7, allowsRoute, plan);
  const actual = index.listDutyRoutes(state, 7).map(route => route.routeID).sort();
  assert.deepEqual(actual, expected);
  assert.deepEqual(actual, ["home", "neighbor"]);
});

test("the runtime route writer invalidates same-count replacements, additions, and removals", () => {
  const {
    createLivingUniverseRuntime,
  } = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseRuntime"));
  const runtime = createLivingUniverseRuntime({
    log: { info() {}, warn() {}, error() {} },
    livingEconomyRuntime: { hasReplacementPriorityFreightWork: () => false },
  });
  runtime._testing.setRuntimeStateForTest({
    schemaVersion: 1,
    actors: {},
    flights: {
      miner: {
        flightID: "miner",
        family: "miner",
        homeCorporationID: 7,
        operationalBaseStationID: 70,
      },
    },
    encounters: {},
    corporateTerritories: null,
    metrics: {},
  }, 1);
  const route = (routeID, systemID) => ({
    routeID,
    kind: "duty",
    systemID,
    dutyAnchorID: systemID + 1_000,
  });
  const ids = () => runtime.missions.listDutyRoutes(7).map(entry => entry.routeID);

  runtime._testing.setRouteDefinitionsForTest([route("a", 10)]);
  assert.deepEqual(ids(), ["a"]);
  runtime._testing.setRouteDefinitionsForTest([route("b", 20)]);
  assert.deepEqual(ids(), ["b"], "same-count route replacement reused the old index");
  runtime._testing.setRouteDefinitionsForTest([route("b", 20), route("c", 30)]);
  assert.deepEqual(ids(), ["b", "c"]);
  runtime._testing.setRouteDefinitionsForTest([]);
  assert.deepEqual(ids(), []);
});


test("a booked wing sees its own duty routes rather than another base of the same employer", () => {
  const routes = [10, 20].map(systemID => ({ routeID: `duty-${systemID}`, kind: "duty", systemID }));
  const state = { flights: Object.fromEntries([10, 20].map(systemID => [`wing-${systemID}`, {
    flightID: `wing-${systemID}`, family: "miner", homeCorporationID: 7, operationalBaseStationID: systemID * 10,
  }])) };
  const plan = { present: true, empireCorporation: () => ({}), base: (_corp, stationID) => ({ systemID: stationID / 10 }) };
  const index = createMiningDutyRouteIndex({ listRouteDefinitions: () => routes, planFor: () => plan,
    allowsRoute: (_state, flight, route) => flight.operationalBaseStationID === route.systemID * 10 });
  for (let i = 0; i < 5000; i++) state.flights[`unrelated-${i}`] = { family: "police", homeCorporationID: 8 };
  const work = {};
  assert.deepEqual(index.listDutyRoutes(state, 7, { flightID: "wing-20", work }).map(row => row.routeID), ["duty-20"]);
  assert.equal(work.flightRowsVisited, 1, "a booked-wing query cannot scan the 5,000 unrelated flights");
  state.flights["wing-20"].operationalBaseStationID = 100;
  assert.deepEqual(index.listDutyRoutes(state, 7, { flightID: "wing-20" }).map(row => row.routeID), ["duty-10"]);
  assert.deepEqual(index.listDutyRoutes(state, 7, { flightID: "missing" }), []);
});
