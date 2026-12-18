"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const industry = require(root + "livingEconomyIndustry");
const workforce = require(root + "livingEconomyIndustrialWorkforce");
const stateStore = require(root + "livingEconomyState");
const stock = require(root + "livingStockProductionInputs");
const logistics = require(root + "livingFactionLogistics");
const reprocessing = require(root + "livingEconomyReprocessing");
const miningDemand = require(root + "livingEconomyMiningDemand");
const owners = require(root + "factionProductionOwners");

const EMPIRE = owners.EMPLOYERS.find((e) => !e.pirate && e.specialty === "industry");
const PIRATE = owners.EMPLOYERS.find((e) => e.pirate);
const BASE = 62_000_000;
const NOW = 1_800_000_000_000;
const MINERALS = [34, 35, 36];

function station(offset, employer = EMPIRE, overrides = {}) {
  return {
    stationID: BASE + offset, systemID: 31_000_000 + offset, corporationID: employer.corporationID,
    factionID: employer.factionID, raceID: 1, regionID: 10000002, hubTier: "local", security: 0.9,
    demand: {}, production: { [catalog.CATEGORY.COMBAT_MODULE]: 1 }, seedBaseStock: false,
    factionResourceAccess: true, ...overrides,
  };
}

function worker(pilotID, stationID, employer = EMPIRE) {
  return {
    pilotID, characterID: pilotID, name: `W${pilotID}`, career: "manufacturer", corporationID: employer.corporationID,
    factionID: employer.factionID, stationID, skills: {}, identityStatus: "authoritative", countsAsPopulation: true,
    employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" },
  };
}

function freshState(rows) {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = Object.fromEntries(rows.map((row) => [String(row.pilotID), row]));
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  return state;
}

// A stock reader over a plain table: station -> { typeID: quantity }.
function reader(table, calls) {
  return (_map, stationID, typeID) => {
    if (calls) calls.n += 1;
    return { station_id: stationID, type_id: typeID, quantity: (table[stationID] || {})[typeID] || 0, price: 1 };
  };
}


async function needsFor(state, stations, table) {
  const workerIndex = workforce.createWorkerIndex(state);
  const getStockRow = reader(table);
  const { needs } = await industry.collectStockInputNeeds(state, new Map(), getStockRow, stations, NOW, { workerIndex, maxProductsPerStation: 2 });
  return { needs, getStockRow };
}
const pulse = (state, stations, n, table, maxRows, keepTarget) =>
  stock.buildPlan(state, { needs: n.needs, stations, stockMap: new Map(), getStockRow: n.getStockRow, maxRows, keepTarget }, NOW);
const servedStations = (plan) => new Set(plan.rows.map((r) => r.stationID));

test("13 tied stations: the row budget rotates, every station is served within a bounded number of pulses, and the cursor survives a restart", async () => {
  const stations = Array.from({ length: 13 }, (_, i) => station(i + 1));
  let state = freshState(stations.map((s, i) => worker(i + 1, s.stationID)));
  const n = await needsFor(state, stations, {});
  const first = pulse(state, stations, n, {}, 24);
  assert.ok(first.rows.length > 0 && first.rows.length <= 24, "the budget still bounds the rows");
  assert.ok(servedStations(first).size < 13, "the cap cannot hold every station at once (precondition)");
  const seen = new Set();
  const history = [];
  let pulses = 0;
  while (seen.size < 13 && pulses < 13) {
    if (pulses === 2) state = JSON.parse(JSON.stringify(state)); // restart: only persisted state returns
    const plan = pulse(state, stations, n, {}, 24);
    const set = servedStations(plan);
    history.push([...set].join(","));
    for (const id of set) seen.add(id);
    pulses += 1;
  }
  assert.equal(seen.size, 13, `every station served within ${pulses} pulses`);
  assert.ok(pulses <= 13);
  assert.ok(new Set(history).size > 1, "the served set moves from pulse to pulse, not station-ID order every time");
  assert.ok(state.stockInputCursor.blocked > 0, "the cursor is persisted in state");
});

