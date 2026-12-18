"use strict";

require("./helpers/testEnv")();

// Hold profile of a hull (playerCorporations/ships/holdProfile; specialized haulers phase 1).
// Fake eve.js functions stand in for liveFittingState, the special hold
// registry and the mining holds; test/realData.test.js checks the real ones.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createHoldProfile } = require("../src/_secondary/playerCorporations/ships/holdProfile");

const GALLENTE_HAULER = 3340;
const MINMATAR_HAULER = 3341;
const TRITANIUM = 34;
const VELDSPAR = 1230;
const ICE = 16262;
const PACKAGE = 9999;
const KRYOS = 1001;
const MIASMOS = 1002;
const TAYRA = 1003;
const FUEL_ONLY_HULL = 1004;
const BADGER = 1005;

const DEFINITIONS = [
  { key: "ice", flagID: 181, attributeIDs: [1], managedBy: "mining" },
  { key: "mineral", flagID: 136, attributeIDs: [1558], accepts: "mineral" },
  { key: "generalMining", flagID: 134, attributeIDs: [1556], managedBy: "mining" },
  { key: "fuel", flagID: 133, attributeIDs: [1549], managedBy: "fuel" },
];

// Hull -> base m3 per hold; each Gallente Hauler level adds 10% to special holds.
const HULLS = {
  [KRYOS]: { cargo: 550, 136: 50000, 181: 30000, skill: GALLENTE_HAULER },
  [MIASMOS]: { cargo: 550, 134: 42000, skill: GALLENTE_HAULER },
  [TAYRA]: { cargo: 7300, skill: GALLENTE_HAULER },
  [BADGER]: { cargo: 3900, skill: GALLENTE_HAULER },
  [FUEL_ONLY_HULL]: { cargo: 0, 133: 9000, skill: GALLENTE_HAULER },
};
const RESOURCE_KEY = { 134: "generalMiningHoldCapacity", 181: "iceHoldCapacity" };

function fakeDeps(overrides = {}) {
  const calls = [];
  return {
    calls,
    buildShipResourceState: (charID, ship, options) => {
      calls.push({ charID, ship, options });
      const hull = HULLS[ship.typeID];
      const level = options.skillMap.has(GALLENTE_HAULER) ? options.skillMap.get(GALLENTE_HAULER).skillLevel : 0;
      const factor = 1 + 0.1 * level;
      const state = { cargoCapacity: hull.cargo, attributes: {} };
      for (const flagID of [133, 134, 136, 181]) {
        if (!hull[flagID]) continue;
        const value = flagID === 133 ? hull[flagID] : hull[flagID] * factor;
        if (RESOURCE_KEY[flagID]) state[RESOURCE_KEY[flagID]] = value;
        if (flagID === 136) state.attributes[1558] = value;
        if (flagID === 133) state.attributes[1549] = value;
      }
      return state;
    },
    holdDefinitions: DEFINITIONS,
    specialHoldCapacity: (state, hullTypeID, flagID) => (flagID === 136 ? state.attributes[1558] || 0 : 0),
    miningHoldCapacity: (state, flagID) => state[RESOURCE_KEY[flagID]] || 0,
    fleetHangarCapacity: () => 0,
    isSpecialHoldItemAllowed: (typeID, flagID) => (flagID === 136 ? typeID === TRITANIUM : null),
    isMiningHoldItemAllowed: (typeID, flagID) => (flagID === 181 ? typeID === ICE : [VELDSPAR, ICE].includes(typeID)),
    requiredSkillsOf: (hullTypeID) => [HULLS[hullTypeID].skill],
    typeOf: (typeID) => (HULLS[typeID] ? { capacity: HULLS[typeID].cargo, name: `hull ${typeID}` } : null),
    log: { warn() {}, info() {} },
    ...overrides,
  };
}

const NO_SKILLS = new Map();

