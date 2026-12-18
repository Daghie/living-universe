"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { planMining } = require("../src/_secondary/mineralReserveMining");
const { createPirateIceDemand } = require("../src/_secondary/pirateIceDemand");

test("empire rare ore is sized from two days of use within three real wing loads", () => {
  const ore = { typeID: 19, name: "Spodumain", volume: 16, priceAnchor: 1 };
  const policy = { revision: 2, factions: [{ factionID: 500004, bases: [{ stationID: 1, corporationID: 10 }],
    miners: [{ stationID: 1, corporationID: 10, capacityM3: 30000 }],
    minerals: [{ typeID: 40, name: "Megacyte", shortfall: 1000000, burnPerDay: 1000 }] }] };
  const result = planMining(policy, {}, { ores: [ore], station: () => ({ systemID: 1 }),
    portion: () => ({ portionSize: 100, perPortion: new Map([[40, 20]]) }) });
  assert.equal(result.shortages.length, 1);
  assert.equal(result.shortages[0].shortage, 5600);
  assert.ok(result.shortages[0].shortage * ore.volume <= 3 * 30000);
});

test("every faction asks for a small minimum of each ice product alongside pirate recipe demand", () => {
  const ids = [16272, 16273, 16274, 16275, 17887, 17888, 17889];
  const goods = [1, 2, 3, 4].map(typeID => ({ typeID, name: `ice-${typeID}`, priceAnchor: 1 }));
  const factions = [500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020];
  const policy = { revision: 2, config: { iceProductMinimum: 100 }, factions: factions.map(factionID => ({ factionID,
    bases: [{ stationID: factionID }], miners: [{ stationID: factionID, corporationID: factionID }],
    materials: ids.map(typeID => ({ typeID, covered: 0, need: 0, needShortfall: 0 })) })) };
  const demand = createPirateIceDemand({ station: stationID => ({ systemID: stationID }), employer: () => null,
    isIceProduct: id => ids.includes(id), iceProducts: () => ids, name: String,
    rawIce: () => ({ home: goods, all: goods }),
    portion: id => ({ portionSize: 1, perPortion: new Map([[16272, 100], [16273, 50], [16275, 1], [ids[[2, 4, 5, 6][id - 1]], 200]]) }),
  });
  const rows = demand.shortages(policy, []);
  for (const factionID of factions) {
    const own = rows.filter(row => row.factionID === factionID);
    assert.ok(own.length > 0, `faction ${factionID} needs ice`);
    assert.ok(own.every(row => row.requiredIceSupply), "minimum-stock orders carry their specific cross-space permission");
    const made = new Map();
    for (const row of own) for (const [typeID, amount] of demandFixturePortion(row.oreTypeID)) made.set(typeID,
      (made.get(typeID) || 0) + amount * row.shortage);
    for (const id of ids) assert.ok(made.get(id) >= 100, `${factionID}:${id} has its minimum covered`);
  }
  function demandFixturePortion(id) {
    return new Map([[16272, 100], [16273, 50], [16275, 1], [ids[[2, 4, 5, 6][id - 1]], 200]]);
  }
});

test("required ice uses cross-space source hints while recipe-only orders retain their existing hints", () => {
  const goods = [1, 2].map(typeID => ({ typeID, name: `ice-${typeID}`, priceAnchor: typeID }));
  const faction = { factionID: 500020, bases: [{ stationID: 1 }],
    miners: [{ stationID: 1, corporationID: 10, iceTypeIDs: [1], requiredIceTypeIDs: [2] }],
    materials: [{ typeID: 16272, covered: 0, needShortfall: 100 }] };
  const demand = createPirateIceDemand({ station: () => ({ systemID: 1 }), employer: () => null,
    isIceProduct: id => id === 16272, iceProducts: () => [16272], name: String,
    rawIce: () => ({ home: goods, all: goods }),
    portion: () => ({ portionSize: 1, perPortion: new Map([[16272, 1]]) }) });
  const required = demand.shortages({ config: { iceProductMinimum: 100 }, factions: [faction] });
  assert.equal(required[0].oreTypeID, 2);
  assert.equal(required[0].requiredIceSupply, true);
  faction.materials[0].covered = 100;
  const recipe = demand.shortages({ config: { iceProductMinimum: 100 }, factions: [faction] });
  assert.equal(recipe[0].oreTypeID, 1);
  assert.equal(recipe[0].requiredIceSupply, false);
});

test("required-ice permission survives demand creation and durable mission creation without authorizing ore", () => {
  const demand = require("../src/space/npc/ambientTraffic/livingEconomyMiningDemand");
  const state = { miningDemands: {}, metrics: {} };
  const shortage = { corporationID: 10, factionID: 500001, stationID: 1, systemID: 1, resourceFamily: "ice",
    oreTypeID: 16265, shortage: 100, requiredIceSupply: true };
  demand.raiseStockDemands(state, { shortages: [shortage] }, 1000);
  demand.raiseStockDemands(state, { shortages: [shortage] }, 601001);
  const row = Object.values(state.miningDemands)[0];
  assert.ok(row); assert.equal(row.requiredIceSupply, true);
  const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
  const stored = [], authority = createMiningMissionAuthority({ store: { listMissions: () => stored,
    saveMission: mission => { stored.push(structuredClone(mission)); return { success: true }; } } });
  const ice = authority.requestMission({ ...row, typeID: row.oreTypeID, reason: "operator-request", nowMs: 1000 });
  assert.equal(ice.success, true); assert.equal(ice.data.requiredIceSupply, true);
  assert.equal(stored[0].requiredIceSupply, true);
  const ore = authority.requestMission({ ...row, typeID: 1230, resourceFamily: "ore", reason: "operator-request", nowMs: 1001 });
  assert.equal(ore.success, true); assert.equal(ore.data.requiredIceSupply, false);
});

