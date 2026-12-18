"use strict";
// #329 (a): a pirate faction's patrol plan keeps a guard patrol within huntJumps of every home of its faction, and a wing is assigned
// to it. Synthetic world, no SDE: main line 1..12 (work systems 11, 12), a branch 3-20-21-22-23-24-25. The police corporation is based
// at system 1, the sister corporation at 25 (6 jumps from the nearest system of any police route to work).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
const deployments = require("../src/space/npc/ambientTraffic/livingLowsecDeployments");
const { createTerritories } = require("../src/space/npc/ambientTraffic/livingCorporateTerritories");
const { PLAN } = require("../src/_secondary/livingCombatPilots/callPlan");

const POLICE = 1000162, SISTER = 1000161, FACTION = 500019;
const EDGES = [[1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 8], [8, 9], [9, 10], [10, 11], [11, 12],
  [3, 20], [20, 21], [21, 22], [22, 23], [23, 24], [24, 25]];
const IDS = [...new Set(EDGES.flat())].sort((a, b) => a - b);
const neighbours = new Map(IDS.map(id => [id, []]));
for (const [a, b] of EDGES) { neighbours.get(a).push(b); neighbours.get(b).push(a); }

function world(sisterSystem = 25) {
  const systems = IDS.map(solarSystemID => ({ solarSystemID, security: -0.3, factionID: FACTION }));
  const stations = [{ stationID: 101, solarSystemID: 1, corporationID: POLICE, stationName: "Police berth" },
    { stationID: 102, solarSystemID: sisterSystem, corporationID: SISTER, stationName: "Sister berth" }];
  return { getStations: () => stations, getSolarSystems: () => systems, getSolarSystemByID: id => systems.find(s => s.solarSystemID === id),
    getStationByID: id => stations.find(s => s.stationID === id),
    getStargatesForSystem: id => neighbours.get(id).map(destinationSolarSystemID => ({ destinationSolarSystemID })) };
}
function authority() {
  return { revision: 1, graph: neighbours, classify: () => "nullsec", excludes: () => false,
    corridors: [{ pirateFactionKey: "sanshas", corridorID: "test", homeSystemIDs: IDS, homeRegionIDs: [1], camps: [],
      limits: { maxStagingJumps: 36, highsecJumpCost: 3 },
      admitted: [{ systemID: 11, regionID: 1 }, { systemID: 12, regionID: 1 }] }] };
}
function plan(sisterSystem, { removeRule = false } = {}) {
  const original = corridors.forWorld;
  corridors.forWorld = () => authority();
  const originalRoute = deployments.homeGuardRoute;
  if (removeRule) deployments.homeGuardRoute = () => null;     // the covering-route rule removed (mutant)
  try {
    return createTerritories({
      corporations: [{ corporationID: POLICE, factionID: FACTION, pirateFactionKey: "sanshas", corporationName: "True Power", families: ["pirate", "police"] },
        { corporationID: SISTER, factionID: FACTION, pirateFactionKey: "sanshas", corporationName: "True Creations", families: ["pirate", "police"] }],
      routes: [], worldData: world(sisterSystem), getRegionalFaction: (_s, system) => ({ factionID: system.factionID }),
      policy: { lowsecDeploymentRevision: 1, hosting: [], exceptions: [] } });
  } finally { corridors.forWorld = original; deployments.homeGuardRoute = originalRoute; }
}
const ring = home => {
  const seen = new Map([[home, 0]]), queue = [home];
  for (let i = 0; i < queue.length; i++) for (const n of neighbours.get(queue[i])) {
    if (!seen.has(n) && seen.get(queue[i]) < PLAN.huntJumps) { seen.set(n, seen.get(queue[i]) + 1); queue.push(n); }
  }
  return seen;
};
const covers = (routes, home) => routes.some(r => r.systemIDs.some(id => ring(home).has(id)));

test("#329 A-R2: the sister corporation's home (6 jumps off every work route) gets a covering patrol for the police corporation", () => {
  const p = plan(25);
  const policeRoutes = p.choices("pirate", [], POLICE).map(c => c.route);
  assert.ok(covers(policeRoutes, 25), "a police patrol route reaches within huntJumps of the sister home");
  const guard = policeRoutes.filter(r => r.homeGuard);
  assert.equal(guard.length, 1);
  assert.equal(guard[0].homeGuardSystemID, 25);
  assert.equal(guard[0].systemIDs[0], 1); assert.equal(guard[0].systemIDs.at(-1), 1);
  assert.ok(guard[0].systemIDs.includes(25));
});

test("#329 mutant: with the covering-route rule removed the sister home is not covered (A-R2 RED)", () => {
  const p = plan(25, { removeRule: true });
  assert.equal(covers(p.choices("pirate", [], POLICE).map(c => c.route), 25), false);
});

test("#329 control: a sister home already within huntJumps of a route adds no route (other factions unchanged)", () => {
  const p = plan(4);
  assert.equal(p.patrolRoutes.filter(r => r.homeGuard).length, 0);
  assert.ok(covers(p.choices("pirate", [], POLICE).map(c => c.route), 4));
});

test("#329: HOME_GUARD_JUMPS equals the help call's huntJumps", () => {
  assert.equal(deployments.HOME_GUARD_JUMPS, PLAN.huntJumps);
});

test("#329 addHomeGuardRoutes (direct): returns one route + its entry for an uncovered sister home, none for a covered one, none for another faction", () => {
  const station = id => ({ stationID: id * 10, solarSystemID: id });
  const byStation = new Map([[10, station(1)], [250, station(25)]]);
  const entry = (corporationID, key, system, routeIDs = []) => ({ corporationID, pirateFactionKey: key,
    bases: [{ stationID: system * 10, systemID: system, routeIDs }] });
  const route = { routeID: "r1", territorialPatrol: true, systemIDs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] };
  const police = entry(POLICE, "sanshas", 1, ["r1"]);
  const run = entries => deployments.addHomeGuardRoutes(authority(), entries, byStation, neighbours, [route]);
  const uncovered = run([police, entry(SISTER, "sanshas", 25, ["r1"])]);
  assert.equal(uncovered.length, 1);
  assert.equal(uncovered[0].entry, police);
  assert.equal(uncovered[0].route.homeGuardSystemID, 25);
  assert.equal(run([police, entry(SISTER, "sanshas", 4, ["r1"])]).length, 0, "covered home: nothing added");
  assert.equal(run([police, entry(SISTER, "guristas", 25, ["r1"])]).length, 0, "another faction's base is not this faction's home");
});
