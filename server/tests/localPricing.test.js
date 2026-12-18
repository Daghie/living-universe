"use strict";

// The Phase 1 price: reference x (1 + freight + risk) x scarcity, kept inside 0.8x-2.0x.
// Pure maths and the pricer's bookkeeping; no world data, no runtime.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  DEFAULT_PARAMS, scarcityFactor, freightShare, riskShare, priceParts,
  nearestSupplierJumps, createLocalPricer,
} = require("../src/_secondary/factionMarkets/localPricing");

// The rule every station used before Phase 1, written out independently of the module.
const legacy = (anchor, target, quantity) => {
  const stockRatio = Math.max(0, Number(quantity || 0) / Math.max(1, target));
  return anchor * Math.max(0.8, Math.min(1.6, 1 + ((1 - stockRatio) * 0.35)));
};

test("with no freight and no risk the price is the old reference x scarcity, to the last bit", () => {
  for (const anchor of [0.01, 4.25, 316, 32768, 1_000_000]) {
    for (const target of [0, 1, 7, 1000, 200_000]) {
      for (const quantity of [0, 1, 5, 80, 1000, 150_000, 10_000_000]) {
        assert.equal(priceParts({ reference: anchor, jumps: 0, band: "highsec", quantity, target }).price,
          legacy(anchor, target, quantity));
        assert.equal(priceParts({ reference: anchor, jumps: null, band: null, quantity, target }).price,
          legacy(anchor, target, quantity));
      }
    }
  }
});

test("the scarcity factor is the existing 0.8-1.6 stock factor", () => {
  assert.equal(scarcityFactor(0, 100), 1.35);
  assert.equal(scarcityFactor(100, 100), 1);
  assert.equal(scarcityFactor(10_000, 100), 0.8);
  assert.equal(scarcityFactor(0, 0), 1.35);
  assert.equal(scarcityFactor(0, -5), 1.35);
  assert.ok(scarcityFactor(-1, 100) <= 1.6);
});

test("price never falls with distance, and rises until the freight cap", () => {
  const price = (jumps) => priceParts({ reference: 100, jumps, band: "highsec", quantity: 1000, target: 1000 }).price;
  let previous = -Infinity;
  for (let jumps = 0; jumps <= 60; jumps += 1) {
    assert.ok(price(jumps) >= previous, `jump ${jumps}`);
    previous = price(jumps);
  }
  assert.ok(price(1) > price(0));
  assert.ok(price(8) > price(7));
  const capJumps = Math.ceil(DEFAULT_PARAMS.freightCap / DEFAULT_PARAMS.freightPerJump);
  assert.equal(price(capJumps), price(capJumps + 25), "flat once capped");
  assert.equal(freightShare(1000), 0, "an unreachable distance carries no freight guess");
  assert.equal(freightShare(-3), 0);
  assert.equal(freightShare(NaN), 0);
});

test("price rises with danger: high-sec < low-sec < null-sec; unknown bands carry none", () => {
  const at = (band) => priceParts({ reference: 100, jumps: 3, band, quantity: 1000, target: 1000 }).price;
  assert.ok(at("highsec") < at("lowsec"));
  assert.ok(at("lowsec") < at("nullsec"));
  assert.equal(at(null), at("highsec"));
  assert.equal(at("wormhole"), at("highsec"));
  assert.equal(riskShare("highsec"), 0);
});

test("the price stays inside 0.8x-2.0x of the reference for any inputs, even absurd settings", () => {
  const wild = { ...DEFAULT_PARAMS, freightPerJump: 5, freightCap: 50, riskLowsec: 9, riskNullsec: 40 };
  for (const params of [DEFAULT_PARAMS, wild]) {
    for (const jumps of [0, 1, 5, 40, 5000]) {
      for (const band of [null, "highsec", "lowsec", "nullsec"]) {
        for (const quantity of [0, 10, 1_000_000_000]) {
          const { price } = priceParts({ reference: 50, jumps, band, quantity, target: 100 }, params);
          assert.ok(price >= 40 - 1e-9 && price <= 100 + 1e-9, `${jumps}/${band}/${quantity}: ${price}`);
        }
      }
    }
  }
  // The worst default case (empty shelf, capped freight, null-sec) is under the cap: the clamp is a guard.
  assert.ok(priceParts({ reference: 100, jumps: 99, band: "nullsec", quantity: 0, target: 100 }).unclamped < 200);
});

