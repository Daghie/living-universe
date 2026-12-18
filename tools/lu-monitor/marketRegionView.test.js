"use strict";
/**
 * Monitor UI v1: the Market tab's traded items for one region and the market-group tree pruned to
 * them (marketRegionView.js), and the player routes that carry them and the off-grid killmails.
 * Contract: internal-docs/reviewers/monitor/API-monitor-ui-v1-20261118.md.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/marketRegionView.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { MarketTree, buildMarketTree } = require("./marketTree");
const { createRegionItemView, ROWS_CACHE_MS, REGIONS_MAX } = require("./marketRegionView");
const panel = require("./panel.js");

const GROUP_LINES = [
  { _key: 475, name: { en: "Manufacture & Research" } },
  { _key: 533, name: { en: "Materials" }, parentGroupID: 475 },
  { _key: 1857, name: { en: "Minerals" }, parentGroupID: 533 },
  { _key: 1860, name: { en: "Salvage" }, parentGroupID: 533 },
  { _key: 4, name: { en: "Ships" } },
  { _key: 5, name: { en: "Frigates" }, parentGroupID: 4 },
  { _key: 6, name: { en: "Empty Group" } },
].map((row) => JSON.stringify(row));
const TYPE_LINES = [
  { _key: 34, name: { en: "Tritanium" }, marketGroupID: 1857, published: true },
  { _key: 35, name: { en: "Pyerite" }, marketGroupID: 1857, published: true },
  { _key: 9034, name: { en: "Compressed Tritanium" }, marketGroupID: 1857, published: true },
  { _key: 25595, name: { en: "Alloyed Tritanium Bar" }, marketGroupID: 1860, published: true },
  { _key: 587, name: { en: "Rifter" }, marketGroupID: 5, published: true },
  { _key: 999, name: { en: "Never Traded" }, marketGroupID: 6, published: true },
].map((row) => JSON.stringify(row));
const tree = () => new MarketTree(buildMarketTree(GROUP_LINES, TYPE_LINES, 1));

// [typeID, name, bestSell, bestBuy, forSale, wanted]; 777 is not in the tree.
const ROWS = [
  [34, "Tritanium", 5.2, 4.7, 5_000_000, 120_000],
  [35, "Pyerite", 9, null, 100, 0],
  [9034, "Compressed Tritanium", 50, 40, 10, 5],
  [25595, "Alloyed Tritanium Bar", null, 3, 0, 40],
  [587, "Rifter", 400_000, 390_000, 7, 2],
  [777, "Mystery Item", 1, null, 1, 0],
];

function bridgeWith(rows = ROWS, { fail = false } = {}) {
  const calls = [];
  return { calls, marketItems: async (regionID) => {
    calls.push(regionID);
    if (fail) return { ok: true, running: false, reason: "the market daemon did not answer: closed" };
    return { ok: true, running: true, serverTime: 5, regionID, ageMs: 100, cacheMs: 60_000, rows };
  } };
}

test("items: listed with the tree's group, spread and units; only traded items", async () => {
  const view = createRegionItemView({ bridge: bridgeWith(), tree });
  const answer = await view.items({ regionID: 10000002 });
  assert.equal(answer.running, true);
  assert.deepEqual([answer.treeAvailable, answer.total, answer.matched, answer.offset, answer.limit], [true, 6, 6, 0, 100]);
  const byID = Object.fromEntries(answer.items.map((item) => [item.typeID, item]));
  assert.deepEqual(byID[34], { typeID: 34, name: "Tritanium", groupID: 1857, bestSell: 5.2, bestBuy: 4.7,
    spreadPercent: ((5.2 - 4.7) / 5.2) * 100, forSale: 5_000_000, wanted: 120_000 });
  assert.equal(byID[35].spreadPercent, null, "no buyers: no spread");
  assert.equal(byID[25595].bestSell, null);
  assert.equal(byID[777].groupID, null, "not in the tree");
  assert.deepEqual(answer.items.map((item) => item.name).slice(0, 3), ["Alloyed Tritanium Bar", "Compressed Tritanium", "Mystery Item"],
    "name order by default");
});

test("items: a group includes its sub-groups; 'none' is the items the tree does not know; the search and the sorts", async () => {
  const view = createRegionItemView({ bridge: bridgeWith(), tree });
  const materials = await view.items({ regionID: 1, group: 533 });
  assert.deepEqual(materials.items.map((item) => item.typeID).sort((a, b) => a - b), [34, 35, 9034, 25595]);
  assert.equal(materials.matched, 4);
  assert.equal(materials.total, 6, "total ignores the filter");
  assert.deepEqual((await view.items({ regionID: 1, group: "none" })).items.map((item) => item.typeID), [777]);
  assert.deepEqual((await view.items({ regionID: 1, group: 424242 })).items, [], "an unknown group matches nothing");
  assert.deepEqual((await view.items({ regionID: 1, q: "TRIT" })).items.map((item) => item.typeID).sort((a, b) => a - b), [34, 9034, 25595]);
  assert.equal((await view.items({ regionID: 1, q: "t" })).matched, 6, "one letter is not a search");
  const bySell = await view.items({ regionID: 1, sort: "sell", dir: "desc" });
  assert.deepEqual(bySell.items.map((item) => item.typeID), [587, 9034, 35, 34, 777, 25595], "empty sell side goes last");
  const bySellAsc = await view.items({ regionID: 1, sort: "sell" });
  assert.equal(bySellAsc.items[bySellAsc.items.length - 1].typeID, 25595, "and last again ascending");
  const bySpread = await view.items({ regionID: 1, sort: "spread", dir: "desc" });
  assert.equal(bySpread.items[0].typeID, 9034);
  assert.deepEqual((await view.items({ regionID: 1, sort: "wanted", dir: "desc" })).items.slice(0, 2).map((item) => item.typeID), [34, 25595]);
  assert.equal((await view.items({ regionID: 1, sort: "constructor" })).items[0].name, "Alloyed Tritanium Bar", "an unknown sort is name");
});

test("items: own=1 lists only the items filed directly in a group (groups that hold items and sub-groups)", async () => {
  const lines = [...GROUP_LINES, JSON.stringify({ _key: 7, name: { en: "Mixed" } }), JSON.stringify({ _key: 8, name: { en: "Mixed Child" }, parentGroupID: 7 })];
  const types = [...TYPE_LINES, JSON.stringify({ _key: 700, name: { en: "Own Item" }, marketGroupID: 7, published: true }),
    JSON.stringify({ _key: 800, name: { en: "Child Item" }, marketGroupID: 8, published: true })];
  const mixed = () => new MarketTree(buildMarketTree(lines, types, 1));
  const rows = [[700, "Own Item", 1, null, 1, 0], [800, "Child Item", 2, null, 1, 0]];
  const view = createRegionItemView({ bridge: bridgeWith(rows), tree: mixed });
  assert.deepEqual((await view.items({ regionID: 1, group: 7 })).items.map((item) => item.typeID).sort(), [700, 800]);
  assert.deepEqual((await view.items({ regionID: 1, group: 7, own: 1 })).items.map((item) => item.typeID), [700]);
  const node = (await view.prunedTree({ regionID: 1, full: "1" })).groups.find((group) => group.id === 7);
  assert.deepEqual([node.count, node.own, node.children.length], [2, 1, 1]);
});

test("items: paging, and a limit capped at 200", async () => {
  const rows = [];
  for (let n = 1; n <= 450; n += 1) rows.push([100_000 + n, `Item ${String(n).padStart(3, "0")}`, n, null, n, 0]);
  const view = createRegionItemView({ bridge: bridgeWith(rows), tree });
  const second = await view.items({ regionID: 1, offset: 100, limit: 100 });
  assert.deepEqual([second.items[0].name, second.items.length, second.matched], ["Item 101", 100, 450]);
  assert.equal((await view.items({ regionID: 1, limit: 5000 })).items.length, 200);
  assert.equal((await view.items({ regionID: 1, limit: 0 })).limit, 100, "a zero limit is the default");
  assert.equal((await view.items({ regionID: 1, offset: 440, limit: 100 })).items.length, 10);
});

test("tree: only groups with traded items, counts rolled up, untreed items counted; empty groups are gone", async () => {
  const view = createRegionItemView({ bridge: bridgeWith(), tree });
  const answer = await view.prunedTree({ regionID: 1, full: "1" });
  assert.deepEqual([answer.running, answer.available, answer.treeAvailable, answer.tradedItems, answer.ungrouped], [true, true, true, 6, 1]);
  assert.deepEqual(answer.groups, [
    { id: 475, name: "Manufacture & Research", count: 4, own: 0, children: [
      { id: 533, name: "Materials", count: 4, own: 0, children: [
        { id: 1857, name: "Minerals", count: 3, own: 3, children: [] },
        { id: 1860, name: "Salvage", count: 1, own: 1, children: [] } ] } ] },
    { id: 4, name: "Ships", count: 1, own: 0, children: [{ id: 5, name: "Frigates", count: 1, own: 1, children: [] }] },
  ].sort((a, b) => (a.name < b.name ? -1 : 1)));
  assert.equal(JSON.stringify(answer).includes("Empty Group"), false);
  const noTraffic = createRegionItemView({ bridge: bridgeWith([]), tree });
  const empty = await noTraffic.prunedTree({ regionID: 1 });
  assert.deepEqual([empty.groups, empty.tradedItems], [[], 0]);
});

test("fallback: a missing tree file gives an empty tree with a reason, and the list still works ungrouped", async () => {
  const view = createRegionItemView({ bridge: bridgeWith(), tree: () => new MarketTree(null) });
  const answer = await view.prunedTree({ regionID: 1, full: "1" });
  assert.deepEqual([answer.running, answer.available, answer.treeAvailable, answer.groups, answer.tradedItems, answer.ungrouped],
    [true, false, false, [], 6, 6]);
  assert.match(answer.reason, /not available/);
  assert.doesNotMatch(answer.reason, /build_market_tree|node |tools\//, "no build hint reaches a player");
  const list = await view.items({ regionID: 1, group: 533 });
  assert.deepEqual([list.treeAvailable, list.matched], [false, 6], "a group filter is ignored without the tree");
  assert.equal(list.items.every((item) => item.groupID === null), true);
  assert.equal(list.items.find((item) => item.typeID === 34).name, "Tritanium");
});

test("ageMs is the game server's own age plus the time this side held the answer", async () => {
  const clock = { value: 1_000_000 };
  const view = createRegionItemView({ bridge: bridgeWith(), tree, now: () => clock.value });
  assert.equal((await view.items({ regionID: 1 })).ageMs, 100, "fresh: the server's own age");
  clock.value += 20_000;
  assert.equal((await view.items({ regionID: 1 })).ageMs, 20_100, "held 20 s: shown 20 s older");
  clock.value += 5_000;
  assert.equal((await view.prunedTree({ regionID: 1, full: "1" })).ageMs, 25_100, "the tree says the same");
});

test("reads: one game-server read per region per 30 s, shared by simultaneous asks; failures are plain and not kept; regions are bounded", async () => {
  const bridge = bridgeWith();
  const clock = { value: 1_000_000 };
  const view = createRegionItemView({ bridge, tree, now: () => clock.value });
  await Promise.all([view.items({ regionID: 1 }), view.prunedTree({ regionID: 1 }), view.items({ regionID: 1, q: "pyr" })]);
  assert.equal(bridge.calls.length, 1);
  clock.value += ROWS_CACHE_MS - 1;
  await view.items({ regionID: 1 });
  assert.equal(bridge.calls.length, 1);
  clock.value += 2;
  await view.items({ regionID: 1 });
  assert.equal(bridge.calls.length, 2);
  for (let region = 2; region < 2 + REGIONS_MAX; region += 1) await view.items({ regionID: region });
  const before = bridge.calls.length;
  await view.items({ regionID: 1 });
  assert.equal(bridge.calls.length, before + 1, "region 1 was pushed out");

  const down = createRegionItemView({ bridge: bridgeWith(ROWS, { fail: true }), tree });
  const refused = await down.items({ regionID: 1 });
  assert.deepEqual([refused.running, refused.items], [false, undefined]);
  assert.match(refused.reason, /did not answer/);
  const offline = createRegionItemView({ bridge: { marketItems: async () => ({ online: false, error: "No LU Monitor bridge handshake" }) }, tree });
  const gone = await offline.items({ regionID: 1 });
  assert.deepEqual([gone.running, gone.online, gone.error, gone.reason], [false, false, "No LU Monitor bridge handshake", "No LU Monitor bridge handshake"]);
  assert.equal((await offline.prunedTree({ regionID: 1, full: "1" })).online, false);
  const throwing = createRegionItemView({ bridge: { marketItems: async () => { throw new Error("bridge down"); } }, tree });
  const thrown = (await throwing.items({ regionID: 1 })).reason;
  assert.match(thrown, /did not answer/);
  assert.doesNotMatch(thrown, /bridge down/, "the raw error text stays out of a player answer");
  assert.doesNotMatch((await throwing.prunedTree({ regionID: 1, full: "1" })).reason, /bridge down/);
  assert.deepEqual([(await view.items({})).needsPick, (await view.prunedTree({})).needsPick], [true, true]);
});

// ---------- the Monitor process, over a socket ----------

const TOKEN = "ui-v1-token";

function listen(server) {
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server.address().port)); });
}

function get(port, route) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: route }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: response.statusCode, json });
      });
    }).on("error", reject);
  });
}

test("panel: the items, pruned tree, killmail kind and off-grid ref reach the player routes and the bridge as asked", async () => {
  const calls = [];
  const bridgeServer = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const send = (payload) => { const body = Buffer.from(JSON.stringify(payload)); response.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length }); response.end(body); };
      if (request.url === "/health") return send({ ok: true, service: "luMonitorBridge" });
      calls.push(request.url);
      if (request.url.startsWith("/player/market/items")) return send({ ok: true, running: true, serverTime: 1, regionID: 10000002, ageMs: 0, cacheMs: 60000, rows: ROWS });
      return send({ ok: true, rows: [] });
    });
  });
  const bridgePort = await listen(bridgeServer);
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-monitor-ui-v1-"));
  const handshakePath = path.join(workdir, "bridge.json");
  fs.writeFileSync(handshakePath, JSON.stringify({ host: "127.0.0.1", port: bridgePort, token: TOKEN, pid: 1, startedAtMs: 0 }));
  const stubIconBook = { available: false, problem: "none", clientBuild: null, generatedAtMs: 0, chromeNames: () => [],
    iconFileForType: () => null, renderFileForType: () => null, chromeFile: () => null, read: () => null };
  const server = panel.buildServer({ dbPath: path.join(workdir, "gamestore.sqlite"), handshakePath, iconBook: stubIconBook, mapPath: null, marketTree: tree() });
  const port = await listen(server);
  try {
    const items = await get(port, "/api/player/market/items?regionID=10000002&group=1857&sort=sell&dir=desc&limit=2");
    assert.equal(items.status, 200);
    assert.deepEqual(items.json.items.map((item) => item.typeID), [9034, 35]);
    assert.equal(items.json.matched, 3);
    const pruned = await get(port, "/api/player/market/tree?regionID=10000002&full=1");
    assert.equal(pruned.json.tradedItems, 6);
    assert.equal(pruned.json.groups.length, 2);
    const level = await get(port, "/api/player/market/tree?group=1857");
    assert.equal(level.json.name, "Minerals", "without regionID the old one-level tree is unchanged");
    assert.equal(calls.filter((url) => url.startsWith("/player/market/items")).length, 1, "one game-server read served three answers");
    await get(port, "/api/player/killmails?page=1&kind=offgrid&debug=1");
    await get(port, "/api/player/killmails?kind=weird");
    await get(port, "/api/player/killmail?ref=enc-9%3Aa4&debug=1");
    await get(port, "/api/player/killmail?id=77");
    assert.deepEqual(calls.filter((url) => url.startsWith("/player/kill")), [
      "/player/killmails?page=1&kind=offgrid", "/player/killmails?page=0&kind=all",
      "/player/killmail?ref=enc-9%3Aa4", "/player/killmail?id=77"]);
    // Debug mode: the operator killmail route opens an off-grid kill by ref too.
    const switched = await new Promise((resolve, reject) => {
      const data = JSON.stringify({ mode: "debug" });
      const request = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/mode",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), "Sec-Fetch-Site": "same-origin" } },
      (response) => { response.resume(); response.on("end", resolve); });
      request.on("error", reject); request.end(data);
    });
    void switched;
    await get(port, "/api/killmail?ref=enc-9%3Aa4");
    assert.equal(calls[calls.length - 1], "/killmail?ref=enc-9%3Aa4");
    await new Promise((resolve) => { const data = JSON.stringify({ mode: "player" });
      const request = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/mode",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), "Sec-Fetch-Site": "same-origin" } },
      (response) => { response.resume(); response.on("end", resolve); }); request.end(data); });
    const refused = await get(port, "/api/universe");
    assert.equal(refused.status, 403, "the operator status (and its solo-split block) is not a player route");
    assert.equal(JSON.stringify(refused.json).includes("soloSplit"), false);
  } finally {
    server.close();
    bridgeServer.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("reads: an answer is never kept past the game server's own cache (data at most cacheMs old, not cacheMs + 30 s)", async () => {
  const clock = { value: 5_000_000 };
  let calls = 0;
  // The game server already held this read for 50 s of its 60 s when it answered.
  const bridge = { marketItems: async (regionID) => { calls += 1; return { ok: true, running: true, serverTime: 1, regionID, ageMs: 50_000, cacheMs: 60_000, rows: ROWS }; } };
  const view = createRegionItemView({ bridge, tree, now: () => clock.value });
  await view.items({ regionID: 1 });
  clock.value += 9_000;
  await view.items({ regionID: 1 });
  assert.equal(calls, 1, "10 s of the server's cache are left, so 9 s later it is still served");
  clock.value += 2_000;
  await view.items({ regionID: 1 });
  assert.equal(calls, 2, "past the server's own expiry the panel asks again instead of holding old data");
  // A fresh server read (age 0) is kept the panel's 30 s, not the server's 60 s.
  const fresh = { marketItems: async (regionID) => { calls += 1; return { ok: true, running: true, serverTime: 1, regionID, ageMs: 0, cacheMs: 60_000, rows: ROWS }; } };
  const second = createRegionItemView({ bridge: fresh, tree, now: () => clock.value });
  calls = 0;
  await second.items({ regionID: 1 });
  clock.value += ROWS_CACHE_MS - 1;
  await second.items({ regionID: 1 });
  assert.equal(calls, 1);
  clock.value += 2;
  await second.items({ regionID: 1 });
  assert.equal(calls, 2);
});