test("factory-blocked ore goes first, keeps the original block age and admits exactly two open orders", () => {
  const demand = require("../src/space/npc/ambientTraffic/livingEconomyMiningDemand");
  const state = { miningDemands: { "10:19": { demandID: "10:19", status: "open", requestedUnits: 5600 } }, metrics: {} };
  const rare = { corporationID: 10, factionID: 500004, stationID: 1, systemID: 1, resourceFamily: "ore",
    oreTypeID: 19, shortage: 5600, factoryShortfall: 3000, factoryOreUnits: 15000, blockedSinceMs: 123 };
  const common = { ...rare, oreTypeID: 1230, shortage: 60000, factoryShortfall: 0 };
  assert.equal(demand.raiseStockDemands(state, { shortages: [common, rare], maxDemandsPerPulse: 1 }, 1000000).raised, 1);
  assert.equal(state.miningDemands["10:19:factory-2"].requestedUnits, 5600);
  assert.equal(state.miningDemands["10:19:factory-2"].blockedSinceMs, 123);
  assert.equal(state.miningDemands["10:1230"], undefined, "factory demand precedes an older/larger common-ore watch");
  demand.raiseStockDemands(state, { shortages: [rare], maxDemandsPerPulse: 4 }, 1001000);
  assert.equal(Object.values(state.miningDemands).filter(row => row.status === "open").length, 2);
});

test("distinct factory order slots receive distinct missions while replay still deduplicates each slot", () => {
  const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
  const rows = new Map(), store = { listMissions: () => [...rows.values()],
    saveMission: m => { rows.set(m.missionID, structuredClone(m)); return { success: true }; } };
  const authority = createMiningMissionAuthority({ store });
  const request = { corporationID: 10, stationID: 1, typeID: 19, resourceFamily: "ore", requestedUnits: 5600,
    reason: "manufacturing-material-requirement", nowMs: 1000, demandID: "10:19" };
  const first = authority.requestMission(request), second = authority.requestMission({ ...request, demandID: "10:19:factory-2" });
  assert.equal(first.success, true); assert.equal(second.success, true);
  assert.notEqual(first.data.missionID, second.data.missionID);
  assert.equal(authority.requestMission(request).data.missionID, first.data.missionID);
  assert.equal(rows.size, 2);
});

test("a blocked factory keeps its clock while rows rotate, then clears it when its input is covered", () => {
  const { buildPlan } = require("../src/space/npc/ambientTraffic/livingStockProductionInputs");
  const state = {}, station = id => ({ stationID: id, systemID: id, corporationID: 98190101 });
  const needs = [1, 2].map(id => ({ station: station(id), good: { typeID: 100 + id }, score: 1,
    inputs: [{ typeID: 40, quantity: 100, availableForCandidate: 0 }] }));
  const deps = { needs, stations: needs.map(n => n.station), maxRows: 1, stockMap: new Map(),
    getStockRow: () => ({ quantity: 0 }) };
  const first = buildPlan(state, deps, 1000);
  assert.equal(first.rows.length, 1);
  assert.equal(Object.keys(state.stockInputWatch).length, 2, "the clock owner retains both evaluated candidates");
  const second = buildPlan(state, deps, 2000);
  assert.notEqual(first.rows[0].stationID, second.rows[0].stationID);
  assert.equal(second.rows[0].blockedInputsSinceMs, 1000);
  needs.forEach(n => { n.inputs[0].availableForCandidate = 100; });
  buildPlan(state, deps, 3000);
  assert.deepEqual(state.stockInputWatch, {});
});

// b23 O9: empire Nocxium. Dark Ochre is cheapest; when its order is cooling
// down after failures the next legal ore is ordered, and when all are, wait.
function nocxium(inOreBackoff) {
  const ores = [[1232, "Dark Ochre", 1], [21, "Hedbergite", 2], [1231, "Hemorphite", 3], [1226, "Jaspet", 4]]
    .map(([typeID, name, priceAnchor]) => ({ typeID, name, volume: 8, priceAnchor }));
  const policy = { revision: 2, factions: [{ factionID: 500001, bases: [{ stationID: 1, corporationID: 10 }],
    miners: [{ stationID: 1, corporationID: 10, capacityM3: 30000 }],
    minerals: [{ typeID: 38, name: "Nocxium", shortfall: 1000, burnPerDay: 1000 }] }] };
  return planMining(policy, {}, { ores, station: () => ({ systemID: 1 }),
    portion: () => ({ portionSize: 100, perPortion: new Map([[38, 10]]) }),
    ...(inOreBackoff ? { inOreBackoff } : {}) });
}

test("a reserve mineral whose cheapest ore is cooling down orders the next legal ore", () => {
  const asked = [];
  const result = nocxium((corporationID, oreTypeID) => { asked.push([corporationID, oreTypeID]); return oreTypeID === 1232; });
  assert.deepEqual(result.shortages.map(row => [row.corporationID, row.oreTypeID, row.mineralTypeID]), [[10, 21, 38]]);
  assert.deepEqual(asked, [[10, 1232], [10, 21]]);
  assert.deepEqual(result.blockers, []);
});

test("a reserve mineral waits when every legal ore is cooling down, and is unchanged without backoff", () => {
  const waiting = nocxium(() => true);
  assert.deepEqual(waiting.shortages, []);
  assert.deepEqual(waiting.blockers, [], "a wait is not a NO_LEGAL_MINERAL_ORE blocker");
  assert.deepEqual(nocxium().shortages.map(row => row.oreTypeID), [1232]);
  assert.deepEqual(nocxium(() => false).shortages, nocxium().shortages);
});
