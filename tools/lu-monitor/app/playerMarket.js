// ---- The player Market: the game's Regional Market window, in the Monitor (Figma draft, 15 Dec 2026) ----
// Browse | Quickbar on the left, Details | Groups on the picked item, Sellers over Buyers. The same
// layout as the client's own market window; where the client and the draft differ the draft wins, and
// the places it does are listed in SP_CHANGELOG.md.
//
// Left list: the game's whole market-group tree (static, from marketTree.json in the panel, so it works
// with the game server down), every item, a level at a time as a group is opened. An item with no orders
// simply shows empty books. Quickbar: the items you starred, kept in this browser.
//
// Player page only: nothing here reads debug data. The player routes never send owners or order IDs.
//
// Cost: only while the Market view is open. The tree is read one level per opened group, once. The open
// item's book at most once a minute (the server keeps every market read 60 s); "New Eden" is one daemon
// read per region on the server, cached the same minute. Price history once per item.

import { annotateJumps, jumpsFrom } from "./playerJumps.js";
import { attachHover, chartSvg, windowRows } from "./playerPriceChart.js";

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));
const count = (value) => n(value).toLocaleString("en-US");

export const POLL_MS = 60_000;          // the server keeps market reads a minute (contract v1)
export const HINT_MS = 10_000;          // how long "Click To Change" and "Change System" stay
export const SHOW_STEP = 200;           // rows of one side drawn at a time
/** Seconds, then minutes, then hours: "12 seconds", "5 minutes", "2 hours". */
export function sinceText(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return seconds + (seconds === 1 ? " second" : " seconds");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + (minutes === 1 ? " minute" : " minutes");
  const hours = Math.floor(minutes / 60);
  return hours + (hours === 1 ? " hour" : " hours");
}
export const NEW_EDEN = 0;              // the region ID the Market sends for "every region"
const JITA = Object.freeze({ id: 30000142, name: "Jita" });   // the origin when nobody is logged in
const REGION_KEY = "luMonitor.marketRegion.v2";   // "" unset, "0" New Eden, else a region ID
const QUICK_KEY = "luMonitor.marketQuickbar";
const COLS_KEY = "luMonitor.marketColumns";
const HINT_KEYS = Object.freeze({ region: "luMonitor.hintRegion", system: "luMonitor.hintSystem" });

/** A very simple star. Filled when saved (CSS), an outline otherwise. */
export const STAR_SVG = '<svg class="mk-starsvg" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">' +
  '<polygon points="12,2.5 14.9,8.8 21.8,9.6 16.7,14.3 18.1,21.1 12,17.7 5.9,21.1 7.3,14.3 2.2,9.6 9.1,8.8"/></svg>';

