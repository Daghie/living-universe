"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// Danger map and corridor-patrol haulers (owner Idea 10, "all haulers route around red systems"):
// a lowsec_patrol hauler on its out-and-back walk takes another way around a red system on its
// corridor, or goes anyway when there is none. The work system and the origin stay allowed, the
// walk keeps its patrol fields, and a red system never shortens or breaks the walk.

const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { createDangerMap, setSharedForTests } = require("../src/_secondary/livingDangerMap");
const root = "../src/space/npc/ambientTraffic/";
const NOW = 1_800_000_000_000;
const topology = () => require("../src/services/market/marketTopology");

function build(clock) {
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger(); ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("PATROL_TEST_PUBLIC_MARKET_FORBIDDEN"); } } });
  const space = { scenes: new Map() };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ livingEconomyRuntime: economy,
    corporationStockLedger: ledger, spaceRuntime: space, config: { livingConflictEnabled: true } });
  const plan = universe.plan.buildPopulationPlan(5000, NOW);
  const corridors = require(root + "livingLowsecCorridors").forWorld(require("../src/space/worldData"));
  // a patrol hauler whose out leg has an avoidable interior system
  for (const flight of Object.values(plan.flights)) {
    if (flight.family !== "hauler" || !String(flight.routeID).startsWith("lowsec_patrol_")) continue;
    const route = universe.plan.getRouteDefinition(flight.routeID);
    if (!route || route.systemIDs.length < 9) continue;
    const center = (route.systemIDs.length - 1) / 2;
    for (let at = 1; at < center - 2; at += 1) {
      const redID = route.systemIDs[at + 2];
      const alt = topology().getShortestPath(route.systemIDs[at], route.systemIDs[center], { avoidSystems: [redID] });
      if (alt.length > 1 && alt.every((id) => !corridors.excludes(id))) return { universe, plan, flight, route, at, center, redID, ledger, space };
    }
  }
  return null;
}

test("a lowsec_patrol hauler meets a red system on its out leg: detours, keeps the work system, patrol fields and the walk shape", { skip }, () => {
  const clock = { t: NOW };
  const map = createDangerMap({ now: () => clock.t, log: () => {} });
  setSharedForTests(map);
  try {
    const ctx = build(clock);
    assert.ok(ctx, "a patrol hauler with an avoidable system ahead exists in the template world");
    const { universe, plan, flight, route, at, center, redID, ledger, space } = ctx;
    const ids = route.systemIDs.slice();
    const workID = ids[center];
    const subset = { actors: Object.values(plan.actors).filter((a) => flight.actorIDs.includes(a.actorID)), flights: [flight] };
    const state = require("./helpers/livingWorld").buildUniverseState({ ...subset,
      corporateTerritories: plan.corporateTerritories, nowMs: NOW });
    universe._testing.setRuntimeStateForTest(state, NOW);
    universe._testing.setRouteDefinitionsForTest([route]);
    ledger.factionAccess.configure(state);
    const live = state.flights[flight.flightID];
    live.phase = "virtual_crossing"; live.currentNodeIndex = at; live.currentSystemID = ids[at]; live.direction = 1;
    live.materialized = false; live.nextTransitionAtMs = NOW;
    map.onAttack({ factionID: live.homeFactionID, systemID: redID, atMs: NOW });
    universe.machines.tickVirtual(space, route, live, NOW);
    assert.notEqual(live.routeID, route.routeID, JSON.stringify({ phase: live.phase, reason: live.lastTransitionReason, node: live.currentNodeIndex, at, red: redID, dyn: route.dynamic, spec: !!live.dynamicRouteSpec, fam: live.family, hf: live.homeFactionID, len: route.systemIDs.length }));
    const next = universe.plan.getRouteDefinition(live.routeID);
    assert.ok(next && next.territorialPatrol === true, "still a corridor patrol");
    assert.equal(next.workRegionID, route.workRegionID);
    assert.deepEqual(next.workSystemIDs, route.workSystemIDs);
    assert.ok(!next.systemIDs.slice(at + 1, next.systemIDs.indexOf(workID) + 1).includes(redID), "out leg avoids the red system");
    assert.ok(next.systemIDs.includes(workID), "the work system is still visited");
    assert.equal(next.systemIDs[0], ids[0]);
    assert.equal(next.systemIDs.at(-1), ids.at(-1), "ends at the origin");
    assert.ok(next.systemIDs.every((id, i) => id === next.systemIDs[next.systemIDs.length - 1 - i]), "still an out-and-back walk");
    assert.equal(live.dynamicRouteSpec.territorialPatrol, true);
    // the detour is marked (roaming candidates filter on it) and the territorial audit still passes for the flight
    assert.equal(next.dangerDetour, true, "marked so the roaming-route candidates skip it");
    const audit = require(root + "livingTerritorialPopulation").driftedRouteFlightIDs(state);
    assert.equal(audit.has(String(live.flightID)), false, "a patrol on its detour is not 'drifted'");
    assert.equal(live.dynamicRouteSpec.routeID, live.routeID);
  } finally {
    setSharedForTests(null);
  }
});

test("a lowsec_patrol hauler with no other way goes anyway (route unchanged)", { skip }, () => {
  const clock = { t: NOW };
  const map = createDangerMap({ now: () => clock.t, log: () => {} });
  setSharedForTests(map);
  try {
    const ctx = build(clock);
    assert.ok(ctx);
    const { universe, plan, flight, route, at, ledger, space } = ctx;
    const ids = route.systemIDs.slice();
    const state = require("./helpers/livingWorld").buildUniverseState({
      actors: Object.values(plan.actors).filter((a) => flight.actorIDs.includes(a.actorID)), flights: [flight],
      corporateTerritories: plan.corporateTerritories, nowMs: NOW });
    universe._testing.setRuntimeStateForTest(state, NOW);
    universe._testing.setRouteDefinitionsForTest([route]);
    ledger.factionAccess.configure(state);
    const live = state.flights[flight.flightID];
    live.phase = "virtual_crossing"; live.currentNodeIndex = at; live.currentSystemID = ids[at]; live.direction = 1;
    live.materialized = false; live.nextTransitionAtMs = NOW;
    // every neighbour of the next system but the walk's own two is red too: no way around
    const topo = topology();
    const redID = ids[at + 2];
    for (const n of topo.getNeighborSystemIDs(ids[at + 1])) if (n !== ids[at] && n !== redID) map.onAttack({ factionID: live.homeFactionID, systemID: n, atMs: NOW });
    for (const n of topo.getNeighborSystemIDs(ids[at])) if (n !== ids[at + 1]) map.onAttack({ factionID: live.homeFactionID, systemID: n, atMs: NOW });
    map.onAttack({ factionID: live.homeFactionID, systemID: redID, atMs: NOW });
    universe.machines.tickVirtual(space, route, live, NOW);
    assert.equal(live.routeID, route.routeID, "unchanged: nothing else to take");
  } finally {
    setSharedForTests(null);
  }
});
