"use strict";
// Population sizes above 5,000 (owner, 15 Nov 2026: steps of 5,000 to 20,000; the
// 1,000 steps stay up to 5,000 for calibration; the shipped 5,000 stays). The cap
// lives in four places -- the config schema, the runtime clamp, `/population load`
// and the LU Monitor control -- and they must agree. 10,000/15,000/20,000 have
// recorded role tables like 1,000-5,000, so a big world runs no combat formation
// search at start-up. Ship names stay unique past pilot 9,999. World-free: policy
// and plan helpers only, no reference data.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const POLICY_PATH = require.resolve("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const realRuntime = require(runtimePath);
const SIZES = [1_000, 2_000, 3_000, 4_000, 5_000, 10_000, 15_000, 20_000];
const plan = realRuntime.createLivingUniverseRuntime({ config: {} }).plan;

// Block totals from the formulas (FIND-pop 19 Nov, "Computed splits").
const LARGE_BLOCKS = {
  10_000: { travel: 400, hauling_market: 1_578, manufacturer: 90, mining_support_salvage: 2_484, combat: 5_448 },
  15_000: { travel: 600, hauling_market: 2_378, manufacturer: 90, mining_support_salvage: 3_684, combat: 8_248 },
  20_000: { travel: 800, hauling_market: 3_178, manufacturer: 90, mining_support_salvage: 4_884, combat: 11_048 },
};
// The role totals genesis plans at each large size, worked out from the tables by
// hand (shuttle = travel - 1 per faction, miner = mining block - support - 1, an
// empire's gang column is police, a pirate's is raiders).
const LARGE_ROLES = {
  10_000: { shuttle: 391, courier: 9, hauler: 1_569, market_operator: 9, manufacturer: 90,
    miner: 2_272, mining_support: 203, salvager: 9,
    escort: 1_674, police: 1_821, highsec_pirate: 540, combat: 1_413 },
  15_000: { shuttle: 591, courier: 9, hauler: 2_369, market_operator: 9, manufacturer: 90,
    miner: 3_373, mining_support: 302, salvager: 9,
    escort: 2_514, police: 2_769, highsec_pirate: 820, combat: 2_145 },
  20_000: { shuttle: 791, courier: 9, hauler: 3_169, market_operator: 9, manufacturer: 90,
    miner: 4_475, mining_support: 400, salvager: 9,
    escort: 3_378, police: 3_737, highsec_pirate: 1_044, combat: 2_889 },
};

function freshPolicy() {
  delete require.cache[POLICY_PATH];
  return require(POLICY_PATH);
}

test("the schema, the runtime, /population load and the Monitor allow the same sizes; the shipped size is 10,000 (b35)", () => {
  assert.deepEqual([...plan.POPULATION_SIZES], SIZES);
  assert.equal(plan.POPULATION_MINIMUM, 1_000);
  assert.equal(plan.POPULATION_MAXIMUM, 20_000);
  const entry = require("../src/config/schema/xeve").find((row) => row.key === "livingUniversePopulationSize");
  assert.deepEqual(entry.allowedValues, SIZES);
  assert.equal(entry.minValue, 1_000);
  assert.equal(entry.maxValue, 20_000);
  assert.equal(entry.defaultValue, 10_000, "the domain default is 10,000 since b35 (owner)");
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, "../../evejs.config.x-eve.json"), "utf8"));
  assert.equal(profile.livingUniversePopulationSize, 10_000, "the shipped play profile is 10,000 pilots since b35 (owner)");
  process.env.EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-ladder-")), "bridge.json");
  const monitor = require("../src/_secondary/luMonitor/server").__testing;
  const control = monitor.UNIVERSE_SETTINGS.find((setting) => setting.id === "populationTarget");
  assert.deepEqual(control.choices, SIZES);
  assert.deepEqual(control.allowedValues, SIZES);
  assert.equal(control.minimum, plan.POPULATION_MINIMUM);
  assert.equal(control.maximum, plan.POPULATION_MAXIMUM);
  assert.doesNotMatch(control.note, /dropped/, "a resize keeps busy and materialized flights");
});

