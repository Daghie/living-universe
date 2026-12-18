"use strict";
/**
 * #531 M1 + M2 + M5: the item browser -- the market-group tree, one item's order book in one region,
 * and the page that draws them.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/marketBrowserItem.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { MarketTree, buildMarketTree } = require("./marketTree");
const { createMarketBrowser, BOOKS_MAX } = require("../../server/src/_secondary/luMonitor/marketBrowser");
const routes = require("../../server/src/_secondary/luMonitor/marketBrowserRoutes");
const { Bridge } = require("./bridge");

const GROUP_LINES = [
  { _key: 475, name: { en: "Manufacture & Research" } },
  { _key: 533, name: { en: "Materials" }, parentGroupID: 475 },
  { _key: 1857, name: { en: "Minerals" }, parentGroupID: 533 },
  { _key: 4, name: { en: "Ships" } },
].map((row) => JSON.stringify(row));
const TYPE_LINES = [
  { _key: 34, name: { en: "Tritanium" }, marketGroupID: 1857, published: true },
  { _key: 35, name: { en: "Pyerite" }, marketGroupID: 1857, published: true },
  { _key: 36, name: { en: "Mexallon" }, marketGroupID: 1857, published: false },
  { _key: 37, name: { en: "Isogen" }, published: true },
  { _key: 38, name: { en: "Nocxium" }, marketGroupID: 99999, published: true },
  { _key: 9034, name: { en: "Compressed Tritanium" }, marketGroupID: 1857, published: true },
].map((row) => JSON.stringify(row));

const tree = () => new MarketTree(buildMarketTree(GROUP_LINES, TYPE_LINES, 1));

test("M1: the tree keeps published items with a known market group, level by level", () => {
  const book = tree();
  assert.equal(book.available, true);
  const top = book.group(0);
  assert.deepEqual(top.groups.map((group) => group.name), ["Manufacture & Research", "Ships"]);
  assert.deepEqual(top.types, []);
  const minerals = book.group(1857);
  assert.deepEqual(minerals.types.map((type) => type.name), ["Compressed Tritanium", "Pyerite", "Tritanium"],
    "unpublished, groupless and unknown-group items are left out");
  assert.deepEqual(minerals.path.map((step) => step.name), ["Manufacture & Research", "Materials", "Minerals"]);
  assert.equal(book.group(424242), null);
  assert.equal(new MarketTree(null).available, false);
});

test("M1: search ranks exact, then prefix, then anywhere; an ID finds its item", () => {
  const book = tree();
  assert.deepEqual(book.findTypes("tritanium").map((type) => type.name), ["Tritanium", "Compressed Tritanium"]);
  assert.deepEqual(book.findTypes("pye").map((type) => type.id), [35]);
  assert.deepEqual(book.findTypes("34").map((type) => type.name), ["Tritanium"]);
  assert.deepEqual(book.findTypes("t"), [], "one letter is not a search");
  assert.deepEqual(book.type(35).path.map((step) => step.id), [475, 533, 1857]);
});

test("M1: the real SDE builds a tree with the minerals in it (skipped without reference data)", async (t) => {
  const sde = path.join(__dirname, "..", "..", "_local", "sde");
  const dirs = fs.existsSync(sde) ? fs.readdirSync(sde).filter((name) => /^eve-online-static-data-\d+-jsonl$/.test(name)) : [];
  if (!dirs.length) { t.skip("no _local/sde in this tree"); return; }
  // Through the builder itself, which streams the 150 MB types file instead of loading it whole.
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lu-market-tree-")), "marketTree.json");
  const run = require("node:child_process").spawnSync(process.execPath, [path.join(__dirname, "build_market_tree.js"), out],
    { encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  const real = MarketTree.load(out);
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  assert.ok(Object.keys(real._groups).length > 1000);
  const tritanium = real.findTypes("Tritanium")[0];
  assert.equal(tritanium.name, "Tritanium");
  assert.ok(real.type(tritanium.id).path.some((step) => /Minerals/.test(step.name)));
});

const BOOK = {
  region_id: 10000002, type_id: 34, cached_at: "x",
  sells: [
    { order_id: "4611686018427387904", price: 5, vol_remaining: 1000, type_id: 34, range_value: 32767, vol_entered: 1000,
      min_volume: 1, bid: false, issued_at: "2026-11-01T00:00:00Z", duration_days: 3650, station_id: 60003760,
      region_id: 10000002, solar_system_id: 30000142, constellation_id: 1, source: "seed" },
    { order_id: "11", price: 5.5, vol_remaining: 10, type_id: 34, range_value: 32767, vol_entered: 20, min_volume: 1, bid: false,
      issued_at: "2026-11-01T00:00:00Z", duration_days: 90, station_id: 60008494, region_id: 10000002,
      solar_system_id: 30002187, constellation_id: 2, source: "player", owner_id: 90000001 },
  ],
  buys: [
    { order_id: "12", price: 4.5, vol_remaining: 30, type_id: 34, range_value: -1, vol_entered: 30, min_volume: 5, bid: true,
      issued_at: "2026-11-01T00:00:00Z", duration_days: 90, station_id: 60003760, region_id: 10000002,
      solar_system_id: 30000142, constellation_id: 1, source: "living_station", owner_id: 1000035 },
  ],
};

function daemon({ fail = null } = {}) {
  const calls = [];
  return { calls, async call(method, params) {
    calls.push([method, params]);
    if (fail) throw fail;
    return JSON.parse(JSON.stringify(BOOK));
  } };
}

const PLACES = { 60003760: { stationName: "Jita IV - Moon 4", systemName: "Jita", security: 0.95, regionID: 10000002, systemID: 30000142 },
  60008494: { stationName: "Amarr VIII", systemName: "Amarr", security: 1, regionID: 10000002, systemID: 30002187 } };

function reader(fake = daemon(), nowMs = { value: 1_000_000 }) {
  return { fake, nowMs, browser: createMarketBrowser({ daemon: fake, now: () => nowMs.value,
    describeStation: (id) => PLACES[id] || null, typeName: () => "Tritanium",
    ownerName: (id) => ({ 90000001: "Test Pilot", 1000035: "Caldari Navy" })[id] || null }) };
}

test("M2: one item's book in one region from GetOrders, named, in the book's order, kept a minute", async () => {
  const { fake, nowMs, browser } = reader();
  const answer = await browser.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(answer.running, true);
  assert.deepEqual(fake.calls, [["GetOrders", { region_id: 10000002, type_id: 34 }]]);
  assert.deepEqual(answer.sells.map((row) => [row.price, row.stationName, row.systemName, row.npcShop]),
    [[5, "Jita IV - Moon 4", "Jita", true], [5.5, "Amarr VIII", "Amarr", false]]);
  assert.deepEqual(answer.buys.map((row) => [row.price, row.minVolume, row.range]), [[4.5, 5, "Station"]]);
  assert.equal(answer.typeName, "Tritanium");
  await browser.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(fake.calls.length, 1, "inside the minute it is a cache hit");
  nowMs.value += 60_000;
  await browser.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(fake.calls.length, 2);
  for (let typeID = 100; typeID < 100 + BOOKS_MAX; typeID += 1) await browser.byType({ typeID, regionID: 10000002 });
  await browser.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(fake.calls.length, 2 + BOOKS_MAX + 1, "a ring of BOOKS_MAX books");
  assert.ok(fake.calls.every(([method]) => method === "GetOrders"), "read-only, one method");
});

test("M2: no item or region never reaches the daemon; a failure is unavailable and not kept", async () => {
  const { fake, browser } = reader();
  assert.equal((await browser.byType({ typeID: 34 })).needsPick, true);
  assert.equal(fake.calls.length, 0);
  const failing = daemon({ fail: new Error("connect ECONNREFUSED") });
  const { browser: down } = reader(failing);
  const answer = await down.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(answer.running, false);
  assert.match(answer.reason, /did not answer/);
  assert.equal(answer.sells, undefined, "never an empty book");
  await down.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(failing.calls.length, 2, "asked again next time");
});

test("M2: the player route carries no owner, source, order ID or issue time; Debug names the owner", async () => {
  routes.resetForTest();
  const fake = daemon();
  const seams = { marketDaemon: fake,
    worldData: { getStationByID: (id) => (PLACES[id] ? { stationName: PLACES[id].stationName, solarSystemID: PLACES[id].systemID, regionID: 10000002 } : null),
      getSolarSystemByID: (id) => ({ solarSystemName: id === 30000142 ? "Jita" : "Amarr", security: 0.9, regionID: 10000002 }) },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) },
    corporations: { getOwnerLookupRecord: (id) => (id === 1000035 ? { ownerName: "Caldari Navy" } : null) },
    pilotDirectory: { getPilotRecord: () => null } };
  const player = await routes.answer(seams, "/player/market/type", "/player/market/type?typeID=34&regionID=10000002&debug=1");
  assert.equal(player.debug, false);
  const text = JSON.stringify(player);
  for (const leak of ["owner", "orderID", "issued", "source", "Caldari Navy", "90000001", "4611686018427387904"]) {
    assert.ok(!text.includes(leak), `player book must not carry ${leak}`);
  }
  for (const row of [...player.sells, ...player.buys]) {
    assert.ok(Object.keys(row).every((key) => routes.PLAYER_TYPE_ROW_FIELDS.includes(key)), Object.keys(row).join(","));
  }
  assert.equal(player.sells[1].stationName, "Amarr VIII");
  const operator = await routes.answer(seams, "/market/type", "/market/type?typeID=34&regionID=10000002&debug=1");
  assert.equal(operator.buys[0].debug.ownerName, "Caldari Navy");
  assert.equal(fake.calls.length, 1, "both routes share one reader");
  routes.resetForTest();
});

test("M2: the bridge forwards item and region, and debug only on the operator route", async () => {
  const bridge = new Bridge("/unused/scratch-handshake.json");
  const calls = [];
  bridge._request = async (...args) => { calls.push(args.slice(0, 2)); return { online: false }; };
  await bridge.marketType("34", "10000002", { debug: true });
  await bridge.marketType(34, 10000002, { player: true, debug: true });
  assert.deepEqual(calls, [["GET", "/market/type?typeID=34&regionID=10000002&debug=1"],
    ["GET", "/player/market/type?typeID=34&regionID=10000002"]]);
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function get(port, route) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: route, agent: false }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_error) { json = null; }
        resolve({ status: response.statusCode, json });
      });
    }).on("error", reject);
  });
}

test("M1: the panel answers the tree and the search in player mode, from the tree file alone", async () => {
  const panel = require("./panel.js");
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-monitor-tree-"));
  const stubIcons = { available: false, problem: "none", clientBuild: null, generatedAtMs: 0, chromeNames: () => [],
    iconFileForType: () => null, renderFileForType: () => null, chromeFile: () => null, read: () => null };
  const server = panel.buildServer({ dbPath: path.join(workdir, "gamestore.sqlite"), handshakePath: path.join(workdir, "none.json"),
    iconBook: stubIcons, mapPath: null, marketTree: tree() });
  const port = await listen(server);
  try {
    const top = await get(port, "/api/player/market/tree");
    assert.equal(top.status, 200);
    assert.deepEqual(top.json.groups.map((group) => group.name), ["Manufacture & Research", "Ships"]);
    const minerals = await get(port, "/api/player/market/tree?group=1857");
    assert.deepEqual(minerals.json.types.map((type) => type.id), [9034, 35, 34]);
    const found = await get(port, "/api/player/market/types?q=trit");
    assert.equal(found.json.types[0].name, "Tritanium");
    assert.equal(found.json.types[0].path.length, 3);
    assert.equal((await get(port, "/api/market/type?typeID=34&regionID=10000002")).status, 403, "the operator book is closed in player mode");
    assert.equal((await get(port, "/app/playerMarketBrowser.js")).status, 200);
  } finally {
    server.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
  const missing = panel.buildServer({ dbPath: path.join(workdir, "x.sqlite"), handshakePath: path.join(workdir, "none.json"),
    iconBook: stubIcons, mapPath: null, marketTree: new MarketTree(null) });
  const missingPort = await listen(missing);
  try {
    const answer = await get(missingPort, "/api/player/market/tree");
    assert.equal(answer.json.available, false);
    assert.match(answer.json.reason, /not available/);
    assert.doesNotMatch(answer.json.reason, /build_market_tree|node |tools\//, "no build hint reaches a player");
  } finally {
    missing.close();
  }
});

test("M5: the page draws the tree, the search and one item's book without owner columns", async () => {
  const view = await import("./app/playerMarketBrowser.js");
  const book = tree();
  const html = view.treeLevelHtml(book.group(0), { open: new Set([475]), childrenOf: (id) => book.group(id) });
  assert.match(html, /data-mbgroup="475"/);
  assert.match(html, /Materials/);
  const search = view.searchResultsHtml({ available: true, types: [{ id: 34, name: "Tritanium", path: book.type(34).path }] });
  assert.match(search, /data-mbtype="34"/);
  assert.match(search, /Minerals/);
  const player = routes.playerTypeAnswer(await reader().browser.byType({ typeID: 34, regionID: 10000002 }));
  const page = view.itemBookHtml(player, { path: book.type(34).path, regionName: "The Forge" });
  for (const text of ["Tritanium", "Minerals", "The Forge", "Best sell", "5.00 ISK", "Best buy", "4.50 ISK", "Sellers", "Buyers",
    "Jita IV - Moon 4", "NPC shop", "Station"]) assert.ok(page.includes(text), text);
  assert.doesNotMatch(page, /Owner|Order ID|Source/);
  const debug = view.itemBookHtml(await reader().browser.byType({ typeID: 34, regionID: 10000002, debug: true }));
  assert.match(debug, /Test Pilot/);
  assert.match(view.itemBookHtml({ ok: true, running: false, reason: "the market daemon did not answer: x" }), /Unavailable/);
  assert.match(view.itemBookHtml(null), /Pick an item/);
});

// ---- #531 M3: All regions ----

const REGION_ANSWER = { type_id: 34, truncated: false, regions: [
  { region_id: 10000043, best_ask_price: 4.8, total_ask_quantity: 500, best_ask_station_id: 60008494, best_bid_price: null,
    total_bid_quantity: 0, best_bid_station_id: null },
  { region_id: 10000002, best_ask_price: 5, total_ask_quantity: 1000, best_ask_station_id: 60003760, best_bid_price: 4.5,
    total_bid_quantity: 30, best_bid_station_id: 60003760 },
] };

function regionDaemon({ fail = null } = {}) {
  const calls = [];
  return { calls, async call(method, params) {
    calls.push([method, params]);
    if (fail) throw fail;
    return JSON.parse(JSON.stringify(REGION_ANSWER));
  } };
}

test("M3: one read-only call per item for every region, the universe's best, kept a minute", async () => {
  const fake = regionDaemon();
  const nowMs = { value: 5_000 };
  const browser = createMarketBrowser({ daemon: fake, now: () => nowMs.value, describeStation: (id) => PLACES[id] || null,
    typeName: () => "Tritanium", listRegions: () => [10000002, 10000043] });
  const answer = await browser.byTypeAllRegions({ typeID: 34 });
  assert.equal(answer.running, true);
  assert.deepEqual(fake.calls, [["GetTypeRegionSummaries", { type_id: 34, region_ids: [10000002, 10000043] }]]);
  assert.deepEqual(answer.rows.map((row) => row.regionID), [10000043, 10000002], "cheapest sell first");
  assert.deepEqual(answer.best, { sellRegionID: 10000043, sell: 4.8, buyRegionID: 10000002, buy: 4.5 });
  assert.equal(answer.rows[1].bestBuyAt.stationName, "Jita IV - Moon 4");
  assert.equal(answer.rows[0].bestBuy, null);
  await browser.byTypeAllRegions({ typeID: 34 });
  assert.equal(fake.calls.length, 1, "inside the minute it is a cache hit");
  assert.equal((await browser.byTypeAllRegions({})).needsPick, true);
  assert.equal(fake.calls.length, 1);
});

test("M3: an old market program or a down daemon is unavailable, not an empty universe, and not kept", async () => {
  const old = regionDaemon({ fail: Object.assign(new Error("unsupported market RPC method: GetTypeRegionSummaries"), { code: -32601 }) });
  const browser = createMarketBrowser({ daemon: old, listRegions: () => [10000002] });
  const answer = await browser.byTypeAllRegions({ typeID: 34 });
  assert.equal(answer.running, false);
  assert.match(answer.reason, /older than the Monitor: rebuild and restart the market/);
  assert.equal(answer.rows, undefined);
  await browser.byTypeAllRegions({ typeID: 34 });
  assert.equal(old.calls.length, 2, "asked again");
  const noRegions = await createMarketBrowser({ daemon: regionDaemon(), listRegions: () => [] }).byTypeAllRegions({ typeID: 34 });
  assert.match(noRegions.reason, /cannot list its regions/);
});

test("M3: the routes ask about K-space regions only, and both carry no owner data", async () => {
  routes.resetForTest();
  const fake = regionDaemon();
  const seams = { marketDaemon: fake,
    worldData: { getSolarSystems: () => [{ regionID: 10000002 }, { regionID: 10000043 }, { regionID: 10000002 },
      { regionID: 11000001 }, { regionID: 12000000 }], getStationByID: () => null, getSolarSystemByID: () => null },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) } };
  const player = await routes.answer(seams, "/player/market/type/regions", "/player/market/type/regions?typeID=34");
  assert.deepEqual(fake.calls[0][1].region_ids, [10000002, 10000043], "no wormhole or abyssal regions");
  assert.ok(Object.keys(player).every((key) => routes.PLAYER_ALL_REGIONS_FIELDS.includes(key)));
  assert.ok(!/owner|orderID|issued|source/i.test(JSON.stringify(player)));
  routes.resetForTest();
});

test("M3: the page draws every region with the universe's best and links each region to its book", async () => {
  const view = await import("./app/playerMarketBrowser.js");
  const browser = createMarketBrowser({ daemon: regionDaemon(), describeStation: (id) => PLACES[id] || null,
    typeName: () => "Tritanium", listRegions: () => [10000002, 10000043] });
  const html = view.allRegionsHtml(await browser.byTypeAllRegions({ typeID: 34 }),
    { regionName: (id) => ({ 10000002: "The Forge", 10000043: "Domain" })[id] });
  for (const text of ["Best in the universe: lowest sell 4.80 ISK in Domain", "highest buy 4.50 ISK in The Forge",
    "2 of 2 regions trade it", 'data-mbregion="10000043"', "Amarr VIII", "Jita IV - Moon 4"]) assert.ok(html.includes(text), text);
  assert.match(view.allRegionsHtml({ ok: true, running: false, reason: "old program" }), /Unavailable: old program/);
  assert.equal(view.ALL_REGIONS, -1);
});

// ---- #531 M4: price history behind luMonitorMarketHistoryEnabled (ships ON from b30) ----

function historyDaemon() {
  const calls = [];
  const day = (offset) => new Date(Date.parse("2026-11-17T00:00:00Z") - offset * 86_400_000).toISOString().slice(0, 10);
  return { calls, async call(method, params) {
    calls.push([method, params]);
    return { type_id: 34, rows: [
      { day: day(400), low_price: 1, high_price: 2, avg_price: 1.5, volume: 9, order_count: 1 },
      { day: day(2), low_price: 4, high_price: 6, avg_price: 5, volume: 1000, order_count: 10 },
      { day: day(0), low_price: 4.5, high_price: 5.5, avg_price: 5.1, volume: 2000, order_count: 12 },
      { day: day(1), low_price: 4.2, high_price: 5.8, avg_price: 4.9, volume: 1500, order_count: 11 },
    ] };
  } };
}

test("M4: switched off (no switch wired) the history answers 'off' and never asks the daemon; the switch ships ON (b30)", async () => {
  const fake = historyDaemon();
  const browser = createMarketBrowser({ daemon: fake });
  const answer = await browser.history({ typeID: 34 });
  assert.equal(answer.off, true);
  assert.match(answer.reason, /luMonitorMarketHistoryEnabled/);
  assert.equal(fake.calls.length, 0);
  const schema = require("../../server/src/config/schema").find((entry) => entry.key === "luMonitorMarketHistoryEnabled");
  assert.equal(schema.defaultValue, true, "b30: the switch ships on");
});

test("M4: on, one GetHistory per item a minute, the last 365 days, oldest first, labelled all regions", async () => {
  const fake = historyDaemon();
  let on = true;
  const browser = createMarketBrowser({ daemon: fake, now: () => Date.parse("2026-11-17T12:00:00Z"), historyEnabled: () => on,
    typeName: () => "Tritanium" });
  const answer = await browser.history({ typeID: 34 });
  assert.equal(answer.running, true);
  assert.equal(answer.scope, "all regions");
  assert.deepEqual(fake.calls, [["GetHistory", { type_id: 34 }]]);
  assert.deepEqual(answer.rows.map((row) => row.day), ["2026-11-15", "2026-11-16", "2026-11-17"], "older than 365 days dropped");
  assert.deepEqual(answer.rows[2], { day: "2026-11-17", low: 4.5, high: 5.5, average: 5.1, volume: 2000, orders: 12 });
  await browser.history({ typeID: 34 });
  assert.equal(fake.calls.length, 1, "kept a minute");
  on = false;
  assert.equal((await browser.history({ typeID: 34 })).off, true, "the switch is read per call");
});

test("M4: the routes read the switch from the live config", async () => {
  routes.resetForTest();
  const fake = historyDaemon();
  const seams = { marketDaemon: fake, config: { luMonitorMarketHistoryEnabled: false }, itemTypes: { resolveItemByTypeID: () => ({ name: "T" }) } };
  assert.equal((await routes.answer(seams, "/player/market/history", "/player/market/history?typeID=34")).off, true);
  seams.config.luMonitorMarketHistoryEnabled = true;
  const on = await routes.answer(seams, "/player/market/history", "/player/market/history?typeID=34");
  assert.equal(on.running, true);
  assert.ok(!/owner|orderID|source/i.test(JSON.stringify(on)));
  routes.resetForTest();
});

test("M4: the chart has one price line, a low-high wash, volume bars, two titled panels and a table; nothing while off", async () => {
  const chart = await import("./app/playerPriceChart.js");
  const browser = createMarketBrowser({ daemon: historyDaemon(), now: () => Date.parse("2026-11-17T12:00:00Z"), historyEnabled: () => true });
  const answer = await browser.history({ typeID: 34 });
  const html = chart.historyHtml(answer, { days: 30 });
  for (const text of ["Price history", "all regions together", 'class="pcline"', 'class="pcband"', 'class="pcbar"',
    'data-pcdays="365"', "Latest 2026-11-17: 5.10 ISK, 2,000 traded", "<summary>Table</summary>", "2026-11-15"]) {
    assert.ok(html.includes(text), text);
  }
  assert.equal((html.match(/class="pcbar"/g) || []).length, 3, "one bar per day");
  assert.equal((html.match(/<polyline/g) || []).length, 1, "one line, one y-scale per panel");
  assert.equal(chart.historyHtml({ ok: true, running: false, off: true, reason: "off" }), "", "players see nothing while off");
  assert.match(chart.historyHtml({ ok: true, running: false, off: true, reason: "off here" }, { debug: true }), /off here/);
  assert.deepEqual(chart.windowRows(answer.rows, 2).map((row) => row.day), ["2026-11-16", "2026-11-17"]);
  assert.match(chart.historyHtml({ ok: true, running: true, rows: [] }, { days: 30 }), /No trades in the last 30 days/);
});

// ---- #531 polish: header card, book sort/filter/depth, recently viewed, the address ----

test("polish: the header card shows best prices, spread, quantities, counts, base price and volume", async () => {
  const view = await import("./app/playerMarketBrowser.js");
  const html = view.itemCardHtml({ basePrice: 4, volume: 0.01,
    sells: [{ price: 5, volumeLeft: 1000 }, { price: 5.5, volumeLeft: 10 }], buys: [{ price: 4.5, volumeLeft: 30 }] });
  for (const text of ["Best sell", "5.00 ISK", "Best buy", "4.50 ISK", "Spread", "10.0%", "1,010 in 2 orders", "30 in 1 order",
    "Base price", "4.00 ISK", "0.01 m&sup3;"]) assert.ok(html.includes(text), text);
  const empty = view.itemCardHtml({ basePrice: null, volume: null, sells: [], buys: [] });
  assert.match(empty, /none/);
  assert.match(empty, /n\/a/);
});

test("polish: the item route adds base price and volume from the item registry, for players too", async () => {
  routes.resetForTest();
  const seams = { marketDaemon: daemon(), worldData: { getStationByID: () => null, getSolarSystemByID: () => null },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium", basePrice: 4, volume: 0.01 }) } };
  const player = await routes.answer(seams, "/player/market/type", "/player/market/type?typeID=34&regionID=10000002");
  assert.equal(player.basePrice, 4);
  assert.equal(player.volume, 0.01);
  routes.resetForTest();
});

test("polish: a side keeps its depth through sort and filter; columns sort both ways", async () => {
  const view = await import("./app/playerMarketBrowser.js");
  const rows = [
    { price: 6, volumeLeft: 10, volumeEntered: 10, stationName: "Amarr VIII", systemName: "Amarr", security: 1 },
    { price: 5, volumeLeft: 30, volumeEntered: 40, stationName: "Jita IV - Moon 4", systemName: "Jita", security: 0.9 },
  ];
  const book = view.sideRows(rows, "sell");
  assert.deepEqual(book.map((row) => row.price), [5, 6], "the book's order: cheapest first");
  assert.deepEqual(book.map((row) => row.depth), [0.75, 1], "depth: share at that price or better");
  const byQuantity = view.sideRows(rows, "sell", { key: "quantity", dir: -1, filter: "" });
  assert.deepEqual(byQuantity.map((row) => row.price), [5, 6]);
  assert.equal(byQuantity[0].depth, 0.75, "depth follows the price, not the sort");
  assert.deepEqual(view.sideRows(rows, "sell", { key: "station", dir: 1, filter: "" }).map((row) => row.stationName),
    ["Amarr VIII", "Jita IV - Moon 4"]);
  assert.deepEqual(view.sideRows(rows, "sell", { key: "price", dir: 1, filter: "amarr" }).map((row) => row.price), [6]);
  assert.deepEqual(view.sideRows(rows, "buy").map((row) => row.price), [6, 5], "buys: dearest first");
  const html = view.sideTableHtml(rows, "sell", false, { key: "price", dir: 1, filter: "" });
  assert.match(html, /data-mbsort="sell:price"/);
  assert.match(html, /--depth:75\.0%/);
  assert.match(html, /30 <span class="muted">\/ 40<\/span>/, "left / entered when part is filled");
  assert.match(view.sideTableHtml(rows, "sell", false, { key: "price", dir: 1, filter: "nowhere" }), /No order matches the filter/);
});

test("polish: recently viewed keeps ten, newest first, no repeats; the address round-trips", async () => {
  const view = await import("./app/playerMarketBrowser.js");
  let list = [];
  for (let id = 1; id <= 12; id += 1) list = view.rememberRecent(list, { id, name: "Item " + id });
  list = view.rememberRecent(list, { id: 5, name: "Item 5" });
  assert.equal(list.length, view.RECENT_MAX);
  assert.deepEqual(list.slice(0, 3).map((item) => item.id), [5, 12, 11]);
  assert.match(view.recentHtml(list), /Recently viewed/);
  assert.equal(view.recentHtml([]), "");
  assert.equal(view.hashFor(34, 10000002), "item=34&region=10000002");
  assert.equal(view.hashFor(34, view.ALL_REGIONS), "item=34&region=all");
  assert.deepEqual(view.itemFromHash("#item=34&region=10000002"), { typeID: 34, regionID: 10000002 });
  assert.deepEqual(view.itemFromHash("#item=34&region=all"), { typeID: 34, regionID: view.ALL_REGIONS });
  assert.deepEqual(view.itemFromHash("#item=34"), { typeID: 34, regionID: null });
  assert.equal(view.itemFromHash("#kill=5"), null, "a killmail link is not an item");
});

// ---- #531 polish item 4 (owner 17 Nov, Q2): "Capped" badge on system-funded buy orders, DEBUG ONLY ----

test("polish: a phantom bid is marked capped in the debug part only; the player answers never carry it", async () => {
  const { stationRow } = require("../../server/src/_secondary/luMonitor/marketBrowser");
  const phantom = stationRow({ bid: true, source: "seed", seed_source: "phantom", price: 4, vol_remaining: 5, type_id: 34 });
  const seedBid = stationRow({ bid: true, source: "seed", price: 4, vol_remaining: 5, type_id: 34 });
  assert.equal(phantom.debug.capped, true);
  assert.equal(seedBid.debug.capped, false);
  assert.equal("phantom" in phantom || "capped" in phantom, false, "nothing outside the debug part");
  assert.ok(!routes.PLAYER_STATION_ROW_FIELDS.includes("phantom") && !routes.PLAYER_TYPE_ROW_FIELDS.includes("phantom"));
  // Through both player routes, from a daemon whose book holds a phantom bid.
  routes.resetForTest();
  const book = JSON.parse(JSON.stringify(BOOK));
  book.buys.push({ ...BOOK.buys[0], order_id: "5764607523034234880", source: "seed", seed_source: "phantom", owner_id: undefined });
  const fake = { calls: [], async call(method) { this.calls.push(method);
    return method === "ListStationOrders" ? { station_id: 60003760, truncated: false, sells: [], buys: book.buys } : book; } };
  const seams = { marketDaemon: fake,
    worldData: { getStationByID: () => ({ stationName: "Jita 4-4", solarSystemID: 30000142, regionID: 10000002 }),
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9 }) },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) } };
  const playerBook = await routes.answer(seams, "/player/market/type", "/player/market/type?typeID=34&regionID=10000002&debug=1");
  const playerStation = await routes.answer(seams, "/player/market/station", "/player/market/station?stationID=60003760&debug=1");
  for (const answer of [playerBook, playerStation]) {
    const text = JSON.stringify(answer);
    assert.equal(answer.buys.length, 2, "the phantom bid is still listed, as a plain buy order");
    assert.ok(!/phantom|capped|Capped/.test(text), "no phantom or capped field on a player answer: " + text);
  }
  routes.resetForTest();
  const view = await import("./app/playerMarketBrowser.js");
  const debugHtml = view.sideTableHtml([{ ...phantom, stationName: "Jita 4-4" }, { ...seedBid, stationName: "Amarr" }], "buy", true);
  assert.equal((debugHtml.match(/>Capped</g) || []).length, 1, "Debug shows the badge on the phantom bid only");
  const playerHtml = view.sideTableHtml(playerBook.buys, "buy", false);
  assert.doesNotMatch(playerHtml, /Capped/, "the player page never shows it");
  const station = await import("./app/playerStation.js");
  assert.match(station.stationViewHtml({ ok: true, running: true, debug: true, stationName: "S", counts: {}, sells: [], buys: [phantom] }), />Capped</);
  assert.doesNotMatch(station.stationViewHtml(playerStation), /Capped/);
});

// ---- #531 polish item 3 (owner 17 Nov): jumps from your location, best deal per jump ----

test("polish: jumps come from the star map's gates by a breadth-first walk", async () => {
  const jumps = await import("./app/playerJumps.js");
  // A - B - C - D, and E off on its own.
  const map = { systems: [[1], [2], [3], [4], [5]], edges: [[0, 1], [1, 2], [2, 3]] };
  const neighbours = jumps.neighboursFromMap(map);
  assert.deepEqual(neighbours(2).sort(), [1, 3]);
  const from = jumps.jumpsFrom(1, neighbours);
  assert.deepEqual([...from.entries()], [[1, 0], [2, 1], [3, 2], [4, 3]]);
  assert.equal(from.has(5), false, "an unconnected system has no jump count");
  assert.equal(jumps.jumpsFrom(0, neighbours).size, 0);
  assert.deepEqual(jumps.neighboursFromMap(null)(1), []);
});

test("polish: ISK per jump is the saving (sellers) or gain (buyers) against the nearest order, best one marked", async () => {
  const jumps = await import("./app/playerJumps.js");
  const from = new Map([[10, 0], [20, 2], [30, 5]]);
  const sells = jumps.annotateJumps([
    { price: 10, volumeLeft: 100, systemID: 10 },  // nearest: the baseline
    { price: 8, volumeLeft: 100, systemID: 20 },   // saves 2 x 100 over 2 jumps = 100 per jump
    { price: 6, volumeLeft: 50, systemID: 30 },    // saves 4 x 50 over 5 jumps = 40 per jump
    { price: 7, volumeLeft: 10, systemID: 99 },    // unreachable
  ], "sell", from);
  assert.deepEqual(sells.map((row) => [row.jumps, row.perJump, row.bestPerJump]),
    [[0, 0, false], [2, 100, true], [5, 40, false], [null, null, false]]);
  const buys = jumps.annotateJumps([
    { price: 5, volumeLeft: 10, systemID: 10 },
    { price: 7, volumeLeft: 10, systemID: 20 },    // earns 2 x 10 over 2 jumps = 10
  ], "buy", from);
  assert.deepEqual(buys.map((row) => row.perJump), [0, 10]);
  assert.equal(buys[1].bestPerJump, true);
  assert.equal(jumps.annotateJumps([{ price: 1, volumeLeft: 1, systemID: 10 }], "sell", new Map())[0].perJump, null);
});

test("polish: with a location the book adds Jumps and ISK / jump columns, sortable, with the best marked", async () => {
  const view = await import("./app/playerMarketBrowser.js");
  const rows = [
    { price: 10, volumeLeft: 100, systemID: 10, stationName: "Here", systemName: "Home" },
    { price: 8, volumeLeft: 100, systemID: 20, stationName: "There", systemName: "Away" },
  ];
  const from = new Map([[10, 0], [20, 2]]);
  const html = view.sideTableHtml(rows, "sell", false, view.DEFAULT_VIEW.sell, from);
  assert.match(html, /data-mbsort="sell:jumps"/);
  assert.match(html, /data-mbsort="sell:perJump"/);
  assert.match(html, /100\.00 <span class="mbbadge">Best per jump<\/span>/);
  assert.doesNotMatch(view.sideTableHtml(rows, "sell", false), /Jumps/, "no location, no jump columns");
  const byJumps = view.sideRows(rows, "sell", { key: "jumps", dir: -1, filter: "" }, from);
  assert.deepEqual(byJumps.map((row) => row.systemName), ["Away", "Home"]);
});

test("polish: the panel tells the player page where the logged-in characters are, systems only", async () => {
  const panel = require("./panel.js");
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-monitor-where-"));
  const stubIcons = { available: false, problem: "none", clientBuild: null, generatedAtMs: 0, chromeNames: () => [],
    iconFileForType: () => null, renderFileForType: () => null, chromeFile: () => null, read: () => null };
  const server = panel.buildServer({ dbPath: path.join(workdir, "gamestore.sqlite"), handshakePath: path.join(workdir, "none.json"),
    iconBook: stubIcons, mapPath: null, marketTree: tree() });
  const port = await listen(server);
  try {
    const where = await get(port, "/api/player/location");
    assert.equal(where.status, 200, "answers in player mode");
    assert.deepEqual(where.json.systems, [], "no server, no systems");
  } finally {
    server.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

// ---- #531 polish item 5 (owner 17 Nov): market pulse ----

test("polish: the pulse is one read-only GetRegionPulse per region a minute, named, unavailable when it fails", async () => {
  const calls = [];
  const fake = { async call(method, params) {
    calls.push([method, params]);
    return { region_id: 10000002, items_traded: 1234,
      top_spreads: [{ type_id: 35, best_ask_price: 10, best_bid_price: 5, spread_percent: 50, total_ask_quantity: 9, total_bid_quantity: 3 }],
      most_stocked: [{ type_id: 34, best_ask_price: 5, total_ask_quantity: 1000, ask_value: 5000 }] };
  } };
  const browser = createMarketBrowser({ daemon: fake, typeName: (id) => ({ 34: "Tritanium", 35: "Pyerite" })[id] });
  const answer = await browser.pulse({ regionID: 10000002 });
  assert.deepEqual(calls, [["GetRegionPulse", { region_id: 10000002, limit: 10 }]]);
  assert.equal(answer.itemsTraded, 1234);
  assert.equal(answer.spreads[0].typeName, "Pyerite");
  assert.equal(answer.stocked[0].value, 5000);
  await browser.pulse({ regionID: 10000002 });
  assert.equal(calls.length, 1, "kept a minute");
  assert.equal((await browser.pulse({})).needsPick, true);
  const old = createMarketBrowser({ daemon: { async call() { throw Object.assign(new Error("unsupported market RPC method: GetRegionPulse"), { code: -32601 }); } } });
  const failed = await old.pulse({ regionID: 10000002 });
  assert.equal(failed.running, false);
  assert.match(failed.reason, /rebuild and restart the market/);
  const view = await import("./app/playerMarketBrowser.js");
  const html = view.pulseHtml(answer, { regionName: "The Forge" });
  for (const text of ["Market pulse: The Forge", "1,234 items traded", "Widest spreads", "Pyerite", "50.0%", "Most stock by value",
    "Tritanium", "5,000.00", 'data-mbtype="35"']) assert.ok(html.includes(text), text);
  assert.match(view.pulseHtml(failed), /Market pulse unavailable/);
  assert.ok(!/owner|orderID|source/i.test(JSON.stringify(answer)), "no owner data");
});

test("polish: the player pulse route is built from field lists; an extra field never reaches it", async () => {
  routes.resetForTest();
  const fake = { async call() {
    return { region_id: 10000002, items_traded: 2, secretHint: "x",
      top_spreads: [{ type_id: 35, best_ask_price: 10, best_bid_price: 5, spread_percent: 50, total_ask_quantity: 9,
        total_bid_quantity: 3, owner_id: 99 }],
      most_stocked: [{ type_id: 34, best_ask_price: 5, total_ask_quantity: 1000, ask_value: 5000, owner_id: 99 }] };
  } };
  const seams = { marketDaemon: fake, itemTypes: { resolveItemByTypeID: () => ({ name: "T" }) } };
  const player = await routes.answer(seams, "/player/market/pulse", "/player/market/pulse?regionID=10000002");
  assert.ok(Object.keys(player).every((key) => routes.PLAYER_PULSE_FIELDS.includes(key)), Object.keys(player).join(","));
  for (const row of player.spreads) assert.ok(Object.keys(row).every((key) => routes.PLAYER_PULSE_SPREAD_FIELDS.includes(key)));
  for (const row of player.stocked) assert.ok(Object.keys(row).every((key) => routes.PLAYER_PULSE_STOCK_FIELDS.includes(key)));
  // A field the operator answer gains later is dropped on the player route.
  const extra = routes.playerPulseAnswer({ ok: true, running: true, regionID: 1, futureOwner: "x",
    spreads: [{ typeID: 1, debug: { ownerID: 7 } }], stocked: [{ typeID: 2, ownerName: "y" }] });
  assert.ok(!/futureOwner|debug|ownerName|ownerID/.test(JSON.stringify(extra)));
  assert.equal(player.spreads[0].typeName, "T");
  routes.resetForTest();
});

test("Market: a player row carries when it ends and whether the NPC market seeded it, and still no owner, order ID or issue time", async () => {
  routes.resetForTest();
  const seams = { marketDaemon: daemon(),
    worldData: { getStationByID: (id) => (PLACES[id] ? { stationName: PLACES[id].stationName, solarSystemID: PLACES[id].systemID, regionID: 10000002 } : null),
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9, regionID: 10000002 }) },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) } };
  const player = await routes.answer(seams, "/player/market/type", "/player/market/type?typeID=34&regionID=10000002");
  const issued = Date.parse("2026-11-01T00:00:00Z");
  assert.equal(player.sells[0].seeded, true);
  assert.equal(player.sells[0].expiresAtMs, issued + 3650 * 86_400_000);
  assert.equal(player.sells[1].seeded, false);
  assert.equal(player.sells[1].expiresAtMs, issued + 90 * 86_400_000);
  assert.equal(player.buys[0].seeded, false, "a station buy order is not seeded");
  assert.ok(!JSON.stringify(player).includes("issuedAtMs") && !JSON.stringify(player).includes("durationDays"));
  routes.resetForTest();
});

test("Market: an order with no issue time or no duration has no end, not a wrong one", async () => {
  const { browser } = reader({ calls: [], async call() {
    const book = JSON.parse(JSON.stringify(BOOK));
    delete book.sells[0].issued_at;
    book.sells[1].duration_days = 0;
    return book;
  } });
  const answer = await browser.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(answer.sells[0].expiresAtMs, null);
  assert.equal(answer.sells[1].expiresAtMs, null);
});

test("Market: New Eden reads every region once, merges the books cheapest first, and keeps the minute", async () => {
  const calls = [];
  const fake = { calls, async call(method, params) { calls.push([method, params]); return JSON.parse(JSON.stringify(BOOK)); } };
  const nowMs = { value: 1_000_000 };
  const browser = createMarketBrowser({ daemon: fake, now: () => nowMs.value, describeStation: (id) => PLACES[id] || null,
    typeName: () => "Tritanium", listRegions: () => [10000002, 10000043, 10000044] });
  const answer = await browser.byType({ typeID: 34, everywhere: true });
  assert.equal(answer.running, true);
  assert.equal(answer.regionID, 0);
  assert.deepEqual(calls.map(([method, params]) => [method, params.region_id]), [["GetOrders", 10000002], ["GetOrders", 10000043], ["GetOrders", 10000044]]);
  assert.deepEqual(answer.counts, { sells: 6, buys: 3 });
  assert.deepEqual(answer.sells.map((row) => row.price), [5, 5, 5, 5.5, 5.5, 5.5]);
  assert.equal(answer.truncated, false);
  await browser.byType({ typeID: 34, everywhere: true });
  assert.equal(calls.length, 3, "inside the minute it is a cache hit");
  const one = await browser.byType({ typeID: 34, regionID: 10000002 });
  assert.equal(one.sells.length, 2, "a single region is its own read");
  assert.equal((await browser.byType({ typeID: 0, everywhere: true })).needsPick, true);
});

test("Market: New Eden sends the best thousand rows a side and says how many there really are; a region that fails is a partial read", async () => {
  const many = JSON.parse(JSON.stringify(BOOK));
  many.sells = Array.from({ length: 600 }, (_v, i) => ({ ...BOOK.sells[1], order_id: String(i), price: 10 + i }));
  const fake = { calls: [], async call(method, params) {
    if (params.region_id === 10000044) throw new Error("region down");
    return JSON.parse(JSON.stringify(many));
  } };
  const browser = createMarketBrowser({ daemon: fake, describeStation: (id) => PLACES[id] || null, typeName: () => "Tritanium",
    listRegions: () => [10000002, 10000043, 10000044] });
  const answer = await browser.byType({ typeID: 34, everywhere: true });
  assert.equal(answer.running, true);
  assert.equal(answer.sells.length, 1000);
  assert.equal(answer.counts.sells, 1200);
  assert.equal(answer.truncated, true);
  assert.equal(answer.rowLimit, 1000);
  assert.equal(answer.partial, true);
  const allDown = createMarketBrowser({ daemon: { async call() { throw new Error("down"); } }, listRegions: () => [10000002] });
  const failed = await allDown.byType({ typeID: 34, everywhere: true });
  assert.equal(failed.running, false);
  assert.match(failed.reason, /did not answer/);
});

test("Market: the player route reads New Eden for regionID 0 and nothing else does", async () => {
  routes.resetForTest();
  const fake = daemon();
  const seams = { marketDaemon: fake,
    worldData: { getSolarSystems: () => [{ regionID: 10000002 }, { regionID: 10000043 }, { regionID: 11000001 }],
      getStationByID: (id) => (PLACES[id] ? { stationName: PLACES[id].stationName, solarSystemID: PLACES[id].systemID, regionID: 10000002 } : null),
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9, regionID: 10000002 }) },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) } };
  const everywhere = await routes.answer(seams, "/player/market/type", "/player/market/type?typeID=34&regionID=0");
  assert.equal(everywhere.running, true);
  assert.equal(everywhere.regionID, 0);
  assert.deepEqual(fake.calls.map(([, params]) => params.region_id), [10000002, 10000043], "K-space regions only");
  for (const key of ["truncated", "rowLimit", "partial"]) assert.ok(key in everywhere, key);
  routes.resetForTest();
  const missing = await routes.answer(seams, "/player/market/type", "/player/market/type?typeID=34");
  assert.equal(missing.needsPick, true, "no region is still no region");
  routes.resetForTest();
});
