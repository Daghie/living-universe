"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateHunts } = require("../src/space/npc/ambientTraffic/livingPirateHunts");

const { pirateHuntsWorld: world } = require("./helpers/pirateHuntsWorld");

test("a hunt starts from an injected world with no reference data behind it", () => {
  const w = world();
  w.tick(w.hunts, 10);
  const hunt = w.state.flights.scout.pirateHunt;
  assert.ok(hunt, "the scout should have taken the sighting");
  assert.equal(hunt.phase, "stalking");
  assert.equal(w.orders.get("scout").targetID, 99);
});

test("a recovering leader logs leader-lost while genuine assignment failures keep their label and state", () => {
  for (const recovering of [false, true]) {
    const w = world(), lines = [];
    w.seams.log.info = line => lines.push(line);
    w.tick(w.hunts, 10);
    const flight = w.state.flights.scout;
    if (recovering) flight.capsuleerGroupRecovery = { id: "recovery", phase: "waiting" };
    w.seams.deployments.permitsHunt = () => false;
    w.tick(w.hunts, 20);
    assert.equal(lines.at(-1), `[PirateHunt] scout: ${recovering ? "leader-lost" : "outside-lowsec-assignment"}`);
    assert.equal(flight.pirateHunt.phase, "returning");
    assert.equal(flight.pirateHunt.reason, "outside-lowsec-assignment");
  }
});

test("a patrol pass shares path work across scouts and refreshes it on the next tick", () => {
  const w = world();
  delete w.state.flights.scout;
  for (let i = 0; i < 100; i++) w.state.flights[`scout${i}`] = {
    flightID: `scout${i}`, family: "pirate", pirateRole: "scout", currentSystemID: 1,
    actorIDs: ["hunter-pilot"], entityIDs: [], dynamicRouteSpec: { offensiveSystemIDs: [2, 3] },
  };
  let paths = 0;
  w.seams.runtime.journeys.pathTo = (from, to) => { paths++; return [from, to]; };
  w.tick(w.hunts, 10);
  // Per candidate: the road there, plus viableHome's own legs (standing there, and the way home).
  assert.equal(paths, 6, "one path per distinct origin/destination, not per scout");
  for (const f of Object.values(w.state.flights).filter(f => f.pirateRole === "scout")) f.missionJourney = null;
  // D-60 (1 Nov 2026): scouts are looked at again after a minute, not after 15 s: 20000 -> 70000 (merge fallback2: expected count 12 is scout-return's viableHome legs, 4 -> 12; the check is unchanged).
  w.tick(w.hunts, 70000);
  assert.equal(paths, 12, "paths are not cached across world changes");
});

// A lone patrolling scout at system 1 choosing between systems 2 and 3; system 9 is highsec.
function patrolPick({ home, roads, transitBlocked }) {
  const w = world();
  const scout = w.state.flights.scout;
  delete scout.huntReport;
  scout.pirateRole = "scout";
  scout.dynamicRouteSpec = { offensiveSystemIDs: [2, 3] };
  if (home) scout.missionJourney = { ownerID: "pirate-scout:scout", kind: "pirate_scout_patrol", status: "arrived",
    home: { systemID: home }, destination: { systemID: 1, anchorID: 500 }, casualties: [] };
  w.seams.policy.isHuntingGround = id => Number(id) > 0 && Number(id) !== 9;
  w.seams.deployments.transitBlocked = transitBlocked;
  w.seams.runtime.journeys.pathTo = (from, to) => from === to ? [from] : roads[`${from}:${to}`] || [from, to];
  let picked = null;
  const { assign } = w.seams.runtime.journeys;
  w.seams.runtime.journeys.assign = (id, spec) => { picked = spec.destination.systemID; return assign(id, spec); };
  w.seams.runtime.journeys.divert = (_id, _owner, destination) => { picked = destination.systemID; return { success: true }; };
  w.tick(w.hunts, 10);
  return { picked, scout };
}

test("a patrolling scout picks the system whose way to its real home the hunt rule accepts", () => {
  const { picked, scout } = patrolPick({ home: 5, roads: { "2:5": [2, 9, 5], "3:5": [3, 4, 5] } });
  assert.equal(picked, 3);
  assert.equal(scout.pirateHunt, undefined, "choosing ground starts nothing");
});

test("a scout on a fresh leg counts its way home from the system it leaves", () => {
  assert.equal(patrolPick({ roads: { "2:1": [2, 9, 1], "3:1": [3, 1] } }).picked, 3);
});

test("a scout with a highsec way home from every candidate still patrols", () => {
  assert.equal(patrolPick({ home: 5, roads: { "2:5": [2, 9, 5], "3:5": [3, 9, 5] } }).picked, 2);
});

test("a scout with a clean way home from every candidate picks as it did before", () => {
  assert.equal(patrolPick({ home: 5, roads: { "2:5": [2, 5], "3:5": [3, 5] } }).picked, 2);
});

