"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const {
  FALLBACK_CONSTANTS, FALLBACK_YIELD_PERCENT, FALLBACK_ORE_SKILL_PERCENT,
  createReprocessYield, estimateYield, wasteOf,
} = require("../src/_secondary/playerCorporations/jobs/reprocessYield");

const REPROCESSING = 3385;
const EFFICIENCY = 3389;
const SCRAP = 12196;
const ORE_SKILL = 60377; // an ore processing skill; any id works for the formula
const VELDSPAR = 1230;
const MEMBER = 90000001;
const STATION_ITEM = 1000000000001;

const oreSkillOf = (typeID) => (typeID === VELDSPAR ? ORE_SKILL : 0);
const allSkills = (level) => ({ [REPROCESSING]: level, [EFFICIENCY]: level, [ORE_SKILL]: level, [SCRAP]: level });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} vs ${expected}`);

test("all skills 0 at station efficiency 0.5 yield 0.5", () => {
  near(estimateYield({ skills: {}, typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf }), 0.5);
  near(estimateYield({ skills: allSkills(0), typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf }), 0.5);
});

test("all skills V on ore: 0.5 x 1.15 x 1.10 x 1.10", () => {
  near(estimateYield({ skills: allSkills(5), typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf }), 0.5 * 1.15 * 1.10 * 1.10);
});

test("injected per-level percentages replace the fallback", () => {
  const yieldPercentPerLevel = (id) => ({ [REPROCESSING]: 4, [EFFICIENCY]: 2, [ORE_SKILL]: 2 })[id];
  near(estimateYield({ skills: { [REPROCESSING]: 5 }, typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf, yieldPercentPerLevel }), 0.5 * 1.2);
});

test("scrap uses only Scrapmetal Processing", () => {
  const scrapType = 34; // no processing skill of its own
  near(estimateYield({ skills: { [SCRAP]: 5 }, typeID: scrapType, stationEfficiency: 0.5, oreSkillOf }), 0.5 * 1.10);
  near(estimateYield({ skills: { [REPROCESSING]: 5, [EFFICIENCY]: 5, [ORE_SKILL]: 5 }, typeID: scrapType, stationEfficiency: 0.5, oreSkillOf }), 0.5);
  // And ore ignores Scrapmetal Processing.
  near(estimateYield({ skills: { [SCRAP]: 5 }, typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf }), 0.5);
});

test("yield is clamped to 0..1 and skills accept a Map", () => {
  assert.equal(estimateYield({ skills: allSkills(5), typeID: VELDSPAR, stationEfficiency: 0.95, oreSkillOf }), 1);
  assert.equal(estimateYield({ skills: allSkills(5), typeID: VELDSPAR, stationEfficiency: -1, oreSkillOf }), 0);
  near(estimateYield({ skills: new Map([[REPROCESSING, 3]]), typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf }), 0.5 * 1.09);
});

test("wasteOf is the unrecoverable value plus the tax", () => {
  const price = (typeID) => ({ 34: 10, 35: 100 })[typeID] || 0;
  const quotes = [
    { itemID: 1, totalISKCost: 50, recoverables: [{ typeID: 34, client: 900, unrecoverable: 100 }, { typeID: 35, client: 40, unrecoverable: 3 }] },
    { itemID: 2, totalISKCost: 25, recoverables: [{ typeID: 34, client: 10, unrecoverable: 0 }] },
  ];
  assert.equal(wasteOf(quotes, price), 100 * 10 + 3 * 100 + 50 + 25);
  assert.equal(wasteOf([], price), 0);
});

test("a quote with lower tax beats one with slightly higher yield", () => {
  const price = () => 10;
  const higherYield = [{ totalISKCost: 900, recoverables: [{ typeID: 34, client: 585, unrecoverable: 415 }] }];
  const lowerTax = [{ totalISKCost: 100, recoverables: [{ typeID: 34, client: 580, unrecoverable: 420 }] }];
  assert.ok(wasteOf(lowerTax, price) < wasteOf(higherYield, price));
});

test("quoteWith wraps eve.js's quote builder and returns the quotes", () => {
  const seen = [];
  const session = { characterID: MEMBER, stationid: 60000001 };
  const quotesByItemID = new Map([[STATION_ITEM, { itemID: STATION_ITEM, totalISKCost: 7, recoverables: [{ typeID: 34, unrecoverable: 2 }] }]]);
  const ry = createReprocessYield({
    buildQuotes: (s, ids) => { seen.push([s, ids]); return { success: true, data: { quotesByItemID } }; },
    adjustedPrice: () => 5,
  });
  const result = ry.quoteWith({ session, itemIDs: [STATION_ITEM] });
  assert.deepEqual(seen, [[session, [STATION_ITEM]]]);
  assert.equal(result.success, true);
  assert.equal(result.errorMsg, null);
  assert.equal(result.quotes.length, 1);
  assert.equal(ry.wasteOf(result.quotes), 2 * 5 + 7);
});

test("quoteWith passes eve.js's refusal through", () => {
  const ry = createReprocessYield({ buildQuotes: () => ({ success: false, errorMsg: "NOT_DOCKED" }) });
  assert.deepEqual(ry.quoteWith({ session: {}, itemIDs: [1] }), { success: false, quotes: [], missingItemIDs: [], errorMsg: "NOT_DOCKED" });
  assert.throws(() => createReprocessYield({}), /buildQuotes/);
});

test("quoteWith names the items eve.js left out, by ID or { itemID } reference", () => {
  const quotesByItemID = new Map([[STATION_ITEM, { itemID: STATION_ITEM, totalISKCost: 0, recoverables: [] }]]);
  const ry = createReprocessYield({ buildQuotes: () => ({ success: true, data: { quotesByItemID } }) });
  const result = ry.quoteWith({ session: {}, itemIDs: [STATION_ITEM, STATION_ITEM + 1] });
  assert.deepEqual(result.missingItemIDs, [STATION_ITEM + 1]);
  const byReference = ry.quoteWith({ session: {}, itemIDs: [{ itemID: STATION_ITEM }, { itemID: STATION_ITEM + 2 }] });
  assert.deepEqual(byReference.missingItemIDs, [STATION_ITEM + 2]);
});

test("skills given as eve.js skill records are read", () => {
  const record = (level) => ({ skillLevel: level, trainedSkillLevel: level, effectiveSkillLevel: level });
  const skills = new Map([[REPROCESSING, record(5)], [EFFICIENCY, record(5)], [ORE_SKILL, record(5)]]);
  near(estimateYield({ skills, typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf }), 0.5 * 1.15 * 1.10 * 1.10);
});

test("a missing station efficiency falls back to the default, and an injected 0% is kept", () => {
  near(estimateYield({ skills: {}, typeID: VELDSPAR, stationEfficiency: null, oreSkillOf }), 0.5);
  near(estimateYield({ skills: { [REPROCESSING]: 5 }, typeID: VELDSPAR, stationEfficiency: 0.5, oreSkillOf, yieldPercentPerLevel: () => 0 }), 0.5);
});

// Pin the copied constants to a real eve.js tree (EVEJS_REPO_ROOT, a tree with
// its node_modules such as D:\evet-gridcheck). The values are read by a child
// process because eve.js's gameStore refuses to open inside node:test.
const root = process.env.EVEJS_REPO_ROOT;
// A root that is not this tree fails the file (see helpers/ownTreeRoot.js), never skips.
require("./helpers/ownTreeRoot").assertOwnTreeRoot(root);
const hasTree = Boolean(root && fs.existsSync(path.join(root, "server", "src", "config")));
// The child reads item types and reprocessing tables from the scratch store this
// process owns (EVEJS_GAMESTORE_DATA_DIR, inherited); link the read-only static
// tables in. With EVEJS_REPO_ROOT set and no reference data the test fails.
const reference = hasTree ? require("./helpers/referenceData").linkReferenceData() : null;

test("the copied reprocessing constants match eve.js", { skip: hasTree ? false : "EVEJS_REPO_ROOT not set" }, () => {
  assert.ok(reference && reference.available, `reference data missing: ${reference && reference.reason}`);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST")) delete env[key];
  const output = execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "checkReprocessYield.js"), root], {
    env, encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024,
  });
  const result = JSON.parse(output.trim().split(/\r?\n/).filter((text) => text.startsWith("{")).pop());
  assert.deepEqual(result.constants, { ...FALLBACK_CONSTANTS });
  for (const [typeID, percent] of Object.entries(FALLBACK_YIELD_PERCENT)) assert.equal(result.percent[typeID], percent, `skill ${typeID}`);
  assert.ok(result.oreSkillType > 0, "ore has its own processing skill");
  assert.equal(result.orePercent, FALLBACK_ORE_SKILL_PERCENT);
  // The formula, not just its constants: estimateYield equals eve.js's
  // getReprocessingYieldForType for ore, ice and scrap at several skill sets.
  assert.ok(result.formula.length > 0);
  for (const row of result.formula) {
    assert.ok(Math.abs(row.estimate - row.evejs) < 1e-12, `type ${row.typeID} ${JSON.stringify(row.levels)}: ${row.estimate} vs eve.js ${row.evejs}`);
  }
});
