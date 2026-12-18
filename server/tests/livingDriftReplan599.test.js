"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// #599: after allocation drift the drifted flight keeps its pilots (owner rule 3 Oct) and its planned twin waits for
// ceiling room it can never get while the world is full. Before the fix that twin stayed in pendingFlightKeys, the
// startup exact gate refused the world, and EVERY start re-planned the whole population (seconds at 5k, more at 20k).
// Now such holds are kept apart as ceilingHeldFlightKeys: the next start takes the exact path; a start where a held
// flight fits again (a pilot left) still reconciles. Real 1,000-pilot lore genesis through the startup path, in the
// test's own throwaway store (no world or market database).
const T1 = 1_700_000_000_000;

function harness() {
  const { finishPendingSave } = require("./helpers/finishPending");
  const lines = [];
  const log = { info: m => lines.push(String(m)), warn: m => lines.push(String(m)), error: m => lines.push(String(m)),
    debug() {}, log() {}, success() {} };
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: 1000, xEveEnabled: false, livingConflictEnabled: false };
  const dependencies = { config, log,
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
      flushPersistedBaselines: () => ({ success: true }),
    } };
  const runtimeModule = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const open = async (now) => {
    lines.length = 0;
    const runtime = runtimeModule.createLivingUniverseRuntime(dependencies);
    await finishPendingSave(() => runtime.pass.open({ scenes: new Map() }, now), {
      pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"],
    });
    return lines.find(line => /population reconciled/.test(line)) || null;
  };
  const write = state => store.writeState(state, { fullRewrite: true, metaDirty: true, roamingDirty: true,
    reconcileEncounterRows: true });
  runtimeModule.createLivingUniverseRuntime(dependencies).machines.getCorporationStockLedger().clear();
  return { open, store, write, lines };
}

test("#599: a drifted world re-plans once; the next start takes the exact path; room for a held flight re-plans again", { skip, timeout: 290000 }, async () => {
  const { open, store, write, lines } = harness();
  assert.equal(await open(T1), null, "genesis builds, it does not reconcile");
  const genesis = store.readState();
  assert.equal(Object.keys(genesis.actors).length >= 1000, true);

  // Drift: a 3-pilot police wing moves onto another police route with another base (a route that exists), so no
  // planned flight matches it; it is kept as drift with its pilots, and its planned twin has no room.
  const drifted = JSON.parse(JSON.stringify(genesis));
  const police = Object.values(drifted.flights).filter(flight => flight.family === "police" && flight.actorIDs.length === 3);
  const wing = police[0];
  const other = police.find(flight => flight.routeID !== wing.routeID &&
    flight.operationalBaseStationID !== wing.operationalBaseStationID);
  assert.ok(wing && other, "fixture: two police wings on different routes and bases");
  wing.routeID = other.routeID;
  drifted.factionAllocationRevision = 0;   // this start goes through the reconcile
  write(drifted);

  const reconciled = await open(T1 + 1000);
  assert.ok(reconciled, lines.join("\n"));
  assert.match(reconciled, /held=[1-9]\d* pending=0\)/, reconciled);
  const after = store.readState();
  assert.deepEqual(after.populationMigration.pendingFlightKeys, [], "nothing pending");
  assert.ok(after.populationMigration.ceilingHeldFlightKeys.length >= 1, "the twin is held for ceiling room");
  assert.ok(after.populationMigration.grandfatheredFlightIDs.includes(wing.flightID), "the drifted wing keeps its pilots");
  assert.deepEqual(after.flights[wing.flightID].actorIDs, wing.actorIDs);

  // The next start at the same size: no re-plan (before #599: a full reconcile on every start).
  assert.equal(await open(T1 + 2000), null, lines.filter(line => /population/.test(line)).join("\n"));
  assert.deepEqual(Object.keys(store.readState().actors).sort(), Object.keys(after.actors).sort(), "same pilots");

  // A pilot flight leaves (its rows gone): a held flight fits again, so the next start reconciles and fills it.
  const roomy = store.readState();
  const leaving = Object.values(roomy.flights).find(flight => flight.flightID !== wing.flightID &&
    flight.family === "police" && flight.actorIDs.length >= 3 && !flight.pirateRole);
  for (const actorID of leaving.actorIDs) delete roomy.actors[actorID];
  delete roomy.flights[leaving.flightID];
  write(roomy);
  const refilled = await open(T1 + 3000);
  assert.ok(refilled, "room for a held flight: the start reconciles");
  assert.match(refilled, /minted=[1-9]/, refilled);
});

