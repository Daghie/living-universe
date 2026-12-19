// ---------- Fit Finder and Inventory Pricer, in the Market's service window ----------
// The screens of tools/MarketBrowser in the Monitor's look. The numbers come from that tool's own
// code, run by the panel (api/player/tools/*), so both show the same prices.

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));
const count = (value) => n(value).toLocaleString("en-US");
const isk = (value) => (value === null || value === undefined ? "" :
  Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ISK");
const JITA = 30000142;
const ROUTE_STOPS_MAX = 150;   // what the route calculation accepts (SELL_MAX_STOPS in marketTools.js)
const FIT_MAX = 120;

function stored(key, fallback) {
  try { return globalThis.localStorage.getItem(key) ?? fallback; } catch (_error) { return fallback; }
}
function store(key, value) {
  try { globalThis.localStorage.setItem(key, value); } catch (_error) { /* storage off */ }
}

/** EFT text to [{ name, qty, hull }]: the header, blank and empty-slot lines, "x4" and "/OFFLINE". */
export function parseFit(text) {
  const merged = new Map();
  const add = (name, qty, hull) => {
    const known = merged.get(name.toLowerCase());
    if (known) { known.qty += qty; known.hull = known.hull || hull; } else merged.set(name.toLowerCase(), { name, qty, hull });
  };
  let hullSeen = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    const header = line.match(/^\[(.*)\]$/);
    if (header) {
      if (/^empty\b.*\bslot$/i.test(header[1].trim())) continue;
      const ship = header[1].split(",")[0].trim();
      if (ship && !hullSeen) { hullSeen = true; add(ship, 1, true); }
      continue;
    }
    line = line.replace(/\s*\/offline$/i, "").trim();
    let qty = 1;
    const counted = line.match(/^(.*?)\s+x(\d+)$/i);
    if (counted) { line = counted[1].trim(); qty = Math.max(1, Number(counted[2])); }
    if (line) add(line, qty, false);
  }
  return [...merged.values()];
}