test("a Kryos takes tritanium into the mineral hold, the overflow into cargo, and the rest is left", () => {
  const profile = createHoldProfile(fakeDeps());
  const holds = profile.holdsOf(KRYOS, NO_SKILLS);
  const result = profile.fill(holds, [{ typeID: TRITANIUM, quantity: 6000000, unitVolume: 0.01 }]);
  assert.deepEqual(result.carried.map((row) => [row.key, row.flagID, row.quantity]), [
    ["mineral", 136, 5000000],
    ["cargo", 5, 55000],
  ]);
  assert.equal(result.m3, 50550);
  assert.deepEqual(result.left, [{ typeID: TRITANIUM, quantity: 945000 }]);
});

test("a Miasmos takes ore and ice into its mining hold", () => {
  const profile = createHoldProfile(fakeDeps());
  const holds = profile.holdsOf(MIASMOS, NO_SKILLS);
  assert.deepEqual(holds.map((hold) => [hold.key, hold.m3]), [["generalMining", 42000], ["cargo", 550]]);
  const ore = profile.fill(holds, [{ typeID: VELDSPAR, quantity: 100, unitVolume: 0.1 }]);
  assert.deepEqual(ore.carried.map((row) => [row.key, row.quantity]), [["generalMining", 100]]);
  const ice = profile.fill(holds, [{ typeID: ICE, quantity: 4000, unitVolume: 10 }]);
  assert.deepEqual(ice.carried.map((row) => [row.key, row.quantity]), [["generalMining", 4000]]);
  assert.deepEqual(profile.holdsFor(VELDSPAR), [134, 5, 155]);
  assert.deepEqual(profile.holdsFor(TRITANIUM), [136, 5, 155]);
});

test("a courier package goes only into cargo: a Kryos carries nothing, a Tayra carries it", () => {
  const profile = createHoldProfile(fakeDeps());
  const load = [{ typeID: PACKAGE, quantity: 1, unitVolume: 6000, packageOnly: true }];
  const kryos = profile.fill(profile.holdsOf(KRYOS, NO_SKILLS), load);
  assert.deepEqual(kryos.carried, []);
  assert.equal(kryos.m3, 0);
  assert.deepEqual(kryos.left, [{ typeID: PACKAGE, quantity: 1 }]);
  const tayra = profile.fill(profile.holdsOf(TAYRA, NO_SKILLS), load);
  assert.deepEqual(tayra.carried.map((row) => [row.key, row.flagID, row.quantity]), [["cargo", 5, 1]]);
  assert.equal(tayra.m3, 6000);
  assert.deepEqual(profile.holdsFor(PACKAGE, { packageOnly: true }), [5]);
});

test("holdsOf lists special holds by flag, then cargo, then the fleet hangar, and leaves zero holds out", () => {
  const profile = createHoldProfile(fakeDeps({ fleetHangarCapacity: () => 50000 }));
  assert.deepEqual(profile.holdsOf(KRYOS, NO_SKILLS).map((hold) => [hold.key, hold.flagID, hold.m3]), [
    ["mineral", 136, 50000], ["ice", 181, 30000], ["cargo", 5, 550], ["fleetHangar", 155, 50000],
  ]);
  // No special holds, no fleet hangar; the fuel bay is never used for hauling.
  const plain = createHoldProfile(fakeDeps());
  assert.deepEqual(plain.holdsOf(TAYRA, NO_SKILLS), [{ key: "cargo", flagID: 5, m3: 7300 }]);
  assert.deepEqual(plain.holdsOf(FUEL_ONLY_HULL, NO_SKILLS), []);
  // The skills' bonus reaches the special holds.
  assert.deepEqual(plain.holdsOf(KRYOS, new Map([[GALLENTE_HAULER, 5]])).map((hold) => hold.m3), [75000, 45000, 550]);
  assert.ok(Object.isFrozen(plain.holdsOf(KRYOS, NO_SKILLS)));
});

test("holds are cached per hull and the levels of its required skills only", () => {
  const deps = fakeDeps();
  const profile = createHoldProfile(deps);
  profile.holdsOf(KRYOS, new Map([[GALLENTE_HAULER, 3]]));
  profile.holdsOf(KRYOS, new Map([[GALLENTE_HAULER, 3], [MINMATAR_HAULER, 5]]));
  assert.equal(deps.calls.length, 1, "an unrelated skill reuses the cache");
  profile.holdsOf(KRYOS, new Map([[GALLENTE_HAULER, 4]]));
  assert.equal(deps.calls.length, 2, "a level of its own skill does not");
  const call = deps.calls[0];
  assert.deepEqual(call.ship, { itemID: 0, typeID: KRYOS, ownerID: 0, flagID: 4, locationID: 0 });
  assert.deepEqual(call.options.fittedItems, []);
});

