"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { valueFromHistory } = require("../src/space/npc/ambientTraffic/livingStationValuation");
const nowMs = 40 * 86400000;
const samples = (price, quantity = 100) => Array.from({ length: 5 }, () => ({ price, quantity, atMs: nowMs }));
test("valuation needs several recent paid trades with meaningful volume", () => {
  const value = rows => valueFromHistory({ reference: 100, samples: rows, nowMs, minimumVolume: 500 });
  assert.equal(value(samples(200).slice(1)), 100);
  assert.equal(value(samples(200, 1)), 100);
  for (const patch of [{ source: "seed" }, { selfTrade: true }, { atMs: 0 }, { atMs: nowMs + 1 }]) {
    assert.equal(value(samples(200).map(row => ({ ...row, ...patch }))), 100);
  }
  assert.equal(value(samples(200)), 105);
});
test("small extreme trades cannot move the weighted median and reviews stay anchored", () => {
  assert.equal(valueFromHistory({ reference: 100, nowMs,
    samples: [...samples(100), ...samples(100000, 1)] }), 100);
  assert.equal(valueFromHistory({ reference: 100, previous: 200, nowMs, samples: samples(100000) }), 200);
  assert.equal(valueFromHistory({ reference: 100, previous: 50, nowMs, samples: samples(0.01) }), 50);
  assert.equal(valueFromHistory({ reference: 100, previous: 200, nowMs, samples: [] }), 190);
});