test("parts are returned, deterministic and sum into the price", () => {
  const input = { reference: 316, jumps: 4, band: "lowsec", quantity: 250, target: 1000 };
  const first = priceParts(input), second = priceParts({ ...input });
  assert.deepEqual(first, second);
  assert.equal(first.freight, 4 * DEFAULT_PARAMS.freightPerJump);
  assert.equal(first.risk, DEFAULT_PARAMS.riskLowsec);
  assert.equal(first.scarcity, scarcityFactor(250, 1000));
  assert.equal(first.price, 316 * (1 + first.freight + first.risk) * first.scarcity);
});

test("one breadth-first pass gives every system its jumps to the nearest of several sources", () => {
  // 1-2-3-4-5 in a line, 3-6, and an island 9-10.
  const edges = { 1: [2], 2: [1, 3], 3: [2, 4, 6], 4: [3, 5], 5: [4], 6: [3], 9: [10], 10: [9] };
  const jumps = nearestSupplierJumps([1, 5], (systemID) => edges[systemID]);
  assert.deepEqual([...jumps].sort((a, b) => a[0] - b[0]), [[1, 0], [2, 1], [3, 2], [4, 1], [5, 0], [6, 3]]);
  assert.equal(jumps.has(9), false, "an island is unreachable, not infinitely far");
  assert.equal(nearestSupplierJumps([], () => []).size, 0);
});

// ---- the pricer over a small catalog -------------------------------------------------------

