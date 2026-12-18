"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const inspector = require("../src/space/npc/ambientTraffic/livingEconomyInspector");
const { DAY_MS } = require("../src/_secondary/industryHistory");
const NOW = 1_800_000_000_000;

function fixture() {
  const goods = [{ typeID: 587, name: "Rifter", category: "ship", priceAnchor: 1 }];
  const stations = [{ stationID: 6001, systemID: 3001, corporationID: 98190102,
    factionID: 500001, production: { manufacturing: {} } }];
  const state = { industryJobs: {}, industryHistory: { onlineMs: 2 * DAY_MS,
    startedAtMs: NOW - DAY_MS, startedOnlineMs: 0 }, industryDailyTotals: {
    "1:500001:587:manufacturing": { totalID: "1:500001:587:manufacturing", factionID: 500001,
      typeID: 587, activity: "manufacturing", onlineDay: 1, jobs: 800, units: 1600 },
    "1:500010:587:invention": { totalID: "1:500010:587:invention", factionID: 500010,
      typeID: 587, activity: "invention", onlineDay: 1, jobs: 4, successes: 1, failures: 3 },
  } };
  for (let i = 0; i < 800; i++) state.industryJobs[`LEI-${i + 1}`] = {
    jobID: `LEI-${i + 1}`, corporationID: 98190102, stationID: 6001, productTypeID: 587,
    productQuantity: 2, status: "completed", activity: "manufacturing", completedAtMs: NOW - DAY_MS + i,
  };
  return { state, enabled: true, catalog: { STATIONS: stations, GOODS: goods, CATEGORY: {},
    getGood: id => goods.find(row => row.typeID === id), getStation: () => stations[0], getTargetQuantity: () => 0 },
  industry: { getStationCorporationID: row => row.corporationID, getStatus: () => ({ jobsCompleted: 800 }) },
  resolveCorporationAffiliation: corporationID => ({ corporationID, factionID: 500001, factionName: "Caldari State" }) };
}

test("the Industry bridge's cached and direct projections expose the same selected-faction totals", () => {
  const deps = fixture();
  const before = JSON.stringify(deps.state);
  const options = { nowMs: NOW, factionID: 500001, buildLogLimit: 10 };
  const index = inspector.buildFactionIndustryIndex(deps, options);
  const cached = inspector.selectFactionIndustry(index, { ...options, catalog: deps.catalog });
  const direct = inspector.getIndustryProjection(deps, options);
  assert.deepEqual(cached.industryHistory, direct.industryHistory);
  assert.equal(cached.industryHistory.available, true);
  assert.equal(cached.industryHistory.dailyTotals.length, 1);
  assert.equal(cached.industryHistory.dailyTotals[0].units, 1600);
  const caldari = cached.factions.find(row => row.factionID === 500001);
  assert.equal(caldari.jobsBuiltLastDay, 800);
  assert.equal(caldari.unitsBuiltLastDay, 1600);
  assert.equal(cached.detail.built.length, 10, "the display limit must not limit last-day counters");
  cached.industryHistory.dailyTotals[0].units = 1;
  assert.equal(inspector.selectFactionIndustry(index, { ...options, catalog: deps.catalog })
    .industryHistory.dailyTotals[0].units, 1600);
  assert.equal(JSON.stringify(deps.state), before);
});

test("an older offline reader that omitted the new rows reports unavailable totals", () => {
  const deps = fixture();
  delete deps.state.industryDailyTotals;
  const view = inspector.getIndustryProjection(deps, { nowMs: NOW, factionID: 500001 });
  assert.equal(view.industryHistory.available, false);
  assert.match(view.industryHistory.reason, /rows were not loaded/);
  assert.deepEqual(view.industryHistory.dailyTotals, []);
});
