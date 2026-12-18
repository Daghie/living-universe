"use strict";
/**
 * The Market workspace (b23 C1 + C3), mounted as the browser runs it.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/panelMarket.test.js
 *
 * Faction orders and phantom bids, filtered and paged; the faction order-ID range and a shop
 * stock spot check. Read-only and live-only: a stopped server is said, never drawn as zeros.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createFakeDocument, mountModules } = require("./panelDom.js");

const NOW = 1_770_000_000_000;

function row(over = {}, debug = {}) {
  return { side: "sell", stationID: 60003760, stationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
    systemID: 30000142, systemName: "Jita", security: 0.95, regionID: 10000002, typeID: 34, typeName: "Tritanium",
    price: 5.5, volumeLeft: 4000, volumeEntered: 10000, createdAtMs: NOW - 3_600_000, ...over,
    debug: { ownerKind: "faction", factionID: 500001, factionName: "Caldari State", orderID: "6021", tradeID: "station-sale:x",
      corporationID: 1000035, status: "open", source: "stationTrade", ...debug } };
}

// The two answer shapes the server sends: split halves with debug, one neutral list without.
function ordersPayload(query) {
  const debug = query.get("debug") === "1";
  const page = Number(query.get("page") || 0);
  const placed = Boolean(query.get("regionID") || query.get("stationID"));
  const factionRows = [row(), row({ side: "buy", typeID: 35, typeName: "Pyerite", price: 9.25 },
    { orderID: "6100", tradeID: null, source: "procurement" })];
  const phantomRows = [row({ side: "buy", typeID: 900, typeName: "Fried Interface Circuit", price: 1200, volumeLeft: 50,
    volumeEntered: 80, createdAtMs: null }, { ownerKind: "phantom", factionID: null, factionName: null, orderID: undefined,
    cycleId: "60003760:3.0", heldQuantity: 0 })];
  const next = { afterStationID: 60003760, afterTypeID: 900 };
  if (!debug) {
    const strip = (r) => { const { debug: _d, ...open } = r; return open; };
    return { online: true, ok: true, serverTime: NOW, debug: false,
      orders: { running: true, rows: [...factionRows, ...(placed ? phantomRows : [])].map(strip), page, pages: 2,
        next: placed ? next : null, notes: placed ? [] : ["pick a region or a station to load every order there"], ageMs: 2000 } };
  }
  return {
    online: true, ok: true, serverTime: NOW, debug: true, ownerKind: "all",
    faction: { running: true, total: 150, page, pages: 2, pageSize: 100, truncated: false, totalOpen: 150, ageMs: 2000,
      rows: factionRows,
      orderIDs: { open: { first: "6021", last: "6100", count: 2 }, retained: { first: "12", last: "6100", count: 400 } } },
    phantom: placed
      ? { running: true, ageMs: 1000, next, cursor: null, pageRows: 100, rows: phantomRows }
      : { running: false, needsPlace: true, reason: "pick a region or a station first: phantom bids are read one region at a time" },
  };
}

async function bootPanel({ offline = false } = {}) {
  const asked = [];
  const { document, nodes, listeners } = createFakeDocument();
  const context = {
    console, Date, Math, JSON, URL, URLSearchParams,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    document,
    window: { devicePixelRatio: 1, addEventListener() {}, location: { href: "http://127.0.0.1:8099/" } },
    location: { href: "http://127.0.0.1:8099/" },
    navigator: { userAgent: "node" },
    async fetch(url) {
      const route = String(url).split("?", 1)[0];
      const query = new URLSearchParams(String(url).split("?")[1] || "");
      asked.push(String(url));
      const body = route === "api/market/orders"
        ? (offline ? { online: false, error: "The server is not running." } : ordersPayload(query))
        : route === "api/market/stock-check"
          ? { online: true, ok: true, running: true, stationID: 60003760, ageMs: 0,
            summary: { checked: 2, matching: 1, differing: 1, missingLive: 0 },
            rows: [{ typeID: 34, typeName: "Tritanium", cachedQuantity: 5, liveQuantity: 5, cachedPrice: 5, livePrice: 5, verdict: "match" },
              { typeID: 35, typeName: "Pyerite", cachedQuantity: 9, liveQuantity: 3, cachedPrice: 9, livePrice: 9, verdict: "differs" }] }
          : route === "api/art" ? { available: false, chrome: [] }
            : route === "api/hiring" ? { online: true, pilots: [] }
              : { available: false, nowMs: 1, dbPath: "-", namesLoaded: true, contracts: [], message: "-" };
      return { ok: true, status: 200, async json() { return body; } };
    },
  };
  context.globalThis = context;
  const app = await mountModules("main.js", context);
  const settle = async (times = 3) => {
    for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();
  app.shell.selectTab("market");
  await settle(4);
  const fire = async (nodeID, type, target) => {
    for (const handler of listeners.get(nodeID + ":" + type) || []) handler({ target });
    await settle(4);
  };
  return {
    app, asked, settle, fire,
    html: (id) => String(nodes.get(id) ? nodes.get(id).innerHTML : ""),
    orderReads: () => asked.filter((url) => url.startsWith("api/market/orders")),
  };
}

test("b23 C1: the Market workspace reads the order book and draws faction orders with names", async () => {
  const panel = await bootPanel();
  assert.equal(panel.app.shell.tab, "market");
  assert.ok(panel.orderReads().length >= 1, "the workspace reads api/market/orders when opened");
  const table = panel.html("mktfaction");
  assert.match(table, /Tritanium/);
  assert.match(table, /Pyerite/);
  assert.match(table, /Jita/);
  assert.match(table, /sell/);
  assert.match(table, /buy/);
  assert.match(panel.html("mktfpager"), /1 \/ 2/, "the pager says which page of how many");
});

test("b23 C1: phantom bids need a region; until then the reason is shown, not an empty table", async () => {
  const panel = await bootPanel();
  assert.match(panel.html("mktphantom"), /pick a region or a station/);
  await panel.fire("mktbar", "change", { id: "mktregion", value: "10000002", closest: () => null });
  const last = panel.orderReads().at(-1);
  assert.match(last, /regionID=10000002/);
  assert.match(panel.html("mktphantom"), /Fried Interface Circuit/);
  assert.match(panel.html("mktphantom"), /Next/, "a full daemon page offers the next one");
});

test("b23 C1: paging asks the next faction page", async () => {
  const panel = await bootPanel();
  await panel.fire("mktfpager", "click", { closest: (selector) => (selector === "button[data-page]" ? { dataset: { page: "1" } } : null) });
  assert.match(panel.orderReads().at(-1), /page=1/);
});

test("O6 readiness: debug columns and the C3 order-ID range only with Debug on", async () => {
  const panel = await bootPanel();
  // The operator Monitor opens with debug on.
  assert.match(panel.orderReads().at(-1), /debug=1/);
  assert.match(panel.html("mktfaction"), /6021/);
  assert.match(panel.html("mktids"), /6021/);
  assert.match(panel.html("mktids"), /6100/);
  panel.app.market.setMarketMode({ debug: false });
  await panel.settle(4);
  assert.doesNotMatch(panel.orderReads().at(-1), /debug=1/);
  assert.doesNotMatch(panel.html("mktfaction"), /6021/, "no order IDs in the player view");
  assert.doesNotMatch(panel.html("mktfaction"), /Caldari State|faction|phantom/i, "nor who posted an order");
  assert.match(panel.html("mktfaction"), /Tritanium/, "the orders themselves still show");
  assert.equal(panel.html("mktids"), "", "and no order-ID range");
  assert.equal(panel.html("mktphantom"), "", "and no separate phantom table");
});

test("b23 C3: the stock spot check runs on request and marks a difference", async () => {
  const panel = await bootPanel();
  assert.equal(panel.asked.some((url) => url.startsWith("api/market/stock-check")), false, "never polled");
  await panel.fire("mktc3", "click", { closest: (selector) => (selector === "button[data-spot]" ? { dataset: { spot: "60003760" } } : null) });
  assert.ok(panel.asked.includes("api/market/stock-check?stationID=60003760"));
  assert.match(panel.html("mktspot"), /differs/);
  assert.match(panel.html("mktspot"), /1 of 2 match/);
});

test("b23 C1: a stopped server is stated, never drawn as an empty book", async () => {
  const panel = await bootPanel({ offline: true });
  assert.match(panel.html("mktsrc"), /live-only|not running/i);
  assert.doesNotMatch(panel.html("mktfaction"), /<tr/);
});
