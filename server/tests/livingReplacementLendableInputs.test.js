"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const industry = require(root + "livingEconomyIndustry");
const workforce = require(root + "livingEconomyIndustrialWorkforce");
const stateStore = require(root + "livingEconomyState");
const demandCoverage = require(root + "livingEconomyDemandCoverage");
const lendableStock = require(root + "livingLendableStock");
const stockInputs = require(root + "livingStockProductionInputs");
const reprocessing = require(root + "livingEconomyReprocessing");
const miningDemand = require(root + "livingEconomyMiningDemand");

// Replacement production sizes its inputs against what faction freight can haul,
// not against every unit the faction holds: a mineral a station keeps for its own
// reserve is not a source. These pin that rule, the consumers it feeds, and that it
// is the SAME rule stock production uses.

const GOOD = catalog.GOODS.find((g) => g.name === "'Arbalest' Cruise Launcher I");
const RECIPE = industry.getRecipe(GOOD);
const MATERIAL_IDS = RECIPE.materials.map((m) => Number(m.typeID));
const BASE = 63_000_000;
const NOW = 1_800_000_000_000;

function station(offset) {
  return {
    stationID: BASE + offset, systemID: 32_000_000 + offset, corporationID: 1_000_001, factionID: 500001,
    raceID: 1, regionID: 10000002, hubTier: "local", security: 0.9, demand: {},
    production: { [catalog.CATEGORY.COMBAT_MODULE]: 1 }, seedBaseStock: false, factionResourceAccess: true,
  };
}

function worker(pilotID, stationID) {
  return {
    pilotID, characterID: pilotID, name: `W${pilotID}`, career: "manufacturer", corporationID: 1_000_001,
    factionID: 500001, stationID, skills: {}, identityStatus: "authoritative", countsAsPopulation: true,
    employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" },
  };
}

function freshState(producer, demandStation) {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: worker(1, producer.stationID) };
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  state.replacementDemands.D1 = {
    demandID: "D1", status: "pending", corporationID: 1_000_001, stationID: demandStation.stationID,
    requirements: [{ typeID: GOOD.typeID, quantity: 4 }],
  };
  return state;
}

// Stock as a plain table: station -> { typeID: quantity } (every material, or a function).
function reader(table) {
  return (_map, stationID, typeID) => ({
    quantity: (table[stationID] || {})[typeID] || 0, price: 1,
  });
}

function holdAll(quantity) {
  return Object.fromEntries(MATERIAL_IDS.map((typeID) => [typeID, quantity]));
}

async function audit(state, stations, table, extra = {}) {
  await demandCoverage.audit(state, new Map(), {
    getStockRow: reader(table), getRecipe: industry.getRecipe, stations, factionScoped: false,
    activeJobs: [], workerIndex: workforce.createWorkerIndex(state),
    keepTarget: lendableStock.keepTarget, ...extra,
  }, NOW);
  return state.replacementDemands.D1.requirements[0].supply;
}

test("pool stock that sits below every station's reserve is not a source: the replacement input is blocked and reaches refining and mining", async () => {
  const producer = station(1);
  const holder = station(2);
  const state = freshState(producer, holder);
  // The holder has more of every material than a whole line needs, but one unit less
  // than the reserve it keeps for itself.
  const probe = await audit(freshState(producer, holder), [producer, holder], {});
  const required = new Map(probe.inputRequirements.map((input) => [input.typeID, input.requiredQuantity]));
  const table = { [holder.stationID]: Object.fromEntries(MATERIAL_IDS.map((typeID) => [
    typeID, lendableStock.keepTarget(holder, typeID) - 1,
  ])) };
  for (const typeID of MATERIAL_IDS) {
    assert.ok(table[holder.stationID][typeID] >= required.get(typeID), "the pool holds enough for a line");
  }
  const supply = await audit(state, [producer, holder], table);
  assert.equal(supply.producerStationID, producer.stationID);
  assert.equal(supply.supplyStatus, "blocked_inputs");
  assert.equal(supply.blockingReason, "PRODUCTION_INPUT_STOCK_EXHAUSTED");
  assert.equal(supply.blockedInputsSinceMs, NOW);
  assert.ok(supply.inputRequirements.length > 0);
  for (const input of supply.inputRequirements) {
    assert.equal(input.routableQuantity, 0);
    assert.equal(input.heldRegionalQuantity, table[holder.stationID][input.typeID], "the minerals exist; they are just not lendable");
    assert.ok(input.regionalAvailableQuantity < input.requiredQuantity);
  }

  // The consumers read exactly this: refining sees a mineral shortfall for every input...
  const shortfalls = reprocessing.listMineralShortfalls(state);
  for (const input of supply.inputRequirements) {
    assert.equal(shortfalls.get(input.typeID), input.requiredQuantity, `refining is asked for ${input.typeName}`);
  }
  // ...and mining demand lists the blockage at the producer once it has aged.
  const mining = miningDemand.listBlockedShortfalls(state, NOW + 1, { blockedForMs: 0 });
  assert.deepEqual(
    mining.filter((e) => e.stationID === producer.stationID).map((e) => e.mineralTypeID).sort(),
    [...MATERIAL_IDS].sort(),
  );

  // Before this rule the same world counted every held unit and never escalated.
  const legacy = await audit(freshState(producer, holder), [producer, holder], table, { keepTarget: undefined });
  assert.equal(legacy.supplyStatus, "awaiting_inputs");
});