test("the runtime clamp keeps the old rule up to 5,000 and snaps down to 10,000/15,000/20,000 above it", () => {
  const oldRule = (value) => Math.max(1_000, Math.min(5_000,
    Math.round(Math.trunc(Number(value) || 0) / 1_000) * 1_000));
  for (let value = -1_000; value <= 9_950; value += 50) {
    assert.equal(plan.clampPopulationTarget(value), oldRule(value), `unchanged at ${value}`);
  }
  assert.equal(plan.clampPopulationTarget(10_000), 10_000);
  assert.equal(plan.clampPopulationTarget(14_999), 10_000);
  assert.equal(plan.clampPopulationTarget(15_000), 15_000);
  assert.equal(plan.clampPopulationTarget(19_999), 15_000);
  assert.equal(plan.clampPopulationTarget(20_000), 20_000);
  assert.equal(plan.clampPopulationTarget(1e9), 20_000);
  assert.equal(plan.clampPopulationTarget("abc"), 1_000);
  for (const size of SIZES) {
    assert.equal(plan.isPopulationSize(size), true);
    assert.equal(plan.clampPopulationTarget(size), size);
  }
  for (const size of [0, 999, 6_000, 7_000, 12_500, 25_000]) assert.equal(plan.isPopulationSize(size), false);
});

test("/population load accepts 10,000, 15,000 and 20,000 and refuses sizes between the steps", () => {
  const resized = [];
  const fakeRuntime = Object.create(realRuntime, {
    plan: { value: plan },
    resizePopulation: { value: (target) => { resized.push(target); return { actorCount: target, flightCount: 1 }; } },
  });
  const commandPath = require.resolve("../src/services/chat/commands/livingUniverse");
  delete require.cache[commandPath];
  require.cache[runtimePath].exports = fakeRuntime;
  let handleLivingUniverseCommand;
  try {
    ({ handleLivingUniverseCommand } = require(commandPath));
  } finally {
    require.cache[runtimePath].exports = realRuntime;
  }
  const reply = (text) => handleLivingUniverseCommand({ solarsystemid2: 30000001 }, text,
    { sendSystemMessage() {}, sendChatMessage() {} }, { emitChatFeedback: false });
  const accepted = [3_000, 5_000, 10_000, 15_000, 20_000];
  for (const size of accepted) {
    const answer = reply(`load ${size}`);
    assert.equal(answer.success, true, `load ${size}: ${answer.message}`);
  }
  assert.deepEqual(resized, accepted);
  for (const size of [6_000, 7_000, 12_500, 21_000, 25_000, 999]) {
    const answer = reply(`load ${size}`);
    assert.equal(answer.success, false, `load ${size} is refused`);
    assert.match(answer.message, /<1000\|2000\|3000\|4000\|5000\|10000\|15000\|20000>/);
  }
  assert.deepEqual(resized, accepted, "a refused size never reaches the runtime");
  assert.match(reply("nonsense").message, /load <1000-5000\|10000\|15000\|20000>/);
});

test("/population load passes the runtime's refusal of a lower count through (resize at restart)", () => {
  const refusal = "Lower pilot counts apply at the next server start: choose it on the pilot count card.";
  const fakeRuntime = Object.create(realRuntime, {
    plan: { value: plan },
    resizePopulation: { value: () => ({ actorCount: 5000, flightCount: 1, refused: true, refusal }) },
  });
  const commandPath = require.resolve("../src/services/chat/commands/livingUniverse");
  delete require.cache[commandPath];
  require.cache[runtimePath].exports = fakeRuntime;
  let handleLivingUniverseCommand;
  try {
    ({ handleLivingUniverseCommand } = require(commandPath));
  } finally {
    require.cache[runtimePath].exports = realRuntime;
    delete require.cache[commandPath];
  }
  const answer = handleLivingUniverseCommand({ solarsystemid2: 30000001 }, "load 3000",
    { sendSystemMessage() {}, sendChatMessage() {} }, { emitChatFeedback: false });
  assert.equal(answer.success, false);
  assert.equal(answer.message, refusal);
});

