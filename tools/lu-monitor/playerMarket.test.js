"use strict";
/**
 * The player Market's pure parts (app/playerMarket.js): the Regional Market window of the Figma draft.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/playerMarket.test.js
 *
 * Expiry words, the Jumps column's words, the book's sort, the cheapest and highest marks, the star,
 * the tree and the Quickbar lists, the history ranges, and the address.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createFakeDocument, mountModules } = require("./panelDom.js");

async function load() {
  const { document } = createFakeDocument();
  const context = { console, Math, Date, JSON, Number, String, Object, Array, Promise, Set, Map, RegExp, Error, URLSearchParams,
    setTimeout, clearTimeout, document, encodeURIComponent, decodeURIComponent };
  context.globalThis = context;
  return (await mountModules("playerMarket.js", context)).playerMarket;
}

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const row = (extra) => ({ price: 100, volumeLeft: 5, volumeEntered: 5, minVolume: 1, range: "Region", stationID: 1, stationName: "Jita IV", systemID: 30000142,
  systemName: "Jita", security: 0.95, seeded: false, expiresAtMs: NOW + DAY, ...extra });

test("expiry is worded as days and hours, hours and minutes, or Never; nothing for an order with no end", async () => {
  const market = await load();
  assert.equal(market.expiresIn(NOW + 12 * DAY + 3 * 3_600_000, NOW), "12d 3h");
  assert.equal(market.expiresIn(NOW + 5 * 3_600_000 + 20 * 60_000, NOW), "5h 20m");
  assert.equal(market.expiresIn(NOW + 40 * 60_000, NOW), "40m");
  assert.equal(market.expiresIn(NOW + 9_999_999 * DAY, NOW), "Never");
  assert.equal(market.expiresIn(NOW - 1, NOW), "Expired");
  assert.equal(market.expiresIn(null, NOW), "");
  assert.equal(market.expiresIn(undefined, NOW), "");
});

test("the Jumps column says STATION, SYSTEM, n Jump(s) and Unreachable, as the client does, and nothing without an origin", async () => {
  const market = await load();
  const from = { id: 30000142, stationID: 60003760 };
  assert.equal(market.jumpsText({ jumps: 0, stationID: 60003760 }, from), "STATION");
  assert.equal(market.jumpsText({ jumps: 0, stationID: 99 }, from), "SYSTEM");
  assert.equal(market.jumpsText({ jumps: 0, stationID: 99 }, { id: 30000142 }), "SYSTEM", "no known station: the system");
  assert.equal(market.jumpsText({ jumps: 1 }, from), "1 Jump");
  assert.equal(market.jumpsText({ jumps: 5 }, from), "5 Jumps");
  assert.equal(market.jumpsText({ jumps: null }, from), "Unreachable");
  assert.equal(market.jumpsText({ jumps: 3 }, null), "");
});

test("a side starts by price (cheapest sell first, dearest buy first) and sorts by any column on a click", async () => {
  const market = await load();
  const sells = [row({ price: 30, volumeLeft: 1, stationName: "B" }), row({ price: 10, volumeLeft: 9, stationName: "C" }),
    row({ price: 20, volumeLeft: 5, stationName: "A", expiresAtMs: null })];
  assert.deepEqual(market.sortedRows(sells, "sell").map((r) => r.price), [10, 20, 30]);
  assert.deepEqual(market.sortedRows(sells, "buy").map((r) => r.price), [30, 20, 10]);
  assert.deepEqual(market.sortedRows(sells, "sell", { key: "quantity", dir: -1 }).map((r) => r.volumeLeft), [9, 5, 1]);
  assert.deepEqual(market.sortedRows(sells, "sell", { key: "location", dir: 1 }).map((r) => r.stationName), ["A", "B", "C"]);
  assert.equal(market.sortedRows(sells, "sell", { key: "expires", dir: -1 })[0].expiresAtMs, null, "no end sorts as the longest");
});

test("the table marks the cheapest seller green and the highest buyer red, the best ISK per jump in green, the NPC SEEDED tag, one arrow", async () => {
  const market = await load();
  const sells = [row({ price: 300, systemID: 1, stationID: 1, seeded: true }), row({ price: 100, systemID: 2, stationID: 2 }), row({ price: 200, systemID: 3, stationID: 3 })];
  const jumps = new Map([[1, 1], [2, 4], [3, 2]]);
  const from = { id: 9, name: "Origin" };
  const html = market.tableHtml(sells, "sell", { jumps, from, nowMs: NOW });
  assert.equal((html.match(/best-sell/g) || []).length, 1);
  assert.match(html, /class="mk-row best-sell"><td class="c-jumps">4 Jumps<\/td>[\s\S]*100\.00 ISK/);
  assert.equal((html.match(/best-pj/g) || []).length, 1, "one best ISK per jump");
  assert.equal((html.match(/NPC SEEDED/g) || []).length, 1);
  assert.equal((html.match(/mk-arrow/g) || []).length, 1, "the arrow is on the sorted column only");
  assert.match(html, /<th class="c-price" aria-sort="ascending"><button type="button" data-msort="sell:price">Price<span class="mk-arrow"/);
  assert.match(html, /1d 0h/);
  const buys = market.tableHtml([row({ price: 5 }), row({ price: 9 })], "buy", { nowMs: NOW });
  assert.match(buys, /class="mk-row best-buy"><td class="c-jumps"><\/td><td class="c-qty">5<\/td><td class="c-price">9\.00 ISK/);
  assert.match(buys, /Range/);
  assert.match(buys, /Min\./);
  assert.doesNotMatch(html, /Range/, "only buyers have a range");
});

test("every column heading has a drag handle; a dragged width is set on its <col>, the rest come from the stylesheet", async () => {
  const market = await load();
  const html = market.tableHtml([row({})], "sell", { widths: { price: 180, expires: 5 }, nowMs: NOW });
  assert.deepEqual([...html.matchAll(/data-mresize="([^"]+)"/g)].map((m) => m[1]), ["jumps", "quantity", "price", "location", "perJump", "expires"]);
  assert.match(html, /<col class="c-price" data-col="price" style="width:180px">/);
  assert.match(html, /<col class="c-jumps" data-col="jumps">/, "an untouched column has no inline width");
  assert.match(html, /<col class="c-exp" data-col="expires" style="width:5px">/, "tableHtml draws what it is given; the page keeps widths above the minimum");
  const buys = market.tableHtml([row({})], "buy", { nowMs: NOW });
  assert.deepEqual([...buys.matchAll(/data-col="([^"]+)"/g)].map((m) => m[1]), ["jumps", "quantity", "price", "location", "range", "min", "perJump", "expires"]);
  assert.equal(market.MIN_COLUMN_PX, 40);
});

test("long item names are cut with an ellipsis in the page and kept whole in the tooltip", async () => {
  const market = await load();
  const name = "Nova Heavy Assault Missile Launcher Blueprint Copy";
  assert.match(market.itemRowHtml({ id: 1, name }), new RegExp(`class="mk-name" title="${name}"`));
  const levels = new Map([[0, { available: true, groups: [{ id: 5, name }], types: [] }]]);
  assert.match(market.treeHtml(levels, {}), new RegExp(`class="mk-name" title="${name}"`));
});

test("a side draws a page of rows and says how many more", async () => {
  const market = await load();
  const rows = Array.from({ length: 250 }, (_v, i) => row({ price: i + 1, stationID: i + 1 }));
  const html = market.tableHtml(rows, "sell", { shown: 200, nowMs: NOW });
  assert.equal((html.match(/class="mk-row/g) || []).length, 200);
  assert.match(html, /data-mmore="sell">Show more <span>200 of 250<\/span>/);
  assert.doesNotMatch(market.tableHtml(rows.slice(0, 3), "sell", { nowMs: NOW }), /data-mmore/);
});

test("the count line and the best line read like the client's", async () => {
  const market = await load();
  const rows = [row({ volumeLeft: 60 }), row({ volumeLeft: 7, price: 143_700 })];
  assert.equal(market.countLine(rows, "sell"), "67 Available in Region from 2 Sellers");
  assert.equal(market.countLine([rows[0]], "buy"), "60 Needed in Region from 1 Buyer");
  assert.equal(market.countLine(rows, "sell", { total: 2500, where: "New Eden" }), "67 Available in New Eden from 2,500 Sellers");
  assert.equal(market.countLine([], "sell"), "Nobody is selling this in Region");
  assert.match(market.bestLine(rows, "sell"), /good">CHEAPEST: 100 ISK/);
  assert.match(market.bestLine([row({ price: 2_000_000 })], "buy"), /bad">HIGHEST: 2,000,000 ISK/);
  assert.equal(market.bestLine([], "sell"), "");
});

test("the star is one simple SVG: a single polygon, saved or not", async () => {
  const market = await load();
  assert.equal((market.STAR_SVG.match(/<polygon/g) || []).length, 1);
  assert.doesNotMatch(market.STAR_SVG, /<path|<g |<defs/);
  const item = market.itemRowHtml({ id: 34, name: "Tritanium" }, { saved: new Set([34]), selected: 34 });
  assert.match(item, /class="mk-item sel"/);
  assert.match(item, /data-mstar="34" aria-pressed="true"[^>]*aria-label="Remove from Quickbar"/);
  assert.match(market.itemRowHtml({ id: 34, name: "Tritanium" }), /aria-pressed="false"[^>]*aria-label="Save to Quickbar"/);
  assert.match(market.itemRowHtml({ id: 1, name: "<b>x</b>" }), /&lt;b&gt;x&lt;\/b&gt;/, "names are escaped");
});

test("the tree opens a level at a time; the search and the Quickbar lists say what they are", async () => {
  const market = await load();
  const levels = new Map([[0, { available: true, groups: [{ id: 11, name: "Ammunition & Charges" }], types: [] }],
    [11, { available: true, groups: [], types: [{ id: 34, name: "Concussion Bomb" }] }]]);
  const closed = market.treeHtml(levels, {});
  assert.match(closed, /data-mgroup="11"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(closed, /Concussion/);
  const open = market.treeHtml(levels, { open: new Set([11]), selected: 34 });
  assert.match(open, /Concussion Bomb/);
  assert.match(open, /class="mk-item sel"/);
  assert.match(market.treeHtml(new Map([[0, { available: false, reason: "no tree" }]]), {}), /no tree/);
  assert.match(market.searchHtml({ available: true, types: [{ id: 34, name: "Concussion Bomb", path: [{ id: 11, name: "Bombs" }] }] }, "bomb"), /mk-sub">Bombs/);
  assert.match(market.searchHtml({ available: true, types: [] }, "zzz"), /No item matches &quot;zzz&quot;|No item matches "zzz"/);
  assert.match(market.quickHtml([], ""), /Star an item to keep it here/);
  assert.match(market.quickHtml([{ id: 34, name: "Concussion Bomb" }], "elec"), /Nothing saved matches/);
  assert.match(market.quickHtml([{ id: 34, name: "Concussion Bomb" }], "conc"), /aria-pressed="true"/);
});

test("price history ranges: 1M, 3M, 6M, YTD, 1Y and MAX, over a chart; empty and off are said", async () => {
  const market = await load();
  const rows = [{ day: "2025-12-20", low: 1, high: 2, average: 1, volume: 1, orders: 1 }, { day: "2026-01-05", low: 1, high: 2, average: 1, volume: 1, orders: 1 },
    { day: "2026-10-01", low: 1, high: 2, average: 1, volume: 1, orders: 1 }, { day: "2026-12-14", low: 1, high: 2, average: 2, volume: 9, orders: 1 }];
  assert.deepEqual(market.RANGES.map(([name]) => name), ["1M", "3M", "6M", "YTD", "1Y", "MAX"]);
  assert.equal(market.rangeRows(rows, "MAX").length, 4);
  assert.deepEqual(market.rangeRows(rows, "YTD").map((r) => r.day), ["2026-01-05", "2026-10-01", "2026-12-14"]);
  assert.deepEqual(market.rangeRows(rows, "1M").map((r) => r.day), ["2026-12-14"]);
  assert.deepEqual(market.rangeRows(rows, "1Y").map((r) => r.day), ["2025-12-20", "2026-01-05", "2026-10-01", "2026-12-14"].filter((d) => d >= "2025-12-15"));
  assert.deepEqual(market.rangeRows([], "3M"), []);
  const html = market.historyBoxHtml({ running: true, rows }, "6M");
  assert.match(html, /<svg/);
  assert.match(html, /data-mrange="6M" aria-pressed="true"/);
  assert.match(market.historyBoxHtml({ running: true, rows: [] }, "3M"), /NO PRICE HISTORY/);
  assert.match(market.historyBoxHtml({ off: true }, "3M"), /PRICE HISTORY IS OFF/);
  assert.match(market.historyBoxHtml(null, "3M"), /READING/);
  assert.match(market.historyBoxHtml({ online: false, error: "The server is not running." }, "3M"), /THE SERVER IS NOT RUNNING/);
});

test("the address names an item and a region; region 0 is New Eden and a missing one is no region", async () => {
  const market = await load();
  assert.deepEqual(market.marketFromHash("#item=34&region=10000002"), { typeID: 34, regionID: 10000002 });
  assert.deepEqual(market.marketFromHash("#item=34&region=0"), { typeID: 34, regionID: 0 });
  assert.deepEqual(market.marketFromHash("#item=34"), { typeID: 34, regionID: null });
  assert.deepEqual(market.marketFromHash(""), { typeID: 0, regionID: null });
});

test("Market: the Quickbar groups saved items like Browse, and builds only groups that hold something", async () => {
  const market = await load();
  const path = [{ id: 11, name: "Ammunition & Charges" }, { id: 111, name: "Bombs" }];
  const html = market.quickHtml([{ id: 34, name: "Concussion Bomb", path }, { id: 35, name: "Electron Bomb", path }, { id: 9, name: "Tritanium", path: [] }], "");
  assert.equal((html.match(/data-mqgroup=/g) || []).length, 2, "only the two groups that hold a saved item");
  assert.ok(html.indexOf("Ammunition") < html.indexOf("Bombs") && html.indexOf("Bombs") < html.indexOf("Concussion Bomb"));
  assert.ok(html.indexOf("Concussion Bomb") < html.indexOf("Electron Bomb") && html.indexOf("Electron Bomb") < html.indexOf("Tritanium"), "loose items come after the groups");
  const folded = market.quickHtml([{ id: 34, name: "Concussion Bomb", path }], "", { closed: new Set([11]) });
  assert.doesNotMatch(folded, /Concussion Bomb/);
  assert.match(market.quickHtml([{ id: 34, name: "Concussion Bomb", path }], "conc", { closed: new Set([11]) }), /Concussion Bomb/, "a search opens everything");
});

test("Market: time since the last refresh counts seconds, then minutes, then hours (also used by Killmails)", async () => {
  const { sinceText } = await load();
  assert.equal(sinceText(0), "0 seconds");
  assert.equal(sinceText(1000), "1 second");
  assert.equal(sinceText(45_000), "45 seconds");
  assert.equal(sinceText(60_000), "1 minute");
  assert.equal(sinceText(5 * 60_000 + 30_000), "5 minutes");
  assert.equal(sinceText(60 * 60_000), "1 hour");
  assert.equal(sinceText(150 * 60_000), "2 hours");
});

test("Market: ISK / jump is the price divided by the jumps, just the price in the origin system; the best is marked green", async () => {
  const { perJumpOf } = await load();
  const rows = [{ price: 100, jumps: 4 }, { price: 90, jumps: 3 }, { price: 80, jumps: 0 }, { price: 70, jumps: null }];
  const sells = perJumpOf(rows, "sell");
  assert.equal(sells[0].perJump, 25);
  assert.equal(sells[1].perJump, 30);
  assert.equal(sells[2].perJump, 80, "in the origin system it is just the price");
  assert.equal(sells[3].perJump, null, "unreachable: empty");
  assert.deepEqual(sells.map((row) => row.bestPerJump), [false, false, true, false], "the highest per jump is the best: the order in the origin system");
  assert.deepEqual(perJumpOf(rows, "buy").map((row) => row.bestPerJump), [false, false, true, false]);
});

test("Market: groups carry their small picture in Browse and the Quickbar, and none when they have no icon", async () => {
  const market = await load();
  assert.match(market.groupIconHtml(1299), /<img class="mk-gicon" src="groupicon\/1299"/);
  assert.equal(market.groupIconHtml(0), "");
  assert.equal(market.groupIconHtml(undefined), "");
  const levels = new Map([[0, { groups: [{ id: 11, name: "Ammunition & Charges", iconID: 1299 }, { id: 1659, name: "Special Edition Assets" }], types: [] }]]);
  const tree = market.treeHtml(levels, {});
  assert.equal((tree.match(/mk-gicon/g) || []).length, 1, "only the group that has an icon");
  const quick = market.quickHtml([{ id: 34, name: "Concussion Bomb", path: [{ id: 11, name: "Ammunition & Charges", iconID: 1299 }] }], "");
  assert.match(quick, /groupicon\/1299/);
});
