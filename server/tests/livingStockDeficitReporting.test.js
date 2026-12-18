"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { finishPendingSave } = require("./helpers/finishPending");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// What the operator is told about pilots that cannot fly. Before this, a pilot
// refused at genesis was counted by the boot line and by nothing else:
// `stockGroundedPilots` read 2 while 1,643 pilots were held at their stations,
// and the ladder line said "moved 943 pilot(s)" on a plan that changed none of
// the saved ones.

const T1 = 1_700_000_000_000;

function runtimeWith(log) {
  return require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    log,
    livingEconomyRuntime: {
      shouldHoldReplacementFlight: () => false,
      getAllocationRetirementBlockers: () => [],
    },
  });
}

test("genesis deficits are counted once, split by cause, and released as stock arrives", { skip, timeout: 170000 }, () => {
  const runtime = runtimeWith(undefined);
  const state = runtime.plan.buildPopulationPlan(1000, T1);
  runtime._testing.setRuntimeStateForTest(state, T1);
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.clear();
  // A ledger that has been through genesis with nothing for these pilots.
  ledger.markGenesisComplete(T1);
  const actors = Object.values(state.actors);
  const lost = actors.slice(0, 7);
  for (const actor of lost) { actor.losses = 1; actor.stockGeneration = 1; }

  const result = runtime.machines.ensureCorporationStockGenesis(state, T1 + 1);
  assert.equal(result.granted, 0);
  assert.equal(result.deficits, actors.length);
  assert.equal(result.replacementDeficits, 7);
  assert.equal(result.firstHullDeficits, actors.length - 7);
  assert.equal(state.metrics.stockGroundedPilots, actors.length, "every waiting pilot is counted");
  assert.equal(state.metrics.stockAwaitingFirstHull, actors.length - 7);
  assert.equal(state.metrics.stockAwaitingReplacement, 7);
  assert.ok(actors.every(actor => actor.awaitingStockSinceMs === T1 + 1));

  // A restart sees the same pilots waiting and counts none of them again.
  runtime.machines.ensureCorporationStockGenesis(state, T1 + 2);
  assert.equal(state.metrics.stockGroundedPilots, actors.length);
  assert.equal(state.metrics.stockAwaitingFirstHull, actors.length - 7);
  assert.equal(state.metrics.stockAwaitingReplacement, 7);
  assert.ok(actors.every(actor => actor.awaitingStockSinceMs === T1 + 1), "the waiting-since stamp is kept");

  // Stock arrives for one first-hull pilot and one replacement: the gauges fall.
  const firstHull = actors[20];
  const replacement = actors[0];
  runtime.machines.getCorporationStockLedger().deployments.credit({
    corporationID: firstHull.corporationID, stationID: firstHull.homeStationID,
    token: "test-first-hull", items: fitItems(runtime, firstHull), nowMs: T1 + 3,
  });
  runtime.machines.getCorporationStockLedger().deployments.credit({
    corporationID: replacement.corporationID, stationID: replacement.homeStationID,
    token: "test-replacement", items: fitItems(runtime, replacement), nowMs: T1 + 3,
  });
  assert.equal(runtime.machines.retryGroundedStockDraw(firstHull, T1 + 4), true);
  assert.equal(runtime.machines.retryGroundedStockDraw(replacement, T1 + 4), true);
  assert.equal(state.metrics.stockAwaitingFirstHull, actors.length - 8);
  assert.equal(state.metrics.stockAwaitingReplacement, 6);
  assert.equal(state.metrics.stockGroundedPilotsReleased, 2);
  assert.equal(state.metrics.stockGroundedPilots, actors.length, "started-waiting is cumulative");
});

function fitItems(runtime, actor) {
  const resolver = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"));
  return resolver(actor).items;
}

