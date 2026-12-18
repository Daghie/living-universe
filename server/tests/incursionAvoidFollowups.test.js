"use strict";

// #510 (b26 Incursion avoid follow-ups): three picks used to rely on journeys.assign refusing a live Incursion
// system and retried the refused pick. They now skip blocked systems up front: the mining-site continuation search,
// the pirate-mining candidate list and the expedition plan. A pilot's own system may be inside the Incursion
// (leaving it is allowed); only systems it would ENTER count. Switch off / no Incursion = no change.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const avoid = require("../src/_secondary/livingIncursionAvoid");
const { createMiningSiteSearch, STEPS_PER_WING } = require("../src/_secondary/miningSiteSearch");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");
const { createPirateMining } = require("../src/_secondary/pirateMining");
const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");

// A fixed blocked set in the lifecycle's shape (has / size / version).
function block(...systemIDs) {
  const set = new Set(systemIDs);
  avoid.setSharedForTests({ has: id => set.has(Number(id)), size: () => set.size, version: () => 1 });
}
test.afterEach(() => avoid.setSharedForTests(null));

test("routeEntersBlocked: the first system is where the pilot is, every later one counts; an empty set answers false", () => {
  assert.equal(avoid.routeEntersBlocked([1, 2, 3]), false, "nothing shared yet");
  block(1);
  assert.equal(avoid.routeEntersBlocked([1, 2, 3]), false, "leaving a blocked origin is allowed");
  assert.equal(avoid.routeEntersBlocked([2, 1]), true);
  block(3);
  assert.equal(avoid.routeEntersBlocked([1, 2, 3]), true, "the destination");
  block(2);
  assert.equal(avoid.routeEntersBlocked([1, 2, 3]), true, "an interior system");
  assert.equal(avoid.routeEntersBlocked([1]), false);
  assert.equal(avoid.routeEntersBlocked(null), false);
  block();
  assert.equal(avoid.routeEntersBlocked([1, 2, 3]), false, "empty set (switch off, no Incursion)");
});

// ---- 1. mining-site continuation search -------------------------------------------------------------------------
function searchFixture() {
  const graph = new Map([[1, [2, 3]], [2, [1, 4]], [3, [1, 5]], [4, [2]], [5, [3]]]);
  const sites = new Map(), surveyed = [];
  const flight = { flightID: "wing", family: "miner", miningManifest: { cycleID: "trip" } };
  const previous = { systemID: 1, anchorID: 11, dutyAnchorID: 11, resourceFamily: "ore", kind: "duty" };
  const dispatch = createMiningBeltDispatch({ belts: () => [], flights: () => ({}) });
  const permissions = () => ({ key: "p", graph, home: 1, maximum: 32, homeSystemIDs: [1],
    passable: id => graph.has(id), target: id => graph.has(id),
    valid: ids => ids.every((id, i) => graph.has(id) && (!i || graph.get(ids[i - 1]).includes(id))) });
  const search = createMiningSiteSearch({ permissions, candidates(_f, { systemID }) { surveyed.push(systemID); return sites.get(systemID) || []; } });
  const suitable = site => site.units > 0;
  const source = systemID => sites.set(systemID, [{ ...previous, systemID, anchorID: systemID * 10 + 1, dutyAnchorID: systemID * 10 + 1, units: 5 }]);
  function run() {
    for (let i = 0; i < 1000; i++) {
      const result = search.find(flight, previous, previous, i, dispatch.createPass([]), suitable);
      assert.ok(result.steps <= STEPS_PER_WING);
      if (!result.pending) return result;
    }
    assert.fail("finite graph must finish");
  }
  return { source, run, surveyed };
}

test("#510 continuation search: a source inside a live Incursion, or behind one, is never picked or surveyed", () => {
  block(2);
  const f = searchFixture(); f.source(2); f.source(4); f.source(5);
  const result = f.run();
  assert.equal(result.site.systemID, 5, "the way through 3 is clear; 2 and 4 (behind 2) are skipped");
  assert.deepEqual(result.site.miningSiteRoutes.systemIDs, [1, 3, 5]);
  assert.ok(!f.surveyed.includes(2) && !f.surveyed.includes(4), "never surveyed, so no refused pick to retry");
});

test("#510 continuation search: only blocked sources left = nothing to pick (no refused pick)", () => {
  block(2, 3);
  const f = searchFixture(); f.source(2); f.source(4); f.source(5);
  assert.equal(f.run().site, undefined);
});