export function price(value) {
  return Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 143,700 ISK for a whole price, 1,301,000.50 ISK otherwise. */
export function iskText(value) {
  const number = Number(value || 0);
  return number.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + " ISK";
}

export function sec(security) {
  if (security === null || security === undefined || !Number.isFinite(Number(security))) return "";
  const shown = Math.round(Number(security) * 10) / 10;
  const band = shown >= 0.5 ? "sec-hi" : shown > 0 ? "sec-lo" : "sec-null";
  return `<span class="${band}">${shown.toFixed(1)}</span>`;
}

/** "12d 3h", "5h 20m", "40m"; "Never" past five years (the seeded orders); "" when the order has no end. */
/** My Orders: the character's open orders as two plain lists, selling then buying. */
export function myOrdersHtml(answer, nowMs = Date.now()) {
  if (!answer) return '<p class="notes">Reading your orders...</p>';
  if (answer.online === false || answer.ok === false) return '<p class="bad">The server did not answer.</p>';
  if (answer.available === false) return `<p class="bad">${esc(answer.reason || "Orders are not available.")}</p>`;
  if (!answer.character) return '<p class="notes">Log a character in to see its orders.</p>';
  const list = (title, rows) => `<h3>${title} (${rows.length})</h3>` + (rows.length
    ? '<div class="orderbox"><table class="mk-orders"><thead><tr><th>Item</th><th class="num">Quantity</th><th class="num">Price</th><th>Station</th><th>Expires in</th></tr></thead><tbody>' +
      rows.map((row) => `<tr><td><img src="icon/${n(row.typeID)}" width="20" height="20" alt=""> ${esc(row.typeName)}</td>` +
        `<td class="num">${count(row.remaining)} / ${count(row.entered)}</td><td class="num">${price(row.price)} ISK</td>` +
        `<td>${esc(row.stationName || "Unknown station")}</td>` +
        `<td>${row.expiresAtMs ? esc(expiresIn(row.expiresAtMs, nowMs)) : ""}</td></tr>`).join("") + "</tbody></table></div>"
    : '<p class="notes">None.</p>');
  const orders = answer.orders || [];
  return list("Sell orders", orders.filter((row) => !row.buy)) + list("Buy orders", orders.filter((row) => row.buy));
}

export function expiresIn(expiresAtMs, nowMs = Date.now()) {
  if (expiresAtMs === null || expiresAtMs === undefined || !Number.isFinite(Number(expiresAtMs))) return "";
  const left = Number(expiresAtMs) - nowMs;
  if (left <= 0) return "Expired";
  const days = Math.floor(left / 86_400_000);
  if (days >= 1825) return "Never";   // five years on: the NPC seeded orders (about ten years out), which are renewed
  const hours = Math.floor((left % 86_400_000) / 3_600_000);
  if (days > 0) return `${days}d ${hours}h`;
  const minutes = Math.floor((left % 3_600_000) / 60_000);
  return hours > 0 ? `${hours}h ${minutes}m` : `${Math.max(1, minutes)}m`;
}

/** What the client's Jumps column says: Station, System, n Jumps, Unreachable. */
export function jumpsText(row, from) {
  if (!from) return "";
  if (row.jumps === null || row.jumps === undefined) return "Unreachable";
  if (row.jumps === 0) return from.stationID && n(row.stationID) === n(from.stationID) ? "STATION" : "SYSTEM";
  return `${row.jumps} Jump${row.jumps === 1 ? "" : "s"}`;
}

// ---------- the book's two tables ----------

export const DEFAULT_VIEW = Object.freeze({
  sell: Object.freeze({ key: "price", dir: 1 }),
  buy: Object.freeze({ key: "price", dir: -1 }),
});

const SORT_KEYS = Object.freeze({
  jumps: (row) => (row.jumps === null || row.jumps === undefined ? 1e9 : row.jumps),
  quantity: (row) => n(row.volumeLeft),
  price: (row) => Number(row.price) || 0,
  location: (row) => String(row.stationName || ""),
  range: (row) => String(row.range || ""),
  min: (row) => n(row.minVolume),
  perJump: (row) => Number(row.perJump) || 0,
  expires: (row) => (row.expiresAtMs === null || row.expiresAtMs === undefined ? 1e18 : Number(row.expiresAtMs)),
});

/** One side's rows with jumps and ISK per jump, in the chosen order. Ties keep the book's own order. */
/**
 * ISK / jump is the unit price divided by the jumps to the order (the owner's rule). An order in the origin system
 * (SYSTEM or STATION, 0 jumps) is just the price; an unreachable order or no origin leaves it empty.
 * The best is the highest value on either side (a nearer order for the same price), shown in green.
 */
export function perJumpOf(rows, side) {
  const scored = rows.map((row) => {
    if (row.jumps === null || row.jumps === undefined) return { ...row, perJump: null, bestPerJump: false };
    return { ...row, perJump: (Number(row.price) || 0) / Math.max(1, row.jumps), bestPerJump: false };
  });
  let best = null;
  for (const row of scored) {
    if (row.perJump === null) continue;
    if (!best || row.perJump > best.perJump) best = row;
  }
  if (best) best.bestPerJump = true;
  return scored;
}

export function sortedRows(rows, side, view = DEFAULT_VIEW[side], jumps = null) {
  const book = [...(rows || [])].sort((left, right) => (side === "buy" ? right.price - left.price : left.price - right.price));
  const annotated = perJumpOf(annotateJumps(book, side, jumps), side);
  const read = SORT_KEYS[view.key] || SORT_KEYS.price;
  const dir = view.dir === -1 ? -1 : 1;
  return annotated.map((row, index) => ({ row, index })).sort((left, right) => {
    const a = read(left.row), b = read(right.row);
    const order = typeof a === "string" ? a.localeCompare(b) : a - b;
    return order * dir || left.index - right.index;
  }).map(({ row }) => row);
}

/** The columns, left to right: [sort key, class, heading]. Range and Min. are buyers' only. */
export const COLUMNS = Object.freeze([["jumps", "c-jumps", "Jumps"], ["quantity", "c-qty", "Quantity"], ["price", "c-price", "Price"],
  ["location", "c-loc", "Location"], ["range", "c-range", "Range"], ["min", "c-min", "Min."], ["perJump", "c-pj", "ISK / jump"],
  ["expires", "c-exp", "Expires in"]]);
export const MIN_COLUMN_PX = 40;

function headCell(side, key, label, view, cls = "") {
  const active = view.key === key;
  const arrow = active ? `<span class="mk-arrow" aria-hidden="true">${view.dir === -1 ? "&#9662;" : "&#9652;"}</span>` : "";
  return `<th class="${cls}"${active ? ` aria-sort="${view.dir === -1 ? "descending" : "ascending"}"` : ""}>` +
    `<button type="button" data-msort="${side}:${key}">${label}${arrow}</button>` +
    `<span class="mk-resize" data-mresize="${key}" role="separator" aria-orientation="vertical" aria-label="Resize ${label}" title="Drag to resize; double-click to reset"></span></th>`;
}

/** One side's table. `from` is where jumps count from; `shown` how many rows to draw. */
export function tableHtml(rows, side, { view = DEFAULT_VIEW[side], jumps = null, from = null, shown = SHOW_STEP, nowMs = Date.now(), widths = {} } = {}) {
  const sorted = sortedRows(rows, side, view, jumps);
  const cheapest = side === "sell" && sorted.length ? sorted.reduce((best, row) => (row.price < best.price ? row : best)) : null;
  const dearest = side === "buy" && sorted.length ? sorted.reduce((best, row) => (row.price > best.price ? row : best)) : null;
  const shownColumns = COLUMNS.filter(([key]) => side === "buy" || (key !== "range" && key !== "min"));
  // One <col> per column: a width the user dragged is set here, the rest come from the stylesheet.
  const colgroup = "<colgroup>" + shownColumns.map(([key, cls]) => {
    const px = n(widths && widths[key]);
    return `<col class="${cls}" data-col="${key}"${px ? ` style="width:${px}px"` : ""}>`;
  }).join("") + "</colgroup>";
  const head = "<tr>" + shownColumns.map(([key, cls, label]) => headCell(side, key, label, view, cls)).join("") + "</tr>";
  const body = sorted.slice(0, shown).map((row) => {
    const mark = row === cheapest ? " best-sell" : row === dearest ? " best-buy" : "";
    return `<tr class="mk-row${mark}">` +
      `<td class="c-jumps">${esc(jumpsText(row, from))}</td>` +
      `<td class="c-qty">${count(row.volumeLeft)}</td>` +
      `<td class="c-price">${price(row.price)} ISK</td>` +
      `<td class="c-loc" title="${esc(row.stationName || "")}"><a href="#" data-mstation="${n(row.stationID)}">` +
        `${esc(row.stationName || ("Station " + n(row.stationID)))}</a> ${sec(row.security)}</td>` +
      (side === "buy" ? `<td class="c-range">${esc(row.range || "")}</td><td class="c-min">${count(row.minVolume)}</td>` : "") +
      `<td class="c-pj${row.bestPerJump ? " best-pj" : ""}">${row.perJump === null || row.perJump === undefined ? "" : price(row.perJump)}</td>` +
      `<td class="c-exp">${esc(expiresIn(row.expiresAtMs, nowMs))}${row.seeded ? ' <span class="mk-tag">NPC SEEDED</span>' : ""}</td></tr>`;
  }).join("");
  const more = sorted.length > shown
    ? `<button type="button" class="mk-more" data-mmore="${side}">Show more <span>${count(shown)} of ${count(sorted.length)}</span></button>` : "";
  return `<table class="mk-table mk-${side}">${colgroup}<thead>${head}</thead><tbody>${body}</tbody></table>${more}`;
}

/** The line after the title: 67 Available in Region from 4 Sellers. */
export function countLine(rows, side, { total = null, where = "Region" } = {}) {
  const orders = total === null ? (rows || []).length : total;
  const units = (rows || []).reduce((sum, row) => sum + n(row.volumeLeft), 0);
  if (!orders) return side === "sell" ? `Nobody is selling this in ${where}` : `Nobody is buying this in ${where}`;
  return side === "sell"
    ? `${count(units)} Available in ${where} from ${count(orders)} Seller${orders === 1 ? "" : "s"}`
    : `${count(units)} Needed in ${where} from ${count(orders)} Buyer${orders === 1 ? "" : "s"}`;
}

export function bestLine(rows, side) {
  if (!(rows || []).length) return "";
  if (side === "sell") return `<span class="mk-best good">CHEAPEST: ${iskText(Math.min(...rows.map((row) => Number(row.price) || 0)))}</span>`;
  return `<span class="mk-best bad">HIGHEST: ${iskText(Math.max(...rows.map((row) => Number(row.price) || 0)))}</span>`;
}

// ---------- price history: IBKR-style ranges under the chart ----------

export const RANGES = Object.freeze([["1M", 30], ["3M", 90], ["6M", 180], ["YTD", 0], ["1Y", 365], ["MAX", 0]]);

/** The rows a range shows. YTD runs from 1 January of the latest row's year; MAX is every row kept. */
export function rangeRows(rows, key) {
  const list = rows || [];
  if (!list.length) return [];
  const found = RANGES.find(([name]) => name === key) || RANGES[1];
  if (found[0] === "MAX") return list;
  if (found[0] === "YTD") {
    const year = list[list.length - 1].day.slice(0, 4);
    return list.filter((row) => row.day >= `${year}-01-01`);
  }
  return windowRows(list, found[1]);
}

export function historyBoxHtml(answer, rangeKey = "3M") {
  const note = (text) => `<div class="mk-empty-big">${esc(text)}</div>`;
  if (!answer) return note("READING PRICE HISTORY");
  if (answer.off) return note("PRICE HISTORY IS OFF");
  if (answer.online === false || answer.error) return note(String(answer.message || answer.error || "THE SERVER IS NOT RUNNING").toUpperCase());
  if (answer.running !== true) return note("NO PRICE HISTORY");
  const rows = rangeRows(answer.rows || [], rangeKey);
  const buttons = RANGES.map(([name]) =>
    `<button type="button" data-mrange="${name}"${name === rangeKey ? ' aria-pressed="true"' : ""}>${name}</button>`).join("");
  if (!rows.length) return note("NO PRICE HISTORY") + `<div class="mk-ranges">${buttons}</div>`;
  const latest = rows[rows.length - 1];
  return `<div class="pcwrap mk-chart">${chartSvg(rows)}<div class="pctip" hidden></div></div>` +
    `<div class="mk-ranges">${buttons}<span class="mk-rangenote">All regions together &middot; latest ${esc(latest.day)}: ` +
    `${esc(iskText(latest.average))}, ${count(latest.volume)} traded</span></div>`;
}

// ---------- the left list ----------

function starButton(typeID, saved) {
  return `<button type="button" class="mk-star" data-mstar="${n(typeID)}" aria-pressed="${saved}" ` +
    `aria-label="${saved ? "Remove from Quickbar" : "Save to Quickbar"}" title="${saved ? "Remove from Quickbar" : "Save to Quickbar"}">${STAR_SVG}</button>`;
}

export function itemRowHtml(item, { selected = 0, saved = new Set(), level = 0, groupID = 0, sub = "" } = {}) {
  const id = n(item.id);
  const on = id === n(selected);
  return `<div class="mk-item${on ? " sel" : ""}" data-mtype="${id}" data-mname="${esc(item.name)}" data-mgrp="${n(groupID)}" ` +
    `style="--lvl:${n(level)}" role="treeitem" tabindex="0" aria-selected="${on}">` +
    `<span class="mk-name" title="${esc(item.name)}">${esc(item.name)}${sub ? ` <span class="mk-sub">${esc(sub)}</span>` : ""}</span>` +
    starButton(id, saved.has(id)) + "</div>";
}

/** The group tree: opened groups list their sub-groups and items; a level not read yet says so. */
/** The small picture of a market group (the client's own art); nothing when the group has none, hidden if it will not load. */
export function groupIconHtml(iconID) {
  const id = n(iconID);
  return id ? `<img class="mk-gicon" src="groupicon/${id}" width="20" height="20" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : "";
}

export function treeHtml(levels, { open = new Set(), selected = 0, saved = new Set() } = {}) {
  const walk = (groupID, depth) => {
    const level = levels.get(groupID);
    if (!level) return `<div class="mk-note" style="--lvl:${depth}">Reading...</div>`;
    if (level.online === false || level.error) return `<div class="mk-note bad">${esc(level.message || level.error || "The server is not running.")}</div>`;
    if (level.available === false) return `<div class="mk-note bad">${esc(level.reason || "The market tree is not available.")}</div>`;
    const groups = (level.groups || []).map((group) => {
      const opened = open.has(n(group.id));
      return `<div class="mk-group${opened ? " open" : ""}" data-mgroup="${n(group.id)}" style="--lvl:${depth}" role="treeitem" tabindex="0" ` +
        `aria-expanded="${opened}"><span class="mk-chev" aria-hidden="true"></span>${groupIconHtml(group.iconID)}<span class="mk-name" title="${esc(group.name)}">${esc(group.name)}</span></div>` +
        (opened ? walk(n(group.id), depth + 1) : "");
    }).join("");
    const items = (level.types || []).map((type) => itemRowHtml(type, { selected, saved, level: depth, groupID })).join("");
    return groups + items;
  };
  return walk(0, 0);
}

export function searchHtml(found, text, { selected = 0, saved = new Set() } = {}) {
  if (!found) return '<div class="mk-note">Searching...</div>';
  if (found.available === false) return '<div class="mk-note bad">The market tree is not available on this server.</div>';
  const types = found.types || [];
  if (!types.length) return `<div class="mk-note">No item matches "${esc(text)}".</div>`;
  return types.map((type) => itemRowHtml(type, { selected, saved, level: 0,
    groupID: (type.path || []).length ? type.path[type.path.length - 1].id : 0,
    sub: (type.path || []).length ? type.path[type.path.length - 1].name : "" })).join("");
}

/**
 * The Quickbar, laid out like Browse: the market groups an item sits in, then the item. Only groups that hold
 * something saved are built, so an empty group never shows. `closed` holds the groups the person folded;
 * a search opens everything so a match is never hidden.
 */
export function quickHtml(quick, text, { selected = 0, closed = new Set() } = {}) {
  const wanted = String(text || "").trim().toLowerCase();
  const rows = (quick || []).filter((item) => !wanted || item.name.toLowerCase().includes(wanted));
  if (!(quick || []).length) return '<div class="mk-note">Star an item to keep it here.</div>';
  if (!rows.length) return `<div class="mk-note">Nothing saved matches "${esc(text)}".</div>`;
  const root = { kids: new Map(), items: [] };
  for (const item of rows) {
    let node = root;
    for (const step of item.path || []) {
      const key = n(step.id);
      if (!node.kids.has(key)) node.kids.set(key, { id: key, name: step.name, iconID: n(step.iconID), kids: new Map(), items: [] });
      node = node.kids.get(key);
    }
    node.items.push(item);
  }
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  const walk = (node, depth, groupID) => {
    const groups = [...node.kids.values()].sort(byName).map((group) => {
      const opened = !!wanted || !closed.has(group.id);
      return `<div class="mk-group${opened ? " open" : ""}" data-mqgroup="${group.id}" style="--lvl:${depth}" role="treeitem" tabindex="0" aria-expanded="${opened}">` +
        `<span class="mk-chev" aria-hidden="true"></span>${groupIconHtml(group.iconID)}<span class="mk-name" title="${esc(group.name)}">${esc(group.name)}</span></div>` +
        (opened ? walk(group, depth + 1, group.id) : "");
    }).join("");
    const items = node.items.sort(byName).map((item) => itemRowHtml(item, { selected, saved: new Set([n(item.id)]), level: depth, groupID })).join("");
    return groups + items;
  };
  return walk(root, 0, 0);
}

// ---------- the address: #item=34&region=10000002 ----------
export function marketFromHash(hash) {
  const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  return { typeID: n(params.get("item")), regionID: params.has("region") ? n(params.get("region")) : null };
}

function stored(key, fallback) {
  try {
    const storage = globalThis.localStorage;
    const value = storage ? storage.getItem(key) : null;
    return value === null || value === undefined ? fallback : value;
  } catch (_error) { return fallback; }
}
function store(key, value) {
  try { if (globalThis.localStorage) globalThis.localStorage.setItem(key, value); } catch (_error) { /* optional */ }
}

function readCols() {
  try {
    const raw = JSON.parse(stored(COLS_KEY, "{}"));
    const widths = {};
    for (const [key] of COLUMNS) if (raw && n(raw[key]) >= MIN_COLUMN_PX) widths[key] = n(raw[key]);
    return widths;
  } catch (_error) { return {}; }
}

function readQuick() {
  try {
    const list = JSON.parse(stored(QUICK_KEY, "[]"));
    return (Array.isArray(list) ? list : []).map((item) => ({ id: n(item && item.id), name: String(item && item.name || ""),
      path: Array.isArray(item && item.path) ? item.path.map((step) => ({ id: n(step && step.id), name: String(step && step.name || ""), iconID: n(step && step.iconID) })).filter((step) => step.id && step.name) : [] }))
      .filter((item) => item.id && item.name);
  } catch (_error) { return []; }
}

export const SERVICES = Object.freeze([["station", "Station View"], ["orders", "My Orders"], ["pricer", "Inventory Pricer"], ["fit", "Fit Finder"]]);

// ---------- wiring ----------
/**
 * Mounts the Market into the view's nodes (by id). `regions()` -> [{ id, name }] (the page's star
 * map), `neighbours()` -> the jump graph or null, `locate()` -> { id, name } of where you are,
 * `station` the Station View (playerStation.js) that the Station View tab hosts, `changed(answer)`
 * tells the page a read came back (for the status pill).
 */
export function mountMarket({ regions = () => [], neighbours = () => null, locate = null, station = null, onService = null,
  changed = () => {}, useHash = true } = {}) {
  const $ = (id) => document.getElementById(id);
  const fromHash = useHash && typeof location !== "undefined" ? marketFromHash(location.hash) : { typeID: 0, regionID: null };
  const rememberedRegion = stored(REGION_KEY, "");
  let touched = false;      // the person already picked a region or a system: nothing is chosen for them any more
  let fromTicket = 0;       // newest where-am-I read or search; an older one that returns late is dropped
  const state = {
    regionID: fromHash.regionID !== null ? fromHash.regionID : (rememberedRegion === "" ? null : n(rememberedRegion)),
    listTab: "browse", q: "", search: null, levels: new Map(), open: new Set(), quickClosed: new Set(),
    typeID: 0, itemName: "", groupID: 0, path: [], book: null, bookAtMs: 0, openedAtMs: Date.now(), refreshedAtMs: 0, history: null, range: "3M",
    tab: "details", detailTab: "market", service: null, servicesOpen: false,
    view: { sell: { ...DEFAULT_VIEW.sell }, buy: { ...DEFAULT_VIEW.buy } }, shown: { sell: SHOW_STEP, buy: SHOW_STEP },
    cols: readCols(), from: null, jumps: null, fromSuggestions: [], quick: readQuick(), reading: 0, ownHash: "", started: false,
  };
  const pendingType = fromHash.typeID;
  const nameOf = (regionID) => {
    if (n(regionID) === NEW_EDEN) return "New Eden";
    const found = regions().find((region) => n(region.id) === n(regionID));
    return found ? found.name : "";
  };
  const where = () => (state.regionID === NEW_EDEN ? "New Eden" : "Region");
  const saved = () => new Set(state.quick.map((item) => item.id));
  const failed = (error) => ({ online: false, error: "Cannot reach the panel server: " + error.message + "." });
  async function readJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    return response.json();
  }

  // ---- drawing ----
  const drawRegion = () => {
    const name = state.regionID === null ? "" : nameOf(state.regionID);
    $("mregionname").textContent = name || "...";
    $("mtitlerest").textContent = state.regionID === NEW_EDEN ? "MARKET" : "REGIONAL MARKET";
    $("mregion").innerHTML = regions().map((region) =>
      `<option value="${n(region.id)}"${n(region.id) === state.regionID ? " selected" : ""}>${esc(region.name)}</option>`).join("");
  };
  const drawRegionMenu = (filter = "") => {
    const wanted = String(filter).trim().toLowerCase();
    const list = [{ id: NEW_EDEN, name: "New Eden (All Systems)" }, ...regions().filter((region) => region.name)
      .sort((a, b) => a.name.localeCompare(b.name))].filter((region) => !wanted || region.name.toLowerCase().includes(wanted));
    $("mregionlist").innerHTML = list.map((region) =>
      `<button type="button" class="mk-regionopt${region.id === state.regionID ? " on" : ""}" data-mregion="${n(region.id)}">${esc(region.name)}</button>`).join("") ||
      '<div class="mk-note">No region matches.</div>';
  };
  const drawListTabs = () => {
    const tab = (key, label) => `<button type="button" role="tab" data-mlist="${key}" aria-selected="${state.listTab === key}">${label}</button>`;
    $("mlisttabs").innerHTML = tab("browse", "Browse") + '<span class="mk-sep"></span>' + tab("quick", "Quickbar");
  };
  const drawList = () => {
    drawListTabs();
    const text = String(state.q || "").trim();
    const selected = state.typeID;
    if (state.listTab === "quick") { $("mlist").innerHTML = quickHtml(state.quick, text, { selected, closed: state.quickClosed }); return; }
    if (text.length >= 2) { $("mlist").innerHTML = searchHtml(state.search, text, { selected, saved: saved() }); return; }
    $("mlist").innerHTML = treeHtml(state.levels, { open: state.open, selected, saved: saved() });
  };
  const drawItemTabs = () => {
    const tab = (key, label) => `<button type="button" role="tab" data-mtab="${key}" aria-selected="${state.tab === key}">${label}</button>`;
    $("mitemtabs").innerHTML = tab("details", "Details") + '<span class="mk-sep"></span>' + tab("groups", "Groups");
    for (const key of ["details", "groups"]) {
      const pane = $("mpane-" + key);
      if (pane) pane.hidden = state.tab !== key;
    }
  };
  /** An open service is a window of its own: the Market's header, list and item panel step aside. */
  const drawService = () => {
    const open = SERVICES.find(([id]) => id === state.service) || null;
    $("view-market").classList.toggle("service", !!open);
    $("mservicepage").hidden = !open;
    $("mservicetitle").textContent = open ? open[1] : "";
    for (const [id] of SERVICES) {
      const pane = $("mpane-" + id);
      if (pane) pane.hidden = !open || open[0] !== id;
    }
  };
  const drawItemHead = () => {
    const node = $("mitemhead");
    if (!state.typeID) { node.innerHTML = ""; node.hidden = true; return; }
    node.hidden = false;
    const name = (state.book && state.book.typeName) || state.itemName || "";
    const path = (state.path || []).map((step) => esc(step.name)).join(" / ");
    node.innerHTML = `<img class="mk-icon" src="icon/${state.typeID}" width="64" height="64" alt="" onerror="this.style.visibility='hidden'">` +
      `<div class="mk-itemname"><div class="mk-crumb" title="${esc((state.path || []).map((step) => step.name).join(" / "))}">${path}</div><div class="mk-namerow"><h2 title="${esc(name)}">${esc(name)}</h2>${starButton(state.typeID, saved().has(state.typeID))}</div></div>`;
  };
  const sideBox = (side, { history = false } = {}) => {
    // Price History replaces the Sellers heading, its counts and its CHEAPEST line altogether.
    if (history) {
      return `<section class="mk-side mk-sell"><h3><span>Price History</span></h3>${minitabsHtml()}` +
        `<div class="mk-box tall">${state.typeID ? historyBoxHtml(state.history, state.range) : "<div class=\"mk-empty-big\">SELECT AN ITEM</div>"}</div></section>`;
    }
    const label = side === "sell" ? "Sellers" : "Buyers";
    const answer = state.book;
    const rows = answer && answer.running === true ? (side === "sell" ? answer.sells : answer.buys) || [] : null;
    const total = answer && answer.counts ? n(answer.counts[side === "sell" ? "sells" : "buys"]) : null;
    let title = "", box = "";
    if (!state.typeID) box = '<div class="mk-empty-big">SELECT AN ITEM</div>';
    else if (!answer) box = '<div class="mk-empty-big">READING THE ORDER BOOK</div>';
    else if (answer.online === false || answer.error) box = `<div class="mk-empty-big">${esc(String(answer.message || answer.error || "The server is not running.").toUpperCase())}</div>`;
    else if (answer.running !== true) {
      // An older game server reads region 0 as "no region"; say what to do instead of "pick a region".
      const stale = state.regionID === NEW_EDEN && answer.needsPick;
      box = `<div class="mk-empty-big">${esc(String(stale ? "New Eden needs the game server restarted" : (answer.reason || "The market could not be read")).toUpperCase())}</div>`;
    }
    else {
      title = `<span class="mk-dot mk-${side}" aria-hidden="true"></span><span class="mk-count">${esc(countLine(rows, side, { total, where: where() }))}</span>`;
      box = rows.length ? tableHtml(rows, side, { view: state.view[side], jumps: state.jumps, from: state.from, shown: state.shown[side], widths: state.cols }) : "<div class=\"mk-empty-big\">NO MARKET DATA</div>";
    }
    const best = rows && rows.length ? bestLine(rows, side) : "";
    return `<section class="mk-side mk-${side}"><h3><span>${label}</span>${title}<span class="mk-spacer"></span>${best}</h3>` +
      (side === "sell" ? minitabsHtml() : "") + `<div class="mk-box">${box}</div></section>`;
  };
  function minitabsHtml() {
    const tab = (key, label) => `<button type="button" data-mdetail="${key}" aria-pressed="${state.detailTab === key}">${label}</button>`;
    return `<div class="mk-minitabs">${tab("market", "Market Data")}<span class="mk-bar"></span>${tab("history", "Price History")}</div>`;
  }
  const drawBooks = () => {
    const node = $("mbooks");
    if (!node) return;
    if (state.detailTab === "history") {
      node.innerHTML = sideBox("sell", { history: true });
      if (!state.typeID) return;
      const rows = state.history && state.history.running === true ? rangeRows(state.history.rows || [], state.range) : [];
      if (rows.length) attachHover($("mbooks"), rows);
      return;
    }
    node.innerHTML = sideBox("sell") + sideBox("buy");
  };
  const drawGroups = () => {
    const node = $("mgroups");
    if (!node) return;
    if (!state.typeID) { node.innerHTML = '<div class="mk-empty-big">SELECT AN ITEM</div>'; return; }
    const level = state.levels.get(state.groupID);
    const last = (state.path || [])[(state.path || []).length - 1];
    if (!level) { node.innerHTML = '<div class="mk-note">Reading the group...</div>'; return; }
    node.innerHTML = `<h3 class="mk-grouptitle">${esc(last ? last.name : "Group")} <span class="mk-count">${count((level.types || []).length)} items</span></h3>` +
      (level.types || []).map((type) => itemRowHtml(type, { selected: state.typeID, saved: saved(), groupID: state.groupID })).join("");
  };
  const drawServices = () => {
    $("mservices").classList.toggle("open", state.servicesOpen);
    $("mservicesbtn").setAttribute("aria-expanded", String(state.servicesOpen));
  };
  const drawDetail = () => { drawItemTabs(); drawItemHead(); drawBooks(); drawGroups(); };
  const drawAll = () => { drawRegion(); drawList(); drawDetail(); drawServices(); drawService(); changed(); };

  const writeHash = () => {
    if (!useHash || typeof location === "undefined" || !("hash" in location)) return;
    state.ownHash = state.typeID ? "#item=" + state.typeID + "&region=" + n(state.regionID) : "";
    if (state.typeID && location.hash !== state.ownHash) location.hash = state.ownHash;
  };

  // ---- reads ----
  async function loadLevel(groupID) {
    if (state.levels.has(groupID)) return;
    let answer;
    try { answer = await readJson("api/player/market/tree?group=" + n(groupID)); }
    catch (error) { answer = { available: false, reason: failed(error).error }; }
    state.levels.set(groupID, answer);
    drawList();
    if (n(groupID) === state.groupID) drawGroups();
  }
  async function loadBook({ refresh = false } = {}) {
    if (!state.typeID || state.regionID === null) return;
    const request = ++state.reading;
    const typeID = state.typeID;
    let answer;
    try { answer = await readJson(`api/player/market/type?typeID=${typeID}&regionID=${n(state.regionID)}`); }
    catch (error) { answer = failed(error); }
    if (request !== state.reading || typeID !== state.typeID) return;
    state.book = answer;
    state.bookAtMs = Date.now();
    drawItemHead();
    drawBooks();
    changed(answer);
    return refresh;
  }
  async function loadHistory() {
    const typeID = state.typeID;
    let answer;
    try { answer = await readJson("api/player/market/history?typeID=" + typeID); }
    catch (error) { answer = failed(error); }
    if (typeID !== state.typeID) return;
    state.history = answer;
    if (state.detailTab === "history") drawBooks();
  }
  async function searchTypes() {
    const text = String(state.q || "").trim();
    if (text.length < 2) return;
    let answer;
    try { answer = await readJson("api/player/market/types?q=" + encodeURIComponent(text)); }
    catch (error) { answer = { available: false, types: [] }; }
    if (text !== String(state.q || "").trim()) return;
    state.search = answer;
    drawList();
  }
  /** Opens the tree down to a path, reading each level, so the picked item shows in its group. */
  async function revealPath(path) {
    const ids = (path || []).map((step) => n(step.id)).filter(Boolean);
    for (const id of ids) state.open.add(id);
    drawList();
    await Promise.all(ids.map((id) => loadLevel(id)));
  }

  // A system the person chose (typed, picked from the list, Enter) also moves the book to New Eden; the one found for them
  // (where they are, or Jita) does not. `fill: false` leaves the box blank, which means "where I am".
  const setFrom = (system, { user = false, fill = true } = {}) => {
    const graph = neighbours();
    state.from = system && n(system.id) ? { id: n(system.id), name: String(system.name || ""), stationID: n(system.stationID) } : null;
    state.jumps = state.from && typeof graph === "function" ? jumpsFrom(state.from.id, graph) : null;
    if (state.jumps && state.jumps.size <= 1) state.jumps = null;
    const box = $("mfrom");
    if (box && state.from) {
      box.value = fill ? state.from.name : "";
      if (box.classList) box.classList.remove("invalid", "shake");
    }
    if (user && state.from) {
      touched = true;
      fromTicket += 1;   // a search made now outranks a where-am-I read still on its way
      if (state.regionID !== NEW_EDEN) setRegion(NEW_EDEN).catch(() => {});
    }
    drawBooks();
  };

  /** The item a row, a star, the address or the Quickbar names. */
  async function pickType(typeID, { name = "", groupID = 0, path = null } = {}) {
    state.typeID = n(typeID);
    state.itemName = name || state.itemName;
    state.groupID = n(groupID);
    state.path = path || (state.groupID && state.levels.has(state.groupID) ? state.levels.get(state.groupID).path || [] : []);
    state.book = null;
    state.history = null;
    state.tab = "details";
    state.shown = { sell: SHOW_STEP, buy: SHOW_STEP };
    writeHash();
    drawList();
    drawDetail();
    const jobs = [loadBook(), loadHistory()];
    if (!state.path.length) {
      // Only the ID is known (the address, the Quickbar): the tree search gives its name and group path.
      jobs.push(readJson("api/player/market/types?q=" + state.typeID).then((answer) => {
        const found = ((answer && answer.types) || []).find((type) => n(type.id) === state.typeID);
        if (!found || state.typeID !== n(found.id)) return null;
        state.itemName = String(found.name || state.itemName);
        state.path = found.path || [];
        state.groupID = state.path.length ? n(state.path[state.path.length - 1].id) : 0;
        drawItemHead();
        return Promise.all([revealPath(state.path), state.groupID ? loadLevel(state.groupID) : null]).then(drawGroups);
      }).catch(() => null));
    } else {
      jobs.push(revealPath(state.path));
      if (state.groupID) jobs.push(loadLevel(state.groupID));
    }
    await Promise.all(jobs);
    drawGroups();
  }

  async function setRegion(regionID) {
    state.regionID = n(regionID);
    store(REGION_KEY, String(state.regionID));
    state.book = null;
    state.shown = { sell: SHOW_STEP, buy: SHOW_STEP };
    drawRegion();
    drawRegionMenu();
    drawBooks();
    drawItemHead();
    writeHash();
    changed();
    if (state.typeID) await loadBook();
  }

  function toggleStar(typeID, name, groupID = 0) {
    const id = n(typeID);
    if (!id) return;
    const at = state.quick.findIndex((item) => item.id === id);
    if (at >= 0) state.quick.splice(at, 1);
    else {
      // The group chain the item sits in (as Browse shows it): the open item has it; a listed one has its group read.
      const level = state.levels.get(n(groupID));
      const path = id === state.typeID && (state.path || []).length ? state.path : (level && level.path) || [];
      state.quick.push({ id, name: String(name || state.itemName || ("Type " + id)), path: path.map((step) => ({ id: n(step.id), name: String(step.name || ""), iconID: n(step.iconID) })) });
    }
    store(QUICK_KEY, JSON.stringify(state.quick));
    drawList();
    drawItemHead();
    drawGroups();
  }

  const openTab = (key) => {
    if (!["details", "groups", ...SERVICES.map(([id]) => id)].includes(key)) return;
    if (SERVICES.some(([id]) => id === key)) state.service = key;
    else { state.tab = key; state.service = null; }
    state.servicesOpen = false;
    drawItemTabs();
    drawServices();
    drawService();
    if (key === "orders") loadOrders();
    if (onService) onService(key);
  };
  // Read each time the window opens; nothing polls it.
  async function loadOrders() {
    $("myorders").innerHTML = myOrdersHtml(null);
    let answer;
    try { answer = await readJson("api/player/orders"); } catch (error) { answer = failed(error); }
    $("myorders").innerHTML = myOrdersHtml(answer, n(answer.serverTime) || Date.now());
  }
  const closeTab = (key) => {
    state.service = null;
    drawItemTabs();
    drawService();
  };
  /** A station name in a book: the Station View tab, loaded for that station. */
  const openStation = (stationID, name = "") => {
    openTab("station");
    if (!station || !stationID) return;
    station.state.stationID = n(stationID);
    const box = $("pstq");
    if (box) box.value = name || String(n(stationID));
    station.load({ keepStation: true });
  };

  // ---- the hints: fade after HINT_MS, or when the thing they point at is used ----
  const hint = (kind) => $(kind === "region" ? "mhintregion" : "mhintsystem");
  const dismissHint = (kind, remember) => {
    const node = hint(kind);
    if (node && node.classList) node.classList.add("gone");
    if (remember) store(HINT_KEYS[kind], "1");
  };
  const showHints = () => {
    for (const kind of ["region", "system"]) {
      const node = hint(kind);
      if (!node || !node.classList) continue;
      if (stored(HINT_KEYS[kind], "") === "1") { node.classList.add("gone"); continue; }
      node.classList.remove("gone");
      setTimeout(() => dismissHint(kind, false), HINT_MS);
    }
  };

  // ---- events ----
  const view = $("view-market");
  const closeRegionMenu = () => { $("mregionmenu").hidden = true; $("mregionbtn").setAttribute("aria-expanded", "false"); };
  const onViewClick = async (event) => {
    const target = event.target;
    const pick = (selector) => (target && target.closest ? target.closest(selector) : null);
    const star = pick("[data-mstar]");
    if (star) {
      if (event.preventDefault) event.preventDefault();
      const row = pick("[data-mtype]");
      toggleStar(star.dataset.mstar, row ? row.dataset.mname : state.itemName, row ? n(row.dataset.mgrp) : state.groupID);
      return;
    }
    const listTab = pick("[data-mlist]");
    if (listTab) { state.listTab = listTab.dataset.mlist === "quick" ? "quick" : "browse"; drawList(); return; }
    const quickGroup = pick("[data-mqgroup]");
    if (quickGroup) {
      const id = n(quickGroup.dataset.mqgroup);
      if (state.quickClosed.has(id)) state.quickClosed.delete(id); else state.quickClosed.add(id);
      drawList();
      return;
    }
    const group = pick("[data-mgroup]");
    if (group) {
      const id = n(group.dataset.mgroup);
      if (state.open.has(id)) { state.open.delete(id); drawList(); return; }
      state.open.add(id);
      drawList();
      await loadLevel(id);
      return;
    }
    const type = pick("[data-mtype]");
    if (type) {
      if (event.preventDefault) event.preventDefault();
      await pickType(type.dataset.mtype, { name: type.dataset.mname || "", groupID: n(type.dataset.mgrp) });
      return;
    }
    const sort = pick("[data-msort]");
    if (sort) {
      const [side, key] = String(sort.dataset.msort || "").split(":");
      const current = state.view[side];
      if (!current) return;
      current.dir = current.key === key ? -current.dir : (key === "price" ? DEFAULT_VIEW[side].dir : 1);
      current.key = key;
      drawBooks();
      return;
    }
    const more = pick("[data-mmore]");
    if (more) { state.shown[more.dataset.mmore] = (state.shown[more.dataset.mmore] || SHOW_STEP) + SHOW_STEP; drawBooks(); return; }
    const stationLink = pick("[data-mstation]");
    if (stationLink) {
      if (event.preventDefault) event.preventDefault();
      openStation(n(stationLink.dataset.mstation), String(stationLink.textContent || "").trim());
      return;
    }
    const detail = pick("[data-mdetail]");
    if (detail) { state.detailTab = detail.dataset.mdetail === "history" ? "history" : "market"; drawBooks(); return; }
    const range = pick("[data-mrange]");
    if (range) { state.range = range.dataset.mrange; drawBooks(); return; }
    const close = pick("[data-mtabclose]");
    if (close) { closeTab(close.dataset.mtabclose); return; }
    const tab = pick("[data-mtab]");
    if (tab) { openTab(tab.dataset.mtab); if (tab.dataset.mtab === "groups" && state.groupID) await loadLevel(state.groupID); drawGroups(); return; }
    // An item named in Fit Finder or the Pricer opens in the Market.
    const jump = pick("[data-titem]");
    if (jump) { openTab("details"); pickType(n(jump.dataset.titem)); return; }
    const service = pick("[data-mservice]");
    if (service) { openTab(service.dataset.mservice); return; }
    if (pick("#mservicesbtn")) { state.servicesOpen = !state.servicesOpen; drawServices(); return; }
    if (pick("#mregionbtn")) {
      dismissHint("region", true);
      const open = $("mregionmenu").hidden;
      $("mregionmenu").hidden = !open;
      $("mregionbtn").setAttribute("aria-expanded", String(open));
      if (open) { drawRegionMenu(); if ($("mregionq").focus) $("mregionq").focus(); }
      return;
    }
    const region = pick("[data-mregion]");
    if (region) { closeRegionMenu(); await pickRegion(region.dataset.mregion); return; }
    if (pick("#mrefresh")) { await api.poll(true); }
  };
  view.addEventListener("click", onViewClick);
  // Rows are keyboard-usable: Tab reaches a group, an item or a star, Enter or Space does what a click does.
  /** Enter or leaving the box: a real system is taken; nothing typed changes nothing (and refills on blur); a wrong name goes red and shakes. */
  async function commitFrom(box) {
    const text = String(box.value || "").trim();
    if (!text) return;
    if (state.from && state.from.name.toLowerCase() === text.toLowerCase()) return;
    let match = state.fromSuggestions.find((system) => system.name.toLowerCase() === text.toLowerCase());
    if (!match) {
      try {
        const answer = await readJson("api/systems?q=" + encodeURIComponent(text));
        const found = (answer.systems || []).find((system) => String(system.name || "").toLowerCase() === text.toLowerCase());
        if (found) match = { id: n(found.id), name: String(found.name) };
      } catch (_error) { match = null; }
    }
    if (match) { setFrom(match, { user: true }); return; }
    if (box.classList) { box.classList.remove("shake"); void box.offsetWidth; box.classList.add("invalid"); box.classList.add("shake"); }
  }
  view.addEventListener("focusout", async (event) => {
    const box = event.target;
    if (!box || box.id !== "mfrom") return;
    if (!String(box.value || "").trim()) { if (box.classList) box.classList.remove("invalid", "shake"); await startFrom(); return; }
    await commitFrom(box);
  });
  view.addEventListener("keydown", async (event) => {
    if (event.key === "Escape") { closeRegionMenu(); if (state.service) closeTab(); return; }
    if (event.key === "Enter" && event.target && event.target.id === "mfrom") { if (event.preventDefault) event.preventDefault(); await commitFrom(event.target); return; }
    if (event.key !== "Enter" && event.key !== " ") return;
    const row = event.target;
    if (row && row.dataset && row.dataset.mqgroup !== undefined) { if (event.preventDefault) event.preventDefault(); await onViewClick({ target: row, preventDefault() {} }); return; }
    if (!row || !row.dataset || (row.dataset.mgroup === undefined && row.dataset.mtype === undefined)) return;
    if (event.preventDefault) event.preventDefault();
    const [attr, value] = row.dataset.mgroup !== undefined ? ["mgroup", row.dataset.mgroup] : ["mtype", row.dataset.mtype];
    await onViewClick({ target: row, preventDefault() {} });
    const again = view.querySelectorAll ? [...view.querySelectorAll("[tabindex]")].find((node) => node.dataset && node.dataset[attr] === value) : null;
    if (again && again.focus) again.focus({ preventScroll: true });
  });
  if (typeof document.addEventListener === "function") {
    document.addEventListener("click", (event) => {
      const target = event.target;
      if (!target || !target.closest || $("mregionmenu").hidden) return;
      if (!target.closest("#mregionmenu") && !target.closest("#mregionbtn")) closeRegionMenu();
    });
  }
  let searchTimer = null;
  let fromTimer = null;
  view.addEventListener("input", (event) => {
    const target = event.target;
    if (!target) return;
    if (target.id === "mq") {
      state.q = String(target.value || "");
      state.search = null;
      drawList();
      clearTimeout(searchTimer);
      if (state.q.trim().length >= 2 && state.listTab === "browse") searchTimer = setTimeout(searchTypes, 250);
      return;
    }
    if (target.id === "mregionq") { drawRegionMenu(target.value); return; }
    if (target.id === "mfrom") {
      dismissHint("system", true);
      if (target.classList) target.classList.remove("invalid", "shake");
      const text = String(target.value || "").trim();
      const exact = state.fromSuggestions.find((system) => system.name.toLowerCase() === text.toLowerCase());
      if (exact) { setFrom(exact, { user: true }); return; }
      if (!text) return;   // left empty, it fills with where you are when the box loses focus
      clearTimeout(fromTimer);
      if (text.length >= 2) {
        fromTimer = setTimeout(async () => {
          try {
            const answer = await readJson("api/systems?q=" + encodeURIComponent(text));
            state.fromSuggestions = (answer.systems || []).map((system) => ({ id: n(system.id), name: String(system.name || "") }));
            const list = $("mfromlist");
            if (list) list.innerHTML = state.fromSuggestions.map((system) => `<option value="${esc(system.name)}"></option>`).join("");
            const match = state.fromSuggestions.find((system) => system.name.toLowerCase() === text.toLowerCase());
            if (match) setFrom(match, { user: true });
          } catch (_error) { /* suggestions are optional */ }
        }, 250);
      }
    }
  });
  view.addEventListener("change", (event) => { if (event.target && event.target.id === "mregion") setRegion(event.target.value); });
  // Drag a column's right edge to resize it (both tables follow); double-click the edge to reset. Widths are kept in this browser.
  view.addEventListener("pointerdown", (event) => {
    const handle = event.target && event.target.closest ? event.target.closest("[data-mresize]") : null;
    if (!handle) return;
    if (event.preventDefault) event.preventDefault();
    const key = handle.dataset.mresize;
    const cell = handle.closest("th");
    const startX = Number(event.clientX) || 0;
    const startWidth = cell && cell.getBoundingClientRect ? cell.getBoundingClientRect().width : n(state.cols[key]) || 100;
    const apply = (width) => {
      state.cols[key] = Math.max(MIN_COLUMN_PX, Math.round(width));
      if (view.querySelectorAll) for (const col of view.querySelectorAll(`col[data-col="${key}"]`)) col.style.width = state.cols[key] + "px";
    };
    const move = (moved) => apply(startWidth + (Number(moved.clientX) || 0) - startX);
    const stop = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", stop);
      store(COLS_KEY, JSON.stringify(state.cols));
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", stop);
  });
  view.addEventListener("dblclick", (event) => {
    const handle = event.target && event.target.closest ? event.target.closest("[data-mresize]") : null;
    if (!handle) return;
    delete state.cols[handle.dataset.mresize];
    store(COLS_KEY, JSON.stringify(state.cols));
    drawBooks();
  });
  view.addEventListener("focusin", (event) => { if (event.target && event.target.id === "mfrom") dismissHint("system", true); });
  // "/" jumps to the search box.
  if (typeof document.addEventListener === "function") {
    document.addEventListener("keydown", (event) => {
      if (event.key !== "/" || view.hidden) return;
      const active = document.activeElement;
      if (active && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName || "")) return;
      if (event.preventDefault) event.preventDefault();
      if ($("mq").focus) $("mq").focus();
    });
  }
  if (useHash && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("hashchange", () => {
      if (location.hash === state.ownHash) return;
      const wanted = marketFromHash(location.hash);
      if (!wanted.typeID) return;
      if (wanted.regionID !== null && wanted.regionID !== state.regionID) setRegion(wanted.regionID);
      if (wanted.typeID !== state.typeID) pickType(wanted.typeID);
    });
  }

  // Where jumps are counted from: where the logged-in character is, else Jita.
  // Returns the place found (null when nobody is logged in), or undefined when a search made meanwhile won.
  async function startFrom({ fill = true } = {}) {
    const ticket = ++fromTicket;
    let here = null;
    if (typeof locate === "function") { try { here = await locate(); } catch (_error) { here = null; } }
    if (ticket !== fromTicket) return undefined;
    const found = here && n(here.id) ? here : null;
    setFrom(found || JITA, { fill });
    return found;
  }

  /** The region menu: the book moves to it and the system box goes blank (jumps count from where you are). */
  async function pickRegion(regionID) {
    touched = true;
    const box = $("mfrom");
    if (box) { box.value = ""; if (box.classList) box.classList.remove("invalid", "shake"); }
    await Promise.all([setRegion(regionID), startFrom({ fill: false })]);
  }

  const api = {
    state,
    pickType,
    setRegion,
    toggleStar,
    /** The star map arrived: name the regions, then read the top of the tree. */
    regionsReady() {
      if (state.regionID === null || (state.regionID !== NEW_EDEN && !nameOf(state.regionID))) {
        const list = regions();
        const forge = list.find((region) => /^the forge$/i.test(region.name)) || list[0];
        state.regionID = forge ? n(forge.id) : null;
      }
      drawAll();
      drawRegionMenu();
      loadLevel(0);
      if (pendingType && !state.typeID) pickType(pendingType);
      // Open on the region the player is in, unless the person has already chosen. The address cannot win: it always
      // carries the last region, so after one visit every reload would open there instead of where the player is.
      startFrom().then((here) => {
        const regionID = here ? n(here.regionID) : 0;
        if (!regionID || touched || regionID === state.regionID || !nameOf(regionID)) return;
        return setRegion(regionID);
      }).catch(() => {});
    },
    /** The view was opened: the hints start their ten seconds. */
    shown() { showHints(); },
    /** Another character was picked: read again what an open service window shows for one (My Orders, the Pricer). */
    characterChanged() {
      if (state.service === "orders") loadOrders();
      else if (state.service === "pricer" && onService) onService("pricer");
      else if (state.service === "station" && onService) onService("station");
    },
    /** One poll: the open book, at most once a minute (or now when forced). */
    async poll(force = false) {
      if (force) state.refreshedAtMs = Date.now();   // the timer restarts even with no item open
      if (!regions().length) return;
      if (!state.levels.has(0)) await loadLevel(0);
      if (state.typeID && (force || Date.now() - state.bookAtMs >= POLL_MS)) await loadBook({ refresh: true });
      if (force && state.typeID) await loadHistory();
      api.tick();
    },
    /** "Time since last refresh: 5 minutes", kept fresh by the page's five-second tick. */
    tick() {
      const node = $("mrefreshage");
      if (!node) return;
      node.textContent = "Time since last refresh: " + sinceText(Date.now() - Math.max(state.bookAtMs, state.refreshedAtMs, state.openedAtMs));
    },
    context: () => (state.regionID === null ? [] : [esc(nameOf(state.regionID))]),
  };
  /** Favourites saved before groups were kept get theirs from the static search, once, so they sort into the Browse groups. */
  async function fillQuickPaths() {
    let changedAny = false;
    for (const item of state.quick.filter((entry) => !(entry.path || []).length)) {
      try {
        const answer = await readJson("api/player/market/types?q=" + encodeURIComponent(item.name));
        const found = (answer.types || []).find((type) => n(type.id) === item.id);
        if (found && (found.path || []).length) {
          item.path = found.path.map((step) => ({ id: n(step.id), name: String(step.name || ""), iconID: n(step.iconID) }));
          changedAny = true;
        }
      } catch (_error) { /* it stays at the top of the list */ }
    }
    if (changedAny) { store(QUICK_KEY, JSON.stringify(state.quick)); drawList(); }
  }
  drawAll();
  fillQuickPaths();
  return api;
}
