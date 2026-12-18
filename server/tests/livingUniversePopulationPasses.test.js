"use strict";

// The three population-wide passes, tested without the world.
//
// They used to live inside `livingUniverseRuntime.js`, the ~8,900-line tick
// authority, so exercising the hull ladder meant loading the whole of it. They
// are pure functions over a finished state and the only thing they cannot
// compute for themselves is "which profile row flies this doctrine", which
// arrives as an injected resolver -- so a test hands in a stub and never boots a
// scene. `pilotTierDistribution.js` was extracted for the same reason, and this
// file is the proof that the extraction bought what it was for.
//
// Fast lane. The ladder's own placements are world-backed and live in
// `livingUniverseGenesis.test.js`; what is here is the wiring.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const MODULE_PATH = path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniversePopulationPasses",
);

const populationPasses = require(MODULE_PATH);

const SEED = "population-passes-test";

function buildState(count = 40) {
  const roles = ["hauler", "miner", "police", "highsec_pirate"];
  const actors = {};
  for (let index = 0; index < count; index += 1) {
    const actorID = `living_actor_${String(index + 1).padStart(4, "0")}`;
    actors[actorID] = {
      actorID,
      role: roles[index % roles.length],
      doctrineID: `test_doctrine_${index % 4}`,
      profileID: `test_profile_${index % 4}`,
      shipTypeID: 600 + (index % 4),
      equipmentBand: "standard",
      skillTier: "",
      pilotSkills: [],
      droneBay: [],
      fallbackDoctrineID: null,
      fallbackTripsRemaining: 0,
    };
  }
  return { actors };
}

// The whole point of the extraction: this is what a caller has to supply, and it
// is two lines rather than a running world.
function passes(overrides = {}) {
  return populationPasses.createPopulationPasses({
    resolveProfileID: (doctrineID) => `profile_for_${doctrineID}`,
    log: { info() {} },
    ...overrides,
  });
}

test("the passes load without the tick authority", () => {
  const loaded = Object.keys(require.cache);
  for (const heavy of ["space/runtime.js", "livingUniverseRuntime.js"]) {
    assert.ok(
      !loaded.some((file) => file.split(path.sep).join("/").endsWith(heavy)),
      `requiring the passes pulled in ${heavy}, which is what extracting them was for`,
    );
  }
});

test("a resolver is required, because nothing here can invent one", () => {
  assert.throws(
    () => populationPasses.createPopulationPasses(),
    /resolveProfileID/,
  );
});

test("every pilot comes out of the tier pass with a tier", () => {
  const state = buildState();
  const result = passes().applyPopulationSkillTiers(state, SEED);

  const actors = Object.values(state.actors);
  for (const actor of actors) {
    assert.ok(
      ["entry", "competent", "experienced", "specialist"].includes(actor.skillTier),
      `${actor.actorID} came out untiered`,
    );
  }
  assert.equal(result.skillTierByID.size, actors.length);
});

test("a second run over an already-tiered population changes nobody", () => {
  const state = buildState();
  const api = passes();
  api.applyPopulationSkillTiers(state, SEED);
  const first = Object.fromEntries(
    Object.values(state.actors).map((actor) => [actor.actorID, actor.skillTier]),
  );

  api.applyPopulationSkillTiers(state, SEED);

  for (const [actorID, tier] of Object.entries(first)) {
    assert.equal(state.actors[actorID].skillTier, tier, `${actorID} was re-tiered`);
  }
});

test("the weights the tier pass spreads by are the ones it is handed", () => {
  const state = buildState(100);
  passes({
    readWeights: () => ({ entry: 1, competent: 0, experienced: 0, specialist: 0 }),
  }).applyPopulationSkillTiers(state, SEED);

  for (const actor of Object.values(state.actors)) {
    assert.equal(actor.skillTier, "entry", `${actor.actorID} ignored the weights`);
  }
});

test("the fallback pass leaves a population with no fallbacks alone", () => {
  const state = buildState();
  const before = JSON.stringify(state);

  assert.equal(passes().applyFallbackPilotSkills(state), 0);
  assert.equal(JSON.stringify(state), before);
});

test("the ladder skips a pilot that is already flying its fallback", () => {
  const state = buildState(4);
  const down = Object.values(state.actors)[0];
  down.primaryDoctrineID = down.doctrineID;
  down.doctrineID = "test_doctrine_0_fallback";

  // Its `primaryDoctrineID` is the hull it will be restored to, so re-pointing
  // it now would strand the restore on a doctrine it never had.
  passes().applyTierHullLadder(state);

  assert.equal(down.doctrineID, "test_doctrine_0_fallback");
  assert.equal(down.primaryDoctrineID, "test_doctrine_0");
});
