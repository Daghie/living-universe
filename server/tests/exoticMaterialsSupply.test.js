"use strict";
require("./helpers/isolatedGameStore");
// #261/#262: consumer-driven lane demand, the pulse stage end to end on a real
// faction pool, the X5 premium cap and the X9 wreck salvage repair.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const stage = require("../src/_secondary/exoticMaterials/exoticStage");
const premium = require("../src/_secondary/exoticMaterials/premiumCap");
const { createExoticIndustry } = require("../src/_secondary/exoticMaterials/exoticIndustry");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
const monitor = require("../src/_secondary/exoticMaterials/exoticMonitor");
const salvager = require("../src/space/modules/salvagerRuntime");

const HOUR = 3_600_000;
const ids = new Map();
exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const catalog = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const MECHANICAL = ids.get("Datacore - Mechanical Engineering");
const ELECTRONIC = ids.get("Datacore - Electronic Engineering");
// Hammerhead II (2185) is invented from a T1 blueprint in this synthetic data.
const index = invention.createInventionIndex({
  definitions: [
    { blueprintTypeID: 1, activities: { invention: { time: 60, materials: [{ typeID: MECHANICAL, quantity: 1 }, { typeID: ELECTRONIC, quantity: 1 }],
      products: [{ typeID: 2, quantity: 10, probability: 0.34 }] } } },
    { blueprintTypeID: 2, activities: { manufacturing: { products: [{ typeID: 2185, quantity: 1 }] } } },
  ],
  isDatacore: typeID => catalog.datacores.some(row => row.typeID === typeID),
});
const GILA = 17715, WORM = 17930, DRAMIEL = 17932, ROUTER = 31360;
const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
const exoticIndustry = createExoticIndustry({ getCatalog: () => catalog, getIndex: () => index,
  getEmployer: employers.getEmployer, goods });
const empire = employers.EMPLOYERS.find(e => !e.pirate);

function usageOf(map, rosters = {}) {
  return { state: "available", has: (f, t) => map.get(f)?.has(t) || false,
    assignedHulls: (f, t) => map.get(f)?.get(t) || 0, roster: f => rosters[f] || 0 };
}

test("lane demand follows what the faction's own pilots fly", () => {
  const usage = usageOf(new Map([
    [500010, new Map([[GILA, 3], [DRAMIEL, 1], [2185, 1]])],
    [empire.factionID, new Map([[ROUTER, 1]])],
  ]));
  const demand = stage.createExoticDemand({ catalog, index, usage, goods });
  const net = demand(500010, "ownIngredient");
  assert.deepEqual([...net.weights], [[83469, 180]], "three Gilas x 60 own NET; another pirate's Dramiel adds nothing");
  assert.equal(net.lotFloor, 60);
  const cores = demand(500010, "datacore");
  assert.equal(cores.weights.get(ids.get("Datacore - Caldari Starship Engineering")) || 0, 0,
    "pirate hulls are built like T1 and use no research datacores");
  assert.ok(cores.weights.get(MECHANICAL) > 0, "Hammerhead II invention datacores");
  assert.equal(demand(500010, "decryptor").weights.size, 8);
  assert.equal(demand(empire.factionID, "datacore").weights.size, 0, "no advanced consumer, no datacores");
  assert.equal(demand(empire.factionID, "decryptor").weights.size, 0);
  assert.equal(demand(empire.factionID, "ownIngredient").weights.size, 0);
  const loot = demand(empire.factionID, "relicLoot");
  assert.ok(loot.weights.get(25594) > 0, "an Ancillary Current Router user needs Tangled Power Conduit");
  assert.equal(demand(500010, "relicLoot").weights.size, 0);
  assert.equal(demand(500010, "ownIngredient").weights.has(83467), false, "never another pirate's NET");
});

function stagePool() {
  const rows = new Map();
  const read = id => {
    if (rows.has(id)) return structuredClone(rows.get(id));
    if (id.lastIndexOf("/") > 0) return null;
    const children = [...rows].filter(([k]) => k.startsWith(`${id}/`));
    return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), structuredClone(v)])) : null;
  };
  const authorize = (employer, stationID) => (employer.corporationID === guristas.corporationID && stationID === 60012568) ||
    (employer.corporationID === empire.corporationID && stationID === 60003760);
  const pool = createFactionResources({ read, write: (id, v) => { rows.set(id, structuredClone(v)); return true; },
    remove: id => { rows.delete(id); return true; }, flush: () => {}, authorize });
  const access = { active: () => true, authorize,
    productionStations: () => [
      { factionID: 500010, corporationID: guristas.corporationID, stationID: 60012571, kind: "factory" },
      { factionID: 500010, corporationID: guristas.corporationID, stationID: 60012568, kind: "headquarters" },
      { factionID: empire.factionID, corporationID: empire.corporationID, stationID: 60003760, kind: "headquarters" },
    ] };
  return { pool, ledger: { factionResources: pool, factionAccess: access } };
}