test("the 10,000/15,000/20,000 tables are exactly what the formulas give", () => {
  const policy = freshPolicy();
  assert.deepEqual([...policy.LARGE_POPULATION_TIERS], [10_000, 15_000, 20_000]);
  assert.deepEqual([...policy.RECORDED_POPULATION_TIERS], [...plan.POPULATION_SIZES], "every allowed size has a table");
  for (const target of policy.LARGE_POPULATION_TIERS) {
    const formula = policy.formulaPopulationTables(target);
    assert.deepEqual(formula.blocks, LARGE_BLOCKS[target], `${target}: formula block totals`);
    assert.deepEqual({ ...policy.FIXED_GLOBAL_BLOCK_TOTALS[target] }, formula.blocks, `${target}: block totals`);
    assert.deepEqual(policy.FIXED_FACTION_BLOCK_ROWS[target].map((row) => [...row]), formula.blockRows, `${target}: faction rows`);
    assert.equal(policy.FIXED_MINING_SUPPORT_TOTALS[target], formula.miningSupportTotal, `${target}: mining support total`);
    assert.deepEqual([...policy.FIXED_MINING_SUPPORT_ROWS[target]], formula.miningSupportRows, `${target}: mining support rows`);
    assert.deepEqual(policy.FIXED_COMBAT_ROLE_ROWS[target].map((row) => [...row]), formula.combatRows, `${target}: combat rows`);
  }
  assert.equal(policy.validatePolicy(), true);
});

test("genesis role counts at 10,000, 15,000 and 20,000 add up, keep every floor and match the record", () => {
  const policy = freshPolicy();
  for (const target of policy.LARGE_POPULATION_TIERS) {
    const allocation = policy.populationFactionRoleTargets(target);
    assert.equal(allocation.target, target);
    assert.deepEqual({ ...allocation.blocks }, LARGE_BLOCKS[target]);
    assert.equal(Object.values(allocation.roles).reduce((sum, count) => sum + count, 0), target);
    assert.deepEqual({ ...allocation.roles }, LARGE_ROLES[target], `${target}: role totals`);
    const factionTotals = Object.values(allocation.factionBlocks).map((row) => row.total);
    assert.equal(factionTotals.reduce((sum, count) => sum + count, 0), target);
    assert.ok(Math.max(...factionTotals) - Math.min(...factionTotals) <= 9, `${target}: factions stay even`);
    for (const [factionID, row] of Object.entries(allocation.factions)) {
      assert.equal(row.manufacturer, 10, `${target}/${factionID}: ten manufacturers`);
      for (const role of ["courier", "market_operator", "miner", "mining_support", "salvager", "escort", "police", "combat"]) {
        assert.ok(row[role] >= 1, `${target}/${factionID}: ${role} floor`);
      }
      assert.equal(row.highsec_pirate > 0, !policy.EMPIRE_FACTION_IDS.includes(Number(factionID)),
        `${target}/${factionID}: only pirates fly raiders`);
    }
  }
});

test("a recorded size runs no combat formation search; the search runs once per distinct combat total, not 4 x 9 times", () => {
  const policy = freshPolicy();
  policy.populationFactionRoleTargets(5_000); // the one-time check of the recorded 2,000-5,000 tables
  const afterCheck = policy.formationSearchCount();
  for (const target of [10_000, 15_000, 20_000, 1_000, 2_000, 3_000, 4_000]) policy.populationFactionRoleTargets(target);
  assert.equal(policy.formationSearchCount(), afterCheck, "recorded sizes are table lookups");
  // An unrecorded size (a test fixture) still uses the formulas: 6,000 pilots give
  // 9 faction combat totals of only two distinct values, so two searches.
  policy.populationFactionRoleTargets(6_000);
  const distinct = new Set(Object.values(policy.populationFactionRoleTargets(6_000).factionBlocks).map((row) => row.combat));
  assert.equal(policy.formationSearchCount() - afterCheck, distinct.size);
});

test("ship names stay unique past pilot 9,999 and keep their old form below 10,000", () => {
  const actor = (number) => ({ actorID: `living_actor_${String(number).padStart(4, "0")}`,
    corporationName: "Lai Dai Corporation", role: "hauler" });
  const display = plan.getActorShipDisplayName(actor(1));
  for (const number of [1, 417, 5_000, 5_715, 9_999]) {
    const old = `${display} ${actor(number).actorID.slice(-4)}`;
    assert.equal(plan.getActorShipName(actor(number)), old, `pilot ${number} keeps the saved-world name`);
  }
  assert.equal(plan.getActorShipName(actor(10_417)), `${display} 10417`);
  // 20,000 plan pilots plus the lore extras numbered after them (about 2,850).
  const names = new Set();
  for (let number = 1; number <= 23_000; number += 1) names.add(plan.getActorShipName(actor(number)));
  assert.equal(names.size, 23_000, "one hull name per pilot");
  assert.equal(plan.getActorShipName({ actorID: "hireling_abc", corporationName: "X", role: "hauler" })
    .endsWith(" _abc"), true, "an ID without a number keeps the last four characters");
});
