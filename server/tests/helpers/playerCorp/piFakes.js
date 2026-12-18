"use strict";

// Fake eve.js PI modules for the PI tests, shaped like the real calls in
// eve.js services/planet (planetStaticData, planetRuntimeStore,
// planetOrbitalState, planetCostCalculator) and the wallets. Numbers are
// eve.js's own where the tests lean on them: CC levels, pin CPU and power,
// head CPU and power, schematic ratios.

const HOUR_TICKS = 36e9;

const PLANET_TYPE = Object.freeze({ BARREN: 2016, TEMPERATE: 11, GAS: 13 });
const P0 = Object.freeze({ MICROORGANISMS: 2073, BASE_METALS: 2267, AQUEOUS: 2268, NOBLE_METALS: 2270, CARBON: 2288, IONIC: 2309, NOBLE_GAS: 2310 });
const P1 = Object.freeze({ REACTIVE_METALS: 2398, PRECIOUS_METALS: 2399, WATER: 3645 });
const P2 = Object.freeze({ MECHANICAL_PARTS: 3689, CONSUMER_ELECTRONICS: 9836 });
const P3 = Object.freeze({ ROBOTICS: 9848, CONSTRUCTION_BLOCKS_HELPER: 9849 });
const P4 = Object.freeze({ BROADCAST_NODE: 2867 });

// Pin types: [typeID, planetTypeID, entity, tier, cpu, power, basePrice]
const PINS = [
  [2524, PLANET_TYPE.BARREN, "command", null, 0, 0, 90000],
  [2848, PLANET_TYPE.BARREN, "ecu", null, 400, 2600, 45000],
  [2544, PLANET_TYPE.BARREN, "spaceport", null, 3600, 700, 900000],
  [2473, PLANET_TYPE.BARREN, "process", "basic", 200, 800, 75000],
  [2474, PLANET_TYPE.BARREN, "process", "advanced", 500, 700, 250000],
  [2475, PLANET_TYPE.BARREN, "process", "highTech", 1100, 400, 525000],
  [2254, PLANET_TYPE.TEMPERATE, "command", null, 0, 0, 90000],
  [3060, PLANET_TYPE.TEMPERATE, "ecu", null, 400, 2600, 45000],
  [2256, PLANET_TYPE.TEMPERATE, "spaceport", null, 3600, 700, 900000],
  [2481, PLANET_TYPE.TEMPERATE, "process", "basic", 200, 800, 75000],
  [2480, PLANET_TYPE.TEMPERATE, "process", "advanced", 500, 700, 250000],
  [2482, PLANET_TYPE.TEMPERATE, "process", "highTech", 1100, 400, 525000],
  [2534, PLANET_TYPE.GAS, "command", null, 0, 0, 90000],
  [3068, PLANET_TYPE.GAS, "ecu", null, 400, 2600, 45000],
  [2543, PLANET_TYPE.GAS, "spaceport", null, 3600, 700, 900000],
  [2492, PLANET_TYPE.GAS, "process", "basic", 200, 800, 75000],
  [2494, PLANET_TYPE.GAS, "process", "advanced", 500, 700, 250000],
];
const PIN_BY_ID = new Map(PINS.map((row) => [row[0], row]));
const basicPins = PINS.filter((row) => row[3] === "basic").map((row) => row[0]);
const advancedPins = PINS.filter((row) => row[3] === "advanced").map((row) => row[0]);
const highTechPins = PINS.filter((row) => row[3] === "highTech").map((row) => row[0]);

const RESOURCES = {
  [PLANET_TYPE.BARREN]: [P0.MICROORGANISMS, P0.BASE_METALS, P0.AQUEOUS, P0.NOBLE_METALS, P0.CARBON],
  [PLANET_TYPE.TEMPERATE]: [P0.MICROORGANISMS, P0.AQUEOUS, P0.CARBON],
  [PLANET_TYPE.GAS]: [P0.AQUEOUS, P0.IONIC, P0.NOBLE_GAS],
};

