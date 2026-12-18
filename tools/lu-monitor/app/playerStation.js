// ---- One station's market (b26 L5) ----
// "Load station": pick a station by name and load its sell and buy orders and the NPC shop's
// stock, as the game's market window would list them there. Shared by the player Monitor's Market
// view and the operator Market tab, so it imports nothing (player mode serves only player*.js).
//
// Cost: nothing polls. One read per Load press (the server keeps a station a minute and answers a
// repeat from its cache), and one name search per typed pause in the station box, answered by the
// panel from names.json without the game server.

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));

function price(value) {
  return Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function qty(value) {
  return Number(value || 0).toLocaleString();
}

function sec(security) {
  if (security === null || security === undefined || !Number.isFinite(Number(security))) return "";
  const shown = Math.round(Number(security) * 10) / 10;
  const band = shown >= 0.5 ? "sec-hi" : shown > 0 ? "sec-lo" : "sec-null";
  return ` <span class="${band}">${shown.toFixed(1)}</span>`;
}

function ago(ms) {
  const seconds = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (seconds < 90) return seconds + " s";
  if (seconds < 5400) return Math.round(seconds / 60) + " min";
  if (seconds < 172800) return Math.round(seconds / 3600) + " h";
  return Math.round(seconds / 86400) + " d";
}

/** The box the view needs; `prefix` keeps the two pages' element IDs apart. */
export function stationFormHtml(prefix, typed = "", { player = false } = {}) {
  if (player) {
    return `<label>Station <input id="${prefix}stq" list="${prefix}stlist" size="70" ` +
      `placeholder="type a station name and press Enter" value="${esc(typed)}" autocomplete="off"></label>` +
      `<datalist id="${prefix}stlist"></datalist>`;
  }
  return `<label>Station <input id="${prefix}stq" list="${prefix}stlist" size="34" ` +
    `placeholder="type a station name" value="${esc(typed)}" autocomplete="off"></label>` +
    `<datalist id="${prefix}stlist"></datalist> ` +
    `<button type="button" id="${prefix}stload">Load</button> ` +
    `<label>Item <input id="${prefix}stitem" size="16" placeholder="filter by name"></label>`;
}

/** Station suggestions: [{id, name}] -> datalist options carrying the ID in the label. */
export function stationOptionsHtml(stations, { player = false } = {}) {
  return (stations || []).map((station) => (player ? `<option value="${esc(station.name)}"></option>`
    : `<option value="${esc(station.name)}" label="${esc(station.name)} (${n(station.id)})"></option>`)).join("");
}

/** The ID a typed box names: a known suggestion's name, or a bare station ID. */
export function stationIDFrom(text, suggestions = []) {
  const raw = String(text || "").trim();
  if (/^\d+$/.test(raw)) return n(raw);
  const wanted = raw.toLowerCase();
  const found = (suggestions || []).find((station) => String(station.name || "").toLowerCase() === wanted);
  return found ? n(found.id) : 0;
}

// The player page reads a bare "Jita" as the trade hub everyone means by it.
const JITA_HUB = Object.freeze({ id: 60003760, name: "Jita IV - Moon 4 - Caldari Navy Assembly Plant" });

/** The hub a typed box names by its short name, else null. */
export function hubFrom(text) {
  return String(text || "").trim().toLowerCase() === "jita" ? JITA_HUB : null;
}

const SEEDED_TAG = '<span class="mk-tag">NPC SEEDED</span>';

const SHOW_STEP = 200;      // rows drawn per side, and added each time its list is scrolled to the end
const PAGES_MAX = 30;       // station pages read for one station (2,000 rows a side each)
const SIDES = Object.freeze([["sell", "Sell orders", "sells"], ["buy", "Buy orders", "buys"]]);

/** Suggestions for the player's box: the trade hub first whenever what is typed fits its name. */
export function hubFirst(text, stations = []) {
  const words = String(text || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const name = JITA_HUB.name.toLowerCase();
  if (!words.length || !words.every((word) => name.includes(word))) return stations;
  return [JITA_HUB, ...stations.filter((station) => n(station.id) !== JITA_HUB.id)];
}

function sideList(rows, side, filter, shown) {
  const matched = rowsMatching(rows, filter);
  if (!matched.length && String(filter || "").trim()) return `<div class="muted">No ${side} orders by that name here.</div>`;
  return sideTable(matched.slice(0, shown), side, false, true);
}

/**
 * The player's station: no title line (the search box names it), and over each list its own name
 * filter. The lists scroll; nothing is paged.
 */
export function playerStationHtml(answer, { filters = {}, shown = {} } = {}) {
  if (!answer) return "";
  if (answer.online === false || answer.error) {
    return `<div class="bad">${esc(answer.message || answer.error || "The server is not running.")}</div>`;
  }
  if (answer.needsStation) return `<div class="muted">${esc(answer.reason || "Type a station and press Enter.")}</div>`;
  if (answer.running !== true) return `<div class="bad">Unavailable: ${esc(answer.reason || "the market could not be read")}.</div>`;
  return SIDES.map(([side, title, key]) =>
    `<div class="sthead"><h4>${title} <span class="muted" data-stcount="${side}">(${qty(rowsMatching(answer[key], filters[side]).length)})</span></h4>` +
    `<input data-stfilter="${side}" size="18" placeholder="filter by name" value="${esc(filters[side] || "")}" autocomplete="off"></div>` +
    `<div class="orderbox" data-stbox="${side}">${sideList(answer[key], side, filters[side], shown[side] || SHOW_STEP)}</div>`).join("") +
    '<div class="muted" data-stmore></div>';
}

function rowsMatching(rows, itemText) {
  const wanted = String(itemText || "").trim().toLowerCase();
  if (!wanted) return rows || [];
  return (rows || []).filter((row) => String(row.typeName || "").toLowerCase().includes(wanted));
}

function debugCells(row) {
  const d = row.debug || {};
  return `<td class="muted">${esc(d.source || "")}</td><td>${esc(d.ownerName || d.ownerID || "")}</td>` +
    `<td class="muted">${esc(d.orderID || "")}</td>` +
    `<td class="r muted">${d.issuedAtMs ? esc(new Date(d.issuedAtMs).toISOString().slice(0, 16).replace("T", " ")) : ""}</td>`;
}

function sideTable(rows, side, debug, player = false) {
  // The player page marks seeded stock as the Market does; the operator page keeps its own wording.
  const seeded = (row) => (player && (row.seeded || row.npcShop) ? " " + SEEDED_TAG : "");
  if (!rows.length) return `<div class="muted">No ${side} orders${side === "sell" ? " or NPC shop stock" : ""} here.</div>`;
  const head = "<tr><th>Item</th>" + '<th class="r">Price</th><th class="r">Quantity</th>' +
    (side === "buy" ? '<th class="r">Min. volume</th><th>Range</th>' : "<th></th>") +
    (debug ? "<th>Source</th><th>Owner</th><th>Order ID</th><th class=\"r\">Issued (UTC)</th>" : "") + "</tr>";
  const body = rows.map((row) => "<tr><td>" + esc(row.typeName || ("Type " + row.typeID)) + "</td>" +
    `<td class="r ${side}">` + price(row.price) + '</td><td class="r">' + qty(row.volumeLeft) + "</td>" +
    (side === "buy"
      ? '<td class="r">' + qty(row.minVolume) + "</td><td>" + esc(row.range || "") +
        // #531 polish (owner 17 Nov): system-funded, quantity-capped buy orders are marked; debug
        // view only (owner Q2): the debug part never reaches the player page.
        (row.debug && row.debug.capped ? ' <span class="mbbadge" title="A system-funded buy order: it buys only up to a set quantity and price, then stops.">Capped</span>' : "") +
        seeded(row) + "</td>"
      : "<td>" + (player ? seeded(row) : row.npcShop ? '<span class="muted">NPC shop</span>' : "") + "</td>") +
    (debug ? debugCells(row) : "") + "</tr>").join("");
  return '<table class="rtable mkt">' + head + body + "</table>";
}

/**
 * The loaded station. `answer` is the route's; `regionName(regionID)` names the region from the
 * page's own star map. A station that cannot be read says why, and never draws as empty.
 */
export function stationViewHtml(answer, { itemText = "", regionName = () => "", nowMs = Date.now() } = {}) {
  if (!answer) return "";
  if (answer.online === false || answer.error) {
    return `<div class="bad">${esc(answer.message || answer.error || "The server is not running.")}</div>`;
  }
  if (answer.needsStation) return `<div class="muted">${esc(answer.reason || "Pick a station and press Load.")}</div>`;
  const place = answer.stationName
    ? `<b>${esc(answer.stationName)}</b> &middot; ${esc(answer.systemName || "")}${sec(answer.security)}` +
      (answer.regionID ? " &middot; " + esc(regionName(answer.regionID) || ("Region " + answer.regionID)) : "")
    : `<b>Station ${n(answer.stationID)}</b>`;
  if (answer.running !== true) {
    return `<div>${place}</div><div class="bad">Unavailable: ${esc(answer.reason || "the market could not be read")}.</div>`;
  }
  const debug = answer.debug === true;
  const sells = rowsMatching(answer.sells, itemText);
  const buys = rowsMatching(answer.buys, itemText);
  const counts = answer.counts || {};
  const read = n(answer.ageMs) ? `read ${ago(answer.ageMs)} ago` : "read just now";
  return `<div>${place} <span class="muted">${qty(counts.sells)} sell rows (${qty(counts.npcShop)} NPC shop), ` +
    `${qty(counts.buys)} buy rows; ${read}, kept a minute.</span></div>` +
    pagerHtml(answer, itemText) +
    "<h4>Sell orders</h4>" + sideTable(sells, "sell", debug) +
    "<h4>Buy orders</h4>" + sideTable(buys, "buy", debug);
}

/**
 * b27: a big hub holds more rows than one answer. Its pages run by item type ID (Next page / First
 * page), and "Search the whole station" asks for the items whose names match the Item box, wherever
 * they are, so an item past the first page (a citadel core at Jita) is still found.
 */
export function pagerHtml(answer, itemText = "") {
  const parts = [];
  if (answer.searched) {
    parts.push("Showing the items that match your search at this station.");
    parts.push('<button type="button" data-stfirst="1">Whole station</button>');
  } else {
    if (answer.truncated) {
      parts.push(`This station has more than ${qty(answer.rowLimit)} rows on a side, so it is shown a page at a time.`);
    }
    if (answer.afterTypeID) parts.push('<button type="button" data-stfirst="1">First page</button>');
    if (answer.truncated && answer.nextAfterTypeID) {
      parts.push(`<button type="button" data-stnext="${n(answer.nextAfterTypeID)}">Next page</button>`);
    }
    if (answer.truncated || answer.afterTypeID) {
      parts.push(String(itemText || "").trim().length >= 2
        ? `<button type="button" data-stsearch="1">Search the whole station for "${esc(String(itemText).trim())}"</button>`
        : '<span class="muted">Type an item name in the Item box to search the whole station.</span>');
    }
  }
  return parts.length ? `<div class="warn">${parts.join(" ")}</div>` : "";
}

/**
 * Wires one station view. `apiBase` is "api/player/market/station" or "api/market/station";
 * `debugOn()` says whether the operator page wants debug rows.
 */
export function mountStationView({ prefix, formNode, viewNode, apiBase, debugOn = () => false,
  regionName = () => "", player = false }) {
  if (!formNode || !viewNode) return null;
  const state = { suggestions: [], answer: null, searchTimer: null, reading: 0, stationID: 0, filled: "",
    filters: { sell: "", buy: "" }, shown: { sell: SHOW_STEP, buy: SHOW_STEP } };
  formNode.innerHTML = stationFormHtml(prefix, "", { player });
  const box = () => document.getElementById(prefix + "stq");
  const itemBox = () => document.getElementById(prefix + "stitem");
  const draw = () => {
    viewNode.innerHTML = player ? playerStationHtml(state.answer, state)
      : stationViewHtml(state.answer, { itemText: itemBox() ? itemBox().value : "", regionName });
  };
  // One list redrawn on its own, so the filter box keeps the cursor.
  const drawSide = (side) => {
    const node = (selector) => (viewNode.querySelector ? viewNode.querySelector(selector) : null);
    const list = node(`[data-stbox="${side}"]`);
    if (!list) { draw(); return; }
    const rows = state.answer[side + "s"];
    list.innerHTML = sideList(rows, side, state.filters[side], state.shown[side]);
    const total = node(`[data-stcount="${side}"]`);
    if (total) total.textContent = `(${qty(rowsMatching(rows, state.filters[side]).length)})`;
  };
  // A big station comes a page at a time; the player page reads the rest itself.
  async function readRest(stationID, request) {
    let next = n(state.answer && state.answer.nextAfterTypeID);
    for (let page = 1; next && state.answer.truncated && page < PAGES_MAX; page += 1) {
      const more = viewNode.querySelector?.("[data-stmore]");
      if (more) more.textContent = "Reading the rest of the orders...";
      let body = null;
      try { body = await (await fetch(apiBase + "?stationID=" + stationID + "&afterTypeID=" + next, { cache: "no-store" })).json(); }
      catch (_error) { body = null; }
      if (request !== state.reading) return;
      if (!body || body.running !== true) {
        if (more) more.textContent = "Some orders could not be read. Press Enter to try again.";
        return;
      }
      state.answer = { ...state.answer, truncated: body.truncated === true,
        sells: state.answer.sells.concat(body.sells || []), buys: state.answer.buys.concat(body.buys || []) };
      next = n(body.nextAfterTypeID);
      for (const [side] of SIDES) drawSide(side);
    }
    const more = viewNode.querySelector?.("[data-stmore]");
    if (more) more.textContent = "";
  }
  async function search(text) {
    try {
      const response = await fetch("api/stations?q=" + encodeURIComponent(text), { cache: "no-store" });
      const body = await response.json();
      state.suggestions = Array.isArray(body && body.stations) ? body.stations : [];
      const list = document.getElementById(prefix + "stlist");
      if (player) state.suggestions = hubFirst(text, state.suggestions);
      if (list) list.innerHTML = stationOptionsHtml(state.suggestions, { player });
    } catch (_error) { /* suggestions are optional; a typed ID still loads */ }
  }
  // `page`: {} for the first page, { afterTypeID } for the next, { typeIDs } for an item search.
  async function load(page = {}) {
    const hub = player && !(page.keepStation && state.stationID) && box() ? hubFrom(box().value) : null;
    if (hub) box().value = hub.name;
    let stationID = page.keepStation && state.stationID ? state.stationID
      : hub ? hub.id : stationIDFrom(box() ? box().value : "", state.suggestions);
    // Enter on part of a name takes the first suggestion that fits it.
    if (!stationID && player && box()) {
      const words = box().value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const first = words.length && state.suggestions.find((row) => words.every((word) => String(row.name).toLowerCase().includes(word)));
      if (first) { box().value = first.name; stationID = n(first.id); }
    }
    if (!stationID) {
      state.answer = { needsStation: true, reason: player ? "Pick a station from the list, then press Enter." : "Pick a station from the list (or type its ID), then press Load." };
      draw();
      return;
    }
    const request = ++state.reading;
    viewNode.innerHTML = '<div class="muted">Loading the station...</div>';
    try {
      if (stationID !== state.stationID) state.filters = { sell: "", buy: "" };
      state.shown = { sell: SHOW_STEP, buy: SHOW_STEP };
      state.stationID = stationID;
      const pageQuery = page.typeIDs && page.typeIDs.length ? "&typeIDs=" + page.typeIDs.slice(0, 100).join(",")
        : page.afterTypeID ? "&afterTypeID=" + n(page.afterTypeID) : "";
      const response = await fetch(apiBase + "?stationID=" + stationID + pageQuery + (debugOn() ? "&debug=1" : ""),
        { cache: "no-store" });
      const body = await response.json();
      if (request !== state.reading) return;
      state.answer = body;
    } catch (error) {
      if (request !== state.reading) return;
      state.answer = { online: false, error: "Cannot reach the panel server: " + error.message + "." };
    }
    if (player && box() && state.answer && state.answer.stationName) {
      box().value = state.answer.stationName;
      if (page.fromPrefill) state.filled = state.answer.stationName; // only prefill marks the box as ours
    }
    draw();
    if (player && state.answer && state.answer.running === true) await readRest(stationID, request);
  }
  formNode.addEventListener("input", (event) => {
    const target = event.target;
    if (target && target.id === prefix + "stitem") { draw(); return; }
    if (!target || target.id !== prefix + "stq") return;
    clearTimeout(state.searchTimer);
    const text = String(target.value || "").trim();
    if (text.length >= 2) state.searchTimer = setTimeout(() => search(text), 250);
  });
  formNode.addEventListener("click", (event) => {
    if (event.target && event.target.id === prefix + "stload") load();
  });
  if (player && typeof viewNode.addEventListener === "function") {
    viewNode.addEventListener("input", (event) => {
      const side = event.target?.dataset?.stfilter;
      if (!side) return;
      state.filters[side] = event.target.value;
      state.shown[side] = SHOW_STEP;
      drawSide(side);
    });
    viewNode.addEventListener("scroll", (event) => {
      const list = event.target;
      const side = list?.dataset?.stbox;
      if (!side || list.scrollTop + list.clientHeight < list.scrollHeight - 40) return;
      if (rowsMatching(state.answer[side + "s"], state.filters[side]).length <= state.shown[side]) return;
      state.shown[side] += SHOW_STEP;
      drawSide(side);
    }, true);
    formNode.addEventListener("focusin", (event) => {
      if (event.target && event.target.id === prefix + "stq") event.target.select?.();
    });
  }
  // The pager's buttons live in the view, which is redrawn; one listener on the view handles them.
  if (typeof viewNode.addEventListener === "function") {
    viewNode.addEventListener("click", async (event) => {
      const target = event.target;
      const pick = (selector) => (target && target.closest ? target.closest(selector) : null);
      const next = pick("button[data-stnext]");
      if (next) { load({ keepStation: true, afterTypeID: next.dataset.stnext }); return; }
      if (pick("button[data-stfirst]")) { load({ keepStation: true }); return; }
      if (pick("button[data-stsearch]")) {
        const text = itemBox() ? String(itemBox().value || "").trim() : "";
        if (text.length < 2) return;
        let typeIDs = [];
        try {
          const response = await fetch("api/player/market/types?q=" + encodeURIComponent(text), { cache: "no-store" });
          const body = await response.json();
          typeIDs = (body && Array.isArray(body.types) ? body.types : []).map((type) => n(type.id)).filter(Boolean);
        } catch (_error) { typeIDs = []; }
        if (!typeIDs.length) {
          viewNode.insertAdjacentHTML?.("afterbegin", '<div class="muted">No item by that name in the market tree.</div>');
          return;
        }
        load({ keepStation: true, typeIDs });
      }
    });
  }
  formNode.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target && event.target.id === prefix + "stq") load();
  });
  /**
   * Opens on the station you are docked in: `current()` -> { id, name } or null. A station you typed or
   * picked stays; only an empty box, or one filled here last time, is filled.
   */
  async function prefill(current) {
    const mine = () => Boolean(box()) && (!box().value || box().value === state.filled);
    if (!mine()) return;
    const reading = state.reading;
    let found = null;
    try { found = await current(); } catch (_error) { return; }
    if (!found || !n(found.id) || reading !== state.reading || !mine()) return;
    state.filled = box().value = String(found.name || n(found.id));
    state.stationID = n(found.id);
    await load({ keepStation: true, fromPrefill: true });
  }
  return { load, state, prefill };
}
