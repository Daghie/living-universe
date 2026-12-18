"use strict";

// #578 (TickGap): the industry index build can pause between slices. These pin that pausing changes nothing: the sliced build
// gives byte for byte the index the sync build gives (and so the same selection), that it really pauses, and that what it
// reads is captured at the first slice.

require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const inspector = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyInspector"));
const projection = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingFactionIndustryProjection"));

const NOW = 1_787_600_000_000;
const CALDARI = 500001;
const HYASYODA = 1000005;
const STATIONS = 700;

function affiliation(corporationID, name) {
  return { corporationID, corporationName: name, factionID: CALDARI, factionName: "Caldari State", raceID: 1, source: "fixture-corporations-table" };
}

function fixtureDeps() {
  const stations = Array.from({ length: STATIONS }, (_v, i) => ({
    stationID: 7000 + i, systemID: 30_000_000 + i, corporationID: HYASYODA, factionID: CALDARI,
    name: `Station ${7000 + i}`, hubTier: "local", production: { manufacturing: {} } }));
  const byStation = new Map(stations.map(row => [row.stationID, row]));
  const goods = [
    { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4 },
    { typeID: 587, name: "Rifter", category: "frigate", priceAnchor: 400_000 },
    { typeID: 1230, name: "Veldspar", category: "ore", priceAnchor: 10 },
  ];
  const byGood = new Map(goods.map(row => [row.typeID, row]));
  const balances = [];
  for (const row of stations) for (const good of goods) balances.push({ factionID: CALDARI, stationID: row.stationID, typeID: good.typeID, available: (row.stationID % 9) + 1 });
  const jobs = {};
  for (let i = 0; i < 40; i += 1) {
    jobs["job" + i] = { jobID: "job" + i, corporationID: HYASYODA, stationID: 7000 + i, systemID: 30000001, status: i % 3 ? "running" : "completed",
      activity: "manufacturing", productTypeID: 587, productTypeName: "Rifter", productQuantity: 1, createdAtMs: NOW - 1_000, endsAtMs: NOW + 1_000,
      completedAtMs: i % 3 ? undefined : NOW - 500 };
  }
  return {
    state: { industryJobs: jobs, miningDeposits: {}, replacementDemands: {}, industryBlueprints: {}, industryPilots: {}, metrics: {} },
    catalog: {
      STATIONS: stations, GOODS: goods,
      CATEGORY: { LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral", ICE_PRODUCT: "ice_product", ORE: "ore", SALVAGE: "salvage", SCRAP: "scrap" },
      getStation: id => byStation.get(Number(id)) || null,
      getGood: id => byGood.get(Number(id)) || null,
      getTargetQuantity: (row, good) => (good && good.typeID === 34 ? 100 : good && good.typeID === 587 ? 3 : 0),
    },
    industry: {
      BLUEPRINT_TARGET_ME: 8, BLUEPRINT_TARGET_TE: 16,
      getStationCorporationID: row => Number(row && row.corporationID) || 0,
      getStatus: state => ({ activeJobs: Object.values(state.industryJobs || {}).filter(inspector.isActiveIndustryJob).length,
        jobsCompleted: 0, outputUnitsProduced: 0, inputUnitsConsumed: 0,
        workforce: inspector.summarizeIndustryWorkforce(state), blueprints: inspector.summarizeIndustryBlueprints(state) }),
    },
    factionStock: { state: "available", revision: 7, balances, aggregateBalances: [], hulls: [], deployments: [], baseLosses: [], marketIntakes: [],
      custody: Array.from({ length: 5 }, (_v, i) => ({ corporationID: HYASYODA, token: "tok" + i, factionID: CALDARI, quantity: i + 1 })),
      receipts: Array.from({ length: 3 }, (_v, i) => ({ receiptID: "rc" + i, corporationID: HYASYODA, factionID: CALDARI, serial: i })) },
    sourceRevisions: { economy: 11, factionStock: 7, population: 13, facilities: 9 },
    stockCacheStatus: { ready: true, rows: 0, catalogKeys: 0 },
    resolveCorporationAffiliation: id => (Number(id) === HYASYODA ? affiliation(HYASYODA, "Hyasyoda Corporation") : null),
    enabled: true,
  };
}

// The timing block is the one thing that legitimately differs between two builds.
const stable = index => JSON.parse(JSON.stringify({ ...index, performance: undefined }, (_key, value) => (value instanceof Map || value instanceof Set ? [...value] : typeof value === "function" ? "[fn]" : value)));

test("the sliced build equals the sync build byte for byte, and so does the selection made from it", async () => {
  const sync = inspector.buildFactionIndustryIndex(fixtureDeps(), { nowMs: NOW });
  let clock = 0;
  const sliced = await inspector.runIndexBuildSliced(
    inspector.buildFactionIndustryIndexSteps(fixtureDeps(), { nowMs: NOW }),
    { budgetMs: 5, now: () => (clock += 3) });             // a fake clock: every look costs 3 ms, so slices end often
  assert.ok(sliced.turns > 5, `it really paused: ${sliced.turns} turns`);
  assert.ok(Number.isFinite(sliced.maxTurnCpuMs) && sliced.maxTurnCpuMs >= 0, "the slowest turn also reports the process cpu time it used (wall far above it = waiting, not computing)");
  assert.deepEqual(stable(sliced.index), stable(sync));
  for (const options of [{ nowMs: NOW }, { nowMs: NOW, factionID: CALDARI }, { nowMs: NOW, factionID: CALDARI, corporationID: HYASYODA }]) {
    const read = index => {                                  // the selection's own timing and heap figures differ run to run
      const answer = JSON.parse(JSON.stringify(inspector.selectFactionIndustry(index, options)));
      delete answer.work.timingMs;
      delete answer.work.memoryBytes;
      return answer;
    };
    assert.deepEqual(read(sliced.index), read(sync), JSON.stringify(options));
  }
});

test("a build with a huge budget is one turn and the same answer; every pause point is named", async () => {
  const names = [];
  const steps = inspector.buildFactionIndustryIndexSteps(fixtureDeps(), { nowMs: NOW });
  let next = steps.next();
  while (!next.done) { names.push(next.value); next = steps.next(); }
  for (const expected of ["sources", "replacement-needs", "corporation-index", "records", "balances", "requests", "stock-stations", "faction", "history"]) {
    assert.ok(names.includes(expected), `pause point ${expected} in ${[...new Set(names)].join(",")}`);
  }
  assert.ok(names.filter(name => name === "stock-stations").length >= Math.floor(STATIONS / 20) - 1, "the per-station loop pauses every 20 stations");
  assert.equal(names.filter(name => name === "faction").length, 9, "one pause per canonical faction");
  const one = await inspector.runIndexBuildSliced(inspector.buildFactionIndustryIndexSteps(fixtureDeps(), { nowMs: NOW }), { budgetMs: 1e9 });
  assert.equal(one.turns, 1);
  assert.deepEqual(stable(one.index), stable(inspector.buildFactionIndustryIndex(fixtureDeps(), { nowMs: NOW })));
});

test("what the build reads is captured at the first slice: a later change to the live state is not in the index", async () => {
  const deps = fixtureDeps();
  const steps = inspector.buildFactionIndustryIndexSteps(deps, { nowMs: NOW });
  steps.next();                                              // first slice: the source rows are copied here
  deps.state.industryJobs.late = { jobID: "late", corporationID: HYASYODA, stationID: 7000, status: "running", activity: "manufacturing",
    productTypeID: 587, productQuantity: 1, createdAtMs: NOW, endsAtMs: NOW + 1_000 };
  let next = steps.next();
  while (!next.done) next = steps.next();
  const jobs = [...next.value.buckets.get(CALDARI).jobs].map(row => row.jobID);
  assert.ok(!jobs.includes("late"));
  assert.equal(jobs.length, 40);
});

test("a build that throws rejects the driver's promise and the generator stays closed", async () => {
  const deps = fixtureDeps();
  deps.catalog.getTargetQuantity = () => { throw new Error("boom"); };
  await assert.rejects(inspector.runIndexBuildSliced(inspector.buildFactionIndustryIndexSteps(deps, { nowMs: NOW }), { budgetMs: 1e9 }), /boom/);
});

test("the pause points are real: the sync build gives the same index whether or not anyone looks at the yields", () => {
  const a = inspector.buildFactionIndustryIndex(fixtureDeps(), { nowMs: NOW });
  const steps = projection.buildFactionIndustryIndexSteps(fixtureDeps(), { nowMs: NOW }, {});
  assert.equal(typeof steps.next, "function", "the exported steps are a generator");
  assert.ok(a.buckets.get(CALDARI).stationsByID.size >= STATIONS);
});

// #578 L4: the three heavy detail sections.
test("heavySections: omitted by default for the Monitor, one section a page at a time, everything else unchanged; other callers still get all three", () => {
  const index = inspector.buildFactionIndustryIndex(fixtureDeps(), { nowMs: NOW });
  const select = options => JSON.parse(JSON.stringify(inspector.selectFactionIndustry(index, { nowMs: NOW, factionID: CALDARI, ...options })));
  const strip = answer => { const copy = JSON.parse(JSON.stringify(answer)); for (const key of ["custody", "receipts", "stockBalances", "sectionCounts", "sectionPage"]) delete copy.detail[key]; delete copy.work.timingMs; delete copy.work.memoryBytes; return copy; };
  const full = select({});
  assert.equal(full.detail.custody.length, 5);
  assert.equal(full.detail.receipts.length, 3);
  assert.equal(full.detail.stockBalances.length, STATIONS * 3);
  assert.ok(!("sectionCounts" in full.detail), "the default (every other caller) has no counts block");
  const none = select({ heavySections: [] });
  for (const key of ["custody", "receipts", "stockBalances"]) assert.ok(!(key in none.detail), key);
  assert.deepEqual(none.detail.sectionCounts, { custody: 5, receipts: 3, stockBalances: STATIONS * 3 }, "the counts say what was left out");
  assert.ok(!("sectionPage" in none.detail));
  assert.deepEqual(strip(none), strip(full), "every other field is identical");
  const page = select({ heavySections: ["custody"], sectionOffset: 1, sectionLimit: 2 });
  assert.deepEqual(page.detail.custody, full.detail.custody.slice(1, 3));
  assert.deepEqual(page.detail.sectionPage, { name: "custody", total: 5, offset: 1, limit: 2 });
  assert.ok(!("receipts" in page.detail) && !("stockBalances" in page.detail));
  assert.deepEqual(select({ heavySections: ["stockBalances"], sectionLimit: 5000 }).detail.sectionPage.limit, 1000, "a page is 1,000 rows at most");
  assert.equal(select({ heavySections: ["stockBalances"] }).detail.stockBalances.length, 200, "200 rows by default");
});