const SCHEMATICS = [
  { schematicID: 126, name: "Reactive Metals", cycleTime: 1800, pinTypeIDs: basicPins, inputs: [{ typeID: P0.BASE_METALS, quantity: 3000 }], outputs: [{ typeID: P1.REACTIVE_METALS, quantity: 20 }] },
  { schematicID: 127, name: "Precious Metals", cycleTime: 1800, pinTypeIDs: basicPins, inputs: [{ typeID: P0.NOBLE_METALS, quantity: 3000 }], outputs: [{ typeID: P1.PRECIOUS_METALS, quantity: 20 }] },
  { schematicID: 121, name: "Water", cycleTime: 1800, pinTypeIDs: basicPins, inputs: [{ typeID: P0.AQUEOUS, quantity: 3000 }], outputs: [{ typeID: P1.WATER, quantity: 20 }] },
  { schematicID: 73, name: "Mechanical Parts", cycleTime: 3600, pinTypeIDs: advancedPins, inputs: [{ typeID: P1.REACTIVE_METALS, quantity: 40 }, { typeID: P1.PRECIOUS_METALS, quantity: 40 }], outputs: [{ typeID: P2.MECHANICAL_PARTS, quantity: 5 }] },
  { schematicID: 98, name: "Robotics", cycleTime: 3600, pinTypeIDs: advancedPins, inputs: [{ typeID: P2.MECHANICAL_PARTS, quantity: 10 }, { typeID: P2.CONSUMER_ELECTRONICS, quantity: 10 }], outputs: [{ typeID: P3.ROBOTICS, quantity: 3 }] },
  { schematicID: 112, name: "Broadcast Node", cycleTime: 3600, pinTypeIDs: highTechPins, inputs: [{ typeID: P3.ROBOTICS, quantity: 6 }, { typeID: P3.CONSTRUCTION_BLOCKS_HELPER, quantity: 6 }], outputs: [{ typeID: P4.BROADCAST_NODE, quantity: 1 }] },
];

const TIER = new Map([
  ...Object.values(P0).map((id) => [id, 0]),
  ...Object.values(P1).map((id) => [id, 1]),
  ...Object.values(P2).map((id) => [id, 2]),
  ...Object.values(P3).map((id) => [id, 3]),
  ...Object.values(P4).map((id) => [id, 4]),
]);

const CC_LEVELS = Object.freeze({
  0: { powerOutput: 6000, cpuOutput: 1675, upgradeCost: 0 },
  1: { powerOutput: 9000, cpuOutput: 7057, upgradeCost: 580000 },
  2: { powerOutput: 12000, cpuOutput: 12136, upgradeCost: 1510000 },
  3: { powerOutput: 15000, cpuOutput: 17215, upgradeCost: 2710000 },
  4: { powerOutput: 17000, cpuOutput: 21315, upgradeCost: 4210000 },
  5: { powerOutput: 19000, cpuOutput: 25415, upgradeCost: 6310000 },
});

// Synthetic planets (ids nobody could mistake for real ones).
const PLANETS = [
  { kind: "planet", itemID: 40900001, solarSystemID: 30900001, typeID: PLANET_TYPE.BARREN, security: 0.9, itemName: "Test I" },
  { kind: "planet", itemID: 40900002, solarSystemID: 30900001, typeID: PLANET_TYPE.TEMPERATE, security: 0.9, itemName: "Test II" },
  { kind: "planet", itemID: 40900003, solarSystemID: 30900001, typeID: PLANET_TYPE.GAS, security: 0.9, itemName: "Test III" },
  { kind: "moon", itemID: 40900004, solarSystemID: 30900001, typeID: 14, security: 0.9, itemName: "Test I - Moon 1" },
];

function fakePlanetStaticData() {
  return {
    ATTRIBUTE: { EXTRACTOR_HEAD_CPU: 1690, EXTRACTOR_HEAD_POWER: 1691, ECU_DECAY_FACTOR: 1683, ECU_NOISE_FACTOR: 1687 },
    COMMAND_CENTER_INFO_BY_LEVEL: CC_LEVELS,
    getPlanetResourceTypeIDs: (typeID) => [...(RESOURCES[typeID] || [])],
    getAllSchematics: () => SCHEMATICS.map((s) => ({ ...s })),
    getSchematicsByOutputTypeID: (typeID) => SCHEMATICS.filter((s) => s.outputs.some((o) => o.typeID === typeID)),
    getCPUAndPowerForPinType(typeID) {
      const row = PIN_BY_ID.get(typeID);
      return { cpuUsage: row ? row[4] : 0, powerUsage: row ? row[5] : 0, cpuOutput: 0, powerOutput: 0 };
    },
    getTypeBasePrice: (typeID) => (PIN_BY_ID.get(typeID) || [])[6] || 0,
    getCommandCenterUpgradeCost: (from, to) => (CC_LEVELS[to] && CC_LEVELS[from] ? CC_LEVELS[to].upgradeCost - CC_LEVELS[from].upgradeCost : 0),
    getCommodityTier: (typeID) => (TIER.has(typeID) ? TIER.get(typeID) : null),
    getTypeAttribute(typeID, attributeID, fallback) {
      const row = PIN_BY_ID.get(typeID);
      if (row && row[2] === "ecu") {
        if (attributeID === 1690) return 110;
        if (attributeID === 1691) return 550;
        if (attributeID === 1683 || attributeID === 1687) return 0;
      }
      return fallback;
    },
    listPITypeInfos: () => PINS.map(([typeID, planetTypeID, entity, tier]) => ({
      typeID,
      planetRestrictionTypeID: planetTypeID,
      pinEntityType: entity,
      processorTier: tier,
      published: true,
    })),
  };
}