test("missing eve.js parts degrade: cargo from the type only, special holds accept nothing, and nothing throws", () => {
  const warnings = [];
  const log = { warn: (message) => warnings.push(message), info() {} };
  const bare = createHoldProfile(fakeDeps({ buildShipResourceState: null, log }));
  assert.equal(bare.available, false);
  assert.deepEqual(bare.holdsOf(KRYOS, NO_SKILLS), [{ key: "cargo", flagID: 5, m3: 550 }]);
  assert.deepEqual(createHoldProfile({}).holdsOf(KRYOS, NO_SKILLS), []);

  const throwing = createHoldProfile(fakeDeps({
    buildShipResourceState: () => { throw new Error("boom"); },
    log,
  }));
  assert.deepEqual(throwing.holdsOf(TAYRA, NO_SKILLS), [{ key: "cargo", flagID: 5, m3: 7300 }]);
  assert.ok(warnings.some((message) => message.includes("boom")));

  // Capacity functions missing: the definition's first attribute is read.
  const noCapacity = createHoldProfile(fakeDeps({ specialHoldCapacity: null, miningHoldCapacity: null, log }));
  assert.deepEqual(noCapacity.holdsOf(KRYOS, NO_SKILLS).map((hold) => hold.key), ["mineral", "cargo"]);

  // Accept checks missing: special holds take nothing, with one warning each.
  warnings.length = 0;
  const noChecks = createHoldProfile(fakeDeps({ isSpecialHoldItemAllowed: null, isMiningHoldItemAllowed: null, log }));
  assert.equal(noChecks.accepts(TRITANIUM, 136), false);
  assert.equal(noChecks.accepts(ICE, 181), false);
  assert.equal(noChecks.accepts(ICE, 134), false);
  assert.equal(noChecks.accepts(TRITANIUM, 5), true);
  assert.equal(warnings.length, 2);
  assert.equal(noChecks.accepts(TRITANIUM, 999), false, "an unknown hold takes nothing");
});

test("a line without a unit volume is carried whole into its first accepting hold", () => {
  const profile = createHoldProfile(fakeDeps());
  const result = profile.fill(profile.holdsOf(KRYOS, NO_SKILLS), [{ typeID: TRITANIUM, quantity: 7, unitVolume: 0 }]);
  assert.deepEqual(result.carried.map((row) => [row.key, row.quantity]), [["mineral", 7]]);
  assert.equal(result.m3, 0);
  assert.deepEqual(result.left, []);
});

test("an earlier line's overflow does not take the cargo a later cargo-only line needs", () => {
  const profile = createHoldProfile(fakeDeps());
  const holds = profile.holdsOf(KRYOS, NO_SKILLS);
  const result = profile.fill(holds, [
    { typeID: TRITANIUM, quantity: 5010000, unitVolume: 0.01 },
    { typeID: PACKAGE, quantity: 1, unitVolume: 500, packageOnly: true },
  ]);
  assert.deepEqual(result.carried.map((row) => [row.typeID, row.key, row.quantity]), [
    [TRITANIUM, "mineral", 5000000],
    [PACKAGE, "cargo", 1],
    [TRITANIUM, "cargo", 5000],
  ]);
  assert.equal(result.m3, 50550);
  assert.deepEqual(result.left, [{ typeID: TRITANIUM, quantity: 5000 }]);
  // The same lines the other way round give the same result, left in load order.
  const reversed = profile.fill(holds, [
    { typeID: PACKAGE, quantity: 1, unitVolume: 500, packageOnly: true },
    { typeID: TRITANIUM, quantity: 5010000, unitVolume: 0.01 },
  ]);
  assert.equal(reversed.m3, 50550);
  assert.deepEqual(reversed.left, [{ typeID: TRITANIUM, quantity: 5000 }]);
});

