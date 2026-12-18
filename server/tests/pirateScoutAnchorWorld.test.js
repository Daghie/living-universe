"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const { world: huntWorld } = require("./helpers/scoutAnchorWorld");

// Scout anchor, REAL population plan: a real scout of the new-world plan and a real miner of the same plan,
// the miner holding at a mining site in the scout's work area. Today the scout holds the first planet/station,
// the intel compares anchors exactly, and the miner is never seen (virtualHuntObservations stayed 0 in a live world).
const T1 = 1_700_000_000_000;

test("a real scout sent to the system of a real miner holds at the miner's site, sights it and starts a hunt", { skip }, () => {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const plan = api.plan.buildPopulationPlan(5000, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
  const scout = Object.values(plan.flights).find(f => f.pirateRole === "scout" && f.homeFactionID === 500010);
  const miner = Object.values(plan.flights).find(f => f.family === "miner");
  assert.ok(scout && miner, "the real plan has both");
  const actors = {};
  for (const f of [scout, miner]) for (const id of f.actorIDs) actors[id] = plan.actors[id];
  const corporationFaction = new Map(Object.values(actors).map(a => [a.corporationID, a.factionID]));
  const w = huntWorld({
    scout: { ...scout, currentSystemID: 2, entityIDs: [], missionJourney: null, dynamicRouteSpec: { ...scout.dynamicRouteSpec, offensiveSystemIDs: [1] } },
    prey: { ...miner }, actors, affiliation: id => ({ factionID: corporationFaction.get(id) || 0 }),
  });
  w.tick(10);
  const f = w.flights[scout.flightID];
  assert.equal(f.missionJourney?.kind, "pirate_scout_patrol");
  assert.equal(f.missionJourney.destination.anchorID, 700, "the real scout is sent to the miner's site, not the first planet");
  f.currentSystemID = 1;
  f.missionJourney.status = "arrived";
  f.missionJourney.stage = "holding";
  w.tick(20000);
  assert.ok(w.state.metrics.virtualHuntObservations >= 1, "the intel saw the real miner");
  assert.equal(f.pirateHunt?.phase, "stalking");
  assert.ok(w.logs.some(line => line.includes(`[PirateHunt] ${scout.flightID}:`) && line.includes("scout-discovery")), w.logs.join("\n"));
});

// SPEC-pirate-friendship-ongrid-20261103 row W3 (owner rule of 02 Nov 2026): a real Blood Raiders scout hunts a real
// Angel Cartel miner; a real Guristas scout beside the same miner does not.
function realScoutOnMiner(scoutFactionID, minerFactionID) {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const plan = api.plan.buildPopulationPlan(5000, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
  const scout = Object.values(plan.flights).find(f => f.pirateRole === "scout" && f.homeFactionID === scoutFactionID);
  const miner = Object.values(plan.flights).find(f => f.family === "miner" && f.homeFactionID === minerFactionID);
  assert.ok(scout && miner, `the real plan has a ${scoutFactionID} scout and a ${minerFactionID} miner`);
  const actors = {};
  for (const f of [scout, miner]) for (const id of f.actorIDs) actors[id] = plan.actors[id];
  const corporationFaction = new Map(Object.values(actors).map(a => [a.corporationID, a.factionID]));
  const w = huntWorld({
    scout: { ...scout, currentSystemID: 2, entityIDs: [], missionJourney: null, dynamicRouteSpec: { ...scout.dynamicRouteSpec, offensiveSystemIDs: [1] } },
    prey: { ...miner }, actors, affiliation: id => ({ factionID: corporationFaction.get(id) || 0 }),
  });
  w.tick(10);
  const f = w.flights[scout.flightID];
  f.currentSystemID = 1;
  f.missionJourney.status = "arrived";
  f.missionJourney.stage = "holding";
  w.tick(20000);
  return { f, w, scout, anchorID: f.missionJourney.destination.anchorID };
}

test("W3: a real Blood Raiders scout sights a real Angel miner and starts a hunt", { skip }, () => {
  const { f, w, scout, anchorID } = realScoutOnMiner(500012, 500011);
  assert.equal(anchorID, 700, "the Angel miner pulls the scout to its site");
  assert.equal(f.pirateHunt?.phase, "stalking");
  assert.ok(w.logs.some(line => line.includes(`[PirateHunt] ${scout.flightID}:`) && line.includes("scout-discovery")), w.logs.join("\n"));
});

test("W3 control: a real Guristas scout beside the same Angel miner starts no hunt", { skip }, () => {
  const { f, w } = realScoutOnMiner(500010, 500011);
  assert.equal(f.pirateHunt, undefined);
  assert.ok(!w.logs.some(line => line.includes("scout-discovery")), w.logs.join("\n"));
});