// Every head yields `perHead` units a cycle times the spot's strength; the
// strength is 1 everywhere unless a hotspot list says better.
function fakePlanetRuntimeStore({ perHead = 100, hotspots = [], strengthAt = null, withTesting = false } = {}) {
  const calls = { created: [], estimates: 0, testingCalls: 0 };
  const store = {
    getOrCreatePlanetResources(meta, typeIDs) {
      calls.created.push({ planetID: meta.planetID, typeIDs: [...typeIDs] });
      return { planetID: meta.planetID };
    },
    getResourceLayer: (planetID, resourceTypeID) => ({ resourceTypeID, hotspots }),
    evaluateResourceValueAt: (planetID, resourceTypeID, latitude, longitude) => (strengthAt ? strengthAt(latitude, longitude) : 1),
    estimateProgramResult({ heads, headRadius }) {
      calls.estimates += 1;
      calls.lastRadius = headRadius;
      const strength = heads.length && strengthAt ? strengthAt(heads[0][1], heads[0][2]) : 1;
      return { qtyToDistribute: Math.trunc(perHead * heads.length * strength), cycleTime: 2 * HOUR_TICKS, numCycles: 84 };
    },
  };
  if (withTesting) {
    store._testing = {
      getEcuProgramOutput(pin) {
        calls.testingCalls += 1;
        return pin.qtyPerCycle; // no decay: one cycle's base
      },
    };
  }
  return { store, calls };
}

function fakeReferenceData(rows = PLANETS) {
  return { TABLE: { CELESTIALS: "celestials" }, readStaticRows: (table) => (table === "celestials" ? rows : []) };
}

function fakeWallet({ balance = 1e9 } = {}) {
  const calls = [];
  const keys = new Map();
  const state = { balance, throwNext: false };
  return {
    state,
    calls,
    walletState: {
      async adjustCharacterBalanceAsync(characterID, amount, options = {}) {
        calls.push({ characterID, amount, options });
        if (state.throwNext) {
          state.throwNext = false;
          throw new Error("socket closed");
        }
        if (!options.idempotencyKey) return { success: false, errorMsg: "INVALID_AMOUNT" };
        if (keys.has(options.idempotencyKey)) return { success: true, data: { balance: state.balance, duplicate: true } };
        if (state.balance + amount < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
        state.balance += amount;
        keys.set(options.idempotencyKey, amount);
        return { success: true, data: { balance: state.balance } };
      },
      getCharacterWallet: () => ({ balance: state.balance }),
    },
    charges: () => [...keys.entries()],
  };
}

function memoryRepo() {
  const root = {};
  const parts = (path) => String(path).split("/").filter(Boolean);
  return {
    root,
    read(table, path) {
      let node = root[table];
      for (const part of parts(path)) {
        if (!node || typeof node !== "object" || !(part in node)) return { success: false, errorMsg: "NOT_FOUND" };
        node = node[part];
      }
      return node === undefined ? { success: false } : { success: true, data: JSON.parse(JSON.stringify(node)) };
    },
    write(table, path, value) {
      root[table] = root[table] || {};
      let node = root[table];
      const list = parts(path);
      for (const part of list.slice(0, -1)) {
        node[part] = node[part] || {};
        node = node[part];
      }
      node[list[list.length - 1]] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, path) {
      let node = root[table];
      const list = parts(path);
      for (const part of list.slice(0, -1)) {
        if (!node) return { success: true };
        node = node[part];
      }
      if (node) delete node[list[list.length - 1]];
      return { success: true };
    },
  };
}

module.exports = {
  HOUR_TICKS,
  PLANET_TYPE,
  P0,
  P1,
  P2,
  P3,
  P4,
  PINS,
  PLANETS,
  CC_LEVELS,
  fakePlanetStaticData,
  fakePlanetRuntimeStore,
  fakeReferenceData,
  fakeWallet,
  memoryRepo,
};
