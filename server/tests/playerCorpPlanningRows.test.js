"use strict";

require("./helpers/testEnv")();

// #485 review 9: LU Corp's planner table (playerCorpPlanning) was stored flat,
// one SQLite row per top-level key, so a change to one corp's work queue,
// ledger or ammo use rewrote that key for every corp on each flush, on the
// game thread. Its groups are now sharded one row per corporation.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { assembleFromRows, explodeToRows, rowGroupsFor, ROW_KEY_SEP } = require(path.join(__dirname, "../src/gameStore/sqliteStore"));

const TABLE = "playerCorpPlanning";
const CORP_A = "98000001";
const CORP_B = "98000002";

function sample() {
  return {
    workQueue: {
      [CORP_A]: { "o-1": { orderID: "o-1", kind: "haul" } },
      [CORP_B]: { "o-2": { orderID: "o-2", kind: "build" } },
    },
    memberLedger: { [CORP_A]: { 9001: { kind: "pi" } }, [CORP_B]: { 9002: { kind: "haul" } } },
    ammoUse: { [CORP_A]: { used: 10 }, [CORP_B]: { used: 20 } },
  };
}

test("the planner's big groups are stored one row per corporation", () => {
  const groups = rowGroupsFor(TABLE);
  for (const group of ["workQueue", "memberLedger", "ammoUse", "deliveries", "piPickups", "piColonies", "couriers", "reservations", "restocking"]) {
    assert.ok(groups && groups.includes(group), `${group} is sharded`);
  }
  const rows = explodeToRows(TABLE, sample());
  assert.ok(rows[`workQueue${ROW_KEY_SEP}${CORP_A}`]);
  assert.ok(rows[`workQueue${ROW_KEY_SEP}${CORP_B}`]);
  assert.deepEqual(assembleFromRows(TABLE, rows), sample());
});

test("a change to one corp's queue changes only that corp's row", () => {
  const before = explodeToRows(TABLE, sample());
  const next = sample();
  next.workQueue[CORP_B]["o-3"] = { orderID: "o-3", kind: "haul" };
  const after = explodeToRows(TABLE, next);
  const changed = Object.keys(after).filter((key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]));
  assert.deepEqual(changed, [`workQueue${ROW_KEY_SEP}${CORP_B}`]);
});

test("a tree saved before the split still loads its whole-group rows", () => {
  const legacy = { workQueue: sample().workQueue, ammoUse: sample().ammoUse };
  assert.deepEqual(assembleFromRows(TABLE, legacy), legacy);
});

// LU Corp selling's groups (regional sales, corp selling v2) were one row for every corp.
const SELLING_GROUPS = ["marketSight", "saleRuns", "scoutCooldown", "salesNoBuyer", "costLedger", "saleCost", "saleGoals", "marketStance"];

function sellingSample() {
  return {
    marketSight: { [CORP_A]: { regions: { 10000002: { atMs: 1 } } }, [CORP_B]: { regions: { 10000043: { atMs: 2 } } } },
    saleRuns: { [CORP_A]: { r1: { runID: "r1", stage: "taken" } }, [CORP_B]: { r2: { runID: "r2", stage: "sold" } } },
    scoutCooldown: { [CORP_A]: { 10000043: { atMs: 3 } }, [CORP_B]: { 10000030: { atMs: 4 } } },
    salesNoBuyer: { [CORP_A]: { 34: { atMs: 5 } }, [CORP_B]: { 35: { atMs: 6 } } },
    costLedger: { [CORP_A]: { buckets: { 1: { other: 10 } }, keys: ["a"] }, [CORP_B]: { buckets: { 1: { other: 20 } }, keys: ["b"] } },
    saleCost: { [CORP_A]: { 500: { unitCost: 1, units: 2 } }, [CORP_B]: { 501: { unitCost: 3, units: 4 } } },
    saleGoals: { [CORP_A]: { goals: [{ goalID: "sale:1" }], atMs: 7 }, [CORP_B]: { goals: [{ goalID: "sale:2" }], atMs: 8 } },
    marketStance: { [CORP_A]: { stance: "cautious" }, [CORP_B]: { stance: "aggressive" } },
    // The one book every corp sells into stays one row.
    marketPressure: { stations: {}, regions: {} },
  };
}