test("surplus above another station's reserve is routable and the replacement input awaits freight", async () => {
  const producer = station(1);
  const holder = station(2);
  const state = freshState(producer, holder);
  // Reserve plus more than a whole line needs, at the OTHER station.
  const table = { [holder.stationID]: Object.fromEntries(MATERIAL_IDS.map((typeID) => [
    typeID, lendableStock.keepTarget(holder, typeID) + 1_000_000,
  ])) };
  const supply = await audit(state, [producer, holder], table);
  assert.equal(supply.supplyStatus, "awaiting_inputs");
  assert.equal(supply.blockingReason, "AWAITING_PRODUCTION_INPUT_FREIGHT");
  assert.equal(supply.blockedInputsSinceMs, 0);
  for (const input of supply.inputRequirements) {
    assert.equal(input.routableQuantity, 1_000_000, "only the stock above the reserve is lendable");
    assert.ok(input.routableQuantity >= input.missingQuantity);
  }
  assert.equal(reprocessing.listMineralShortfalls(state).size, 0, "nothing for refining to do");
});

test("stock at the producer stays usable locally, and its own surplus is never counted as routable to itself", async () => {
  const producer = station(1);
  const holder = station(2);
  const probe = await audit(freshState(producer, holder), [producer, holder], {});
  const required = new Map(probe.inputRequirements.map((input) => [input.typeID, input.requiredQuantity]));
  // The producer holds half a line, far above its own reserve; nobody else holds any.
  const own = Object.fromEntries(MATERIAL_IDS.map((typeID) => [
    typeID, lendableStock.keepTarget(producer, typeID) + Math.floor(required.get(typeID) / 2),
  ]));
  const supply = await audit(freshState(producer, holder), [producer, holder], { [producer.stationID]: own });
  for (const input of supply.inputRequirements) {
    assert.equal(input.availableQuantity, own[input.typeID]);
    assert.equal(input.routableQuantity, 0, "its own surplus is not a delivery from elsewhere");
  }
  // Half a line over the reserve is more than a whole line here (the reserve dwarfs a line),
  // so local stock covers it outright: no freight and no blockage.
  assert.ok(supply.inputRequirements.every((input) => input.missingQuantity === 0));
  assert.notEqual(supply.supplyStatus, "blocked_inputs");
});

test("a replacement shortfall ranks ahead of a stock shortfall for mining, as before", async () => {
  const producer = station(1);
  const holder = station(2);
  const state = freshState(producer, holder);
  const supply = await audit(state, [producer, holder], { [holder.stationID]: holdAll(1_000) });
  const mineral = supply.inputRequirements[0].typeID;
  // A stock request on another station that has been blocked far longer.
  const stockBlocked = [{ stationID: BASE + 9, mineralTypeID: mineral, shortfall: 500, blockedSinceMs: NOW - 9_000_000 }];
  const listed = miningDemand.listBlockedShortfalls(state, NOW + 1, { blockedForMs: 0, stockBlocked });
  const replacementCount = listed.filter((e) => e.stationID === producer.stationID).length;
  assert.equal(replacementCount, supply.inputRequirements.length);
  assert.equal(listed.findIndex((e) => e.stationID === BASE + 9), replacementCount, "the stock entry comes after every replacement one");
});

test("stock production and replacement production get the same lendable answer from the shared helper", async () => {
  const producer = station(1);
  const holder = station(2);
  const other = station(3);
  const probe = await audit(freshState(producer, holder), [producer, holder, other], {});
  const required = new Map(probe.inputRequirements.map((input) => [input.typeID, input.requiredQuantity]));
  // Mixed holdings: one station over its reserve, one under, the producer holding a little.
  const table = {
    [holder.stationID]: Object.fromEntries(MATERIAL_IDS.map((typeID) => [typeID, lendableStock.keepTarget(holder, typeID) + 700])),
    [other.stationID]: holdAll(5_000),
    [producer.stationID]: holdAll(300),
  };
  const stations = [producer, holder, other];
  const replacement = await audit(freshState(producer, holder), stations, table);
  const needs = [{
    station: producer, good: GOOD, score: 1,
    inputs: MATERIAL_IDS.map((typeID) => ({
      typeID, quantity: required.get(typeID), available: 300, availableForCandidate: 300,
    })),
  }];
  const plan = stockInputs.buildPlan(stateStore.buildDefaultState(), {
    needs, stations, stockMap: new Map(), getStockRow: reader(table), maxRows: 24, keepTarget: lendableStock.keepTarget,
  }, NOW);
  assert.equal(plan.rows.length, MATERIAL_IDS.length);
  for (const input of replacement.inputRequirements) {
    const row = plan.rows.find((r) => r.typeID === input.typeID);
    assert.equal(row.routableQuantity, 700, "only the holder's surplus over its reserve");
    assert.equal(input.routableQuantity, row.routableQuantity);
    assert.equal(input.heldRegionalQuantity, row.regionalAvailableQuantity);
    assert.equal(input.missingQuantity, row.missingQuantity);
  }
});

