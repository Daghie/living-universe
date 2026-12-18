// ---- Market (b23 C1 + C3) ----
// The order book: faction orders and phantom bids, filtered and paged, read-only. One read,
// `api/market/orders`, every MARKET_POLL_MS while this workspace is open (not every shell poll:
// the server keeps each answer a minute anyway), and at once when a filter changes.
//
// Who posted an order is debug data (Market reviewer ruling, 14 Nov). With Debug on, the server
// sends faction orders and phantom bids as two halves with their owners, order IDs and the C3
// order-ID range; with it off, one neutral list. The server decides whether debug may be sent at
// all, so the later player Monitor (O6) mounts this same view with `setMarketMode({ debug: false })`
// and a server that refuses debug. The stock spot check (C3) runs only when its button is pressed.
//
// Everything here is live. The order book is not in the game store, so a stopped server says
// "live-only" rather than drawing an empty book.

import { duration, el, esc, markGood, noteRead, paint, secClass } from "./core.js";
import { entLink } from "./links.js";
import { mapNeighbourIDs, mapRegionIDAt, mapRegionIndexByID, mapRegionNameAt, mapSystems } from "./map.js";
import { setPulse, tab } from "./shell.js";
import { mountStationView } from "./playerStation.js";
import { mountMarketBrowser } from "./playerMarketBrowser.js";

const MARKET_POLL_MS = 15_000;

const filters = { region: "", regionID: 0, stationID: 0, typeIDs: "", side: "", owner: "", sort: "", dir: "",
  page: 0, after: null };
let debugMode = true;
let answer = null;          // the last good api/market/orders
let problem = "";
let readAtMs = 0;
let readKey = "";
let reading = 0;
let spot = null;            // the last stock spot check answer
let spotStationID = 0;

const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));
const pick = (event, selector) => {
  const target = event && event.target;
  return target && typeof target.closest === "function" ? target.closest(selector) : null;
};

// A region typed as its ID or as (the start of) its name, resolved against the star map.
function resolveRegion(text) {
  const raw = String(text || "").trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return n(raw);
  const wanted = raw.toLowerCase();
  for (let index = 0; index < 5000; index += 1) {
    const regionID = mapRegionIDAt(index);
    if (!regionID) break;
    if (mapRegionNameAt(index).toLowerCase().startsWith(wanted)) return regionID;
  }
  return 0;
}

function regionName(regionID) {
  const index = mapRegionIndexByID(regionID);
  return (index === null ? "" : mapRegionNameAt(index)) || (regionID ? "Region " + regionID : "");
}

function parameters() {
  const query = new URLSearchParams();
  if (filters.regionID) query.set("regionID", String(filters.regionID));
  if (filters.stationID) query.set("stationID", String(filters.stationID));
  const types = String(filters.typeIDs).split(/[\s,]+/).map(n).filter(Boolean).slice(0, 50);
  if (types.length) query.set("typeIDs", types.join(","));
  if (filters.side) query.set("side", filters.side);
  if (debugMode && filters.owner) query.set("owner", filters.owner);
  if (filters.sort) query.set("sort", filters.sort);
  if (filters.dir) query.set("dir", filters.dir);
  if (filters.page) query.set("page", String(filters.page));
  if (filters.after) {
    query.set("afterStationID", String(filters.after.afterStationID));
    query.set("afterTypeID", String(filters.after.afterTypeID));
  }
  if (debugMode) query.set("debug", "1");
  return query;
}

export async function pollMarketOrders(force = false) {
  const query = parameters().toString();
  if (!force && query === readKey && answer && Date.now() - readAtMs < MARKET_POLL_MS) return;
  const url = "api/market/orders" + (query ? "?" + query : "");
  const request = ++reading;
  try {
    const response = await fetch(url, { cache: "no-store" });
    const next = await response.json();
    if (request !== reading) return;
    if (!next || next.online === false || next.ok === false) {
      problem = (next && next.error) || "The server is not running.";
    } else {
      answer = next;
      problem = "";
      readKey = query;
      readAtMs = Date.now();
      noteRead(url, next);
      markGood(next.serverTime);
      // #531: the star map loads after this module; give the item browser its regions once it has.
      if (itemBrowser && !itemBrowser.state.regionID) itemBrowser.refreshRegions();
    }
  } catch (error) {
    if (request !== reading) return;
    problem = "Cannot reach the panel server: " + error.message + ".";
  }
  renderMarket();
  setPulse();
}

