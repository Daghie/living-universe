"use strict";

require("./helpers/testEnv")();

// b32 piece 2, D1 (owner order 57): any hangar role may use any division, one division may serve all of
// them. The server never refuses a mix; it answers with warnings. Design: internal-docs/reviewers/corp/
// DESIGN-corp-division-wallet-sharing-b32-20261123.md section 1. RED first: these rows fail by assert on
// the #619 code, where a duplicate division is PLAYER_CORP_DIVISIONS_INVALID.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDivisions, normaliseLayout, warningsOf, DEFAULT_LAYOUT } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");

const CORP = 98000001;
const CEO = 90000001;
const OTHER = 90000002;

function memRepo() {
  const data = {};
  const parts = (path) => path.split("/").filter(Boolean);
  return {
    data,
    read(table, path) {
      let node = data[table];
      for (const part of parts(path)) node = node && typeof node === "object" ? node[part] : undefined;
      return node === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: node };
    },
    write(table, path, value) {
      data[table] = data[table] || {};
      let node = data[table];
      const keys = parts(path);
      for (const part of keys.slice(0, -1)) node = node[part] = node[part] || {};
      node[keys[keys.length - 1]] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove() { return { success: true }; },
  };
}

function make(repo = memRepo()) {
  // createdAt 5 and now 5: created at the trade mark, so the default layout has trade on division 5.
  const corps = { [CORP]: { corporationID: CORP, ceoID: CEO, createdAt: 5 } };
  const divisions = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo, now: () => 5 });
  return { divisions, repo, corps };
}
const set = (divisions, layout, characterID = CEO) => divisions.setLayout({ corporationID: CORP, characterID, layout });

test("Industry, Assets and Consumables may share one division; it is saved and read back after a restart", () => {
  const { divisions, repo, corps } = make();
  const result = set(divisions, { industry: 1, assets: 1, consumables: 1 });
  assert.equal(result.success, true, "a shared layout is accepted (order 57)");
  assert.deepEqual(result.data.layout, { industry: 1, blueprints: 2, assets: 1, consumables: 1, trade: 5 });
  assert.equal(divisions.flagFor(CORP, "assets"), 115);
  const reloaded = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo });
  assert.equal(reloaded.flagFor(CORP, "consumables"), 115, "the shared layout survives a reload");
});

test("one division for all five functions is accepted", () => {
  const { divisions } = make();
  const result = set(divisions, { industry: 3, blueprints: 3, assets: 3, consumables: 3, trade: 3 });
  assert.equal(result.success, true);
  assert.deepEqual(Object.values(result.data.layout), [3, 3, 3, 3, 3]);
  assert.deepEqual(divisions.flagsOf(CORP), [117], "the flag list holds the shared division once");
});

test("the owner's own example (Industry + Blueprints, Assets + Consumables) is accepted without a warning", () => {
  const { divisions } = make();
  const result = set(divisions, { industry: 1, blueprints: 1, assets: 2, consumables: 2, trade: 5 });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.warnings, []);
  assert.deepEqual(divisions.flagsOf(CORP), [115, 116, 119], "unique flags, in the order the roles first use them");
});

test("a unique layout (today's) is unchanged and has no warning", () => {
  const { divisions } = make();
  assert.deepEqual({ ...divisions.layoutOf(CORP) }, DEFAULT_LAYOUT);
  assert.deepEqual(warningsOf(DEFAULT_LAYOUT), []);
  const result = set(divisions, { industry: 7 });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.warnings, []);
});