test("the shared helper counts only other stations' surplus and never lets a reserve go negative", () => {
  const pool = lendableStock.createPool();
  lendableStock.addStation(pool, 1, 500, 200);
  lendableStock.addStation(pool, 2, 100, 400);
  lendableStock.addStation(pool, 3, 50);
  assert.equal(pool.heldTotal, 650);
  assert.equal(lendableStock.routableTo(pool, 1), 0 + 50);
  assert.equal(lendableStock.routableTo(pool, 2), 300 + 50);
  assert.equal(lendableStock.routableTo(pool, 99), 350);
  assert.equal(lendableStock.routableTo(null, 1), 0);
  assert.equal(lendableStock.keepTarget(null, 34), 0);
  assert.equal(lendableStock.keepTarget({ factionResourceAccess: false }, 34), 0);
});

const INDUSTRY_CORP = 98190102; // an employer freight knows; the fixture's own corporation is not one
// Faction freight also protects a source's own open requests (protectedRequests in
// livingFactionLogistics), so a planner that counts only the reserve floor reports
// "awaiting freight" for stock freight will never move.
test("a source's own open requests are not lendable to replacement production", async () => {
  const producer = station(1);
  const holder = station(2);
  const table = { [holder.stationID]: Object.fromEntries(MATERIAL_IDS.map((typeID) => [
    typeID, lendableStock.keepTarget(holder, typeID, undefined, lendableStock.REQUEST_CLASS.FACTORY) + 1_000_000,
  ])) };
  const keepTarget = (s, typeID) => lendableStock.keepTarget(s, typeID, undefined, lendableStock.REQUEST_CLASS.FACTORY);
  const free = await audit(freshState(producer, holder), [producer, holder], table, { keepTarget });
  assert.equal(free.supplyStatus, "awaiting_inputs", "precondition: the holder's surplus is lendable");
  const rows = MATERIAL_IDS.map((typeID) => ({ corporationID: INDUSTRY_CORP, stationID: holder.stationID, typeID,
    remainingQuantity: 1_000_000, demandKind: "production_input", demandClass: "replacement" }));
  const state = freshState(producer, holder);
  const held = await audit(state, [producer, holder], table, { keepTarget, openRequests: lendableStock.createOpenRequestIndex(rows) });
  assert.equal(held.supplyStatus, "blocked_inputs");
  for (const input of held.inputRequirements) assert.equal(input.routableQuantity, 0);
  assert.ok(reprocessing.listMineralShortfalls(state).size > 0, "the request escalates to refining");
});

test("a source's own open requests are not lendable to stock production", () => {
  const destination = station(1), source = station(2);
  const typeID = MATERIAL_IDS[0];
  const keep = lendableStock.keepTarget(source, typeID, undefined, lendableStock.REQUEST_CLASS.FACTORY);
  const table = { [source.stationID]: { [typeID]: keep + 100 } };
  const needs = [{ station: destination, good: GOOD, score: 1,
    inputs: [{ typeID, quantity: 60, availableForCandidate: 0 }] }];
  const plan = (rows) => stockInputs.buildPlan(stateStore.buildDefaultState(), {
    needs, stations: [destination, source], stockMap: new Map(), getStockRow: reader(table), maxRows: 24,
    keepTarget: (s, id) => lendableStock.keepTarget(s, id, undefined, lendableStock.REQUEST_CLASS.FACTORY),
    openRequests: lendableStock.createOpenRequestIndex(rows),
  }, NOW);
  assert.equal(plan([]).rows[0].supplyStatus, "awaiting_inputs", "100 above the floor covers 60");
  const own = { corporationID: INDUSTRY_CORP, stationID: source.stationID, typeID,
    remainingQuantity: 80, demandKind: "production_input", demandClass: "replacement" };
  const held = plan([own]).rows[0];
  assert.equal(held.supplyStatus, "blocked_inputs", "80 of the 100 above the floor are the source's own");
  assert.equal(held.routableQuantity, 20);
  // The pirate base reserve is the reserve, not a request: it protects nothing extra.
  assert.equal(plan([{ ...own, demandClass: "reserve" }]).rows[0].supplyStatus, "awaiting_inputs");
});

test("a refining earmark routes only what the dock's own open requests leave", () => {
  const pool = lendableStock.createPool();
  lendableStock.addStation(pool, 10, 100, 500, 80); // held 100, reserve 500, own requests 80
  lendableStock.addStation(pool, 20, 0, 0, 0);
  const mark = { dockStationID: 10, quantity: 100 };
  assert.equal(lendableStock.routableTo(pool, 20, [mark]), 20, "100 held minus the 80 the dock's own request holds");
  assert.equal(lendableStock.routableTo(pool, 20, []), 0);
});