const CATEGORY = Object.freeze({ LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral", AMMO: "ammo" });
function world({ stations, edges, hubs = [] }) {
  const calls = { neighbors: 0, jumpCount: 0 };
  const catalog = {
    STATIONS: Object.freeze(stations),
    REGIONAL_HUBS: Object.freeze(hubs),
    CATEGORY,
    getTargetQuantity: () => 1000,
    getProductionMultiplier: (station, category) => Number(station.production && station.production[category]) || 0,
  };
  const neighbors = (systemID) => { calls.neighbors += 1; return edges[systemID] || []; };
  const jumpCount = (from, to) => { calls.jumpCount += 1; return from === to ? 0 : 5000; };
  const classify = (security) => (security >= 0.45 ? "highsec" : security > 0 ? "lowsec" : "nullsec");
  return { catalog, calls, neighbors, jumpCount, classify };
}
const station = (stationID, systemID, extra = {}) => ({ stationID, systemID, regionID: 1, security: 0.9, name: `S${stationID}`, production: {}, ...extra });
const AMMO = { typeID: 1, name: "Ammo", category: "ammo", priceAnchor: 100 };
const TRIT = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 100 };

test("freight follows the jumps to the nearest supplier of that kind of good", () => {
  const edges = { 1: [2], 2: [1, 3], 3: [2, 4], 4: [3], 7: [8], 8: [7] };
  const w = world({ edges, stations: [
    station(10, 1, { production: { ammo: 1 } }), station(11, 2), station(12, 4), station(13, 7),
  ] });
  const pricer = createLocalPricer(w);
  const jumpsOf = (st, good = AMMO) => pricer.parts(good, st, 1000).jumps;
  assert.equal(jumpsOf(w.catalog.STATIONS[0]), 0, "the supplier itself");
  assert.equal(jumpsOf(w.catalog.STATIONS[1]), 1);
  assert.equal(jumpsOf(w.catalog.STATIONS[2]), 3);
  assert.ok(pricer.price(AMMO, w.catalog.STATIONS[2], 1000) > pricer.price(AMMO, w.catalog.STATIONS[1], 1000));
});

test("a mineral reserve supplies minerals, and only minerals", () => {
  const edges = { 1: [2], 2: [1, 3], 3: [2] };
  const w = world({ edges, stations: [station(10, 1, { archetype: "mineral_reserve" }), station(11, 3)] });
  const pricer = createLocalPricer(w);
  assert.equal(pricer.parts(TRIT, w.catalog.STATIONS[1], 1000).jumps, 2);
  assert.equal(pricer.parts(AMMO, w.catalog.STATIONS[1], 1000).jumps, 0, "no ammo supplier: fall back, then zero");
  const named = world({ edges, stations: [station(10, 1, { name: "Foo Mineral Reserve" }), station(11, 3)] });
  assert.equal(createLocalPricer(named).parts(TRIT, named.catalog.STATIONS[1], 1000).jumps, 2);
});

test("unreachable supplier: the regional hub, then zero", () => {
  const edges = { 1: [2], 2: [1], 7: [8], 8: [7] };
  const hub = station(20, 8, { hubTier: "regional" });
  const w = world({ edges, hubs: [hub], stations: [station(10, 1, { production: { ammo: 1 } }), station(13, 7), hub] });
  w.jumpCount = (from, to) => (from === 7 && to === 8 ? 1 : from === to ? 0 : 5000);
  const pricer = createLocalPricer(w);
  assert.equal(pricer.parts(AMMO, w.catalog.STATIONS[1], 1000).jumps, 1, "island station priced from its regional hub");
  assert.equal(pricer.metrics.hubFallbacks, 1);
  // No hub in the station's region: nothing to price distance from, so no freight.
  const noHub = world({ edges, hubs: [], stations: [station(10, 1, { production: { ammo: 1 } }), station(13, 7)] });
  assert.equal(createLocalPricer(noHub).parts(AMMO, noHub.catalog.STATIONS[1], 1000).jumps, 0);
  // The hub itself is on another island from the supplier too: unreachable, so zero.
  const farHub = world({ edges, hubs: [hub], stations: [station(10, 1, { production: { ammo: 1 } }), station(13, 7), hub] });
  assert.equal(createLocalPricer(farHub).parts(AMMO, farHub.catalog.STATIONS[1], 1000).jumps, 0);
  // A good nobody produces: every station falls back the same way.
  const nobody = world({ edges, hubs: [], stations: [station(13, 7)] });
  assert.equal(createLocalPricer(nobody).parts(AMMO, nobody.catalog.STATIONS[0], 1000).jumps, 0);
});

test("a catalog without gate data prices without freight rather than failing", () => {
  const w = world({ edges: {}, stations: [station(10, 1, { production: { ammo: 1 } }), station(11, 2)] });
  const pricer = createLocalPricer({ ...w, neighbors: null, jumpCount: null });
  assert.equal(pricer.parts(AMMO, w.catalog.STATIONS[1], 1000).freight, 0);
});

test("one pass per kind of good, however many rows are priced; a new station list rebuilds", () => {
  const edges = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [i + 1, [i, i + 2].filter((n) => n >= 1 && n <= 200)]));
  const stations = Array.from({ length: 200 }, (_, i) => station(i + 1, i + 1, i === 0 ? { production: { ammo: 1, low_mineral: 1 } } : {}));
  const w = world({ edges, stations });
  const pricer = createLocalPricer(w);
  for (let round = 0; round < 25; round += 1) {
    for (const st of stations) { pricer.price(AMMO, st, 500); pricer.price(TRIT, st, 500); }
  }
  assert.equal(pricer.metrics.classBuilds, 2, "ammo and low minerals, once each for 10,000 prices");
  assert.equal(w.calls.neighbors, 400, "each system visited once per class, not once per price");
  assert.equal(w.calls.jumpCount, 0);
  // The catalog's station list is replaced (a rebuilt catalog): everything derived is dropped.
  w.catalog.STATIONS = Object.freeze([...stations]);
  pricer.price(AMMO, stations[5], 500);
  assert.equal(pricer.metrics.classBuilds, 3);
  assert.equal(w.calls.neighbors, 600);
});
