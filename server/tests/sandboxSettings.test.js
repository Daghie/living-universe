"use strict";

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createConfigManager } = require("../src/config/manager");
const schemaDefinitions = require("../src/config/schema");
const {
  getRatLootChanceMultiplier,
  isRatWreckSource,
  scaleChance,
} = require("../src/space/npc/ratLootChance");
const {
  resolveIndustryJobTimeFactor,
  applyIndustryJobSpeedModifier,
} = require("../src/services/industry/industryJobSpeed");

const ROOT = path.resolve(__dirname, "../..");

// One wreck of a belt rat, with the owner's setting at this multiplier.
function rollRat(table, multiplier, random) {
  const config = require("../src/config"), key = "sandboxRatLootChanceMultiplier", old = config[key];
  const { rollNpcLootEntries } = require("../src/space/npc/npcLoot");
  const { rollWreckLoot } = require("../src/_secondary/npcWrecks/luNpcLoot");
  config[key] = multiplier;
  try {
    return rollWreckLoot(rollNpcLootEntries, table, { npc: { operatorKind: "asteroidBeltRat" }, entity: {}, random });
  } finally { config[key] = old; }
}

function entry(key) {
  const row = schemaDefinitions.find((definition) => definition.key === key);
  assert.ok(row, `${key} is in the schema`);
  return row;
}

function privateManager(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-settings-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  return { rootDir, manager: createConfigManager({ rootDir, schemaDefinitions }) };
}

test("defaults: start ISK 2,000,000, rat loot 1, industry speed 1", () => {
  assert.equal(entry("newCharacterStartingIsk").defaultValue, 2000000);
  assert.equal(entry("sandboxRatLootChanceMultiplier").defaultValue, 1);
  assert.equal(entry("industryJobSpeedMultiplier").defaultValue, 1);
  const file = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "gameplay.json"), "utf8"));
  assert.equal(file.characters.newCharacterStartingIsk, 2000000);
  assert.equal(file.sandbox.sandboxRatLootChanceMultiplier, 1);
});

test("rat loot multiplier lives in gameplay.json with the training multiplier", (t) => {
  const { rootDir, manager } = privateManager(t);
  manager.saveConfig({ sandboxRatLootChanceMultiplier: 2, skillTrainingSpeed: 3 }, { domains: ["gameplay"] });
  const saved = JSON.parse(fs.readFileSync(path.join(rootDir, "config", "gameplay.json"), "utf8"));
  assert.equal(saved.sandbox.sandboxRatLootChanceMultiplier, 2);
  assert.equal(saved.skills.skillTrainingSpeed, 3);
});

test("schema rejects out-of-range values", (t) => {
  const { manager } = privateManager(t);
  for (const bad of [0.4, 5.1, -1, "abc"]) {
    assert.throws(() => manager.saveConfig({ sandboxRatLootChanceMultiplier: bad }, { domains: ["gameplay"] }), undefined, String(bad));
  }
  assert.throws(() => manager.saveConfig({ newCharacterStartingIsk: -1 }, { domains: ["gameplay"] }));
  assert.throws(() => manager.saveConfig({ industryJobSpeedMultiplier: 0 }, { domains: ["mining"] }));
});

test("rat loot multiplier is clamped to 0.5-5 and 1 is unchanged", () => {
  assert.equal(getRatLootChanceMultiplier(1), 1);
  assert.equal(getRatLootChanceMultiplier(0.1), 0.5);
  assert.equal(getRatLootChanceMultiplier(99), 5);
  assert.equal(getRatLootChanceMultiplier("x"), 1);
  assert.equal(scaleChance(0.5, 1), 0.5);
  assert.equal(scaleChance(0.5, 3), 1);
  assert.equal(scaleChance(0.5, 0.5), 0.25);
});

test("only rats are scaled; AI pilots and other NPCs are not", () => {
  assert.equal(isRatWreckSource({ operatorKind: "asteroidBeltRat" }, {}), true);
  assert.equal(isRatWreckSource({ dungeonSiteID: 5 }, {}), true);
  assert.equal(isRatWreckSource({ dungeonSiteID: 5 }, { livingUniverseActorID: 9 }), false);
  assert.equal(isRatWreckSource({ operatorKind: "asteroidBeltRat" }, { livingUniversePirate: true }), false);
  assert.equal(isRatWreckSource({ operatorKind: "gateConcord" }, {}), false);
  assert.equal(isRatWreckSource(null, null), false);
});

test("loot rolls: multiplier 1 matches stock, scaling changes drop rate", (t) => {
  if (!reference.available) {
    t.skip(reference.reason);
    return;
  }
  const table = { lootTableID: "t", entries: [{ typeID: 34, weight: 1, minQuantity: 1, maxQuantity: 1 }], minEntries: 1, maxEntries: 1 };
  const rate = (multiplier, n = 2000) => {
    let seed = 12345;
    const random = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    let drops = 0;
    for (let i = 0; i < n; i += 1) {
      drops += rollRat(table, multiplier, random).length > 0 ? 1 : 0;
    }
    return drops / n;
  };
  assert.equal(rate(1), 1);
  const half = rate(0.5);
  assert.ok(half > 0.4 && half < 0.6, `half=${half}`);
  assert.equal(rate(5), 1);
});

test("industry speed multiplier: default no change, 2x halves the time factor", () => {
  assert.equal(resolveIndustryJobTimeFactor(1), 1);
  assert.equal(resolveIndustryJobTimeFactor(2), 0.5);
  assert.equal(resolveIndustryJobTimeFactor(0.5), 2);
  assert.equal(resolveIndustryJobTimeFactor(0), 1);
  assert.equal(typeof applyIndustryJobSpeedModifier, "function");
});

test("rule tables scale emptyChance: 0.8 empty gives ~20% / ~40% / 100% drops at x1 / x2 / x5", (t) => {
  if (!reference.available) {
    t.skip(reference.reason);
    return;
  }
  assert.equal(scaleChance(0.5, 2), 1);
  const table = {
    lootTableID: "rule-test", mode: "rule", emptyChance: 0.8, minEntries: 1, maxEntries: 1,
    selectors: [{ kind: "ammo", weight: 1 }],
  };
  const rate = (multiplier, n = 3000) => {
    let drops = 0;
    for (let i = 0; i < n; i += 1) {
      drops += rollRat(table, multiplier).length > 0 ? 1 : 0;
    }
    return drops / n;
  };
  const one = rate(1);
  const two = rate(2);
  assert.ok(one > 0.15 && one < 0.25, `x1=${one}`);
  assert.ok(two > 0.34 && two < 0.46, `x2=${two}`);
  assert.equal(rate(5), 1);
});
