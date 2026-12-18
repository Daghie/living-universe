"use strict";

require("./helpers/testEnv")();

// Operation centers step 10: the scouting record explorers keep, and ratBand.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createScouting, ratBand, MAX_AGE_MS, MAX_SYSTEMS } = require("../src/_secondary/playerCorporations/centers/scouting");
const { createExploreWork } = require("../src/_secondary/playerCorporations/explore/exploreWork");

const CORP = 98000001;
const DAY = 24 * 3600 * 1000;

function memoryRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => (path in rows ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: false, data: null }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
}
const sites = { data: 2, relic: 1, combat: 3, gas: 0 };

test("record and read keep sites and ore per system, saved at /scouting/<corp>", async () => {
  let clock = 1_000_000_000;
  const repo = memoryRepo();
  const scouting = createScouting({ repo, table: "t", now: () => clock });
  assert.equal(scouting.record({ corporationID: CORP, systemID: 30000142, atMs: clock, sites, ore: [1230, 18, 1230] }), true);
  assert.deepEqual(scouting.read(CORP), { 30000142: { atMs: clock, sites, ore: [1230, 18] } });
  assert.deepEqual(Object.keys(repo.rows), [`/scouting/${CORP}`]);
  // A new instance reads what was saved; the newest record of a system replaces the older one.
  clock += 1000;
  const again = createScouting({ repo, table: "t", now: () => clock });
  assert.deepEqual(again.read(CORP)[30000142].ore, [1230, 18]);
  again.record({ corporationID: CORP, systemID: 30000142, atMs: clock, sites: { data: 0, relic: 0, combat: 0, gas: 4 }, ore: [] });
  assert.deepEqual(again.read(CORP)[30000142], { atMs: clock, sites: { data: 0, relic: 0, combat: 0, gas: 4 }, ore: [] });
  assert.equal(again.record({ corporationID: CORP, systemID: 0 }), false);
  assert.deepEqual(again.read(98000002), {}, "another corp has its own record");
});

test("entries older than 7 days are dropped, and fresh() applies its own age", async () => {
  let clock = 10 * DAY;
  const scouting = createScouting({ repo: memoryRepo(), now: () => clock });
  scouting.record({ corporationID: CORP, systemID: 1, atMs: clock, sites, ore: [] });
  clock += 2 * DAY;
  scouting.record({ corporationID: CORP, systemID: 2, atMs: clock, sites, ore: [] });
  assert.deepEqual(Object.keys(scouting.read(CORP)), ["1", "2"]);
  assert.deepEqual(Object.keys(scouting.fresh(CORP, DAY)), ["2"]);
  clock += 5 * DAY + 1;
  assert.deepEqual(Object.keys(scouting.read(CORP)), ["2"], "system 1 is 7 days and 1 ms old");
  assert.equal(MAX_AGE_MS, 7 * DAY);
  clock += 3 * DAY;
  assert.deepEqual(scouting.read(CORP), {});
});

test("at most 200 systems are kept, the oldest out", async () => {
  const clock = 100 * DAY;
  const repo = memoryRepo();
  const scouting = createScouting({ repo, now: () => clock });
  for (let index = 1; index <= MAX_SYSTEMS + 5; index += 1) {
    scouting.record({ corporationID: CORP, systemID: index, atMs: clock - 1000 + index, sites, ore: [] });
  }
  const kept = Object.keys(scouting.read(CORP)).map(Number);
  assert.equal(kept.length, MAX_SYSTEMS);
  assert.equal(Math.min(...kept), 6, "systems 1 to 5 were the oldest");
  assert.equal(Object.keys(repo.rows[`/scouting/${CORP}`]).length, MAX_SYSTEMS);
});

test("ratBand follows the SECURITY_PROFILES table", async () => {
  assert.deepEqual(ratBand(1.0), { text: "no belt rats", minBounty: 0, maxBounty: 0 });
  for (const security of [0.9, 0.7, 0.5]) {
    assert.deepEqual([ratBand(security).minBounty, ratBand(security).maxBounty], [4000, 13000], String(security));
  }
  for (const security of [0.4, 0.2, 0.1]) {
    assert.deepEqual([ratBand(security).minBounty, ratBand(security).maxBounty], [10000, 117500], String(security));
  }
  for (const security of [0.0, -0.3, -1.0]) {
    assert.deepEqual([ratBand(security).minBounty, ratBand(security).maxBounty], [24000, 225000], String(security));
  }
  assert.equal(ratBand(0.45).minBounty, 4000, "0.45 shows as 0.5");
  assert.equal(ratBand(0.5).text, "4,000-13,000 ISK a rat");
  assert.equal(ratBand(NaN).text, "unknown");
});

test("exploreWork records every system of the explorer's area once per window, with sites and ore", async () => {
  const recorded = [];
  const calls = [];
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => ({ coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 }),
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [],
    areaSystems: () => [{ systemID: 11, jumps: 0 }, { systemID: 12, jumps: 1 }],
    sitesIn: (systemID) => {
      calls.push(systemID);
      return systemID === 11
        ? [{ siteKey: "d1", family: "data", hackable: true }, { siteKey: "r1", family: "relic", hackable: true }, { siteKey: "c1", family: "combat", combat: true }]
        : [{ siteKey: "c2", family: "combat", combat: true }];
    },
    exploreSites: { hackSite: () => ({ success: false, errorMsg: "NOPE" }) },
    siteBookmarks: { list: () => [], bookmarkSite: () => ({ success: true, data: { existing: false } }) },
    gasSitesIn: (systemID) => (systemID === 12 ? [{ siteID: "g" }, { siteID: "h" }] : []),
    oreIn: (systemID) => (systemID === 11 ? [1230, 18] : []),
    scouting: { record: (entry) => recorded.push(entry) },
    now: () => 5000,
  });
  const member = { corporationID: CORP, characterID: 1, homeSystemID: 11 };
  await work.run({ member, hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, windowMs: 3_600_000 });
  assert.deepEqual(recorded, [
    { corporationID: CORP, systemID: 11, atMs: 5000, sites: { data: 1, relic: 1, combat: 1, gas: 0 }, ore: [1230, 18] },
    { corporationID: CORP, systemID: 12, atMs: 5000, sites: { data: 0, relic: 0, combat: 1, gas: 2 }, ore: [] },
  ]);
  // A failing scouting record never stops the window.
  const broken = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => ({ coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 }),
    typeAttributes: () => ({}),
    systemsInRange: () => [{ systemID: 11, jumps: 0 }],
    sitesIn: () => [{ siteKey: "c1", family: "combat", combat: true }],
    exploreSites: { hackSite: () => ({ success: false, errorMsg: "NOPE" }) },
    siteBookmarks: { list: () => [], bookmarkSite: () => ({ success: true, data: { existing: false } }) },
    scouting: { record: () => { throw new Error("disk"); } },
  });
  const result = await broken.run({ member, hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, windowMs: 3_600_000 });
  assert.equal(result.worked, true);
});