test("warnings: pinned codes per mix", () => {
  const base = { industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 5 };
  assert.deepEqual(warningsOf({ ...base, assets: 1 }), ["INDUSTRY_SHARED_STOCK"]);
  assert.deepEqual(warningsOf({ ...base, consumables: 1 }), ["INDUSTRY_SHARED_STOCK"]);
  assert.deepEqual(warningsOf({ ...base, trade: 1 }), ["INDUSTRY_SHARED_STOCK", "TRADE_SHARED"]);
  assert.deepEqual(warningsOf({ ...base, trade: 3 }), ["TRADE_SHARED"]);
  assert.deepEqual(warningsOf({ ...base, blueprints: 1 }), [], "Industry + Blueprints is fine");
  assert.deepEqual(warningsOf({ ...base, assets: 4 }), [], "Assets + Consumables is fine");
  assert.deepEqual(warningsOf({ ...base, trade: 0, assets: 3 }), [], "trade off shares nothing");
  assert.deepEqual(warningsOf({ industry: 2, blueprints: 2, assets: 2, consumables: 2, trade: 2 }),
    ["INDUSTRY_SHARED_STOCK", "TRADE_SHARED", "ALL_ONE_DIVISION"]);
  assert.deepEqual(warningsOf({ industry: 2, blueprints: 2, assets: 2, consumables: 2, trade: 0 }),
    ["INDUSTRY_SHARED_STOCK", "ALL_ONE_DIVISION"], "four roles on one division with trade off is still all in one");
});

test("the read warns too: a saved shared layout is shown with its warnings", () => {
  const { divisions } = make();
  set(divisions, { industry: 1, assets: 1 });
  assert.deepEqual(divisions.warningsFor(CORP), ["INDUSTRY_SHARED_STOCK"]);
});

test("still refused: not the CEO, out of range, not a corp; a refused change saves nothing", () => {
  const { divisions } = make();
  assert.equal(set(divisions, { industry: 1, assets: 1 }, OTHER).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(set(divisions, { industry: 8 }).errorMsg, "PLAYER_CORP_DIVISIONS_INVALID");
  assert.equal(set(divisions, { industry: 0 }).errorMsg, "PLAYER_CORP_DIVISIONS_INVALID", "only trade may be 0 (off)");
  assert.equal(divisions.setLayout({ corporationID: 1, characterID: CEO, layout: {} }).errorMsg, "PLAYER_CORP_NOT_FOUND");
  assert.deepEqual({ ...divisions.layoutOf(CORP) }, DEFAULT_LAYOUT);
});

test("normaliseLayout takes a shared layout and still refuses a bad shape", () => {
  assert.deepEqual({ ...normaliseLayout({ industry: 2, assets: 2 }) }, { industry: 2, blueprints: 2, assets: 2, consumables: 4, trade: 5 });
  assert.equal(normaliseLayout(null), null);
  assert.equal(normaliseLayout({ industry: 9 }), null);
});

// W4 (R19): a reader must count a shared division's stack once. Guard row: Assets and Consumables on one
// division (117) hands the stock reader the flag twice; kitOnHand and byFlag still count each stack once.
test("stock reader: Assets and Consumables on one division count a stack once (kit flags given twice)", () => {
  const HQ = 60003760;
  const contents = {
    500: [
      { itemID: 1, typeID: 34, quantity: 10, flagID: 117, singleton: 0, categoryID: 4 },
      { itemID: 3, typeID: 17366, quantity: 1, flagID: 117, singleton: 1, categoryID: 2 },
    ],
    3: [{ itemID: 4, typeID: 35, quantity: 5, flagID: 0, singleton: 0, categoryID: 4 }],
  };
  const deps = {
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ, ceoID: CEO } : null),
    getCorporationOffices: () => [{ stationID: HQ, officeID: 500, officeFolderID: 501, itemID: 502 }],
    listContainerItems: (ownerID, locationID) => contents[locationID] || [],
    getBlueprintState: () => null,
  };
  const stock = createCorpStock({ ...deps, kitFlags: () => [117, 117] }).read(CORP);
  assert.deepEqual(stock.onHand, { 34: 10, 17366: 1, 35: 5 });
  assert.deepEqual(stock.kitOnHand, { 34: 10, 17366: 1, 35: 5 }, "each stack once, not twice");
  assert.equal(stock.byFlag[117][34], 10);
});
