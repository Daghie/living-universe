"use strict";

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const value = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingMiningValue"));

const rock = (entityID, yieldTypeID) => ({ entityID, yieldTypeID, unitVolume: 1, remainingQuantity: 100 });
const VELDSPAR = 1230, OMBER = 1227, KERNITE = 20, HEMORPHITE = 1231, ARKONOR = 22, OMBER_IV = 46684;

test("an idle miner takes the most valuable ore per m3 first, ties by entity id", () => {
  const belt = [rock(1, VELDSPAR), rock(2, OMBER), rock(3, HEMORPHITE), rock(4, KERNITE), rock(5, VELDSPAR)];
  const ordered = value.orderForFlight(belt, { family: "miner" }, { kind: "duty" });
  assert.deepEqual(ordered.map(r => r.entityID), [3, 4, 2, 1, 5]);
  assert.deepEqual(belt.map(r => r.entityID), [1, 2, 3, 4, 5], "the input is not reordered in place");
});

test("an urgent request is served as asked: mission ore, pinned yield or pinned rocks", () => {
  const belt = [rock(1, VELDSPAR), rock(2, HEMORPHITE)];
  assert.equal(value.orderForFlight(belt, { missionTypeID: VELDSPAR }, {}), belt);
  assert.equal(value.orderForFlight(belt, {}, { yieldTypeIDs: [VELDSPAR] }), belt);
  assert.equal(value.orderForFlight(belt, {}, { entityIDs: [1] }), belt);
});

test("ore a belt can never carry is worth nothing here, however its price anchor reads", () => {
  assert.equal(value.valuePerM3(OMBER_IV), 0);
  assert.ok(value.valuePerM3(OMBER) > 0);
  const ordered = value.orderIdleMineables([rock(1, OMBER_IV), rock(2, VELDSPAR)]);
  assert.deepEqual(ordered.map(r => r.entityID), [2, 1]);
});

test("authorized moon rocks use their refined-output shadow value in idle ordering", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const ids = [45490, 45491, 45510, VELDSPAR];
  for (const id of ids.slice(0, 3)) {
    const good = catalog.getGood(id);
    assert.equal(value.valuePerM3(id), good.priceAnchor / good.volume, good.name);
    assert.ok(value.valuePerM3(id) > 0);
  }
  const rocks = ids.map((id, index) => rock(index + 1, id));
  const expected = [...rocks].sort((a, b) => value.valuePerM3(b.yieldTypeID) - value.valuePerM3(a.yieldTypeID) || a.entityID - b.entityID);
  assert.deepEqual(value.orderForFlight(rocks, {}, {}), expected);
  assert.deepEqual(value.orderForFlight(rocks, {}, { yieldTypeIDs: [45490] }), rocks, "a named mining request retains priority");
});

test("ordering never adds or removes a rock, so legality and finite quantity are untouched", () => {
  const belt = [rock(9, ARKONOR), rock(3, VELDSPAR), rock(7, KERNITE)];
  const ordered = value.orderForFlight(belt, {}, {});
  assert.deepEqual(ordered.map(r => r.entityID).sort(), [3, 7, 9]);
  assert.deepEqual(ordered.map(r => r.remainingQuantity), [100, 100, 100]);
});

test("work count at realistic scale: 5,000 rocks cost one catalog lookup per ore type", t => {
  const catalog = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyCatalog"));
  const lookups = t.mock.method(catalog, "getGood");
  const types = [VELDSPAR, OMBER, KERNITE, HEMORPHITE, ARKONOR];
  const belt = Array.from({ length: 5_000 }, (_, i) => rock(i + 1, types[i % types.length]));
  const ordered = value.orderIdleMineables(belt);
  assert.equal(ordered[0].yieldTypeID, ARKONOR);
  assert.ok(lookups.mock.callCount() <= types.length,
    `${lookups.mock.callCount()} catalog lookups for ${belt.length} rocks and ${types.length} ore types`);
  const before = lookups.mock.callCount();
  value.orderIdleMineables(belt);
  assert.equal(lookups.mock.callCount(), before, "a second ordering must be served from the memo");
});

test("an ore the catalog cannot yet price is not memoised as worth nothing", t => {
  const catalog = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyCatalog"));
  const PYROXERES = 1224;
  const real = catalog.getGood.bind(catalog);
  const getGood = t.mock.method(catalog, "getGood", () => null);
  assert.equal(value.valuePerM3(PYROXERES), 0);
  getGood.mock.restore();
  assert.equal(catalog.getGood(PYROXERES) === real(PYROXERES), true);
  assert.ok(value.valuePerM3(PYROXERES) > 0, "an early empty-catalog answer was remembered");
});
