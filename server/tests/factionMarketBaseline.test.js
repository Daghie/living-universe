"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildBaseline, stockPrice, renderMarkdown } = require("../../tools/faction-markets/baseline");

function fixture() {
  return Object.freeze({
    STATIONS: Object.freeze([
      Object.freeze({ stationID: 60003760, name: "Jita", hubTier: "regional", seedBaseStock: true,
        regionID: 1, regionName: "Region", demand: { mineral: 1 }, production: { mineral: 1 } }),
      Object.freeze({ stationID: 2, name: "Other hub", hubTier: "regional", seedBaseStock: true,
        regionID: 2, regionName: "Other", demand: { mineral: 2 }, production: { mineral: 1 } }),
      Object.freeze({ stationID: 3, name: "Spoke", hubTier: "local", seedBaseStock: false,
        regionID: 1, regionName: "Region", demand: { mineral: 1 }, production: { mineral: 0 } }),
    ]),
    GOODS: Object.freeze([Object.freeze({ typeID: 34, name: "Tritanium", category: "mineral",
      priceAnchor: 10, targetQuantity: 100 }), Object.freeze({ typeID: 1, name: "Finished good",
      category: "finished", priceAnchor: 100, targetQuantity: 10 })]),
    FREIGHT_ROUTES: Object.freeze([
      Object.freeze({ routeID: "jita", endpointStationIDs: [60003760, 3], routeClass: "feeder", riskBand: "highsec" }),
      Object.freeze({ routeID: "other", endpointStationIDs: [2, 3], routeClass: "regional", riskBand: "highsec" }),
    ]),
    getTargetQuantity: (station, good) => good.targetQuantity * (station.demand[good.category] || 0),
    getInitialQuantity: (station, good) => station.seedBaseStock && good.typeID === 34
      ? station.demand.mineral * 80 : 0,
  });
}

test("catalog-only baseline measures seeded stock and names empty items honestly", () => {
  const catalog = fixture(), result = buildBaseline(catalog);
  assert.equal(result.summary.economyStations, 3);
  assert.equal(result.summary.regionalHubs, 2);
  assert.equal(result.summary.stationsWithSeededStock, 2);
  assert.equal(result.summary.freightRoutesTouchingJita, 1);
  const mineral = result.items[0], empty = result.items[1];
  assert.equal(mineral.stationsHoldingStock, 2);
  assert.equal(mineral.startQuantity, 240);
  assert.deepEqual(mineral.listedPrice, { min: 10.7, max: 10.7, spreadRatio: 1 });
  assert.equal(mineral.busiestStation.stationID, 2);
  assert.equal(mineral.busiestStation.share, 2 / 3);
  assert.equal(mineral.regionalHubShare, 1);
  assert.equal(mineral.jitaShare, 1 / 3);
  assert.equal(empty.stationsHoldingStock, 0);
  assert.equal(empty.listedPrice.min, null);
  assert.equal(empty.busiestStation, null);
  assert.equal(empty.jitaShare, null);
  assert.deepEqual(buildBaseline(catalog), result);
  assert.match(renderMarkdown(result), /catalog seed only/i);
  assert.match(renderMarkdown(result), /Tritanium/);
  assert.match(renderMarkdown(result), /no stock/);
});

test("baseline is bounded, handles an empty catalog and does not mutate metadata", () => {
  const catalog = fixture();
  assert.equal(buildBaseline(catalog, { topItems: 1 }).items.length, 1);
  const result = buildBaseline({ STATIONS: [], GOODS: [], FREIGHT_ROUTES: [] });
  assert.equal(result.summary.economyStations, 0);
  assert.equal(result.summary.seedAnchorValueISK, 0);
  assert.equal(result.summary.jitaValueShare, null);
  assert.deepEqual(result.items, []);
  const first = buildBaseline(catalog);
  first.stations[0].demand.mineral = 999;
  assert.equal(catalog.STATIONS[0].demand.mineral, 1);
});

test("baseline prices match the current runtime computePrice across target and stock bands", () => {
  require("./helpers/testEnv")();
  const catalog = { getTargetQuantity: station => station.target };
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime")
    .createLivingEconomyRuntime({ catalog });
  for (const target of [0, 1, 7, 100, 100_000]) for (const quantity of [0, 1, 5, 80, 100, 1_000_000]) {
    for (const anchor of [0.01, 4.25, 1_625, 1_000_000]) {
      assert.equal(stockPrice(anchor, target, quantity),
        runtime._testing.computePrice({ priceAnchor: anchor }, { target }, quantity));
    }
  }
});