test("rows with no source anywhere stay visible but do not hold slots a servable request needs", async () => {
  // Stations 1-12 have a finite source for their inputs; station 13 (lowest score order is irrelevant) has none: emulate
  // by giving one scope's inputs to every station except the blocked one through a per-station keepTarget? Simpler:
  // a source station exists for EMPIRE and the pirate facility belongs to a faction with nothing.
  const empire = Array.from({ length: 12 }, (_, i) => station(i + 1));
  const pirate = station(20, PIRATE);
  const source = station(99);
  const stations = [...empire, pirate, source];
  const rows = [...empire.map((s, i) => worker(i + 1, s.stationID)), worker(100, pirate.stationID, PIRATE)];
  const state = freshState(rows);
  const n = await needsFor(state, stations, {});
  const table = { [source.stationID]: Object.fromEntries([34, 35, 36, 37, 38, 39, 40].map((t) => [t, 1_000_000_000])) };
  const n2 = await needsFor(state, stations, table);
  let plan = pulse(state, stations, n2, table, 24);
  const blockedSeen = new Set();
  for (let i = 0; i < 13 && !blockedSeen.has(pirate.stationID); i += 1) {
    plan = pulse(state, stations, n2, table, 24);
    for (const r of plan.rows) if (r.supplyStatus === "blocked_inputs") blockedSeen.add(r.stationID);
  }
  const servable = plan.rows.filter((r) => r.supplyStatus === "awaiting_inputs");
  const blocked = plan.rows.filter((r) => r.supplyStatus === "blocked_inputs");
  assert.ok(servable.length > 0 && servable.length <= 24);
  assert.ok(blockedSeen.has(pirate.stationID), "the pirate facility's blocked rows stay visible (reached within 13 pulses)");
  assert.ok(blocked.length <= 24, "blocked rows have a bounded budget of their own");
  assert.ok(n.needs.length > 0);
  // Blocked rows did not consume the servable budget: the empire stations fill it.
  assert.ok(servedStations({ rows: servable }).size >= 2);
});

test("a product that does not fit the remaining row budget goes first next pulse instead of starving", () => {
  // maxRows 3; stations 1 and 2 need two rows each, station 3 needs one. Station 2 does
  // not fit behind station 1, station 3 does. Left behind the cursor it was never served.
  const make = (offset, inputs) => ({
    station: station(offset), good: { typeID: 900 + offset }, score: 1,
    inputs: inputs.map((typeID) => ({ typeID, quantity: 10, availableForCandidate: 0 })),
  });
  const needs = [make(1, [34, 35]), make(2, [34, 35]), make(3, [34])];
  const stations = needs.map((need) => need.station);
  const state = stateStore.buildDefaultState();
  const served = [];
  for (let i = 0; i < 4; i += 1) {
    const plan = stock.buildPlan(state, { needs, stations, stockMap: new Map(), getStockRow: reader({}), maxRows: 3 }, NOW);
    assert.ok(plan.rows.length <= 3, "the budget still bounds the rows");
    served.push(servedStations(plan));
  }
  const ids = needs.map((need) => need.station.stationID);
  assert.ok(served[0].has(ids[0]) && !served[0].has(ids[1]), "precondition: station 2 does not fit behind station 1");
  assert.ok(served[1].has(ids[1]), "the skipped station is served first on the next pulse");
  for (const id of ids) assert.ok(served.some((set) => set.has(id)), `station ${id} is served within ${served.length} pulses`);
});

test("a product wider than the whole budget never holds the cursor", () => {
  const wide = { station: station(1), good: { typeID: 901 }, score: 1,
    inputs: [34, 35, 36, 37].map((typeID) => ({ typeID, quantity: 10, availableForCandidate: 0 })) };
  const narrow = (offset) => ({ station: station(offset), good: { typeID: 900 + offset }, score: 1,
    inputs: [{ typeID: 34, quantity: 10, availableForCandidate: 0 }] });
  const needs = [wide, narrow(2), narrow(3), narrow(4)];
  const stations = needs.map((need) => need.station);
  const state = stateStore.buildDefaultState();
  const seen = new Set();
  for (let i = 0; i < 4; i += 1) {
    const plan = stock.buildPlan(state, { needs, stations, stockMap: new Map(), getStockRow: reader({}), maxRows: 2 }, NOW);
    for (const id of servedStations(plan)) seen.add(id);
  }
  assert.ok(!seen.has(wide.station.stationID), "four rows never fit a budget of two");
  assert.deepEqual([...seen].sort(), [BASE + 2, BASE + 3, BASE + 4], "the narrow stations all get served");
});