test("a way home through hunting ground no pirate may route through does not count as viable", () => {
  // System 4 is low or null, so viable() alone would take it; 4 is what transitBlocked refuses.
  const roads = { "2:5": [2, 4, 5], "3:5": [3, 5] };
  assert.equal(patrolPick({ home: 5, roads, transitBlocked: id => id === 4 }).picked, 3);
  assert.equal(patrolPick({ home: 5, roads, transitBlocked: () => false }).picked, 2);
});

test("choosing patrol ground costs a bounded number of paths per pass", () => {
  const scouts = 32, candidates = 8;
  const w = world();
  delete w.state.flights.scout;
  // Every scout stands somewhere else, so nothing is shared along the road or the way home.
  for (let i = 0; i < scouts; i++) w.state.flights[`scout${i}`] = {
    flightID: `scout${i}`, family: "pirate", pirateRole: "scout", currentSystemID: 100 + i,
    actorIDs: ["hunter-pilot"], entityIDs: [],
    dynamicRouteSpec: { offensiveSystemIDs: Array.from({ length: candidates }, (_, id) => id + 2) },
  };
  let paths = 0;
  w.seams.runtime.journeys.pathTo = (from, to) => { paths++; return [from, to]; };
  w.tick(w.hunts, 10);
  // Each scout: the road to each candidate and the way home from it. Standing there: once per system.
  assert.equal(paths, 2 * scouts * candidates + candidates);
});

test("the hunt target follows its pilot into a real hull without the report being rewritten", () => {
  const w = world();
  w.tick(w.hunts, 10);
  assert.equal(w.state.flights.scout.pirateHunt.report.targetID, 99);

  // The prey materialises: the actor keeps its identity, the hull it flies gets a new entity id.
  w.prey.liveEntityID = 777;
  w.tick(w.hunts, 1010);

  assert.equal(w.orders.get("scout").targetID, 777, "orders should name the live hull");
  assert.equal(w.state.flights.scout.pirateHunt.report.targetID, 99,
    "the stored sighting should still say what was seen, not what was patched into it");
  assert.equal(w.state.flights.scout.huntReport.targetID, 99);
});

test("two sets of hunts in one process keep their own coordinator and their own world", () => {
  const first = world(), second = world();
  first.tick(first.hunts, 10);
  second.tick(second.hunts, 10);
  assert.ok(first.state.flights.scout.pirateHunt);
  assert.ok(second.state.flights.scout.pirateHunt);

  first.hunts.disable(20);

  assert.equal(first.state.flights.scout.pirateHunt, null, "the first world's hunt should end");
  assert.ok(second.state.flights.scout.pirateHunt,
    "the second world's hunt should be untouched by the first world's shutdown");
});

test("stopping opens its own pass and leaves the population without hunts", () => {
  const w = world();
  w.tick(w.hunts, 10);
  w.hunts.stop({ runtime: w.space, nowMs: 30 });
  assert.equal(w.state.flights.scout.pirateHunt, null);
});

test("an own-faction report cannot start a hunt even when the corporations differ", () => {
  const w = world();
  w.seams.getCorporationAffiliation = () => ({ factionID: 500012 });
  const hunts = createPirateHunts(w.seams);
  w.tick(hunts, 10);
  assert.equal(w.state.flights.scout.pirateHunt, undefined);
  assert.equal(w.state.flights.scout.missionJourney, undefined);
  assert.equal(w.orders.has("scout"), false);
});

test("a saved hunt whose target now shares its faction returns without commitment", () => {
  const w = world();
  w.tick(w.hunts, 10);
  assert.ok(w.state.flights.scout.pirateHunt);
  w.prey.corporationID = 10;
  w.tick(w.hunts, 1010);
  assert.equal(w.state.flights.scout.pirateHunt.phase, "returning");
  assert.equal(w.state.flights.scout.pirateHunt.reason, "own-faction-or-unresolved-target");
  assert.equal(w.state.flights.scout.missionJourney.pending.returning, true);
  assert.equal(w.state.flights.scout.huntReport, null);
});

// combat-w1: the end requests the combat pilots queue are bounded and idempotent (one entry per hunt leader).
test("requestEnd is idempotent per leader and bounded", () => {
  const hunts = createPirateHunts({});
  hunts.requestEnd("a", "hopeless-no-backup");
  hunts.requestEnd("a", "hopeless-no-backup");
  assert.equal(hunts.pendingEnds(), 1);
  for (let i = 0; i < 200; i += 1) hunts.requestEnd(`leader${i}`, "hopeless-no-backup");
  assert.equal(hunts.pendingEnds(), 64, "capped");
  hunts.requestEnd("a", "again");
  assert.equal(hunts.pendingEnds(), 64, "an existing leader can still be updated at the cap");
});
