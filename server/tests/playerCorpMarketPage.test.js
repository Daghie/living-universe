"use strict";

require("./helpers/testEnv")();

// The Money > Market page's data (corp selling v2, V-11): lib/market/marketPage describe() over fake readers
// with the state set directly, and the GetMarketPage bridge read.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMarketPage, getActiveMarketPage, setActiveMarketPage } = require("../src/_secondary/playerCorporations/market/marketPage");
const { createPressureBook } = require("../src/_secondary/playerCorporations/market/pressureBook");
const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");

const CORP = 98000001;
const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const STATION = 60003760;
const REGION = 10000002;
const HOME = 60008494;

function setup({ outbox = [], runs = [], sales = [], blocked = [], board = null, costs = { other: 9_000_000 }, book = null } = {}) {
  const pressure = book || createPressureBook({ now: () => NOW });
  const page = createMarketPage({
    surplus: { outbox: () => outbox, recentSales: () => sales, blockedOf: () => blocked },
    runs: { listRuns: () => runs },
    costs: { totals: () => costs },
    pressure,
    board: () => board || { building: [], skipped: [], pipeline: 0 },
    stationName: (id) => ({ [STATION]: "Jita IV", [HOME]: "Home I" }[id] || `station ${id}`),
    regionName: () => "The Forge",
    regionOf: () => REGION,
    hqOf: () => HOME,
    typeName: (id) => ({ 34: "Tritanium", 500: "Hull Plate" }[id] || `type ${id}`),
    now: () => NOW,
  });
  return { page, pressure };
}
const card = (data, title) => data.cards.find((entry) => entry[0] === title);

test("an idle corp: five figures at zero and every card says why it is empty", () => {
  const data = setup().page.describe(CORP);
  assert.deepEqual(data.kpis.map((kpi) => kpi[0]), ["Sold 24 h", "Selling now", "On runs", "Building for sale", "Profit / 7 d costs"]);
  assert.equal(data.kpis[0][1], "0");
  assert.equal(data.kpis[4][1], "0 / 9.0M");
  assert.equal(data.kpis[4][3], "warn", "no pipeline profit against real costs");
  assert.deepEqual(data.cards.map((entry) => entry[0]), ["Selling now", "Building for buy orders", "Price pressure", "Trade division, no buyer", "Recent sales"]);
  for (const entry of data.cards) assert.equal(entry[1].length, 1, entry[0]);
});

test("selling now groups outbox lines by where and state and lists the open sale runs", () => {
  const { page } = setup({
    outbox: [
      { typeID: 34, name: "Tritanium", quantity: 1000, stage: "wanted", hubID: STATION, toStationID: 0, net: 0, cooling: false },
      { typeID: 34, name: "Tritanium", quantity: 200, stage: "wanted", hubID: STATION, toStationID: 0, net: 0, cooling: false },
      { typeID: 500, name: "Hull Plate", quantity: 10, stage: "wanted", hubID: HOME, toStationID: STATION, net: 5000, cooling: false },
      { typeID: 500, name: "Hull Plate", quantity: 5, stage: "wanted", hubID: HOME, toStationID: 0, net: 0, cooling: true },
    ],
    runs: [
      { stage: "taken", stationID: STATION, lines: [{ quantity: 10, net: 5000 }, { quantity: 2, net: 1000 }] },
      { stage: "paid", stationID: STATION, lines: [{ quantity: 99, net: 1 }] },
    ],
  });
  const data = page.describe(CORP);
  const rows = card(data, "Selling now")[1];
  assert.deepEqual(rows, [
    ["1,200 x Tritanium", "at Jita IV, waiting for the trader"],
    ["10 x Hull Plate", "to Jita IV, about 50K net, waiting for a run"],
    ["5 x Hull Plate", "at Home I, paused after a miss"],
    ["Run to Jita IV", "2 lines, about 52K net, on the way"],
  ]);
  assert.equal(data.kpis[1][1], "3 lines");
  assert.deepEqual(data.kpis[2].slice(1, 3), ["1", "52K net"], "a paid run is not on a run");
});