test("the pulse stage accrues a pirate's own NET at its headquarters, online time only", () => {
  const { pool, ledger } = stagePool();
  const usage = usageOf(new Map([[500010, new Map([[GILA, 2]])]]), { 500010: 1000 });
  const context = { catalog, index, employers: employers.EMPLOYERS, goods };
  let wall = 1_000_000;
  for (let hour = 0; hour <= 24; hour += 1) {
    // The usage clock is advanced by the mineral-reserve stage; emulate one online hour.
    pool.advanceUsageClock(wall);
    for (let minute = 1; minute <= 60 && hour > 0; minute += 1) pool.advanceUsageClock(wall + minute * 60_000);
    wall += HOUR;
    stage.run({ ledger, usage, nowMs: wall, ...context });
  }
  assert.equal(pool.available(500010, 83469, 60012568), 24, "24 own NET per online day at the HQ");
  assert.equal(pool.available(500010, 83469, 60012571), 0, "the extra factory receives NET only by freight");
  const status = stage.getStatus();
  assert.ok(status.lanes.some(row => row.factionID === 500010 && row.lane === "ownIngredient"));
  const summary = monitor.summarize({ industryInventionSucceeded: 2 }, pool.snapshot());
  assert.equal(summary.invention.succeeded, 2);
  const lane = summary.lanes.find(row => row.factionID === 500010 && row.lane === "ownIngredient");
  assert.equal(lane.generated, 24);
  assert.equal(lane.stationID, 60012568);
  assert.equal(summary.quarantined, 0);
  // Empires have no pilots in this roster: nothing accrues for them.
  assert.equal(summary.lanes.filter(row => row.factionID === empire.factionID).reduce((s, r) => s + r.generated, 0), 0);
});

test("X5 premium cap: 10% of doctrine slots plus one spare; replacements always pass", () => {
  assert.equal(premium.premiumCap(1000), 100);
  assert.equal(premium.premiumCap(9), 0);
  assert.equal(premium.premiumCap(0), 0);
  const ids = exoticIndustry.premiumIDs();
  assert.ok(ids.has(GILA) && ids.has(17720 /* Cynabal */), "pirate hulls are premium");
  assert.ok(!ids.has(2185), "a T2 drone is not a hull");
  const usage = usageOf(new Map([[500010, new Map([[GILA, 9], [WORM, 1]])]]), { 500010: 100 });
  const measured = premium.measure(usage, 500010, ids);
  assert.deepEqual([measured.slots, measured.assigned, measured.cap, measured.over], [100, 10, 10, 0]);
  // Owner decision 4 Oct 2026: the one spare sits on top of the 10%, so the cap
  // refuses speculative stock only ABOVE it (was: at it).
  const over = premium.measure(usageOf(new Map([[500010, new Map([[GILA, 10], [WORM, 1]])]]), { 500010: 100 }), 500010, ids);
  assert.deepEqual([over.assigned, over.cap, over.over], [11, 10, 1]);
  assert.equal(premium.mayStartPremiumHull({ demandDriven: false, measurement: over, spares: 0 }).reason, "PREMIUM_CAP_REACHED");
  const under = { ...measured, assigned: 9 };
  assert.equal(premium.mayStartPremiumHull({ demandDriven: false, measurement: under, spares: 0 }).allowed, true);
  assert.equal(premium.mayStartPremiumHull({ demandDriven: false, measurement: under, spares: 1 }).reason, "PREMIUM_SPARE_HELD");
  assert.equal(premium.mayStartPremiumHull({ demandDriven: true, measurement: { ...measured, assigned: 50 }, spares: 3 }).allowed, true,
    "owner rule: a pilot's current fit is always replaced");
  assert.equal(premium.mayStartPremiumHull({ demandDriven: false, measurement: premium.measure(null, 1, ids) }).allowed, false);
  // Through the industry gate: a speculative Gila line at an over-cap faction waits.
  const overUsage = usageOf(new Map([[500010, new Map([[GILA, 10], [WORM, 1]])]]), { 500010: 100 });
  const gate = exoticIndustry.premiumGate({ good: { typeID: GILA }, demandDriven: false,
    station: { corporationID: guristas.corporationID, pilotProductionUsage: overUsage } }, 0);
  assert.equal(gate.reason, "PREMIUM_CAP_REACHED");
  assert.equal(exoticIndustry.premiumGate({ good: { typeID: 2185 }, station: {} }, 0).allowed, true);
});

test("X9: wreck salvage can now yield Tangled Power Conduit and Defective Current Pump", () => {
  const pools = salvager._testing.SALVAGE_POOLS_BY_FACTION;
  const has = (faction, typeID) => pools[faction].some(entry => entry.typeID === typeID && !entry.minSize);
  assert.ok(has("blood", 25592) && has("sansha", 25592), "Defective Current Pump from Blood Raider and Sansha wrecks");
  assert.ok(has("guristas", 25594) && has("serpentis", 25594), "Tangled Power Conduit from Guristas and Serpentis wrecks");
  // Drive the real reward roll until both appear for a small wreck of each faction.
  const seen = new Set();
  for (const [name, faction] of [["Guristas Pithi Wreck", "guristas"], ["Corpii Wreck", "blood"]]) {
    let state = 1;
    const random = () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
    for (let roll = 0; roll < 400; roll += 1) {
      for (const entry of salvager._testing.buildSalvageRewardEntries({ kind: "wreck", itemID: 1, itemName: name },
        { itemRecord: { itemName: name }, callbacks: { random } })) seen.add(entry.itemType);
    }
    assert.equal(salvager._testing.classifyWreckFaction({ itemName: name }, { itemName: name }), faction);
  }
  assert.ok(seen.has(25594), "Tangled Power Conduit dropped");
  assert.ok(seen.has(25592), "Defective Current Pump dropped");
});