// The player Monitor (O6) turns debug off; the operator Monitor starts with it on.
export function setMarketMode({ debug } = {}) {
  debugMode = debug !== false;
  filters.owner = debugMode ? filters.owner : "";
  filters.page = 0;
  filters.after = null;
  renderBar();
  // A mode change is an explicit request, so it reads even on a frozen page.
  if (tab === "market") pollMarketOrders(true);
}

// ---- drawing ----

function price(value) {
  return Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function where(row) {
  const sec = row.security === null || row.security === undefined ? ""
    : ' <span class="' + secClass(row.security) + '">' + Number(row.security).toFixed(1) + "</span>";
  return '<td>' + esc(regionName(row.regionID)) + "</td><td>" +
    entLink("system", row.systemID, row.systemName || row.systemID) + sec + "</td><td>" +
    esc(row.stationName || ("Station " + row.stationID)) + "</td>";
}

function cells(row, debug) {
  const age = row.createdAtMs ? duration((answer && answer.serverTime || Date.now()) - row.createdAtMs) : "--";
  const base = where(row) + "<td>" + esc(row.typeName || ("Type " + row.typeID)) + "</td>" +
    '<td class="' + (row.side === "buy" ? "buy" : "sell") + '">' + esc(row.side) + "</td>" +
    '<td class="r">' + price(row.price) + '</td><td class="r">' +
    Number(row.volumeLeft || 0).toLocaleString() + " / " + Number(row.volumeEntered || 0).toLocaleString() + "</td>" +
    '<td class="r">' + esc(age) + "</td>";
  if (!debug || !row.debug) return base;
  const d = row.debug;
  return base + "<td>" + (d.ownerKind === "phantom" ? '<span class="muted">phantom</span>'
    : entLink("faction", d.factionID, d.factionName || d.factionID)) + "</td>" +
    "<td>" + esc(d.orderID || d.cycleId || "") + '</td><td class="muted">' + esc(d.status || d.source || "") + "</td>";
}

function table(rows, debug, empty) {
  if (!rows || !rows.length) return '<div class="muted">' + esc(empty) + "</div>";
  const head = "<tr><th>Region</th><th>System</th><th>Station</th><th>Item</th><th>Side</th>" +
    '<th class="r">Price</th><th class="r">Left / entered</th><th class="r">Age</th>' +
    (debug ? "<th>Owner</th><th>Order / cycle</th><th>State</th>" : "") + "</tr>";
  return '<table class="rtable mkt">' + head + rows.map((row) => "<tr>" + cells(row, debug) + "</tr>").join("") + "</table>";
}

function pager(page, pages) {
  if (!pages || pages <= 1) return "";
  return '<button type="button" data-page="' + Math.max(0, page - 1) + '"' + (page <= 0 ? " disabled" : "") + ">Prev</button> " +
    "<span>" + (page + 1) + " / " + pages + "</span> " +
    '<button type="button" data-page="' + (page + 1) + '"' + (page + 1 >= pages ? " disabled" : "") + ">Next</button>";
}

function keysetPager(next) {
  return (filters.after ? '<button type="button" data-after="first">First page</button> ' : "") +
    (next ? '<button type="button" data-after="' + esc(next.afterStationID + ":" + next.afterTypeID) + '">Next</button>' : "");
}

function renderBar() {
  const node = el("mktbar");
  if (!node) return;
  paint(node,
    '<label>Region <input id="mktregion" size="14" placeholder="name or ID" value="' + esc(filters.region) + '"></label> ' +
    '<label>Station ID <input id="mktstation" size="10" value="' + esc(filters.stationID || "") + '"></label> ' +
    '<label>Item type IDs <input id="mkttypes" size="12" placeholder="34, 35" value="' + esc(filters.typeIDs) + '"></label> ' +
    '<label>Side <select id="mktside"><option value="">both</option><option value="sell"' + (filters.side === "sell" ? " selected" : "") +
      '>sell</option><option value="buy"' + (filters.side === "buy" ? " selected" : "") + ">buy</option></select></label> " +
    (debugMode ? '<label>Owner <select id="mktowner"><option value="">all</option><option value="faction"' +
      (filters.owner === "faction" ? " selected" : "") + '>faction</option><option value="phantom"' +
      (filters.owner === "phantom" ? " selected" : "") + ">phantom</option></select></label> " : "") +
    '<label>Sort <select id="mktsort"><option value="">location</option>' +
      ["price", "volume", "age"].map((key) => '<option value="' + key + '"' + (filters.sort === key ? " selected" : "") + ">" + key + "</option>").join("") +
      '</select></label> <label><input type="checkbox" id="mktdir"' + (filters.dir === "desc" ? " checked" : "") + "> descending</label> " +
    '<label class="muted"><input type="checkbox" id="mktdebug"' + (debugMode ? " checked" : "") + "> Debug</label>",
    renderBar);
}

export function renderMarketSource() {
  const node = el("mktsrc");
  if (!node) return;
  if (problem) {
    paint(node, '<span class="srcpill down">down</span> ' + esc(problem) +
      " The order book is live-only: it is not in the game store, so a stopped server has none to show." +
      (readAtMs ? " Showing the last read." : ""));
    return;
  }
  if (!readAtMs) { paint(node, '<span class="srcpill">reading…</span>'); return; }
  paint(node, '<span class="srcpill live">live</span> from the server, read ' + esc(duration(Date.now() - readAtMs)) +
    " ago; the server keeps each answer up to a minute. Read-only.");
}

function renderMarket() {
  renderBar();
  renderMarketSource();
  const main = el("mktfaction"), mainPager = el("mktfpager"), second = el("mktphantom");
  const ids = el("mktids"), spotNode = el("mktspot");
  if (!main) return;
  if (!answer) {
    paint(main, '<div class="muted">' + esc(problem ? "No order book: the server is not answering." : "Reading…") + "</div>");
    if (mainPager) paint(mainPager, "");
    if (second) paint(second, "");
    if (ids) paint(ids, "");
    renderSpot(spotNode);
    return;
  }
  if (answer.debug === true) {
    const faction = answer.faction, phantom = answer.phantom;
    paint(main, faction
      ? (faction.running
        ? '<div class="rhead"><b>Faction orders</b> <span class="n">' + Number(faction.total || 0).toLocaleString() + " matching of " +
          Number(faction.totalOpen || 0).toLocaleString() + " open" + (faction.truncated ? " (list capped)" : "") + "</span></div>" +
          table(faction.rows, true, "No faction order matches.")
        : '<div class="muted">Faction orders: ' + esc(faction.reason || "unavailable") + "</div>")
      : "");
    if (mainPager) paint(mainPager, faction && faction.running ? pager(faction.page, faction.pages) : "");
    if (second) {
      paint(second, phantom
        ? '<div class="rhead"><b>Phantom bids</b> <span class="n">system-funded buy orders, one daemon page at a time</span></div>' +
          (phantom.running
            ? table(phantom.rows, true, "No phantom bid on this page matches.") + keysetPager(phantom.next)
            : '<div class="muted">' + esc(phantom.reason || "unavailable") + "</div>")
        : "");
    }
    if (ids) {
      const range = faction && faction.orderIDs;
      paint(ids, range
        ? "<b>Faction order IDs</b> open: first " + esc(range.open.first || "--") + ", last " + esc(range.open.last || "--") +
          " (" + Number(range.open.count || 0).toLocaleString() + "); retained rows: first " + esc(range.retained.first || "--") +
          ", last " + esc(range.retained.last || "--") + " (" + Number(range.retained.count || 0).toLocaleString() + ")"
        : "");
    }
  } else {
    const orders = answer.orders || { rows: [], notes: [] };
    paint(main, (orders.notes || []).map((note) => '<div class="muted">' + esc(note) + "</div>").join("") +
      table(orders.rows, false, "No order matches.") + keysetPager(orders.next));
    if (mainPager) paint(mainPager, pager(orders.page || 0, orders.pages || 1));
    if (second) paint(second, "");
    if (ids) paint(ids, "");
  }
  renderSpot(spotNode);
}

function renderSpot(node) {
  if (!node) return;
  if (!spot) { paint(node, ""); return; }
  if (spot.online === false || spot.running !== true) {
    paint(node, '<div class="muted">Spot check: ' + esc(spot.reason || spot.error || "unavailable") + "</div>");
    return;
  }
  const s = spot.summary || {};
  paint(node, "<div><b>Station " + esc(spot.stationID) + "</b>: " + (s.matching || 0) + " of " + (s.checked || 0) + " match" +
    (s.differing ? ", " + s.differing + " differ" : "") + (s.missingLive ? ", " + s.missingLive + " missing in the market" : "") +
    "</div>" + (spot.rows && spot.rows.length
      ? '<table class="rtable"><tr><th>Item</th><th class="r">Cached qty</th><th class="r">Market qty</th>' +
        '<th class="r">Cached price</th><th class="r">Market price</th><th>Verdict</th></tr>' +
        spot.rows.map((row) => "<tr><td>" + esc(row.typeName || row.typeID) + '</td><td class="r">' + esc(row.cachedQuantity) +
          '</td><td class="r">' + esc(row.liveQuantity ?? "--") + '</td><td class="r">' + price(row.cachedPrice) +
          '</td><td class="r">' + (row.livePrice === null || row.livePrice === undefined ? "--" : price(row.livePrice)) +
          '</td><td class="' + (row.verdict === "match" ? "" : "warn") + '">' + esc(row.verdict.replace("_", " ")) + "</td></tr>").join("") +
        "</table>"
      : ""));
}

async function runSpotCheck(stationID) {
  spotStationID = n(stationID);
  if (!spotStationID) { spot = { running: false, reason: "type a station ID first" }; renderSpot(el("mktspot")); return; }
  try {
    const response = await fetch("api/market/stock-check?stationID=" + spotStationID, { cache: "no-store" });
    spot = await response.json();
  } catch (error) {
    spot = { running: false, reason: "Cannot reach the panel server: " + error.message + "." };
  }
  renderSpot(el("mktspot"));
}

// ---- listeners (registered once, on the containers the polls repaint) ----

function filterChanged(target) {
  if (!target || !target.id) return;
  const value = target.value;
  if (target.id === "mktregion") { filters.region = String(value || ""); filters.regionID = resolveRegion(value); }
  else if (target.id === "mktstation") filters.stationID = n(value);
  else if (target.id === "mkttypes") filters.typeIDs = String(value || "");
  else if (target.id === "mktside") filters.side = value === "buy" || value === "sell" ? value : "";
  else if (target.id === "mktowner") filters.owner = value === "faction" || value === "phantom" ? value : "";
  else if (target.id === "mktsort") filters.sort = ["price", "volume", "age"].includes(value) ? value : "";
  else if (target.id === "mktdir") filters.dir = target.checked ? "desc" : "";
  else if (target.id === "mktdebug") { setMarketMode({ debug: target.checked === true }); return; }
  else return;
  filters.page = 0;
  filters.after = null;
  pollMarketOrders(true);
}

const bar = el("mktbar");
if (bar) bar.addEventListener("change", (event) => filterChanged(event.target));

const factionPager = el("mktfpager");
if (factionPager) {
  factionPager.addEventListener("click", (event) => {
    const button = pick(event, "button[data-page]");
    if (!button) return;
    filters.page = n(button.dataset.page);
    pollMarketOrders(true);
  });
}

function keysetClick(event) {
  const button = pick(event, "button[data-after]");
  if (!button) return;
  const value = String(button.dataset.after || "");
  if (value === "first") filters.after = null;
  else {
    const [afterStationID, afterTypeID] = value.split(":").map(n);
    filters.after = afterStationID ? { afterStationID, afterTypeID } : null;
  }
  pollMarketOrders(true);
}
for (const id of ["mktphantom", "mktfaction"]) {
  const node = el(id);
  if (node) node.addEventListener("click", keysetClick);
}

// #531: the item browser; debug rows follow the tab's Debug box, regions come from the star map.
function mapRegions() {
  const list = [];
  for (let index = 0; index < 5000; index += 1) {
    const regionID = mapRegionIDAt(index);
    if (!regionID) break;
    const name = mapRegionNameAt(index);
    if (name) list.push({ id: regionID, name });
  }
  return list.sort((left, right) => left.name.localeCompare(right.name));
}
const itemBrowser = mountMarketBrowser({ node: el("mktbrowser"), apiBase: "api/market/type", prefix: "o",
  debugOn: () => debugMode, regions: mapRegions,
  // #531 polish item 3: jumps over the operator map's own gate graph.
  neighbours: () => (mapSystems().length ? mapNeighbourIDs : null) });
export function refreshMarketBrowserRegions() { if (itemBrowser) itemBrowser.refreshRegions(); }

// b26 L5: "Load station"; debug rows follow the tab's Debug box.
mountStationView({ prefix: "o", formNode: el("mktstform"), viewNode: el("mktstview"),
  apiBase: "api/market/station", debugOn: () => debugMode, regionName });

const spotBox = el("mktc3");
if (spotBox) {
  spotBox.addEventListener("click", (event) => {
    const button = pick(event, "button[data-spot]");
    if (!button) return;
    const typed = el("mktspotstation");
    runSpotCheck(button.dataset.spot || (typed && typed.value) || 0);
  });
}
