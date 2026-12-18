"use strict";
// #329 (a), real reference data: the real 1,000-pilot plan (no server boot, no DB) gives Sansha a POLICE wing on the covering route.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const { PLAN } = require("../src/_secondary/livingCombatPilots/callPlan");
const { GUARD_FAMILIES } = require("../src/_secondary/livingCombatPilots/guardIndex");

const SANSHA_HOME = 30001840;     // 9RQ-L8, True Creations Shipyard
const POLICE_CORP = 1000162;      // True Power
function ringOf(home) {
  const wd = require("../src/space/worldData");
  const seen = new Map([[home, 0]]), queue = [home];
  for (let i = 0; i < queue.length; i++) {
    if (seen.get(queue[i]) >= PLAN.huntJumps) continue;
    for (const g of wd.getStargatesForSystem(queue[i]) || []) {
      const n = Number(g.destinationSolarSystemID);
      if (n && !seen.has(n)) { seen.set(n, seen.get(queue[i]) + 1); queue.push(n); }
    }
  }
  return seen;
}
const plan = () => require("../src/space/npc/ambientTraffic/livingUniverseRuntime").plan.buildPopulationPlan(1000, 1700000000000);

test("#329 A-R1/A-R2 (real plan): a Sansha POLICE wing flies a route within huntJumps of 9RQ-L8, in the guard index's families", { skip }, () => {
  const state = plan();
  const ring = ringOf(SANSHA_HOME);
  const wings = Object.values(state.flights).filter(f => f.homeCorporationID === POLICE_CORP && GUARD_FAMILIES.has(f.family) &&
    (f.dynamicRouteSpec?.systemIDs || []).some(id => ring.has(Number(id))));
  assert.ok(wings.length >= 1, "no police wing patrols near the Sansha production home");
  assert.ok(wings.some(f => f.routeID.endsWith(`_home_${SANSHA_HOME}`)), "the covering wing is the home-guard route's");
  const homeFlights = Object.values(state.flights).filter(f => /_home_\d+$/.test(String(f.routeID)));
  assert.equal(homeFlights.length, 1, "exactly one gang flies a home-guard route (no other faction gains one)");
  assert.equal(homeFlights[0].family, "police");
  assert.equal(homeFlights[0].homeCorporationID, POLICE_CORP);
  // The guard's route is a legal operating route of its base (the coverage audit lists no flight without one).
  const audit = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation").auditTerritorialCoverage(state);
  assert.deepEqual(audit.missing.filter(row => row.flightID === homeFlights[0].flightID), [], "home-guard flight has a legal operating base/route");
});

test("#329 churn + mutant (real plan): the covering patrol replaces exactly ONE police gang; with the rule removed no police wing covers the home", { skip }, () => {
  const deployments = require("../src/space/npc/ambientTraffic/livingLowsecDeployments");
  const original = deployments.homeGuardRoute;
  let without;
  try { deployments.homeGuardRoute = () => null; without = plan(); } finally { deployments.homeGuardRoute = original; }
  const withRule = plan();
  const ring = ringOf(SANSHA_HOME);
  const covering = state => Object.values(state.flights).filter(f => f.homeCorporationID === POLICE_CORP && GUARD_FAMILIES.has(f.family) &&
    (f.dynamicRouteSpec?.systemIDs || []).some(id => ring.has(Number(id))));
  assert.equal(covering(without).length, 0, "mutant: without the covering-route rule no police wing is within huntJumps of 9RQ-L8");
  const a = Object.values(without.flights), b = Object.values(withRule.flights);
  assert.equal(b.length, a.length, "no gang added or lost");
  const changed = b.filter(f => f.routeID !== state(a, f.flightID)?.routeID);
  assert.equal(changed.length, 1, `${changed.length} gangs changed route`);
  assert.ok(changed[0].routeID.endsWith(`_home_${SANSHA_HOME}`));
  function state(list, id) { return list.find(f => f.flightID === id); }
});

test("#329 A-R4: the plan built twice is byte-identical (the covering patrol is deterministic, nothing flips back)", { skip }, () => {
  const route = state => JSON.stringify(Object.values(state.flights).map(f => [f.flightID, f.family, f.homeCorporationID, f.routeID, f.operationalBaseStationID]));
  assert.equal(route(plan()), route(plan()));
});