function sec(security) {
  const shown = Math.round((Number(security) || 0) * 10) / 10;
  return `<span class="${shown >= 0.5 ? "sec-hi" : shown > 0 ? "sec-lo" : "sec-null"}">${shown.toFixed(1)}</span>`;
}
const station = (s) => `${sec(s.security)} ${esc(s.stationName)}`;
const jumps = (value) => (value === null || value === undefined ? "no route" : value === 0 ? "same system" : `${n(value)} jump${n(value) === 1 ? "" : "s"}`);
const item = (row) => `<button type="button" class="tl-item" data-titem="${n(row.typeId)}"><img src="icon/${n(row.typeId)}" width="20" height="20" alt=""> ${esc(row.name)}</button>`;
const card = (label, value, sub) => `<div class="tl-card"><div class="tl-label">${label}</div><div class="tl-value">${value}</div><div class="tl-sub">${sub}</div></div>`;
const table = (head, rows) => `<table class="tl-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
const note = (text) => `<p class="notes">${text}</p>`;
const bad = (text) => `<p class="bad">${esc(text)}</p>`;

export function fitHtml(r, fits = 1) {
  let out = "";
  if (r.unresolved.length) out += bad("Not recognised, left out: " + r.unresolved.join(", "));
  if (!r.items.length) return out + bad("None of the pasted lines matched an item.");
  if (!r.best) return out + bad("No sell orders for any of these items. Try All regions.");
  const best = r.best;
  const whole = best.covered === r.items.length;
  out += '<div class="tl-cards">' +
    card("Best overall station", station(best), `${jumps(best.jumps)} from ${esc(r.location.name)} &middot; ${esc(best.regionName)}`) +
    card((whole ? "Whole fit here" : "Subtotal, not the whole fit") + (fits > 1 ? `, ${count(fits)} fits` : ""), isk(best.total),
      whole ? `all ${r.items.length} items in stock` : `only ${best.covered} of ${r.items.length} items in stock here`) +
    card("Saved by splitting", isk(r.splitSaving), "against buying it all at the best station") +
    card("Biggest saving item", r.biggest ? esc(r.biggest.name) : "None", r.biggest ? "saves " + isk(r.biggest.saving) : "nothing is cheaper elsewhere") +
    "</div>";
  if (best.missing.length) out += bad(`${best.stationName} cannot supply the full quantity of: ${best.missing.join(", ")}`);
  const rows = r.items.map((row) => {
    const c = row.cheapest;
    const here = row.atBest;
    const cheapest = c
      ? `<td>${station(c)}${c.complete ? "" : ` <span class="muted">only ${count(c.units)} of ${count(row.qty)}</span>`}</td><td>${jumps(c.jumps)}</td>` +
        `<td class="num">${isk(c.unit)}</td><td class="num">${isk(c.cost)}</td>`
      : '<td colspan="4" class="muted">No sell orders</td>';
    return `<tr><td>${item(row)}${row.hull ? ' <span class="muted">hull</span>' : ""}</td><td class="num">${count(row.qty)}</td>${cheapest}` +
      `<td class="num">${!here ? "not sold here" : here.complete ? isk(here.cost) : `only ${count(here.units)}`}</td>` +
      `<td class="num tl-good">${row.saving > 0 ? `${isk(row.saving)} (${row.savingPct.toFixed(1)}%)` : row.saving === 0 ? "same place" : ""}</td></tr>`;
  }).join("");
  out += "<h3>Cheapest place to buy each item</h3>" + table('<th>Item</th><th class="num">Qty</th><th>Cheapest station</th><th>Jumps</th><th class="num">Each</th><th class="num">Total</th><th class="num">At best station</th><th class="num">You save</th>', rows);
  out += "<h3>Best stations for the whole fit</h3>" + table('<th>Station</th><th>Jumps</th><th class="num">Items in stock</th><th class="num">Total</th><th>Missing</th>',
    r.stations.map((s) => `<tr><td>${station(s)}</td><td>${jumps(s.jumps)}</td><td class="num">${s.covered} / ${r.items.length}</td><td class="num">${isk(s.total)}</td><td class="muted">${esc(s.missing.join(", "))}</td></tr>`).join(""));
  return out;
}

export function sellHtml(r) {
  if (r.online === false) return bad(r.reason || "The game server is not running.");
  if (!r.items.length && !r.noBuyers.length && !r.unsellable.length) return note(esc(r.reason || "Nothing here."));
  const caps = r.caps || {};
  const mark = (s) => (!s.phantom ? "" : s.capped ? " &middot; capped" : caps.known === false ? " &middot; may be capped" : "");
  const sale = (s) => (s
    ? `<td>${station(s)}<div class="muted">${jumps(s.jumps)} &middot; ${isk(s.proceeds)}${s.complete ? "" : ` &middot; only ${count(s.units)} sold`}${mark(s)}</div></td>`
    : "<td></td>");
  const sellable = r.items.filter((row) => row.highest);
  let out = "";
  if (sellable.length) {
    const plan = r.highestPlan;
    const one = (label, s) => (s
      ? card(label, isk(s.total), `${station(s)} &middot; ${jumps(s.jumps)}<br>${s.covered} of ${sellable.length} items` +
          (plan.total - s.total > 0.5 ? ` &middot; ${isk(plan.total - s.total)} less` : "") + (s.missing.length ? `<br>Missing: ${esc(s.missing.join(", "))}` : ""))
      : card(label, "None", "No reachable buyer"));
    out += '<div class="tl-cards">' +
      card("Highest buy orders", isk(plan.total), `${plan.stops.length} stop${plan.stops.length === 1 ? "" : "s"} &middot; ${sellable.length} items` +
        (plan.cut > 0.5 ? ` &middot; ${isk(plan.cut)} cut by caps` : "") + '<br><button type="button" class="tl-link" data-troute="1">Show route</button>') +
      one("One station: ISK/jump", r.oneStation.optimal) + one("One station: best total", r.oneStation.highest) + "</div>";
  }
  const box = (row) => `<input type="checkbox" data-tinc="${n(row.typeId)}" ${row.excluded ? "" : "checked"} aria-label="Include ${esc(row.name)}">`;
  const rows = r.items.map((row) => (row.excluded
    ? `<tr><td>${box(row)}</td><td>${item(row)}</td><td class="num">${count(row.qty)}</td><td colspan="3" class="muted">excluded</td></tr>`
    : `<tr><td>${box(row)}</td><td>${item(row)}${row.leftover > 0 ? ` <span class="muted">${count(row.leftover)} unsold</span>` : ""}</td>` +
      `<td class="num">${count(row.qty)}</td>${sale(row.highest)}${sale(row.closest)}${sale(row.optimal)}</tr>`)).join("") +
    r.noBuyers.map((row) => `<tr><td></td><td>${item(row)}</td><td class="num">${count(row.qty)}</td><td colspan="3" class="bad">${row.capped ? "Capped out today" : "No buyers"}</td></tr>`).join("") +
    r.unsellable.map((row) => `<tr><td></td><td>${esc(row.name)}</td><td class="num">${count(row.qty)}</td><td colspan="3" class="bad">Not tradable</td></tr>`).join("");
  out += "<h3>Item list</h3>" + table('<th></th><th>Item</th><th class="num">Qty</th><th>Highest</th><th>Closest</th><th>Best ISK/jump</th>', rows) +
    note("Untick to exclude. Before tax and fees." +
      (caps.known === false ? " NPC bids are shown in full; the game may limit what they pay."
        : caps.running === false ? " Capped bids pay nothing while the phantom service is off."
          : sellable.some((row) => row.highest.phantom) ? ` NPC bids are capped by the game (${isk(caps.playerLeft)} of room left today).` : "") +
      (r.reason ? " " + esc(r.reason) : ""));
  if (sellable.length && r.oneStation.stations.length > 1) {
    out += "<h3>One station</h3>" + table('<th>Station</th><th>Jumps</th><th class="num">Items</th><th class="num">Total</th><th>Missing</th>',
      r.oneStation.stations.map((s) => `<tr><td>${station(s)}</td><td>${jumps(s.jumps)}</td><td class="num">${s.covered} / ${sellable.length}</td><td class="num">${isk(s.total)}</td><td class="muted">${esc(s.missing.join(", "))}</td></tr>`).join(""));
  }
  return out;
}

export function routeHtml(route, plan) {
  const byStation = new Map(plan.stops.map((s) => [s.stationId, s]));
  const stop = (id) => {
    const s = byStation.get(id);
    return s ? `<div class="muted">${station(s)}: ${s.items.map((i) => `${esc(i.name)} x${count(i.units)}`).join(", ")} &middot; ${isk(s.proceeds)}</div>` : "";
  };
  return `<p class="muted">Start in ${esc(route.from.name)}. Ends at the last stop. ${route.exact ? "Shortest order." : "Good order, not always shortest."}</p><ol>` +
    (route.from.stationIds.length ? `<li><b>${esc(route.from.name)}</b> &middot; start${route.from.stationIds.map(stop).join("")}</li>` : "") +
    route.legs.map((leg) => `<li><b>${esc(leg.systemName)}</b> &middot; ${jumps(leg.jumps)} (${n(leg.cumulative)} total)${leg.stationIds.map(stop).join("")}</li>`).join("") + "</ol>" +
    (route.unreachable.length ? note("No route to " + route.unreachable.map((u) => esc(u.name)).join(", ") + ". Skipped.") : "");
}

export function mountTools({ doc = document, regions = () => [], locate = null } = {}) {
  const $ = (id) => doc.getElementById(id);
  const exclude = new Set();
  let source = stored("luMonitor.sellSource", "cargo") === "hangar" ? "hangar" : "cargo";
  const sec$ = new Set(stored("luMonitor.sellSec", "").split(",").filter((s) => s === "high" || s === "null"));   // "high" = high-sec only, "null" = exclude null-sec
  let region = "";
  let result = null;
  let seq = 0;

  async function read(path, params) {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== "" && value !== null));
    const body = await (await fetch(`api/player/tools/${path}?${query}`, { cache: "no-store" })).json();
    if (body.error) throw new Error(body.error);
    return body;
  }
  const here = async () => {
    try { const found = typeof locate === "function" ? await locate() : null; return (found && found.id) || JITA; } catch (_error) { return JITA; }
  };
  const regionBox = () => '<label>Region <select data-tregion="1"><option value="">All regions</option>' +
    regions().filter((r) => r.id).map((r) => `<option value="${n(r.id)}"${String(r.id) === region ? " selected" : ""}>${esc(r.name)}</option>`).join("") + "</select></label>";

  function drawFit() {
    $("mpane-fit").innerHTML = note("Paste a fit in EFT format (the fitting window's Copy to clipboard), then Find cheapest.") +
      '<textarea id="tlfit" class="tl-fit" spellcheck="false" aria-label="Fit to price" placeholder="Paste your fit here"></textarea>' +
      '<div class="tl-bar"><label>Fits to buy <input id="tlcount" type="number" min="1" step="1" value="1"></label>' + regionBox() +
      '<button type="button" class="tl-link" data-tfit="run">Find cheapest</button><button type="button" class="tl-link" data-tfit="clear">Clear</button></div><div id="tlfitout"></div>';
    $("tlfit").value = stored("luMonitor.fit", "");
  }

  async function runFit() {
    const out = $("tlfitout");
    const text = String($("tlfit").value || "");
    const fits = Math.min(1_000_000, Math.max(1, n($("tlcount").value)));
    const entries = parseFit(text);
    if (!entries.length) { out.innerHTML = bad("Paste a fit first: [Ship, Fit name], then one item per line."); return; }
    if (entries.length > FIT_MAX) { out.innerHTML = bad(`${entries.length} different items; the limit is ${FIT_MAX}.`); return; }
    const mine = ++seq;
    out.innerHTML = note("Finding the cheapest stations...");
    try {
      const answer = await read("fit", { fit: JSON.stringify(entries.map((e) => ({ name: e.name, hull: e.hull, qty: e.qty * fits }))), from: await here(), regionId: region });
      if (mine === seq) out.innerHTML = fitHtml(answer, fits);
    } catch (error) {
      if (mine === seq) out.innerHTML = bad("Could not price this fit: " + error.message);
    }
  }

  async function runSell() {
    const pane = $("mpane-pricer");
    pane.innerHTML = '<div class="tl-bar"><label>Location <select data-tsource="1">' +
      [["cargo", "Cargo Hold"], ["hangar", "Item Hangar"]].map(([v, l]) => `<option value="${v}"${v === source ? " selected" : ""}>${l}</option>`).join("") +
      "</select></label>" + regionBox() + '<button type="button" class="tl-link" data-tsell="1">Refresh</button></div>' +
      '<div class="tl-secbar">' + [["high", "High-sec only"], ["null", "Exclude null-sec"]].map(([v, l]) =>
        `<label><input type="checkbox" data-tsec="${v}"${sec$.has(v) ? " checked" : ""}> ${l}</label>`).join("") +
      '</div><div id="tlsellout">' +
      note("Reading your items...") + "</div>";
    const mine = ++seq;
    try {
      const answer = await read("sell", { source, from: await here(), regionId: region, exclude: [...exclude].join(","), highOnly: sec$.has("high") ? "1" : "", noNull: sec$.has("null") ? "1" : "" });
      if (mine !== seq) return;
      result = answer;
      $("tlsellout").innerHTML = sellHtml(answer);
    } catch (error) {
      if (mine === seq) $("tlsellout").innerHTML = bad(error.message);
    }
  }

  // The route opens in a pop-up over the page (closed by the x, a click outside it, or Escape).
  let routeSeq = 0;
  function closeRoute() {
    routeSeq += 1;   // a late answer must not reopen it
    if ($("troute")) $("troute").hidden = true;
  }
  async function showRoute() {
    const plan = result && result.highestPlan;
    const overlay = $("troute");
    if (!plan || !overlay) return;
    const mine = ++routeSeq;
    const stops = plan.stops.slice(0, ROUTE_STOPS_MAX);   // already dearest first
    $("trouteTitle").textContent = "Route";
    $("trouteBody").innerHTML = note("Working out the route...");
    overlay.hidden = false;
    if ($("trouteClose") && $("trouteClose").focus) $("trouteClose").focus();
    try {
      const answer = await read("route", { from: await here(), stops: stops.map((s) => `${s.stationId}:${s.systemId}`).join(",") });
      if (mine !== routeSeq) return;
      $("trouteTitle").textContent = `Route · ${jumps(answer.totalJumps)}`;
      $("trouteBody").innerHTML = routeHtml(answer, { ...plan, stops }) +
        (plan.stops.length > stops.length ? note(`The route covers the ${stops.length} stops that pay most; ${plan.stops.length - stops.length} smaller ones are left out.`) : "");
    } catch (error) {
      if (mine === routeSeq) $("trouteBody").innerHTML = bad(error.message);
    }
  }
  if ($("troute")) {
    $("troute").addEventListener("click", (event) => {
      const t = event.target;
      if (t === $("troute") || (t && t.closest && t.closest("#trouteClose"))) closeRoute();
    });
    $("troute").addEventListener("keydown", (event) => { if (event.key === "Escape") closeRoute(); });
  }

  for (const id of ["mpane-fit", "mpane-pricer"]) {
    const pane = $(id);
    if (!pane) continue;
    pane.addEventListener("click", (event) => {
      const hit = (selector) => (event.target && event.target.closest ? event.target.closest(selector) : null);
      const fit = hit("[data-tfit]");
      if (fit && fit.dataset.tfit === "run") runFit();
      if (fit && fit.dataset.tfit === "clear") { seq += 1; store("luMonitor.fit", ""); drawFit(); }
      if (hit("[data-tsell]")) runSell();
      if (hit("[data-troute]")) showRoute();
    });
    pane.addEventListener("input", (event) => { if (event.target.id === "tlfit") store("luMonitor.fit", event.target.value); });
    pane.addEventListener("change", (event) => {
      const data = event.target.dataset || {};
      if (data.tregion) { region = event.target.value; if (id === "mpane-pricer") runSell(); }
      if (data.tsource) { source = event.target.value === "hangar" ? "hangar" : "cargo"; store("luMonitor.sellSource", source); exclude.clear(); runSell(); }
      if (data.tsec) { if (event.target.checked) sec$.add(data.tsec); else sec$.delete(data.tsec); store("luMonitor.sellSec", [...sec$].join(",")); runSell(); }
      if (data.tinc) { if (event.target.checked) exclude.delete(n(data.tinc)); else exclude.add(n(data.tinc)); runSell(); }
    });
  }

  let fitDrawn = false;
  return {
    /** Called when a service window opens. The fit box is drawn once, so a result survives closing. */
    open(key) {
      if (key === "fit" && !fitDrawn) { fitDrawn = true; drawFit(); }
      if (key === "pricer") runSell(); else closeRoute();
    },
  };
}