test("building for buy orders: the jobs with their bid and unit profit, then the skipped candidates with one word each", () => {
  const board = {
    building: [{ typeID: 500, name: "Hull Plate", units: 40, stage: "installed", net: 9500, unitProfit: 2000 }, { typeID: 501, name: "Hull Bolt", units: 3, stage: "claimed", net: 0, unitProfit: null }],
    skipped: [{ typeID: 1, name: "Warrior I", why: "pressured" }, { typeID: 2, name: "Bouncer I", why: "no bid" }, { typeID: 3, name: "Acolyte I", why: "inputs" }, { typeID: 4, name: "Hobgoblin I", why: "hold line" }],
    pipeline: 12_000_000,
  };
  const data = setup({ board }).page.describe(CORP);
  assert.deepEqual(card(data, "Building for buy orders")[1], [
    ["40 x Hull Plate", "bid 10K net each, 2K profit each, building"],
    ["3 x Hull Bolt", "bid not known, starting"],
    ["Skipped: Warrior I", "pressured"], ["Skipped: Bouncer I", "no bid"], ["Skipped: Acolyte I", "inputs"], ["Skipped: Hobgoblin I", "hold line"],
  ]);
  assert.deepEqual(data.kpis[3].slice(1, 3), ["2", "80K profit"]);
  assert.deepEqual([data.kpis[4][1], data.kpis[4][3]], ["12.0M / 9.0M", "good"], "the pipeline covers the 7-day costs");
});

test("price pressure: per type and region, how far own selling pushed the bid and when it is back to 2%", () => {
  const { page, pressure } = setup();
  // 1B ISK at the anchor: a pressure of 1 spread 0.3 on the station, 0.7 on the region; impact(1) = 0.684.
  assert.ok(pressure.record({ typeID: 34, stationID: STATION, regionID: REGION, value: 1_000_000_000, atMs: NOW, corporationID: CORP }));
  const rows = card(page.describe(CORP), "Price pressure")[1];
  assert.deepEqual(rows, [["Tritanium", "The Forge: 32% down, back to 2% in about 55 h"]]);
  // A day later it has halved twice over: 0.25 of the pressure, about 12% down.
  const later = createMarketPage({
    surplus: { outbox: () => [], recentSales: () => [], blockedOf: () => [] }, runs: { listRuns: () => [] }, costs: { totals: () => ({ other: 0 }) },
    pressure, board: () => ({ building: [], skipped: [], pipeline: 0 }), regionName: () => "The Forge", regionOf: () => REGION, now: () => NOW + 24 * HOUR,
  });
  assert.match(card(later.describe(CORP), "Price pressure")[1][0][1], /^The Forge: 1\d% down, back to 2% in about \d+ h$/);
  // Long gone: nothing is shown.
  const gone = createMarketPage({
    surplus: { outbox: () => [], recentSales: () => [], blockedOf: () => [] }, runs: { listRuns: () => [] }, costs: { totals: () => ({}) },
    pressure, board: () => ({ building: [], skipped: [], pipeline: 0 }), regionOf: () => REGION, now: () => NOW + 20 * 24 * HOUR,
  });
  assert.equal(card(gone.describe(CORP), "Price pressure")[1][0][0], "The corp has not pushed any bid down.");
});

test("LU: price pressure shows a corp only where it sold itself, though the book is shared", () => {
  const { page, pressure } = setup();
  const OTHER_CORP = 98000002;
  // Another corp's sale of a type this corp never sold, in the same region.
  pressure.record({ typeID: 35, stationID: STATION, regionID: REGION, value: 1_000_000_000, atMs: NOW, corporationID: OTHER_CORP });
  assert.equal(card(page.describe(CORP), "Price pressure")[1][0][0], "The corp has not pushed any bid down.");
  assert.equal(card(page.describe(OTHER_CORP), "Price pressure")[1][0][0], "type 35");
  // Both corps sell Tritanium there: each sees it.
  pressure.record({ typeID: 34, stationID: STATION, regionID: REGION, value: 1_000_000_000, atMs: NOW, corporationID: CORP });
  pressure.record({ typeID: 34, stationID: STATION, regionID: REGION, value: 1_000_000_000, atMs: NOW, corporationID: OTHER_CORP });
  assert.deepEqual(card(page.describe(CORP), "Price pressure")[1].map((row) => row[0]), ["Tritanium"]);
  assert.deepEqual(card(page.describe(OTHER_CORP), "Price pressure")[1].map((row) => row[0]).sort(), ["Tritanium", "type 35"]);
});

