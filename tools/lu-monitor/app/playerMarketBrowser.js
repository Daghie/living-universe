// ---- The item browser (#531 M1 + M2 + M5) ----
// The game's market window, in the Monitor: on the left the market-group tree and a name search,
// on the right the picked item's sell and buy orders in one region, cheapest sell and dearest buy
// first. Shared by the player Market view and the operator Market tab, so it imports nothing (player
// mode serves only player*.js and the files it allows).
//
// Cost: nothing polls. One tree level per opened group and one search per typed pause, both from
// marketTree.json in the panel (no game server); one order-book read per item and region picked
// (the server keeps it a minute); "All regions" (M3) is one read per item for every region at once.

import { attachHover, historyHtml, windowRows } from "./playerPriceChart.js";
import { annotateJumps, jumpsFrom } from "./playerJumps.js";

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));

function price(value) {
  return Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function sec(security) {
  if (security === null || security === undefined || !Number.isFinite(Number(security))) return "";
  const shown = Math.round(Number(security) * 10) / 10;
  const band = shown >= 0.5 ? "sec-hi" : shown > 0 ? "sec-lo" : "sec-null";
  return ` <span class="${band}">${shown.toFixed(1)}</span>`;
}

/** One opened group's children: sub-groups to open, items to pick. */
export function treeLevelHtml(level, { open = new Set(), childrenOf = () => null } = {}) {
  if (!level) return "";
  const groups = (level.groups || []).map((group) => {
    const opened = open.has(group.id);
    const inner = opened ? childrenOf(group.id) : null;
    return `<li class="mbgroup${opened ? " open" : ""}"><a href="#" data-mbgroup="${n(group.id)}">${opened ? "&#9662;" : "&#9656;"} ${esc(group.name)}</a>` +
      (opened ? (inner ? `<ul>${treeLevelHtml(inner, { open, childrenOf })}</ul>` : '<ul><li class="notes">Reading...</li></ul>') : "") +
      "</li>";
  }).join("");
  const types = (level.types || []).map((type) =>
    `<li class="mbtype"><a href="#" data-mbtype="${n(type.id)}">${esc(type.name)}</a></li>`).join("");
  return groups + types;
}

function debugCells(row) {
  const d = row.debug || {};
  return `<td class="muted">${esc(d.source || "")}</td><td>${esc(d.ownerName || d.ownerID || "")}</td>` +
    `<td class="muted">${esc(d.orderID || "")}</td>`;
}

// ---- the book's two tables (#531 polish: sort, filter, depth, quantity left / entered) ----

// The order a side starts in: the book's own (sells cheapest first, buys dearest first).
// #531 polish (owner 17 Nov): what the "Capped" badge on a system-funded buy order means. Debug view
// only (owner Q2): the badge reads the row's debug part, which the player routes never send.
export const CAPPED_TITLE = "A system-funded buy order: it buys only up to a set quantity and price, then stops.";

export const DEFAULT_VIEW = Object.freeze({
  sell: Object.freeze({ key: "price", dir: 1, filter: "" }),
  buy: Object.freeze({ key: "price", dir: -1, filter: "" }),
});

const SORT_KEYS = Object.freeze({
  price: (row) => Number(row.price) || 0,
  quantity: (row) => n(row.volumeLeft),
  station: (row) => String(row.stationName || ""),
  system: (row) => String(row.systemName || ""),
  security: (row) => (row.security === null || row.security === undefined ? -9 : Number(row.security)),
  jumps: (row) => (row.jumps === null || row.jumps === undefined ? 1e9 : row.jumps),
  perJump: (row) => Number(row.perJump) || 0,
});

/**
 * One side as it is shown: each row carries `depth`, the share of the side's whole quantity that
 * this row and every better-priced one hold (so the bar fills down the book whatever the sort),
 * then the station/system filter and the chosen sort are applied.
 */
export function sideRows(rows, side, view = DEFAULT_VIEW[side], jumps = null) {
  const book = [...(jumps ? annotateJumps(rows, side, jumps) : (rows || []))].sort((left, right) =>
    (side === "buy" ? right.price - left.price : left.price - right.price));
  const total = book.reduce((sum, row) => sum + n(row.volumeLeft), 0);
  let running = 0;
  const withDepth = book.map((row) => {
    running += n(row.volumeLeft);
    return { ...row, depth: total > 0 ? running / total : 0 };
  });
  const wanted = String(view.filter || "").trim().toLowerCase();
  const kept = wanted
    ? withDepth.filter((row) => `${row.stationName || ""} ${row.systemName || ""}`.toLowerCase().includes(wanted))
    : withDepth;
  const read = SORT_KEYS[view.key] || SORT_KEYS.price;
  const dir = view.dir === -1 ? -1 : 1;
  return kept.map((row, index) => ({ row, index })).sort((left, right) => {
    const a = read(left.row), b = read(right.row);
    const order = typeof a === "string" ? a.localeCompare(b) : a - b;
    return order * dir || left.index - right.index;
  }).map(({ row }) => row);
}

function sortHeader(side, key, label, view, numeric = false) {
  const active = view.key === key;
  const arrow = active ? (view.dir === -1 ? " &#9662;" : " &#9652;") : "";
  return `<th${numeric ? ' class="num"' : ""}><a href="#" data-mbsort="${side}:${key}"` +
    `${active ? ' aria-sort="' + (view.dir === -1 ? "descending" : "ascending") + '"' : ""}>${label}${arrow}</a></th>`;
}

/** One side's table for the current view; the panel redraws only this on a sort or a filter. */
export function sideTableHtml(rows, side, debug, view = DEFAULT_VIEW[side], jumps = null) {
  const shown = sideRows(rows, side, view, jumps);
  if (!(rows || []).length) return `<p class="notes">No ${side === "sell" ? "sellers" : "buyers"} in this region.</p>`;
  if (!shown.length) return '<p class="notes">No order matches the filter.</p>';
  const head = "<tr>" + sortHeader(side, "price", "Price", view, true) + sortHeader(side, "quantity", "Left / entered", view, true) +
    (side === "buy" ? '<th class="num">Min. volume</th><th>Range</th>' : "") +
    sortHeader(side, "station", "Station", view) + sortHeader(side, "system", "System", view) +
    sortHeader(side, "security", "Sec.", view, true) +
    (jumps ? sortHeader(side, "jumps", "Jumps", view, true) + sortHeader(side, "perJump", "ISK / jump", view, true) : "") +
    (debug ? "<th>Source</th><th>Owner</th><th>Order ID</th>" : "") + "</tr>";
  const body = shown.map((row) => `<tr class="mbrow" style="--depth:${(row.depth * 100).toFixed(1)}%">` +
    `<td class="num ${side}">${price(row.price)}</td>` +
    `<td class="num">${n(row.volumeLeft).toLocaleString("en-US")}` +
    (n(row.volumeEntered) > n(row.volumeLeft) ? ` <span class="muted">/ ${n(row.volumeEntered).toLocaleString("en-US")}</span>` : "") + "</td>" +
    (side === "buy" ? `<td class="num">${n(row.minVolume).toLocaleString("en-US")}</td><td>${esc(row.range || "")}</td>` : "") +
    `<td>${esc(row.stationName || ("Station " + n(row.stationID)))}${row.npcShop ? ' <span class="muted">NPC shop</span>' : ""}` +
    `${row.debug && row.debug.capped ? ` <span class="mbbadge" title="${CAPPED_TITLE}">Capped</span>` : ""}</td>` +
    `<td>${esc(row.systemName || "")}</td><td class="num">${sec(row.security)}</td>` +
    (jumps ? `<td class="num">${row.jumps === null ? "" : n(row.jumps)}</td><td class="num">${row.perJump ? price(row.perJump) : ""}` +
      `${row.bestPerJump ? ' <span class="mbbadge">Best per jump</span>' : ""}</td>` : "") +
    (debug ? debugCells(row) : "") + "</tr>").join("");
  return `<table class="rtable mkt mbbook"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

/** The header card: best prices, spread, quantities and counts per side, base price and volume. */
export function itemCardHtml(answer) {
  const sells = answer.sells || [];
  const buys = answer.buys || [];
  const bestSell = sells.length ? Math.min(...sells.map((row) => Number(row.price) || 0)) : null;
  const bestBuy = buys.length ? Math.max(...buys.map((row) => Number(row.price) || 0)) : null;
  const spread = bestSell !== null && bestBuy !== null && bestSell > 0 ? ((bestSell - bestBuy) / bestSell) * 100 : null;
  const quantity = (rows) => rows.reduce((sum, row) => sum + n(row.volumeLeft), 0).toLocaleString("en-US");
  const cell = (label, value) => `<div class="mbcell"><span class="muted">${label}</span><b>${value}</b></div>`;
  return '<div class="mbcard">' +
    cell("Best sell", bestSell === null ? "none" : price(bestSell) + " ISK") +
    cell("Best buy", bestBuy === null ? "none" : price(bestBuy) + " ISK") +
    cell("Spread", spread === null ? "n/a" : spread.toFixed(1) + "%") +
    cell("For sale", `${quantity(sells)} in ${n(sells.length)} order${sells.length === 1 ? "" : "s"}`) +
    cell("Wanted", `${quantity(buys)} in ${n(buys.length)} order${buys.length === 1 ? "" : "s"}`) +
    cell("Base price", answer.basePrice === null || answer.basePrice === undefined ? "n/a" : price(answer.basePrice) + " ISK") +
    cell("Volume", answer.volume === null || answer.volume === undefined ? "n/a"
      : Number(answer.volume).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " m&sup3;") +
    "</div>";
}

export function itemBookHtml(answer, { itemName = "", path = [], regionName = "", view = DEFAULT_VIEW, prefix = "p",
  jumps = null, fromName = "" } = {}) {
  if (!answer) return '<p class="notes">Pick an item on the left, then a region.</p>';
  if (answer.online === false || answer.error) {
    return `<p class="bad">${esc(answer.message || answer.error || "The server is not running.")}</p>`;
  }
  const title = `<h3>${esc(answer.typeName || itemName || "")}</h3>` +
    (path.length ? `<div class="notes">${path.map((step) => esc(step.name)).join(" &rsaquo; ")}</div>` : "");
  if (answer.needsPick) return title + `<p class="notes">${esc(answer.reason || "Pick an item and a region.")}</p>`;
  if (answer.running !== true) return title + `<p class="bad">Unavailable: ${esc(answer.reason || "the market could not be read")}.</p>`;
  const debug = answer.debug === true;
  const side = (key, label) => `<h4>${label} <input data-mbfilter="${key}" size="18" placeholder="filter station or system"` +
    ` value="${esc(view[key].filter)}"></h4><div id="${prefix}mbtable-${key}">` +
    sideTableHtml(answer[key === "sell" ? "sells" : "buys"], key, debug, view[key], jumps) + "</div>";
  return title + itemCardHtml(answer) +
    `<p class="notes">${esc(regionName)}; read ${Math.round(n(answer.ageMs) / 1000)} s ago, kept a minute. ` +
    "The bar behind a row is how much of the side is at that price or better." +
    (jumps ? ` Jumps are from ${esc(fromName)}; ISK / jump is what an order saves (sellers) or earns (buyers) against the` +
      " nearest one, times its quantity, per jump." : "") + "</p>" +
    side("sell", "Sellers") + side("buy", "Buyers");
}

// ---- market pulse (#531 polish item 5, owner 17 Nov) ----
/** One region's pulse: the widest spreads and the most stock by value, each item a link to its book. */
export function pulseHtml(answer, { regionName = "" } = {}) {
  if (!answer) return "";
  if (answer.online === false || answer.error) return `<p class="bad">${esc(answer.message || answer.error)}</p>`;
  if (answer.running !== true) return `<p class="bad">Market pulse unavailable: ${esc(answer.reason || "unknown")}.</p>`;
  const link = (row) => `<a href="#" data-mbtype="${n(row.typeID)}">${esc(row.typeName || ("Type " + n(row.typeID)))}</a>`;
  const spreads = (answer.spreads || []).map((row) => `<tr><td>${link(row)}</td><td class="num sell">${price(row.bestSell)}</td>` +
    `<td class="num buy">${price(row.bestBuy)}</td><td class="num">${(Number(row.spreadPercent) || 0).toFixed(1)}%</td></tr>`).join("");
  const stocked = (answer.stocked || []).map((row) => `<tr><td>${link(row)}</td><td class="num sell">${price(row.bestSell)}</td>` +
    `<td class="num">${n(row.sellQuantity).toLocaleString("en-US")}</td><td class="num">${price(row.value)}</td></tr>`).join("");
  return `<h4>Market pulse: ${esc(regionName)}</h4><p class="notes">${n(answer.itemsTraded).toLocaleString("en-US")} items traded; ` +
    `read ${Math.round(n(answer.ageMs) / 1000)} s ago, kept a minute.</p><div class="mbpulse">` +
    '<table class="rtable mkt"><caption>Widest spreads</caption><thead><tr><th>Item</th><th class="num">Best sell</th>' +
    '<th class="num">Best buy</th><th class="num">Spread</th></tr></thead><tbody>' +
    (spreads || '<tr><td colspan="4" class="notes">None</td></tr>') + "</tbody></table>" +
    '<table class="rtable mkt"><caption>Most stock by value</caption><thead><tr><th>Item</th><th class="num">Best sell</th>' +
    '<th class="num">Quantity</th><th class="num">Value (ISK)</th></tr></thead><tbody>' +
    (stocked || '<tr><td colspan="4" class="notes">None</td></tr>') + "</tbody></table></div>";
}

// ---- recently viewed (#531 polish) ----
export const RECENT_MAX = 10;

/** The recent list with `item` moved to the front, at most RECENT_MAX long. */
export function rememberRecent(list, item) {
  const id = n(item && item.id);
  if (!id) return list || [];
  return [{ id, name: String(item.name || "") }, ...(list || []).filter((entry) => n(entry.id) !== id)].slice(0, RECENT_MAX);
}

export function recentHtml(list) {
  if (!list || !list.length) return "";
  return '<div class="notes">Recently viewed</div><ul class="mbrecent">' + list.map((item) =>
    `<li class="mbtype"><a href="#" data-mbtype="${n(item.id)}">${esc(item.name || ("Type " + n(item.id)))}</a></li>`).join("") + "</ul>";
}

// ---- the address (#531 polish; player page only: the operator page routes by its own hash) ----
/** `#item=34&region=10000002` (or `region=all`) -> { typeID, regionID }; nulls when absent. */
export function itemFromHash(hash) {
  const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const typeID = n(params.get("item"));
  const raw = params.get("region");
  const regionID = raw === "all" ? ALL_REGIONS_HASH : n(raw);
  return typeID ? { typeID, regionID: regionID || null } : null;
}
const ALL_REGIONS_HASH = -1;

export function hashFor(typeID, regionID) {
  return `item=${n(typeID)}` + (regionID === ALL_REGIONS_HASH ? "&region=all" : n(regionID) ? `&region=${n(regionID)}` : "");
}

// #531 M3: "All regions" is region -1 in the picker.
export const ALL_REGIONS = -1;

function where(at) {
  if (!at) return "";
  return `${esc(at.stationName || "")}${at.systemName ? " &middot; " + esc(at.systemName) : ""}${sec(at.security)}`;
}

/** The right-hand side for one answer of api/player/market/type/regions. */
export function allRegionsHtml(answer, { itemName = "", path = [], regionName = () => "" } = {}) {
  if (!answer) return '<p class="notes">Pick an item on the left.</p>';
  if (answer.online === false || answer.error) {
    return `<p class="bad">${esc(answer.message || answer.error || "The server is not running.")}</p>`;
  }
  const title = `<h3>${esc(answer.typeName || itemName || "")}</h3>` +
    (path.length ? `<div class="notes">${path.map((step) => esc(step.name)).join(" &rsaquo; ")}</div>` : "");
  if (answer.needsPick) return title + `<p class="notes">${esc(answer.reason || "Pick an item.")}</p>`;
  if (answer.running !== true) return title + `<p class="bad">Unavailable: ${esc(answer.reason || "the market could not be read")}.</p>`;
  const rows = answer.rows || [];
  const best = answer.best || {};
  const name = (regionID) => regionName(regionID) || ("Region " + n(regionID));
  const head = title + `<p class="notes">Best in the universe: lowest sell ` +
    (best.sell !== null && best.sell !== undefined ? `${price(best.sell)} ISK in ${esc(name(best.sellRegionID))}` : "none") +
    `, highest buy ` + (best.buy !== null && best.buy !== undefined ? `${price(best.buy)} ISK in ${esc(name(best.buyRegionID))}` : "none") +
    `. ${n(rows.length)} of ${n(answer.regionsAsked)} regions trade it; read ${Math.round(n(answer.ageMs) / 1000)} s ago, kept a minute.</p>`;
  if (!rows.length) return head + '<p class="notes">No region has an order for this item.</p>';
  return head + '<table class="rtable mkt"><thead><tr><th>Region</th><th class="num">Lowest sell</th><th class="num">Sell quantity</th>' +
    '<th>Cheapest at</th><th class="num">Highest buy</th><th class="num">Buy quantity</th><th>Best buyer at</th></tr></thead><tbody>' +
    rows.map((row) => `<tr><td><a href="#" data-mbregion="${n(row.regionID)}">${esc(name(row.regionID))}</a></td>` +
      `<td class="num sell">${row.bestSell === null ? "" : price(row.bestSell)}</td><td class="num">${row.bestSell === null ? "" : n(row.sellQuantity).toLocaleString("en-US")}</td>` +
      `<td>${where(row.bestSellAt)}</td>` +
      `<td class="num buy">${row.bestBuy === null ? "" : price(row.bestBuy)}</td><td class="num">${row.bestBuy === null ? "" : n(row.buyQuantity).toLocaleString("en-US")}</td>` +
      `<td>${where(row.bestBuyAt)}</td></tr>`).join("") + "</tbody></table>";
}

/** The left-hand search results. */
export function searchResultsHtml(answer) {
  if (!answer) return "";
  if (answer.available === false) return '<p class="notes">The market tree is not built on this panel.</p>';
  const types = answer.types || [];
  if (!types.length) return '<p class="notes">No item matches.</p>';
  return "<ul>" + types.map((type) => `<li class="mbtype"><a href="#" data-mbtype="${n(type.id)}">${esc(type.name)}</a>` +
    ((type.path || []).length ? ` <span class="muted">${esc(type.path[type.path.length - 1].name)}</span>` : "") +
    "</li>").join("") + "</ul>";
}

/**
 * Wires the browser into `node`. `apiBase` is api/player/market/type or api/market/type;
 * `regions()` lists [{ id, name }] for the region picker (the page's own star map).
 */
// Where the recent list is kept: this browser only, never sent anywhere.
function readRecent(key) {
  try {
    // Through globalThis: a page without storage (or a test) simply has no recent list.
    const storage = globalThis.localStorage;
    const stored = storage ? JSON.parse(storage.getItem(key) || "[]") : [];
    return Array.isArray(stored) ? stored.slice(0, RECENT_MAX) : [];
  } catch (_error) { return []; }
}
function writeRecent(key, list) {
  try { if (globalThis.localStorage) globalThis.localStorage.setItem(key, JSON.stringify(list)); } catch (_error) { /* optional */ }
}

export function mountMarketBrowser({ node, apiBase, regions = () => [], debugOn = () => false, prefix = "p", useHash = false,
  neighbours = () => null, locate = null }) {
  if (!node) return null;
  const recentKey = "luMonitor.marketRecent." + prefix;
  const fromKey = "luMonitor.marketFrom." + prefix;
  const state = { levels: new Map(), open: new Set(), typeID: 0, itemName: "", path: [], regionID: 0, answer: null,
    search: null, searchTimer: null, reading: 0,
    view: { sell: { ...DEFAULT_VIEW.sell }, buy: { ...DEFAULT_VIEW.buy } }, recent: readRecent(recentKey), ownHash: "",
    from: null, jumps: null, fromSuggestions: [] };
  node.innerHTML = '<div class="mbrowser">' +
    `<div class="mbleft"><input id="${prefix}mbq" size="24" placeholder="search items" autocomplete="off">` +
    `<div id="${prefix}mbsearch"></div><div id="${prefix}mbrecent"></div><ul class="mbtree" id="${prefix}mbtree"><li class="notes">Reading the market tree...</li></ul></div>` +
    `<div class="mbright"><label>Region <select id="${prefix}mbregion"></select></label> ` +
    `<label>From <input id="${prefix}mbfrom" list="${prefix}mbfromlist" size="16" placeholder="your system" autocomplete="off"></label>` +
    `<datalist id="${prefix}mbfromlist"></datalist> <button type="button" id="${prefix}mbpulsebtn">Market pulse</button>` +
    `<div id="${prefix}mbpulse"></div><div id="${prefix}mbbook"></div>` +
    `<div id="${prefix}mbhistory"></div></div>` +
    "</div>";
  const $ = (id) => document.getElementById(prefix + id);
  const regionName = () => {
    const found = regions().find((region) => n(region.id) === state.regionID);
    return found ? found.name : "";
  };
  const drawTree = () => {
    const top = state.levels.get(0);
    if (!top) return;
    $("mbtree").innerHTML = top.available === false
      ? `<li class="notes">${esc(top.reason || "The market tree is not built.")}</li>`
      : treeLevelHtml(top, { open: state.open, childrenOf: (id) => state.levels.get(id) || null });
  };
  const nameOf = (regionID) => {
    const found = regions().find((region) => n(region.id) === n(regionID));
    return found ? found.name : "";
  };
  const drawBook = () => {
    $("mbbook").innerHTML = state.regionID === ALL_REGIONS
      ? allRegionsHtml(state.answer, { itemName: state.itemName, path: state.path, regionName: nameOf })
      : itemBookHtml(state.answer, { itemName: state.itemName, path: state.path, regionName: regionName(),
        view: state.view, prefix, jumps: state.jumps, fromName: state.from ? state.from.name : "" });
  };
  // #531 polish item 3: jumps from a system, once per location, over the page's own star map.
  const setFrom = (system, { remember = true } = {}) => {
    const graph = neighbours();
    state.from = system && n(system.id) ? { id: n(system.id), name: String(system.name || "") } : null;
    state.jumps = state.from && typeof graph === "function" ? jumpsFrom(state.from.id, graph) : null;
    if (state.jumps && state.jumps.size <= 1) state.jumps = null;
    const box = $("mbfrom");
    if (box && state.from && box.value !== state.from.name) box.value = state.from.name;
    if (remember) writeRecent(fromKey, state.from ? [state.from] : []);
    drawBook();
  };
  // A sort or a filter redraws one side's table only, so the filter box keeps its caret.
  const drawSide = (side) => {
    const holder = $("mbtable-" + side);
    if (!holder || !state.answer || state.answer.running !== true) return;
    holder.innerHTML = sideTableHtml(state.answer[side === "sell" ? "sells" : "buys"], side, state.answer.debug === true,
      state.view[side], state.jumps);
  };
  const drawRecent = () => { const holder = $("mbrecent"); if (holder) holder.innerHTML = recentHtml(state.recent); };
  const writeHash = () => {
    if (!useHash || typeof location === "undefined" || !("hash" in location) || !state.typeID) return;
    state.ownHash = "#" + hashFor(state.typeID, state.regionID);
    if (location.hash !== state.ownHash) location.hash = state.ownHash;
  };
  const drawRegions = () => {
    const list = regions();
    if (!state.regionID && list.length) state.regionID = n((list.find((region) => /forge/i.test(region.name)) || list[0]).id);
    $("mbregion").innerHTML = `<option value="${ALL_REGIONS}"${state.regionID === ALL_REGIONS ? " selected" : ""}>All regions</option>` +
      list.map((region) =>
        `<option value="${n(region.id)}"${n(region.id) === state.regionID ? " selected" : ""}>${esc(region.name)}</option>`).join("");
  };
  async function readJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    return response.json();
  }
  async function openGroup(groupID) {
    if (state.levels.has(groupID)) return;
    try { state.levels.set(groupID, await readJson("api/player/market/tree?group=" + n(groupID))); }
    catch (error) { state.levels.set(groupID, { available: false, reason: "Cannot reach the panel server: " + error.message }); }
  }
  async function loadBook() {
    if (!state.typeID || !state.regionID) { state.answer = null; drawBook(); return; }
    const request = ++state.reading;
    $("mbbook").innerHTML = '<p class="notes">Reading the order book...</p>';
    let answer;
    try {
      answer = await readJson(state.regionID === ALL_REGIONS
        ? `api/player/market/type/regions?typeID=${state.typeID}`
        : `${apiBase}?typeID=${state.typeID}&regionID=${state.regionID}${debugOn() ? "&debug=1" : ""}`);
    } catch (error) {
      answer = { online: false, error: "Cannot reach the panel server: " + error.message + "." };
    }
    if (request !== state.reading) return;
    state.answer = answer;
    drawBook();
  }
  // #531 M4: the item's price history; the server answers "off" until the switch is on.
  state.history = null;
  state.historyDays = 90;
  const drawHistory = () => {
    const node = $("mbhistory");
    if (!node) return;
    node.innerHTML = historyHtml(state.history, { days: state.historyDays, debug: debugOn() });
    if (state.history && state.history.running === true) {
      attachHover(node, windowRows(state.history.rows || [], state.historyDays));
    }
  };
  async function loadHistory() {
    if (!state.typeID) { state.history = null; drawHistory(); return; }
    const typeID = state.typeID;
    let answer;
    try { answer = await readJson("api/player/market/history?typeID=" + typeID); }
    catch (error) { answer = { online: false, error: "Cannot reach the panel server: " + error.message + "." }; }
    if (typeID !== state.typeID) return;
    state.history = answer;
    drawHistory();
  }
  async function pickType(typeID, name = "", path = []) {
    state.typeID = n(typeID);
    state.itemName = name;
    state.path = path;
    state.recent = rememberRecent(state.recent, { id: state.typeID, name });
    writeRecent(recentKey, state.recent);
    drawRecent();
    drawRegions();
    writeHash();
    await Promise.all([loadBook(), loadHistory()]);
  }
  node.addEventListener("click", async (event) => {
    const target = event.target;
    // A region in the All regions table opens that region's book.
    const regionLink = target && target.closest ? target.closest("a[data-mbregion]") : null;
    if (regionLink) {
      if (event.preventDefault) event.preventDefault();
      state.regionID = n(regionLink.dataset.mbregion);
      drawRegions();
      writeHash();
      await loadBook();
      return;
    }
    if (target && target.id === prefix + "mbpulsebtn") {
      const holder = $("mbpulse");
      if (holder && holder.innerHTML) { holder.innerHTML = ""; return; }   // a second press hides it
      const regionID = state.regionID === ALL_REGIONS ? 0 : state.regionID;
      if (!regionID) { if (holder) holder.innerHTML = '<p class="notes">Pick one region for its pulse.</p>'; return; }
      if (holder) holder.innerHTML = '<p class="notes">Reading the market pulse...</p>';
      let answer;
      try { answer = await readJson("api/player/market/pulse?regionID=" + regionID); }
      catch (error) { answer = { online: false, error: "Cannot reach the panel server: " + error.message + "." }; }
      if (holder) holder.innerHTML = pulseHtml(answer, { regionName: regionName() });
      return;
    }
    const sortLink = target && target.closest ? target.closest("a[data-mbsort]") : null;
    if (sortLink) {
      if (event.preventDefault) event.preventDefault();
      const [side, key] = String(sortLink.dataset.mbsort || "").split(":");
      if (!state.view[side]) return;
      const view = state.view[side];
      view.dir = view.key === key ? -view.dir : (key === "price" ? DEFAULT_VIEW[side].dir : 1);
      view.key = key;
      drawSide(side);
      return;
    }
    const period = target && target.closest ? target.closest("button[data-pcdays]") : null;
    if (period) {
      state.historyDays = n(period.dataset.pcdays) || 90;
      drawHistory();
      return;
    }
    const group = target && target.closest ? target.closest("a[data-mbgroup]") : null;
    const type = target && target.closest ? target.closest("a[data-mbtype]") : null;
    if (!group && !type) return;
    if (event.preventDefault) event.preventDefault();
    if (group) {
      const id = n(group.dataset.mbgroup);
      if (state.open.has(id)) state.open.delete(id);
      else { state.open.add(id); drawTree(); await openGroup(id); }
      drawTree();
      return;
    }
    const level = [...state.levels.values()].find((entry) => (entry.types || []).some((item) => n(item.id) === n(type.dataset.mbtype)));
    const fromSearch = state.search && (state.search.types || []).find((item) => n(item.id) === n(type.dataset.mbtype));
    await pickType(type.dataset.mbtype, (fromSearch || {}).name || (type.textContent || ""),
      (fromSearch && fromSearch.path) || (level ? [...(level.path || [])] : []));
  });
  node.addEventListener("change", (event) => {
    if (event.target && event.target.id === prefix + "mbregion") {
      state.regionID = Number(event.target.value) === ALL_REGIONS ? ALL_REGIONS : n(event.target.value);
      writeHash();
      loadBook();
    }
  });
  node.addEventListener("input", (event) => {
    const filterSide = event.target && event.target.dataset ? event.target.dataset.mbfilter : "";
    if (filterSide && state.view[filterSide]) {
      state.view[filterSide].filter = String(event.target.value || "");
      drawSide(filterSide);
      return;
    }
    if (event.target && event.target.id === prefix + "mbfrom") {
      const text = String(event.target.value || "").trim();
      const exact = state.fromSuggestions.find((system) => String(system.name).toLowerCase() === text.toLowerCase());
      if (exact) { setFrom(exact); return; }
      if (!text) { setFrom(null); return; }
      clearTimeout(state.fromTimer);
      if (text.length >= 2) {
        state.fromTimer = setTimeout(async () => {
          try {
            const answer = await readJson("api/systems?q=" + encodeURIComponent(text));
            state.fromSuggestions = (answer.systems || []).map((system) => ({ id: n(system.id), name: String(system.name || "") }));
            const list = $("mbfromlist");
            if (list) list.innerHTML = state.fromSuggestions.map((system) => `<option value="${esc(system.name)}"></option>`).join("");
            const match = state.fromSuggestions.find((system) => system.name.toLowerCase() === text.toLowerCase());
            if (match) setFrom(match);
          } catch (_error) { /* suggestions are optional */ }
        }, 250);
      }
      return;
    }
    if (!event.target || event.target.id !== prefix + "mbq") return;
    clearTimeout(state.searchTimer);
    const text = String(event.target.value || "").trim();
    if (text.length < 2) { state.search = null; $("mbsearch").innerHTML = ""; return; }
    state.searchTimer = setTimeout(async () => {
      try { state.search = await readJson("api/player/market/types?q=" + encodeURIComponent(text)); }
      catch (_error) { state.search = { available: true, types: [] }; }
      $("mbsearch").innerHTML = searchResultsHtml(state.search);
    }, 250);
  });
  // The address names an item (and region) to open: on load and when it changes.
  async function followItemHash() {
    if (!useHash || typeof location === "undefined") return;
    if (location.hash === state.ownHash) return;
    const wanted = itemFromHash(location.hash);
    if (!wanted || (wanted.typeID === state.typeID && (!wanted.regionID || wanted.regionID === state.regionID))) return;
    if (wanted.regionID) state.regionID = wanted.regionID;
    let found = null;
    try {
      const answer = await readJson("api/player/market/types?q=" + wanted.typeID);
      found = (answer.types || []).find((type) => n(type.id) === wanted.typeID) || null;
    } catch (_error) { found = null; }
    await pickType(wanted.typeID, found ? found.name : "", found ? found.path || [] : []);
  }
  if (useHash && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("hashchange", followItemHash);
  }
  openGroup(0).then(drawTree);
  drawRegions();
  drawRecent();
  drawBook();
  followItemHash();
  // Where jumps are counted from: the last system used here, else where you are (player page).
  const remembered = readRecent(fromKey)[0];
  const startFrom = async () => {
    if (remembered) { setFrom(remembered, { remember: false }); return; }
    if (typeof locate !== "function") return;
    try {
      const here = await locate();
      if (here && n(here.id)) setFrom(here, { remember: false });
    } catch (_error) { /* no location: the box stays empty */ }
  };
  startFrom();
  return { state, pickType, openGroup, refreshRegions: () => {
    // The star map may load after the browser: count the jumps once it has.
    if (state.from && !state.jumps) setFrom(state.from, { remember: false });
    drawRegions();
    drawBook();
  } };
}