test("#599: the start gate keeps ceiling holds settled only while none of them fits", () => {
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
  const settled = api._testing.ceilingHoldsSettledForTest;
  const reason = "whole flight held until the allocation ceiling has room";
  const view = count => ({ actors: Object.fromEntries(Array.from({ length: count }, (_u, index) =>
    [`living_actor_${index + 1}`, { actorID: `living_actor_${index + 1}` }])), flights: {} });
  assert.equal(settled(view(10), [], 10), true, "no holds");
  assert.equal(settled(view(10), [{ reason, size: 3 }], 10), true, "full: nothing fits");
  assert.equal(settled(view(8), [{ reason, size: 3 }], 10), true, "2 free, the smallest hold needs 3");
  assert.equal(settled(view(7), [{ reason, size: 3 }, { reason, size: 4 }], 10), false, "3 free: one fits, so re-plan");
  assert.equal(settled(view(10), [{ reason: "replacement held until outgoing flight custody is durably settled", size: 3 }], 10),
    false, "any other reason re-plans");
  assert.equal(settled(view(10), [{ reason, size: 3 }, { reason: "replacement held until outgoing flight custody is durably settled",
    size: 3 }], 10), false, "a mix of ceiling and custody holds re-plans");
  assert.equal(settled(view(10), [{ reason, size: 3 }], 20), false, "a larger target (a grow start) is judged against itself");
});

// The reconcile half (Reviewer 4, VERDICT-perf-599-replan-drift-20261119.md points 2 and 4): a drifted full world ends
// with nothing pending and the migration complete; a second reconcile changes nothing (nothing else starts from it);
// an unsettled custody hold keeps every held flight pending.
let lore1000 = null;
function plan1000() {
  if (lore1000) return lore1000;
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
  const json = JSON.stringify(api.plan.buildPopulationPlan(1000, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 }));
  lore1000 = { api, saved: () => JSON.parse(json) };
  return lore1000;
}
function drift(state) {
  const police = Object.values(state.flights).filter(flight => flight.family === "police" && flight.actorIDs.length === 3);
  const wing = police[0];
  const other = police.find(flight => flight.routeID !== wing.routeID &&
    flight.operationalBaseStationID !== wing.operationalBaseStationID);
  wing.routeID = other.routeID;
  return wing;
}

test("#599: a drifted full world: nothing pending, migration complete, and a second reconcile changes nothing", { skip }, () => {
  const { api, saved } = plan1000();
  const state = saved();
  const wing = drift(state);
  const first = api.plan.reconcilePopulationPlan(state, 1000, T1 + 1000);
  assert.deepEqual(first.pendingFlightKeys, []);
  assert.ok(first.ceilingHeldFlightKeys.length >= 1);
  assert.equal(first.state.populationMigration.status, "complete", "settled holds are not pending work");
  assert.ok(first.state.populationMigration.grandfatheredFlightIDs.includes(wing.flightID));
  const second = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(first.state)), 1000, T1 + 2000);
  assert.equal(second.mintedFlights, 0);
  assert.equal(second.retiredFlights, 0);
  assert.deepEqual(second.pendingFlightKeys, []);
  assert.deepEqual(second.ceilingHeldFlightKeys.map(row => row.key), first.ceilingHeldFlightKeys.map(row => row.key));
  assert.deepEqual(Object.keys(second.state.actors).sort(), Object.keys(first.state.actors).sort());
  assert.equal(second.state.populationMigration.status, "complete");
});

test("#599: while a custody hold is unsettled, held flights stay pending (not settled)", { skip }, () => {
  const { api, saved } = plan1000();
  const state = saved();
  drift(state);
  // A re-shape retirement in progress: replacements wait for its custody, so every held flight is pending work.
  const outgoing = Object.values(state.flights).find(flight => flight.family === "hauler");
  outgoing.retirementOperationID = "allocation-retirement:test:1000:" + outgoing.flightID;
  const result = api.plan.reconcilePopulationPlan(state, 1000, T1 + 1000);
  assert.ok(result.pendingFlightKeys.length >= 1, "held flights stay pending");
  assert.deepEqual(result.ceilingHeldFlightKeys, []);
  assert.notEqual(result.state.populationMigration.status, "complete");
});