test("LU: the pressure figure is the corp's own share, not the region's or another corp's busier station", () => {
  const { page, pressure } = setup();
  const OTHER_CORP = 98000002;
  // 1B ISK at the anchor: this corp's own pressure 1 (0.3 on the station, 0.7 on the region), 32% down.
  pressure.record({ typeID: 34, stationID: STATION, regionID: REGION, value: 1_000_000_000, atMs: NOW, corporationID: CORP });
  const own = card(page.describe(CORP), "Price pressure")[1][0][1];
  assert.match(own, /^The Forge: 32% down/);
  // Another corp sells 3B more in the same region, at another station.
  pressure.record({ typeID: 34, stationID: STATION + 1, regionID: REGION, value: 3_000_000_000, atMs: NOW, corporationID: OTHER_CORP });
  assert.equal(card(page.describe(CORP), "Price pressure")[1][0][1], own, "unchanged: the other corp's sales are not this corp's");
  assert.match(card(page.describe(OTHER_CORP), "Price pressure")[1][0][1], /^The Forge: 48% down/, "the other corp sees its own, larger share");
});

test("trade division with no buyer and the recent sales", () => {
  const { page } = setup({
    blocked: [
      { name: "Gneiss", reason: "NO_BUYER", items: [{ itemID: 1, quantity: 300 }, { itemID: 2, quantity: 20 }], text: "x" },
      { name: "Veldspar", reason: "HELD", pressedOut: true, items: [{ itemID: 3, quantity: 5 }], text: "x" },
      { name: "Pyroxeres", reason: "HELD", pressedOut: true, atCost: true, items: [{ itemID: 5, quantity: 6 }], text: "x" },
      { name: "Scordite", reason: "HELD", items: [{ itemID: 4, quantity: 7 }], text: "x" },
    ],
    sales: [
      { atMs: NOW - 2 * HOUR, value: 2_100_000, lines: [{ typeID: 500, name: "Hull Plate", quantity: 50 }], where: "The Forge" },
      { atMs: NOW - 30 * HOUR, value: 500_000, lines: [{ typeID: 34, name: "Tritanium", quantity: 9000 }] },
      { atMs: NOW - 3 * HOUR, value: 0, unpaid: true, note: "unpaid - payment refused", lines: [{ typeID: 35, name: "Pyroxeres", quantity: 600 }] },
    ],
  });
  const data = page.describe(CORP);
  assert.deepEqual(card(data, "Trade division, no buyer")[1].map((row) => row[0]), ["320 x Gneiss", "5 x Veldspar", "6 x Pyroxeres", "7 x Scordite"]);
  assert.deepEqual(card(data, "Trade division, no buyer")[1].map((row) => row[1]), ["nobody buys it", "the corp's own selling pushed the bid down", "bids are under its unit cost", "bids are under the hold line"]);
  assert.deepEqual(card(data, "Recent sales")[1], [
    ["2.1M ISK", "50 x Hull Plate at The Forge, 2 h ago"],
    ["500K ISK", "9,000 x Tritanium, 30 h ago"],
    ["unpaid - payment refused", "600 x Pyroxeres, 3 h ago"],
  ]);
  assert.deepEqual(data.kpis[0].slice(1, 3), ["2.1M", "1 sale"], "only the last 24 hours");
});

test("a reader that throws leaves its card empty instead of failing the page", () => {
  const page = createMarketPage({
    surplus: { outbox: () => { throw new Error("no"); }, recentSales: () => { throw new Error("no"); }, blockedOf: () => { throw new Error("no"); } },
    runs: { listRuns: () => { throw new Error("no"); } }, costs: { totals: () => { throw new Error("no"); } },
    pressure: { ledger: () => { throw new Error("no"); } }, board: () => { throw new Error("no"); },
  });
  assert.equal(page.describe(CORP).cards.length, 5);
});

test("GetMarketPage reads the active page and refuses cleanly without one", () => {
  const { GetMarketPage } = buildCorpDependencies().calls;
  setActiveMarketPage(null);
  assert.equal(GetMarketPage({ corporationID: CORP }).ok, false);
  setActiveMarketPage({ describe: (corporationID) => ({ kpis: [], cards: [], corporationID }) });
  try {
    const reply = GetMarketPage({ corporationID: CORP });
    assert.equal(reply.ok, true);
    assert.equal(reply.data.corporationID, CORP);
  } finally {
    setActiveMarketPage(null);
  }
  assert.equal(getActiveMarketPage(), null);
});
