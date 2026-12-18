"use strict";

// Solo split for existing worlds: a reconcile (resize) after splits (design 4.4, unit 10).
// Builds the REAL 5,000-pilot plan in memory only (no world or market database); skips
// without the static reference data.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const T1 = 1_700_000_000_000;
const TARGET = 5000;
let built = null;
function setup() {
  if (built) return built;
  const planner = require("../src/_secondary/soloSplit/planner");
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
  });
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const genesis = api.plan.buildPopulationPlan(TARGET, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
  const first = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(genesis)), TARGET, T1 + 1000);
  built = { api, planner, firstJSON: JSON.stringify(first.state) };
  return built;
}

function splitSome(state, planner, count) {
  const pirates = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy").PIRATE_FACTION_IDS;
  let next = Math.max(...Object.keys(state.flights).map(planner.trailingNumber), ...(state.retiredFlightIDs || []).map(planner.trailingNumber)) + 1;
  const split = [];
  for (const flight of Object.values(state.flights)) {
    if (split.length >= count) break;
    const actors = flight.actorIDs.map(id => state.actors[id]);
    if (planner.splitRank(flight, actors, { pirateFactionIDs: pirates }) === null) continue;
    const plan = planner.buildSplit(flight, actors, { nextFlightNumber: next, nowMs: T1 + 2000 });
    next += plan.newFlights.length;
    planner.applyPlan(state, plan);
    split.push({ parent: flight.flightID, rows: [flight.flightID, ...plan.newFlights.map(row => row.flightID)] });
  }
  return split;
}

test("unit 10: a reconcile after splits keeps every solo, mints nothing and leaves nothing pending", { skip }, () => {
  const { api, planner, firstJSON } = setup();
  const state = JSON.parse(firstJSON);
  const split = splitSome(state, planner, 12);
  assert.ok(split.length >= 6, `fixture split ${split.length} wings (haulers and miners)`);
  const pilots = Object.keys(state.actors).length;
  const result = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(state)), TARGET, T1 + 3000);
  assert.deepEqual(result.pendingFlightKeys, [], "no planned twin of a split wing is left pending");
  assert.equal(result.mintedFlights, 0);
  assert.equal(result.retiredFlights, 0);
  assert.equal(result.disputedFlights, 0);
  assert.equal(Object.keys(result.state.actors).length, pilots);
  for (const { rows } of split) {
    for (const id of rows) {
      assert.ok(result.state.flights[id], `${id} kept`);
      assert.equal(result.state.flights[id].actorIDs.length, 1, `${id} is still a solo`);
    }
  }
  assert.deepEqual(planner.audit(result.state), []);
  assert.deepEqual(result.state.populationMigration.grandfatheredFlightIDs || [], [], "solos are matched, not kept as drift");
});

test("unit 10b: a resize after splits reuses no merged-away flight number", { skip }, () => {
  const { api, planner, firstJSON } = setup();
  const state = JSON.parse(firstJSON);
  const split = splitSome(state, planner, 2);
  // Merge the first split back: its two new rows become retired flight IDs.
  const siblings = split[0].rows.map(id => state.flights[id]);
  planner.applyPlan(state, planner.buildMerge(siblings, id => state.actors[id], { groupEntries: () => 99 }));
  const retired = [...state.retiredFlightIDs];
  assert.ok(retired.length >= 1);
  const result = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(state)), TARGET + 500, T1 + 4000);
  for (const id of retired) assert.equal(result.state.flights[id], undefined, `${id} is never handed out again`);
  assert.ok(result.mintedFlights > 0, "the resize did mint new flights");
});