test("the boot lines say what was adopted and how many pilots wait, and stay quiet on an exact restart", { skip, timeout: 170000 }, async () => {
  const lines = [];
  const log = { info: m => lines.push(String(m)), warn: m => lines.push(String(m)), error: m => lines.push(String(m)), debug() {}, log() {}, success() {} };
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: 1000, xEveEnabled: false, livingConflictEnabled: false };
  const dependencies = { config, log,
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
      flushPersistedBaselines: () => ({ success: true }),
    } };
  const open = now => {
    const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime(dependencies);
    return finishPendingSave(() => runtime.pass.open({ scenes: new Map() }, now), {
      pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"],
    });
  };

  // Test 1 left a ledger that has been through genesis; a fresh install has none.
  runtimeWith(undefined).machines.getCorporationStockLedger().clear();
  await open(T1);
  const created = lines.filter(line => /Skill tier ladder/.test(line));
  assert.equal(created.length, 1, created.join("\n"));
  assert.match(created[0], /placed \d+ pilot\(s\) of the new population in the hull their tier earned/);
  assert.ok(!lines.some(line => /ladder moved/.test(line)));

  // Wing logistics (repair-ship): the 1,000-pilot plan holds 94 logistics pilots beyond its target. A new-world save restarted
  // twice keeps exactly the same actors: no re-plan, no retirement, no mint.
  const idsOf = () => Object.keys(require("../src/space/npc/ambientTraffic/livingUniverseState").readState().actors);
  const firstIDs = idsOf();
  // Scout gap: a fresh world also holds one placed pirate scout per two gangs of each pirate corporation (1,000 pilots: 6).
  const firstState = require("../src/space/npc/ambientTraffic/livingUniverseState").readState();
  const scoutPilots = Object.values(firstState.flights).filter(flight => flight.pirateRole === "scout").length;
  assert.equal(firstState.scoutRevision, 1);
  assert.equal(scoutPilots, 6);
  assert.equal(firstIDs.length, 1000 + 94 + scoutPilots);
  lines.length = 0;
  await open(T1 + 1000);
  assert.ok(!lines.some(line => /Skill tier ladder/.test(line)), "an exact restart builds no plan and says nothing");
  await open(T1 + 1500);
  assert.ok(!lines.some(line => /Skill tier ladder|population reconciled/.test(line)), "and neither does the second restart");
  assert.deepEqual(idsOf(), firstIDs, "same actors, same IDs after two restarts (scouts included)");

  // One surplus ordinary actor on top of target + the real logistics pilots fails the exact gate: the start goes through the
  // reconcile (a plan is built). The old "one per fighter wing" allowance (~200 here) accepted it silently.
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const surplus = store.readState();
  const donor = Object.values(surplus.actors).find(actor => actor.role === "hauler");
  surplus.actors.living_actor_9999 = { ...donor, actorID: "living_actor_9999" };
  store.writeState(surplus, { fullRewrite: true, metaDirty: true, roamingDirty: true, reconcileEncounterRows: true });
  lines.length = 0;
  await open(T1 + 3000);
  assert.ok(lines.some(line => /Skill tier ladder|population reconciled/.test(line)), "one surplus actor sends the start through the reconcile");
  // Only the surplus may be touched: every plan pilot and every wing logistics pilot of the first start survives the reconcile.
  const after = new Set(idsOf());
  assert.deepEqual(firstIDs.filter(id => !after.has(id)), [], "no plan or logistics pilot is retired or replaced");

  // A reconcile builds a comparison plan: report its count against what was kept.
  lines.length = 0;
  const saved = store.readState();
  saved.factionAllocationRevision = 0; // forces the reconcile path at the next start
  store.writeState(saved, { fullRewrite: true, metaDirty: true, roamingDirty: true, reconcileEncounterRows: true });
  await open(T1 + 4000);
  const reconciled = lines.filter(line => /Skill tier ladder/.test(line));
  assert.ok(lines.some(line => /population reconciled/.test(line)), lines.join("\n"));
  assert.equal(reconciled.length, 1, reconciled.join("\n"));
  assert.match(reconciled[0], /[1-9]\d* hull change\(s\) in the comparison plan, 0 adopted; saved pilots keep the hull they already fly/);
  const kept = new Set(idsOf());
  assert.deepEqual(firstIDs.filter(id => !kept.has(id)), [], "a reconcile (wingLogistics:false) keeps the logistics pilots and the scouts, and mints nothing for them");
  assert.equal(Object.values(store.readState().flights).filter(flight => flight.pirateRole === "scout").length, scoutPilots, "no scout retired or added");
});

test("a pilot that meets the lost record of its number starts the next generation and still needs stock", { skip, timeout: 170000 }, () => {
  const runtime = runtimeWith(undefined);
  const state = runtime.plan.buildPopulationPlan(1000, T1);
  runtime._testing.setRuntimeStateForTest(state, T1);
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.clear();
  runtime.machines.ensureCorporationStockGenesis(state, T1);
  const actor = Object.values(state.actors).find(row => row.stockDrawn === true && Number(row.stockGeneration || 0) === 0);
  const lostToken = actor.stockReservationID;
  assert.equal(ledger.deployments.lose({ corporationID: actor.corporationID, token: lostToken, actorID: actor.actorID, nowMs: T1 + 1 }).success, true);

  // A rebuilt world hands the number to a pilot that has never held the ship.
  actor.stockDrawn = false; actor.stockReservationID = null;
  actor.awaitingStockShipTypeID = actor.shipTypeID; actor.awaitingStockSinceMs = T1 + 2;
  const fit = fitItems(runtime, actor);
  const pool = ledger.factionResources;
  const shelf = () => fit.map(item => pool.available(actor.factionID, item.typeID, actor.homeStationID));
  const before = shelf();
  // The pilot's station holds its two spare fits, so the draw comes out of them:
  // the lost record is skipped, not repaired, and nothing is granted.
  assert.equal(runtime.machines.retryGroundedStockDraw(actor, T1 + 3), true);
  assert.deepEqual(shelf(), before.map((quantity, index) => quantity - fit[index].quantity));
  assert.equal(actor.stockDrawn, true);
  assert.equal(Number(actor.stockGeneration), 1);
  assert.notEqual(actor.stockReservationID, lostToken);
  assert.equal(ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID).status, "issued");
  assert.equal(ledger.deployments.getIssue(actor.corporationID, lostToken).status, "lost", "the old record is untouched");
});