test("a failed state build and a failed accept check are not cached", () => {
  let builds = 0;
  const real = fakeDeps().buildShipResourceState;
  const profile = createHoldProfile(fakeDeps({
    buildShipResourceState: (...args) => {
      builds += 1;
      if (builds === 1) throw new Error("not ready");
      return real(...args);
    },
  }));
  assert.deepEqual(profile.holdsOf(KRYOS, NO_SKILLS).map((hold) => hold.key), ["cargo"]);
  assert.deepEqual(profile.holdsOf(KRYOS, NO_SKILLS).map((hold) => hold.key), ["mineral", "ice", "cargo"]);
  assert.equal(builds, 2);

  let checks = 0;
  const flaky = createHoldProfile(fakeDeps({
    isSpecialHoldItemAllowed: (typeID, flagID) => {
      checks += 1;
      if (checks === 1) throw new Error("not ready");
      return flagID === 136 ? typeID === TRITANIUM : null;
    },
  }));
  assert.equal(flaky.accepts(TRITANIUM, 136), false);
  assert.equal(flaky.accepts(TRITANIUM, 136), true);
});

test("without a required skills list the cache keys on every skill of the pilot", () => {
  for (const requiredSkillsOf of [null, () => null, () => { throw new Error("no list"); }, () => ({ not: "an array" })]) {
    const profile = createHoldProfile(fakeDeps({ requiredSkillsOf }));
    assert.equal(profile.holdsOf(KRYOS, new Map([[GALLENTE_HAULER, 0]])).find((hold) => hold.key === "mineral").m3, 50000);
    assert.equal(profile.holdsOf(KRYOS, new Map([[GALLENTE_HAULER, 5]])).find((hold) => hold.key === "mineral").m3, 75000);
  }
});

test("levels may be a plain object or an iterable of pairs, and nothing else makes holdsOf throw", () => {
  const profile = createHoldProfile(fakeDeps());
  const mineral = (levels) => profile.holdsOf(KRYOS, levels).find((hold) => hold.key === "mineral").m3;
  assert.equal(mineral({ [GALLENTE_HAULER]: 5 }), 75000);
  assert.equal(mineral([[GALLENTE_HAULER, 5]]), 75000);
  assert.equal(mineral(undefined), 50000);
  assert.equal(mineral(null), 50000);
  assert.equal(mineral(42), 50000);
  assert.equal(mineral("text"), 50000);
  assert.equal(mineral([null, 7, [GALLENTE_HAULER]]), 50000);
});

test("shipFor picks the hull that carries the most, then the smaller hold, and null when none carries any", () => {
  const profile = createHoldProfile(fakeDeps());
  const hulls = [{ hullID: "k", typeID: KRYOS }, { hullID: "t", typeID: TAYRA }, { hullID: "b", typeID: BADGER }];
  const named = (load) => {
    const best = profile.shipFor(hulls, load, NO_SKILLS);
    return best && best.hull.hullID;
  };
  assert.equal(named([{ typeID: PACKAGE, quantity: 1, unitVolume: 6000, packageOnly: true }]), "t");
  assert.equal(named([{ typeID: TRITANIUM, quantity: 6000000, unitVolume: 0.01 }]), "k");
  // Badger and Tayra both carry 3,000 m3: the smaller hold wins.
  const small = profile.shipFor(hulls, [{ typeID: PACKAGE, quantity: 1, unitVolume: 3000, packageOnly: true }], NO_SKILLS);
  assert.deepEqual([small.hull.hullID, small.m3, small.holdM3, small.left.length], ["b", 3000, 3900, 0]);
  assert.equal(named([{ typeID: PACKAGE, quantity: 1, unitVolume: 8000, packageOnly: true }]), null);
  assert.equal(profile.shipFor([], [{ typeID: PACKAGE, quantity: 1, unitVolume: 10, packageOnly: true }], NO_SKILLS), null);
  // A package of no volume still gets a hull: all carry it, the smallest hold wins.
  const empty = profile.shipFor(hulls, [{ typeID: PACKAGE, quantity: 1, unitVolume: 0, packageOnly: true }], NO_SKILLS);
  assert.deepEqual([empty.hull.hullID, empty.m3, empty.carried.length, empty.left.length], ["b", 0, 1, 0]);
});
