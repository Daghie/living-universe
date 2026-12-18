"use strict";

// Issue 16 cost row (not a lane test): the FIRST hull spawn of a process against
// a budget. The first spawn used to pay the cold build of the NPC catalog tables
// (profiles/loadouts/spawn groups and their generated doctrine catalogs) on the
// tick that materialised it: 5,588 ms inside native.plan measured 8 Dec 2026 on
// a fresh process. The fix builds those tables at boot, before the listener
// opens, so the first spawn is a cache hit.
//
// This row is the BEFORE/AFTER proof:
//   - on the base tree there is no boot warm, so the first spawn pays the cold
//     build and the budget assertion fails (the number is printed);
//   - on the fixed tree the row calls warmNpcSpawnCatalogs() DIRECTLY: it does
//     not boot the Living Universe module, so it measures the spawn cost after
//     a warm, never the boot wiring that runs the warm. The boot hook itself
//     (beforeListen calls it before logins open) is covered by
//     server/tests/livingBootStart.test.js; a wrong require path there left
//     this row green while a real boot threw MODULE_NOT_FOUND (RV-perf16).
//
// Run: node --env-file=tests/world.env --test server/tests/perf/hullSpawnColdCost.js
//      SPAWN_BUDGET_MS=250 node --env-file=tests/world.env --test ... (default 250)

require("../helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const world = require("../helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const BUDGET_MS = Math.max(1, Number(process.env.SPAWN_BUDGET_MS) || 250);
const SYSTEM_ID = 30_000_142; // Jita

function phaseOf(spawnCost) {
  // The fixed tree records phases; the base tree has no recorder. Either way the
  // row's verdict is the wall clock, so the phases are evidence, not the check.
  return spawnCost && typeof spawnCost.getMetrics === "function"
    ? spawnCost.getMetrics().lastBreakdown
    : null;
}

test("the first hull spawn after boot costs less than the budget", { skip }, async (t) => {
  const runtime = require(path.join(__dirname, "../../src/space/runtime"));
  const npcService = require(path.join(__dirname, "../../src/space/npc/npcService"));

  let warmModule = null;
  try {
    warmModule = require(path.join(__dirname, "../../src/space/npc/npcSpawnCatalogWarm"));
  } catch (error) {
    // The base tree has no boot warm: the spawn below is the before number.
    warmModule = null;
  }
  let warmOutcome = null;
  if (warmModule && typeof warmModule.warmNpcSpawnCatalogs === "function") {
    warmOutcome = warmModule.warmNpcSpawnCatalogs();
  }
  t.diagnostic(JSON.stringify({
    lane: { bootWarm: warmOutcome ? warmOutcome.totalMs : null, budgetMs: BUDGET_MS },
  }));

  if (runtime._tickHandle) {
    clearInterval(runtime._tickHandle);
    runtime._tickHandle = null;
  }
  const scene = runtime.ensureScene(SYSTEM_ID);
  assert.ok(scene, "a Jita scene is required for the spawn row");
  const collectionSchedule = runtime._emptySolarSystemCollectionSchedule;
  if (collectionSchedule) collectionSchedule.nextSweepAtMs = Infinity;

  // The same shape spawnAtAnchor passes for a Living Universe shuttle: the one
  // group the police/hauler wings also resolve through.
  const anchorDescriptor = {
    kind: "coordinates",
    name: "HullSpawnColdCostAnchor",
    position: { x: 50_000, y: 0, z: 0 },
  };
  const startedAtMs = performance.now();
  const result = npcService.spawnNpcGroupInSystem(SYSTEM_ID, {
    spawnGroupQuery: "living_jita_shuttle_civilian",
    entityType: "npc",
    transient: true,
    runtimeKind: "nativeAmbient",
    anchorDescriptor,
    distanceFromSurfaceMeters: 8_000,
    spreadMeters: 1_200,
    formationSpacingMeters: 1_500,
    broadcast: false,
    skipInitialBehaviorTick: true,
  });
  const totalMs = performance.now() - startedAtMs;
  assert.equal(result && result.success, true, "the cold spawn must succeed before its cost is judged");

  let spawnCost = null;
  try {
    spawnCost = require(path.join(__dirname, "../../src/space/npc/npcSpawnCost"));
  } catch (error) {
    spawnCost = null;
  }
  t.diagnostic(JSON.stringify({
    firstSpawn: {
      totalMs: Math.round(totalMs * 10) / 10,
      hulls: Array.isArray(result.data && result.data.spawned) ? result.data.spawned.length : 0,
      phases: phaseOf(spawnCost),
    },
  }));

  // The row bites: on the base tree this is the 5,588 ms cold plan.
  assert.ok(
    totalMs < BUDGET_MS,
    `first hull spawn took ${totalMs.toFixed(1)} ms, budget ${BUDGET_MS} ms ` +
    "(the NPC catalog cold build is on the spawn path again; boot warm missing or not run)",
  );
});