test("LU Corp selling's per-corp groups are stored one row per corporation; the shared pressure book stays one row", () => {
  const groups = rowGroupsFor(TABLE);
  for (const group of SELLING_GROUPS) assert.ok(groups.includes(group), `${group} is sharded`);
  assert.equal(groups.includes("marketPressure"), false);
  const rows = explodeToRows(TABLE, sellingSample());
  for (const group of SELLING_GROUPS) {
    assert.deepEqual(rows[`${group}${ROW_KEY_SEP}${CORP_A}`], sellingSample()[group][CORP_A], `${group}: corp A's own row`);
    assert.deepEqual(rows[`${group}${ROW_KEY_SEP}${CORP_B}`], sellingSample()[group][CORP_B], `${group}: corp B's own row`);
    assert.deepEqual(rows[group], {}, `${group}: only the skeleton`);
  }
  assert.deepEqual(rows.marketPressure, { stations: {}, regions: {} });
  assert.deepEqual(assembleFromRows(TABLE, rows), sellingSample());
  // One corp's stance changes only its own row (and the group's unchanged skeleton).
  const next = sellingSample();
  next.marketStance[CORP_B] = { stance: "steady" };
  const after = explodeToRows(TABLE, next);
  assert.deepEqual(Object.keys(after).filter((key) => JSON.stringify(after[key]) !== JSON.stringify(rows[key])), [`marketStance${ROW_KEY_SEP}${CORP_B}`]);
});

test("LU Corp selling's rows saved as one row for every corp still read, each corp its own, and the store converts them whole", () => {
  const legacy = sellingSample();
  assert.deepEqual(assembleFromRows(TABLE, legacy), legacy);
  // Half converted: one corp in its own row, the other still in the whole-group row.
  const half = { saleRuns: { [CORP_A]: legacy.saleRuns[CORP_A] }, [`saleRuns${ROW_KEY_SEP}${CORP_B}`]: legacy.saleRuns[CORP_B] };
  assert.deepEqual(assembleFromRows(TABLE, half).saleRuns, legacy.saleRuns);
  // gameStore's load marks a table with a non-empty whole-group row for a full save (luSaveEngine.js,
  // "A supported legacy group blob still contains durable siblings"), so a write to one corp
  // never replaces the old row with the empty skeleton and loses the others.
  const fs = require("node:fs");
  const source = fs.readFileSync(path.join(__dirname, "../src/gameStore/luSaveEngine.js"), "utf8");
  const at = source.indexOf("A supported legacy group blob still contains durable siblings");
  assert.ok(at > 0 && source.slice(at, at + 700).includes("fullDirty.add(table)"), "the legacy row converts the table whole");
});

test("LU Corp member kits at cost keep the build wages one row per corporation", () => {
  assert.ok(rowGroupsFor(TABLE).includes("buildWages"), "buildWages is sharded");
  const tree = {
    buildWages: {
      [CORP_A]: { 587: { perUnit: 1200, units: 4, atMs: 1, keys: ["job:1"], samples: [{ atMs: 1, units: 4, isk: 4800 }] } },
      [CORP_B]: { 2161: { perUnit: 90, units: 10, atMs: 1, keys: ["job:2"], samples: [{ atMs: 1, units: 10, isk: 900 }] } },
    },
  };
  const rows = explodeToRows(TABLE, tree);
  assert.deepEqual(rows[`buildWages${ROW_KEY_SEP}${CORP_A}`], tree.buildWages[CORP_A]);
  assert.deepEqual(assembleFromRows(TABLE, rows), tree);
  // A wage recorded in one corp rewrites only that corp's row.
  const next = JSON.parse(JSON.stringify(tree));
  next.buildWages[CORP_B][2161].keys.push("job:3");
  const after = explodeToRows(TABLE, next);
  assert.deepEqual(Object.keys(after).filter((key) => JSON.stringify(after[key]) !== JSON.stringify(rows[key])), [`buildWages${ROW_KEY_SEP}${CORP_B}`]);
});
