"use strict";

// Owner, 17 Oct 2026: all factions refine delivered ice at their authorized docks.
require("./helpers/testEnv")();
const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");
const root = path.join(__dirname, "../src/space/npc/ambientTraffic/");
const stage = require(root + "livingEconomyReprocessing");
const stateStore = require(root + "livingEconomyState");
const owners = require(root + "factionProductionOwners");

const GLACIAL = 16263, WHITE_GLAZE = 16265, VELDSPAR = 1230, TRITANIUM = 34;
const HEAVY_WATER = 16272, LIQUID_OZONE = 16273;
const NOW = 1_787_600_000_000;
const ANGEL = owners.EMPLOYERS.find(row => row.pirate && row.factionID === 500011);
const PIRATE_DOCK = { stationID: 60012904, name: "Angel dock", systemID: 30001048, corporationID: ANGEL.corporationID };
const EMPIRE_DOCK = { stationID: 60000004, name: "Empire dock", systemID: 30000001, corporationID: 1000001 };

// Fixed here (not read from the SDE) so the deltas do not move with CCP data.
const PROFILES = { [GLACIAL]: 100, [WHITE_GLAZE]: 100, [VELDSPAR]: 100 };
const MATERIALS = {
  [GLACIAL]: [{ materialTypeID: HEAVY_WATER, quantity: 69 }, { materialTypeID: LIQUID_OZONE, quantity: 35 }],
  [WHITE_GLAZE]: [{ materialTypeID: HEAVY_WATER, quantity: 69 }],
  [VELDSPAR]: [{ materialTypeID: TRITANIUM, quantity: 415 }],
};
const REPROCESSING = {
  getReprocessingProfile: id => PROFILES[id] ? { portionSize: PROFILES[id] } : null,
  getTypeMaterials: id => MATERIALS[id] || [],
};

function makeStock(rows) {
  const map = new Map();
  for (const row of rows) map.set(`${row.stationID}:${row.typeID}`, { station_id: row.stationID, type_id: row.typeID, quantity: row.quantity });
  return map;
}
const getStockRow = (stockMap, stationID, typeID) => stockMap.get(`${stationID}:${typeID}`) ||
  { station_id: stationID, type_id: typeID, quantity: 0 };
const deps = (stations, extra = {}) => ({ getStockRow, getStation: id => stations.find(s => s.stationID === Number(id)),
  reprocessing: REPROCESSING, stations, resolveEfficiency: () => 1, maxRunsPerPulse: 8, refineAll: true, ...extra });

test("(i) raw ice delivered to a pirate dock is refined into its products at the reprocessing yield, exactly", async () => {
  const state = stateStore.buildDefaultState();
  const stock = makeStock([{ stationID: PIRATE_DOCK.stationID, typeID: GLACIAL, quantity: 300 }]);
  const runs = await stage.planRuns(state, stock, deps([PIRATE_DOCK]), NOW);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].oreTypeID, GLACIAL);
  assert.equal(runs[0].orePortions, 3);
  assert.equal(runs[0].oreUnits, 300);
  assert.deepEqual(runs[0].outputs.map(o => [o.typeID, o.quantity]),
    [[HEAVY_WATER, 207], [LIQUID_OZONE, 105]], "3 portions x (69 Heavy Water, 35 Liquid Ozone)");
  assert.equal(runs[0].corporationID, ANGEL.corporationID);
});

test("(ii) settling and replaying the stage debits the blocks once and credits the products once", async () => {
  let state = stateStore.buildDefaultState();
  const stock = makeStock([{ stationID: PIRATE_DOCK.stationID, typeID: GLACIAL, quantity: 300 }]);
  await stage.planRuns(state, stock, deps([PIRATE_DOCK]), NOW);
  const receipts = new Set(), balance = new Map([[GLACIAL, 300]]);
  const d = deps([PIRATE_DOCK], { adjustStocks: async entries => entries.map(entry => {
    if (!receipts.has(entry.adjustmentID)) {
      receipts.add(entry.adjustmentID);
      balance.set(entry.good.typeID, (balance.get(entry.good.typeID) || 0) + entry.deltaQuantity);
    }
    return { success: true };
  }) });
  for (let i = 0; i < 4; i++) {
    await stage.settleRuns(state, stock, d, NOW + i);
    state = structuredClone(state);
  }
  assert.equal(Object.values(state.reprocessingRuns)[0].status, "settled");
  assert.equal(balance.get(GLACIAL), 0);
  assert.equal(balance.get(HEAVY_WATER), 207);
  assert.equal(balance.get(LIQUID_OZONE), 105);
  assert.equal(receipts.size, 3, "one debit and two credits, however often the stage replays");
  // Nothing mints: with the blocks gone, planning again makes no run.
  stock.get(`${PIRATE_DOCK.stationID}:${GLACIAL}`).quantity = 0;
  assert.deepEqual(await stage.planRuns(state, stock, deps([PIRATE_DOCK]), NOW + 10), []);
});

test("(iii) a partial portion stays raw ice", async () => {
  const state = stateStore.buildDefaultState();
  const stock = makeStock([{ stationID: PIRATE_DOCK.stationID, typeID: GLACIAL, quantity: 250 },
    { stationID: PIRATE_DOCK.stationID, typeID: WHITE_GLAZE, quantity: 99 }]);
  const runs = await stage.planRuns(state, stock, deps([PIRATE_DOCK]), NOW);
  assert.equal(runs.length, 1, "99 blocks is less than one portion: no run");
  assert.equal(runs[0].oreUnits, 200, "whole portions only; the other 50 blocks stay raw");
});

test("(iv) an empire dock refines both ice and ore, retaining exact raw inputs", async () => {
  const state = stateStore.buildDefaultState();
  const stock = makeStock([{ stationID: EMPIRE_DOCK.stationID, typeID: WHITE_GLAZE, quantity: 5000 },
    { stationID: EMPIRE_DOCK.stationID, typeID: GLACIAL, quantity: 5000 },
    { stationID: EMPIRE_DOCK.stationID, typeID: VELDSPAR, quantity: 250 }]);
  const runs = await stage.planRuns(state, stock, deps([EMPIRE_DOCK]), NOW);
  assert.deepEqual(runs.map(r => [r.oreTypeID, r.oreUnits]).sort((a, b) => a[0] - b[0]),
    [[VELDSPAR, 200], [GLACIAL, 5000], [WHITE_GLAZE, 5000]], "all whole portions refine at the actual dock");
  // The same blocks on a pirate dock are refined (one run per ice type).
  const pirate = await stage.planRuns(stateStore.buildDefaultState(), makeStock([
    { stationID: PIRATE_DOCK.stationID, typeID: WHITE_GLAZE, quantity: 5000 }]), deps([PIRATE_DOCK]), NOW);
  assert.deepEqual(pirate.map(r => [r.oreTypeID, r.oreUnits]), [[WHITE_GLAZE, 5000]]);
});

test("(v) every pirate faction's own dock refines raw ice", async () => {
  for (const employer of owners.EMPLOYERS.filter(row => row.pirate)) {
    const dock = { stationID: 61000000 + employer.corporationID % 1000, name: "d", systemID: 1, corporationID: employer.corporationID };
    const stock = makeStock([{ stationID: dock.stationID, typeID: GLACIAL, quantity: 100 }]);
    const runs = await stage.planRuns(stateStore.buildDefaultState(), stock, deps([dock]), NOW);
    assert.equal(runs.length, 1, `faction ${employer.factionID} corporation ${employer.corporationID}`);
    assert.equal(runs[0].outputs[0].quantity, 69);
  }
});
