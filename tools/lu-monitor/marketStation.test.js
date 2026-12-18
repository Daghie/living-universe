"use strict";
/**
 * b26 L5: "Load station" -- one station's orders and NPC shop stock.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/marketStation.test.js
 *
 * Proof rows covered here (the world half of L5-1 is the staged run):
 *   L5-1 the reader passes the daemon's station rows through unchanged in order and amount (the
 *        daemon half, "same rows as GetOrders filtered to the station", is the Rust test
 *        station_orders_tests.rs);
 *   L5-2 the player route and page carry no owner, age, source or ID;
 *   L5-3 one station per request, one daemon call a minute (cache hit, joined read), no other
 *        daemon method;
 *   L5-4 a daemon that is down, or too old to know the read, is "unavailable", never zeros.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMarketBrowser, rangeLabel, STATION_CACHE_MS, STATIONS_MAX } =
  require("../../server/src/_secondary/luMonitor/marketBrowser");
const routes = require("../../server/src/_secondary/luMonitor/marketBrowserRoutes");
const { Bridge } = require("./bridge");
const { NameBook } = require("./names");

const STATION = 60003760;

function daemonRow(overrides = {}) {
  return { order_id: "9001", price: 5.5, vol_remaining: 10, type_id: 34, range_value: 32767, vol_entered: 20,
    min_volume: 1, bid: false, issued_at: "2026-11-01T10:00:00Z", duration_days: 90, station_id: STATION,
    region_id: 10000002, solar_system_id: 30000142, constellation_id: 20000020, source: "player", owner_id: 90000001,
    ...overrides };
}

const ANSWER = {
  station_id: STATION, truncated: false,
  sells: [daemonRow({ order_id: "4611686018427387904", source: "seed", owner_id: undefined, vol_remaining: 1000, price: 5 }),
    daemonRow({ order_id: "11", source: "player", price: 5.5 }),
    daemonRow({ order_id: "12", source: "living_station", owner_id: 1000035, price: 6, type_id: 35 })],
  buys: [daemonRow({ order_id: "13", bid: true, price: 4.5, range_value: -1, min_volume: 5 }),
    daemonRow({ order_id: "5764607523034234880", bid: true, source: "seed", seed_source: "phantom", owner_id: undefined,
      price: 4.2, range_value: 32767 })],
};

function fakeDaemon({ answer = ANSWER, fail = null } = {}) {
  const calls = [];
  return { calls, async call(method, params) {
    calls.push([method, params]);
    if (fail) throw fail;
    return JSON.parse(JSON.stringify(answer));
  } };
}

const describeStation = (stationID) => (stationID === STATION || stationID === STATION + 1 || stationID > 1000
  ? { stationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant", systemID: 30000142, systemName: "Jita",
    security: 0.95, regionID: 10000002 } : null);

function browser({ daemon = fakeDaemon(), allowDebug = true, nowMs = { value: 1_000_000 } } = {}) {
  const reader = createMarketBrowser({ daemon, describeStation, allowDebug, now: () => nowMs.value,
    typeName: (typeID) => ({ 34: "Tritanium", 35: "Pyerite" })[typeID] || null,
    ownerName: (ownerID) => ({ 90000001: "Test Pilot", 1000035: "Caldari Navy" })[ownerID] || null });
  return { reader, daemon, nowMs };
}

test("L5-1: every daemon row comes through once, in the daemon's order, with its price and quantity", async () => {
  const { reader } = browser();
  const answer = await reader.byStation({ stationID: STATION });
  assert.equal(answer.running, true);
  assert.equal(answer.stationName, "Jita IV - Moon 4 - Caldari Navy Assembly Plant");
  assert.equal(answer.systemName, "Jita");
  assert.deepEqual(answer.sells.map((row) => [row.typeName, row.price, row.volumeLeft, row.npcShop]),
    [["Tritanium", 5, 1000, true], ["Tritanium", 5.5, 10, false], ["Pyerite", 6, 10, false]]);
  assert.deepEqual(answer.buys.map((row) => [row.price, row.minVolume, row.range, row.npcShop]),
    [[4.5, 5, "Station", false], [4.2, 1, "Region", false]]);
  assert.deepEqual(answer.counts, { sells: 3, buys: 2, npcShop: 1 });
  assert.equal(answer.truncated, false);
});

test("L5-2: the player answer carries no owner, age, source or order ID, whatever the query asks", async () => {
  const { reader } = browser();
  const raw = await reader.byStation({ stationID: STATION, debug: true }, { allowDebug: false });
  assert.equal(raw.debug, false);
  assert.ok(raw.sells.every((row) => !("debug" in row)), "a narrowed call drops debug rows");
  const player = routes.playerStationAnswer(await browser().reader.byStation({ stationID: STATION, debug: true }));
  const text = JSON.stringify(player);
  for (const leak of ["owner", "orderID", "9001", "issued", "source", "Test Pilot", "ownerName", "phantom", "work"]) {
    assert.ok(!text.includes(leak), `player answer must not contain ${leak}`);
  }
  for (const row of [...player.sells, ...player.buys]) {
    assert.deepEqual(Object.keys(row).sort(), [...routes.PLAYER_STATION_ROW_FIELDS].filter((field) => field in row).sort());
  }
  assert.equal(player.sells.length, 3);
});

test("debug rows name the owner and the source only on a mount that allows debug", async () => {
  const debugAnswer = await browser().reader.byStation({ stationID: STATION, debug: true });
  assert.equal(debugAnswer.debug, true);
  assert.deepEqual(debugAnswer.sells.map((row) => row.debug.source), ["seed", "player", "living_station"]);
  assert.equal(debugAnswer.sells[1].debug.ownerName, "Test Pilot");
  assert.equal(debugAnswer.buys[1].debug.source, "phantom");
  assert.equal(debugAnswer.sells[1].debug.orderID, "11");
  const locked = await browser({ allowDebug: false }).reader.byStation({ stationID: STATION, debug: true });
  assert.equal(locked.debug, false, "a mount without debug ignores debug=1");
  assert.ok(locked.sells.every((row) => !("debug" in row)));
});

test("L5-3: one daemon read per station a minute, joined while running, ring of eight, read-only method only", async () => {
  const { reader, daemon, nowMs } = browser();
  const [first, second] = await Promise.all([reader.byStation({ stationID: STATION }), reader.byStation({ stationID: STATION })]);
  assert.equal(first.running && second.running, true);
  assert.equal(daemon.calls.length, 1, "a second Load while the first runs waits for it");
  assert.deepEqual(daemon.calls[0], ["ListStationOrders", { station_id: STATION, limit: 2000 }]);
  nowMs.value += STATION_CACHE_MS - 1;
  const cached = await reader.byStation({ stationID: STATION });
  assert.equal(daemon.calls.length, 1, "inside the minute it is a cache hit");
  assert.equal(cached.ageMs, STATION_CACHE_MS - 1);
  assert.equal(reader.work.cacheHits, 1);
  nowMs.value += 1;
  await reader.byStation({ stationID: STATION });
  assert.equal(daemon.calls.length, 2, "read again once the minute is up");
  for (let index = 1; index <= STATIONS_MAX; index += 1) await reader.byStation({ stationID: 70000000 + index });
  await reader.byStation({ stationID: STATION });
  assert.equal(daemon.calls.length, 2 + STATIONS_MAX + 1, "the ring keeps eight stations, so the first fell out");
  assert.ok(daemon.calls.every(([method]) => method === "ListStationOrders"), "no other daemon method, no write");
});

test("L5-3: no station, or one that does not exist, never reaches the daemon", async () => {
  const { reader, daemon } = browser();
  const none = await reader.byStation({ stationID: "" });
  assert.equal(none.running, false);
  assert.equal(none.needsStation, true);
  const unknown = await reader.byStation({ stationID: 5 });
  assert.equal(unknown.running, false);
  assert.match(unknown.reason, /no such station/);
  assert.equal(daemon.calls.length, 0);
});

test("L5-4: a daemon that is down, or too old for the read, is unavailable -- never an empty station", async () => {
  const down = await browser({ daemon: fakeDaemon({ fail: new Error("connect ECONNREFUSED 127.0.0.1:40111") }) })
    .reader.byStation({ stationID: STATION });
  assert.equal(down.running, false);
  assert.match(down.reason, /market daemon did not answer: connect ECONNREFUSED/);
  assert.equal(down.sells, undefined);
  assert.equal(down.counts, undefined);
  const flaky = fakeDaemon({ fail: new Error("connect ECONNREFUSED") });
  const { reader: retrying } = browser({ daemon: flaky });
  await retrying.byStation({ stationID: STATION });
  flaky.call = async (method, params) => { flaky.calls.push([method, params]); return JSON.parse(JSON.stringify(ANSWER)); };
  const back = await retrying.byStation({ stationID: STATION });
  assert.equal(back.running, true, "a failed read is not kept: the next Load asks again (review note 1)");
  assert.equal(flaky.calls.length, 2);
  const old = await browser({ daemon: fakeDaemon({ fail: Object.assign(new Error("unsupported market RPC method: ListStationOrders"), { code: -32601 }) }) })
    .reader.byStation({ stationID: STATION });
  assert.equal(old.running, false);
  assert.match(old.reason, /older than the Monitor: rebuild and restart the market/);
  const absent = await createMarketBrowser({ describeStation }).byStation({ stationID: STATION });
  assert.equal(absent.running, false);
  assert.match(absent.reason, /no market daemon client/);
  const player = routes.playerStationAnswer(down);
  assert.equal(player.running, false);
  assert.deepEqual(player.sells, []);
  assert.match(player.reason, /did not answer/);
});

test("a station over the row limit says it was capped", async () => {
  const { reader } = browser({ daemon: fakeDaemon({ answer: { ...ANSWER, truncated: true } }) });
  const answer = await reader.byStation({ stationID: STATION });
  assert.equal(answer.truncated, true);
  assert.equal(answer.rowLimit, 2000);
});

test("range labels follow the game's market window", () => {
  assert.deepEqual([-1, 0, 1, 5, 32767].map(rangeLabel), ["Station", "Solar system", "1 jump", "5 jumps", "Region"]);
});

test("the routes module answers both routes from the bridge's seams and narrows the player one", async () => {
  routes.resetForTest();
  const daemon = fakeDaemon();
  const seams = {
    marketDaemon: daemon,
    worldData: { getStationByID: (id) => (id === STATION ? { stationName: "Jita 4-4", solarSystemID: 30000142, regionID: 10000002 } : null),
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.946, regionID: 10000002 }) },
    itemTypes: { resolveItemByTypeID: (typeID) => ({ name: "Type" + typeID }) },
    corporations: { getOwnerLookupRecord: (ownerID) => (ownerID === 1000035 ? { ownerName: "Caldari Navy" } : null) },
    pilotDirectory: { getPilotRecord: () => null },
  };
  const operator = await routes.answer(seams, "/market/station", `/market/station?stationID=${STATION}&debug=1`);
  assert.equal(operator.debug, true);
  assert.equal(operator.stationName, "Jita 4-4");
  assert.equal(operator.sells[2].debug.ownerName, "Caldari Navy");
  const player = await routes.answer(seams, "/player/market/station", `/player/market/station?stationID=${STATION}&debug=1`);
  assert.equal(player.debug, false);
  assert.ok(!JSON.stringify(player).includes("Caldari Navy"));
  assert.equal(daemon.calls.length, 1, "both routes share one reader and its cache");
  routes.resetForTest();
});

test("panel bridge forwards one station, debug only when asked, and never debug on the player route", async () => {
  const bridge = new Bridge("/unused/scratch-handshake.json");
  const calls = [];
  bridge._request = async (...args) => { calls.push(args.slice(0, 2)); return { online: false }; };
  await bridge.marketStation("60003760");
  await bridge.marketStation(60003760, { debug: true });
  await bridge.playerMarketStation("60003760x");
  assert.deepEqual(calls, [["GET", "/market/station?stationID=60003760"], ["GET", "/market/station?stationID=60003760&debug=1"],
    ["GET", "/player/market/station?stationID=0"]]);
});

test("the station box finds stations by name or ID from names.json", () => {
  const book = new NameBook({ stations: { 60003760: { name: "Jita IV - Moon 4 - Caldari Navy Assembly Plant", systemID: 30000142 },
    60003761: { name: "Perimeter II - Moon 1 - Caldari Navy Logistic Support", systemID: 30000144 },
    60000004: { name: "Ambaron VII - Jita Trading Hub", systemID: 1 } } });
  assert.deepEqual(book.findStations("jita").map((station) => station.id), [60003760, 60000004], "prefix before substring");
  assert.deepEqual(book.findStations("60003761").map((station) => station.id), [60003761]);
  assert.deepEqual(book.findStations("  "), []);
  assert.deepEqual(book.findStations("nowhere"), []);
});

test("the page draws the station view without owner columns, and says why when it cannot", async () => {
  const view = await import("./app/playerStation.js");
  const player = routes.playerStationAnswer(await browser().reader.byStation({ stationID: STATION }));
  const html = view.stationViewHtml(player, { regionName: () => "The Forge" });
  assert.match(html, /Jita IV - Moon 4/);
  assert.match(html, /The Forge/);
  assert.match(html, /NPC shop/);
  assert.match(html, /Tritanium/);
  assert.doesNotMatch(html, /Owner|Order ID|Issued|Source/);
  assert.match(view.stationViewHtml(player, { itemText: "pyer" }), /Pyerite/);
  assert.doesNotMatch(view.stationViewHtml(player, { itemText: "pyer" }), /Tritanium/);
  const debugHtml = view.stationViewHtml(await browser().reader.byStation({ stationID: STATION, debug: true }));
  assert.match(debugHtml, /Owner/);
  assert.match(debugHtml, /Test Pilot/);
  const down = view.stationViewHtml({ ok: true, running: false, stationID: STATION, stationName: "Jita 4-4",
    reason: "the market daemon did not answer: x" });
  assert.match(down, /Unavailable: the market daemon did not answer/);
  assert.doesNotMatch(down, /Sell orders/);
  assert.equal(view.stationIDFrom("Jita 4-4", [{ id: 5, name: "Jita 4-4" }]), 5);
  assert.equal(view.stationIDFrom("60003760", []), 60003760);
  assert.equal(view.stationIDFrom("jita", []), 0);
});

// b26 GC-FINAL live bug (TO 83479af3, 17 Nov): the bridge's seam is the modApi domain, i.e. the
// MODULE { MarketDaemonClient, marketDaemonClient, ... }, not the client. Unit tests had mocked a
// client, so the station view answered "no market daemon client" on a real server.
test("live bug: the routes find the client inside the real marketDaemonClient module", async () => {
  routes.resetForTest();
  const realModule = require("../../server/src/services/market/marketDaemonClient");
  assert.equal(typeof realModule.call, "undefined", "the module itself has no call()");
  const client = realModule.marketDaemonClient;
  const calls = [];
  const original = client.call;
  client.call = async (method, params) => { calls.push([method, params]); return JSON.parse(JSON.stringify(ANSWER)); };
  try {
    const seams = { marketDaemon: realModule,
      worldData: { getStationByID: () => ({ stationName: "Jita 4-4", solarSystemID: 30000142, regionID: 10000002 }),
        getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9 }) },
      itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) } };
    const answer = await routes.answer(seams, "/player/market/station", `/player/market/station?stationID=${STATION}`);
    assert.equal(answer.running, true, answer.reason);
    assert.equal(calls[0][0], "ListStationOrders");
    // And the bridge's seam itself hands over the client, not the module.
    const serverSource = require("node:fs").readFileSync(require.resolve("../../server/src/_secondary/luMonitor/server.js"), "utf8");
    assert.match(serverSource, /marketDaemon: \(engineOrNull\("marketDaemonClient", "market daemon client"\) \|\| \{\}\)\.marketDaemonClient/);
  } finally {
    client.call = original;
    routes.resetForTest();
  }
});

// ---- b27: big hubs (Jita) -- pages and an item search past the 2,000-row cap ----

test("b27 paging: a page and an item search are their own bounded daemon reads, cached apart", async () => {
  const calls = [];
  const fake = { async call(method, params) {
    calls.push(params);
    return { ...JSON.parse(JSON.stringify(ANSWER)), truncated: !params.type_ids, next_after_type_id: params.type_ids ? null : 35 };
  } };
  const { reader } = browser({ daemon: fake });
  const first = await reader.byStation({ stationID: STATION });
  assert.equal(first.truncated, true);
  assert.equal(first.nextAfterTypeID, 35);
  assert.equal(first.afterTypeID, null);
  const next = await reader.byStation({ stationID: STATION, afterTypeID: 35 });
  assert.equal(next.afterTypeID, 35);
  const search = await reader.byStation({ stationID: STATION, typeIDs: "40000,34,34,0", afterTypeID: 99 });
  assert.equal(search.searched, true);
  assert.deepEqual(calls, [
    { station_id: STATION, limit: 2000 },
    { station_id: STATION, limit: 2000, after_type_id: 35 },
    { station_id: STATION, limit: 2000, type_ids: [34, 40000] },
  ], "a search ignores the page; types deduplicated and sorted");
  await reader.byStation({ stationID: STATION, afterTypeID: 35 });
  assert.equal(calls.length, 3, "each page is kept its minute");
  const many = Array.from({ length: 150 }, (_, index) => index + 1).join(",");
  await reader.byStation({ stationID: STATION, typeIDs: many });
  assert.equal(calls[3].type_ids.length, 100, "at most 100 items per search");
});

test("b27 paging: the routes, the bridge and the player fields carry the page", async () => {
  routes.resetForTest();
  const calls = [];
  const seams = { marketDaemon: { async call(method, params) { calls.push(params);
      return { ...JSON.parse(JSON.stringify(ANSWER)), truncated: true, next_after_type_id: 35 }; } },
    worldData: { getStationByID: () => ({ stationName: "Jita 4-4", solarSystemID: 30000142, regionID: 10000002 }),
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9 }) },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) } };
  const player = await routes.answer(seams, "/player/market/station", `/player/market/station?stationID=${STATION}&afterTypeID=20`);
  assert.equal(calls[0].after_type_id, 20);
  assert.equal(player.nextAfterTypeID, 35);
  assert.equal(player.afterTypeID, 20);
  assert.equal(player.searched, false);
  routes.resetForTest();
  const bridge = new Bridge("/unused/scratch-handshake.json");
  const sent = [];
  bridge._request = async (...args) => { sent.push(args[1]); return { online: false }; };
  await bridge.playerMarketStation(STATION, { afterTypeID: 35 });
  await bridge.playerMarketStation(STATION, { typeIDs: "34,40000", afterTypeID: 35 });
  await bridge.marketStation(STATION, { debug: true, typeIDs: [34] });
  assert.deepEqual(sent, [`/player/market/station?stationID=${STATION}&afterTypeID=35`,
    `/player/market/station?stationID=${STATION}&typeIDs=34,40000`, `/market/station?stationID=${STATION}&typeIDs=34&debug=1`]);
});

test("b27 paging: the page offers Next / First page and a whole-station item search", async () => {
  const view = await import("./app/playerStation.js");
  const first = view.pagerHtml({ truncated: true, rowLimit: 2000, nextAfterTypeID: 35, afterTypeID: null }, "core");
  assert.match(first, /data-stnext="35"/);
  assert.match(first, /Search the whole station for "core"/);
  assert.doesNotMatch(first, /data-stfirst/);
  const later = view.pagerHtml({ truncated: false, afterTypeID: 35 }, "");
  assert.match(later, /First page/);
  assert.match(later, /Type an item name/);
  assert.match(view.pagerHtml({ searched: true }), /Whole station/);
  assert.equal(view.pagerHtml({ truncated: false, afterTypeID: null }), "", "a small station shows no pager");
});

test("F1: a typed station survives the next Station View prefill; an empty or prefilled box is refilled", async () => {
  const view = await import("./app/playerStation.js");
  const boxNode = { value: "" };
  const viewNode = { innerHTML: "", querySelector: () => null };
  const formNode = { innerHTML: "", addEventListener() {} };
  const names = { 60003760: "Station A", 60003761: "Station B" };
  const saved = { document: global.document, fetch: global.fetch };
  global.document = { getElementById: (id) => (id === "tstq" ? boxNode : null) };
  global.fetch = async (url) => {
    const id = Number(/stationID=(\d+)/.exec(url)[1]);
    return { json: async () => ({ online: true, running: false, stationName: names[id], sells: [], buys: [] }) };
  };
  try {
    const mount = view.mountStationView({ prefix: "t", formNode, viewNode, apiBase: "api/x", player: true });
    const A = async () => ({ id: 60003760, name: "Station A" });
    await mount.prefill(A);
    assert.equal(boxNode.value, "Station A", "empty box is filled with the docked station");
    await mount.prefill(A);
    assert.equal(boxNode.value, "Station A", "a prefill-filled box is refilled");
    mount.state.stationID = 60003761; boxNode.value = "Station B"; await mount.load({ keepStation: true });
    assert.equal(boxNode.value, "Station B");
    await mount.prefill(A);
    assert.equal(boxNode.value, "Station B", "typed station B is not overwritten by prefill A");
    assert.equal(mount.state.stationID, 60003761);
  } finally { global.document = saved.document; global.fetch = saved.fetch; }
});
