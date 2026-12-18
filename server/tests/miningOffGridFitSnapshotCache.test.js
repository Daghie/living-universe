"use strict";

// #511 (port 261115.2): stock builds a mining module's and a mining drone's
// attributes from a full Dogma fit graph, and the Living Universe asked for the
// same doctrine fit's channels many times per pass and every pass (about 8% of a
// core in the port's profile). With cacheFitSnapshots a service builds a fit's
// channels once per complete input key; without it every call builds, as before.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createMiningOffGridCycleService,
  FIT_SNAPSHOT_CACHE_LIMIT,
  FIT_SNAPSHOT_CACHE_BYTES,
  approxFitSnapshotBytes,
} = require("../src/services/mining/miningOffGridCycle");

const STRIP_MINER = 17482, CRYSTAL = 18036, SHIP = 22544, DRONE = 10246;

function skills(level) {
  return new Map([[3386, { typeID: 3386, effectiveSkillLevel: level, trainedSkillLevel: level, skillLevel: level }]]);
}

function fit(overrides = {}) {
  return {
    shipTypeID: SHIP,
    modules: [{ typeID: STRIP_MINER, quantity: 2 }],
    charges: [{ moduleTypeID: STRIP_MINER, typeID: CRYSTAL, quantityPerModule: 1 }],
    droneBay: [{ typeID: DRONE, quantity: 5 }],
    skillMap: skills(4),
    resourceFamily: "ore",
    ...overrides,
  };
}

function attributeMap(count) {
  const map = {};
  for (let index = 1; index <= count; index += 1) map[index] = index / 7;
  return map;
}

function service(options = {}) {
  const calls = { modules: 0, drones: 0 };
  const heavy = options.heavyAttributes || 0;
  const offGrid = createMiningOffGridCycleService({
    cacheFitSnapshots: options.cache,
    resolveItemByTypeID: (typeID) => ({ typeID, groupID: typeID === STRIP_MINER ? 464 : 1, categoryID: 7 }),
    buildMiningModuleSnapshot({ moduleItem, chargeItem, skillMap }) {
      calls.modules += 1;
      const level = skillMap.get(3386)?.effectiveSkillLevel || 0;
      return { family: "ore", moduleTypeID: moduleItem.typeID, chargeTypeID: chargeItem?.typeID || 0,
        durationMs: 180_000, miningAmountM3: 1000 * (1 + 0.05 * level),
        ...(heavy ? { moduleAttributes: attributeMap(heavy), chargeAttributes: {}, shipModifierAttributes: attributeMap(heavy) } : {}) };
    },
    buildOffGridDroneMiningSnapshots({ droneBay, resourceFamily }) {
      calls.drones += 1;
      return (droneBay || []).map((entry) => ({ family: resourceFamily, drone: true, typeID: entry.typeID,
        durationMs: 60_000, miningAmountM3: 25 * entry.quantity }));
    },
  });
  return { offGrid, calls };
}

test("a kept fit is built once; every call gets its own array with the same snapshots", () => {
  const { offGrid, calls } = service({ cache: true });
  const first = offGrid.buildOffGridYieldSnapshots(fit());
  assert.equal(calls.modules, 2);
  assert.equal(calls.drones, 1);
  for (let pass = 0; pass < 50; pass += 1) {
    const again = offGrid.buildOffGridYieldSnapshots(fit());
    assert.notEqual(again, first, "a fresh array per call");
    assert.deepEqual(again, first);
  }
  // The same fit through the module and drone entry points directly.
  offGrid.buildOffGridModuleSnapshots(fit());
  offGrid.buildOffGridDroneSnapshots(fit());
  assert.equal(calls.modules, 2, "no module snapshot rebuilt");
  assert.equal(calls.drones, 1, "no drone snapshot rebuilt");
  const stats = offGrid.fitSnapshotCacheStats();
  assert.equal(stats.misses, 2);
  assert.equal(stats.hits, 102);
});

