"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildLocalBaseline, renderMarkdown } = require("../../tools/faction-markets/localBaseline");

const good = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 };
const stations = [1, 2, 3, 4].map((stationID) => ({ stationID, name: `S${stationID}` }));
const planStartStock = ({ fractions }) => ({
  rows: stations.map((station, i) => ({ station, good, quantity: 100 * (i + 1) * (fractions.scale || 1) })),
  roleByStation: new Map(stations.map((s) => [s.stationID, "factory"])),
});
const createPricer = (catalog, params) => ({
  parts: (g, station, quantity) => ({ price: g.priceAnchor * (1 + 0.05 * station.stationID * (params.step || 1)) }),
});

test("the local baseline reports stations, value, price spread and share, and a tuning row per sweep", () => {
  const result = buildLocalBaseline({ STATIONS: stations }, { planStartStock, createPricer, fractions: { scale: 1 }, params: { step: 1 },
    sweeps: [{ label: "half", overrides: { fractions: { scale: 0.5 } } }] });
  assert.equal(result.stationsWithStock, 4);
  assert.equal(result.startValueISK, 10 * (100 + 200 + 300 + 400));
  const item = result.items[0];
  assert.equal(item.stationsHoldingStock, 4);
  assert.equal(item.priceVsReference.min, 1.05);
  assert.equal(item.priceVsReference.max, 1.2);
  assert.equal(item.busiestStation.stationID, 4);
  assert.equal(item.busiestStation.share, 0.4);
  assert.equal(result.tuning[0].startValueISK, 5000);
  assert.deepEqual(buildLocalBaseline({ STATIONS: stations }, { planStartStock, createPricer, fractions: { scale: 1 }, params: { step: 1 } }).items, result.items);
  assert.match(renderMarkdown(result), /Tuning table/);
});