test("#510 continuation search: a pilot already inside the Incursion still finds a source outside it", () => {
  block(1);
  const f = searchFixture(); f.source(3);
  assert.equal(f.run().site.systemID, 3);
});

test("#510 continuation search: no Incursion = the old answer (nearest source, neighbour order)", () => {
  const f = searchFixture(); f.source(2); f.source(5);
  assert.equal(f.run().site.systemID, 2);
});

// ---- 2. pirate-mining candidates -------------------------------------------------------------------------------
function pirateFixture(targets, destinations) {
  const miner = { flightID: "miner", family: "miner", rung: 3, homeFactionID: 500020, homeCorporationID: 1000157,
    currentSystemID: 1, operationalBaseStationID: 10, phase: "docked", pirateMining: { resource: "ore" } };
  const flights = { miner }, starts = [];
  const d = { state: () => ({ flights }), mark() {}, holdUnits: () => 0, supplied: () => true,
    destinations: () => destinations,
    supplyTargets: rows => new Map(rows.map(row => [`${row.homeCorporationID}:${row.currentSystemID}`, targets])),
    site: (systemID, _moon, typeID) => ({ systemID, anchorID: systemID * 100, typeID }),
    journeys: { assign(id, journey) { flights[id].missionJourney = journey; starts.push({ id, ...journey }); return { success: true }; } } };
  const dispatch = createPirateMining(d);
  dispatch(0); dispatch(60_000);
  return { miner, starts };
}

test("#510 pirate mining: a supply target behind a live Incursion is skipped, the home fallback goes", () => {
  block(2);
  const f = pirateFixture([{ systemID: 2, systemIDs: [1, 2], typeID: 17467, requestedUnits: 100, requiresEscort: false }],
    [{ systemID: 1, systemIDs: [1] }]);
  assert.equal(f.starts.length, 1);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 1, "not the blocked system");
  assert.equal(f.miner.lowsecExpedition.supply, undefined);
});

test("#510 pirate mining: blocked candidates do not use up the 8-candidate window", () => {
  block(2, 3, 4, 5, 6, 7, 8, 9);
  const blocked = [2, 3, 4, 5, 6, 7, 8, 9].map(id => ({ systemID: id, systemIDs: [1, id], typeID: 17467, requestedUnits: 10, requiresEscort: false }));
  const f = pirateFixture([...blocked, { systemID: 10, systemIDs: [1, 10], typeID: 17467, requestedUnits: 10, requiresEscort: false }], []);
  assert.equal(f.starts.length, 1);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 10);
});

test("#510 pirate mining: no Incursion = the supply target goes as before", () => {
  const f = pirateFixture([{ systemID: 2, systemIDs: [1, 2], typeID: 17467, requestedUnits: 100, requiresEscort: false }],
    [{ systemID: 1, systemIDs: [1] }]);
  assert.equal(f.miner.lowsecExpedition.site.systemID, 2);
});

// ---- 3. expedition plan ----------------------------------------------------------------------------------------
test("#510 planAvoidingIncursion: plan() itself is unchanged and cached; a road into a live Incursion is dropped", t => {
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const empire = require("../src/space/npc/ambientTraffic/livingEmpireTerritory");
  const graph = new Map([[1, [2]], [2, [1, 3]], [3, [2]]]);
  t.mock.method(corridors, "forWorld", () => ({ graph, classify: () => "lowsec",
    corridorsFor: () => [{ entries: [{ factionID: 500001 }] }] }));
  t.mock.method(corridors, "isExcludedSystem", () => false);
  t.mock.method(empire, "forWorld", () => ({ permits: () => true }));
  const world = { getSolarSystemByID: id => ({ solarSystemID: id }) };
  const args = [world, 500001, 1, 3, 32, 0];
  assert.deepEqual(permission.plan(...args), [1, 2, 3]);
  assert.deepEqual(permission.planAvoidingIncursion(...args), [1, 2, 3], "no Incursion: the same road");
  block(2);
  assert.equal(permission.planAvoidingIncursion(...args), null, "interior system blocked");
  assert.deepEqual(permission.plan(...args), [1, 2, 3], "plan() (police responses) still answers");
  block(3);
  assert.equal(permission.planAvoidingIncursion(...args), null, "target blocked");
  block(1);
  assert.deepEqual(permission.planAvoidingIncursion(...args), [1, 2, 3], "origin inside the Incursion may leave");
});