test("each input of the fit is part of the key", () => {
  const { offGrid, calls } = service({ cache: true });
  offGrid.buildOffGridYieldSnapshots(fit());
  const variants = [
    fit({ skillMap: skills(5) }),
    fit({ shipTypeID: SHIP + 1 }),
    fit({ modules: [{ typeID: STRIP_MINER, quantity: 3 }] }),
    fit({ charges: [{ moduleTypeID: STRIP_MINER, typeID: CRYSTAL + 1, quantityPerModule: 1 }] }),
    fit({ droneBay: [{ typeID: DRONE, quantity: 2 }] }),
    fit({ resourceFamily: "ice" }),
  ];
  for (const variant of variants) offGrid.buildOffGridYieldSnapshots(variant);
  // modules: base + skill + ship + modules + charges + ice; drones: base + skill + ship + modules
  // (the drones see the fitted modules) + droneBay + ice. A charge change is not a drone key;
  // a drone bay change is not a module key.
  assert.equal(calls.modules, 2 + 2 + 2 + 3 + 2 + 2);
  assert.equal(calls.drones, 1 + 1 + 1 + 1 + 1 + 1);
  const skilled = offGrid.buildOffGridModuleSnapshots(fit({ skillMap: skills(5) }));
  assert.equal(skilled[0].miningAmountM3, 1250, "the skill level reaches the kept snapshot");
});

test("a skill keeps its level key when only trainedSkillLevel or skillLevel is set (as fitGraph reads it)", () => {
  const { offGrid, calls } = service({ cache: true });
  const trained = (level) => new Map([[3386, { typeID: 3386, trainedSkillLevel: level }]]);
  offGrid.buildOffGridModuleSnapshots(fit({ skillMap: trained(3) }));
  offGrid.buildOffGridModuleSnapshots(fit({ skillMap: trained(3) }));
  assert.equal(calls.modules, 2, "same trained level, kept");
  offGrid.buildOffGridModuleSnapshots(fit({ skillMap: trained(5) }));
  assert.equal(calls.modules, 4, "another trained level is another key");
});

test("without cacheFitSnapshots every call builds, as before", () => {
  const { offGrid, calls } = service();
  for (let pass = 0; pass < 3; pass += 1) offGrid.buildOffGridYieldSnapshots(fit());
  assert.equal(calls.modules, 6);
  assert.equal(calls.drones, 3);
  assert.equal(offGrid.fitSnapshotCacheStats(), null, "no counters when the cache is off");
});

test("the cache is bounded", () => {
  const { offGrid } = service({ cache: true });
  for (let index = 0; index <= FIT_SNAPSHOT_CACHE_LIMIT; index += 1) {
    offGrid.buildOffGridModuleSnapshots(fit({ shipTypeID: 1_000_000 + index }));
  }
  const stats = offGrid.fitSnapshotCacheStats();
  assert.equal(stats.clears, 1);
  assert.ok(stats.size <= FIT_SNAPSHOT_CACHE_LIMIT);
});

test("the cache is bounded by the estimated bytes of the snapshots it keeps", () => {
  // 2 modules x (2 x 4000 attributes) x 64 bytes, about 1 MiB per fit: the 20 MiB budget
  // clears long before 512 fits.
  const { offGrid } = service({ cache: true, heavyAttributes: 4000 });
  const perFit = 2 * approxFitSnapshotBytes({ moduleAttributes: attributeMap(4000), shipModifierAttributes: attributeMap(4000) });
  for (let index = 0; index < 40; index += 1) {
    offGrid.buildOffGridModuleSnapshots(fit({ shipTypeID: 2_000_000 + index }));
    assert.ok(offGrid.fitSnapshotCacheStats().bytes <= FIT_SNAPSHOT_CACHE_BYTES);
  }
  const stats = offGrid.fitSnapshotCacheStats();
  assert.ok(stats.clears >= 1, "the byte budget cleared the cache");
  assert.ok(stats.size <= Math.floor(FIT_SNAPSHOT_CACHE_BYTES / perFit));
});
