// ---- Losses ----
// A killboard that ends in an invoice: what died, whose it was, where, to what,
// and what replacing it costs. This was the Industry tab's Losses view, for one
// corporation at a time. It is the Conflict workspace's card now, and it lists
// the whole cluster, because losses are combat first.
//
// Two reads, one of them per corporation. Unnarrowed, the list is /api/losses:
// the loss ring the Economy badges already count from, every corporation's,
// each row carrying the replacement demand it raised from one pass over the
// economy's demands. Narrowing to a corporation reads that corporation's
// industry detail instead, which carries its losses and its demands. Economy's
// Shortfalls links here that way. Either way the join is on the pair the
// economy de-duplicates demands by.
//
// Live only either way: the ring is the runtime's memory, and the row it
// persists in is not one the offline reader mirrors.

import { clockSkewMs, duration, el, esc, iskShort, paint, tile } from "./core.js";
import { entLink } from "./links.js";
import { itemCell, secCell } from "./economy.js";

export let lossesData = null;       // the last good read, either shape, normalised below
export const lossFilter = { text: "", cause: "all", window: "all", corp: 0 };
let lossProblem = "";

const num = (value) => Number(value || 0).toLocaleString();
const nowServerMs = () => Date.now() + clockSkewMs;

function emptyRow(columns, text) {
  return '<tr class="empty"><td colspan="' + columns + '">' + esc(text) + "</td></tr>";
}

function lossCause(loss) {
  if (loss.killerCharacterID > 0) {
    return '<span class="cause player" title="A player landed the final blow">&#9733; ' +
      esc(loss.killerName || "Character " + loss.killerCharacterID) + "</span>" +
      ' <span class="indwho">final blow</span>';
  }
  if (loss.cause === "conflict") {
    const what = loss.campaignName || String(loss.encounterKind || "encounter").replace(/_/g, " ");
    return '<span class="cause conflict" title="An off-grid encounter the scheduler resolved">' +
      "&#9650; " + esc(what) + "</span>" +
      (loss.opponentName ? ' <span class="indwho">' + esc(loss.opponentName) + "</span>" : "");
  }
  return '<span class="cause physical" title="Destroyed on a real grid">&#9671; destroyed on grid</span>';
}

// The demand a loss raised, if the economy accepted it. A loss with no demand
// is the honest failure case -- a replacement package that could not be
// validated -- and it is exactly what an operator opened this card to find.
function lossDemand(loss, demands) {
  return demands.find((demand) => (
    demand.encounterID && demand.encounterID === loss.encounterID &&
    (!demand.actorID || demand.actorID === loss.actorID)
  )) || null;
}

function replacementCell(demand) {
  if (!demand) return '<span class="muted">no retained demand match</span>';
  const requested = Number(demand.requestedUnits || 0);
  const filled = Number(demand.fulfilledUnits || 0);
  const percent = requested > 0 ? Math.min(100, Math.round(filled * 100 / requested)) : 0;
  const done = demand.pilotIssued === true;
  const stage = done ? "re-shipped" : demand.status === "cancelled" ? "cancelled" :
    demand.stockCreditedAtMs > 0 || demand.stage === "credited" ? "credited, awaiting issue" :
    demand.status === "fulfilled" ? "staged, awaiting credit" :
    filled > 0 ? num(filled) + " / " + num(requested) : "pending";
  const tone = done ? "" : (filled > 0 ? "part" : "none");
  return '<div class="repl"><span class="bar"><i' + (tone ? ' class="' + tone + '"' : "") +
    ' style="width:' + (done ? 100 : percent) + '%"></i></span>' +
    '<span class="s' + (done ? " okv" : (filled > 0 ? "" : " warnv")) + '">' +
    esc(stage) +
    "</span></div>";
}

export function filterLosses(rows) {
  const text = lossFilter.text.trim().toLowerCase();
  const now = nowServerMs();
  const since = lossFilter.window === "day"
    ? now - 24 * 60 * 60 * 1000
    : lossFilter.window === "week" ? now - 7 * 24 * 60 * 60 * 1000 : 0;
  return rows.filter((loss) => (
    (!since || loss.lostAtMs >= since) &&
    (lossFilter.cause === "all" ||
      (lossFilter.cause === "player" ? loss.killerCharacterID > 0
        : loss.cause === lossFilter.cause && !(loss.killerCharacterID > 0))) &&
    (!text || [loss.shipName, loss.pilotName, loss.systemName, loss.campaignName,
      loss.opponentName, loss.killerName, loss.role, loss.corporationName]
      .some((field) => String(field || "").toLowerCase().includes(text)))
  ));
}

// The corporations the operator can narrow to: every one in the cluster read,
// plus the one already picked, which a narrowed read has no list of.
function corporationOptions() {
  const seen = new Map();
  for (const loss of (lossesData && lossesData.clusterRows) || []) {
    if (loss.corporationID) seen.set(Number(loss.corporationID), loss.corporationName || "Corporation " + loss.corporationID);
  }
  if (lossFilter.corp && !seen.has(lossFilter.corp)) {
    seen.set(lossFilter.corp, (lossesData && lossesData.corporationName) || "Corporation " + lossFilter.corp);
  }
  return [...seen.entries()].sort((left, right) => String(left[1]).localeCompare(String(right[1])));
}

function lossesBar(lost) {
  const select = (id, label, options, value) =>
    '<select id="' + id + '" class="sel" aria-label="' + esc(label) + '">' +
    options.map((option) => '<option value="' + esc(option.value) + '"' +
      (String(option.value) === String(value) ? " selected" : "") + ">" +
      esc(option.label) + "</option>").join("") + "</select>";
  return '<span class="gear" title="Filters apply to the log below">&#9881;</span>' +
    select("losscorp", "Corporation", [{ value: 0, label: "Every corporation" }]
      .concat(corporationOptions().map(([value, label]) => ({ value, label }))), lossFilter.corp) +
    select("losswin", "Window", [
      { value: "all", label: "Everything kept (" + num(lost.total) + ")" },
      { value: "week", label: "Last 7 days" },
      { value: "day", label: "Last 24 hours" },
    ], lossFilter.window) +
    select("losscause", "Cause", [
      { value: "all", label: "All causes" },
      { value: "conflict", label: "Encounters" },
      { value: "player", label: "Players" },
      { value: "physical", label: "Destroyed on grid" },
    ], lossFilter.cause) +
    '<span class="filter"><input type="search" id="lossq" value="' + esc(lossFilter.text) +
    '" placeholder="Filter" autocomplete="off" spellcheck="false" ' +
    'aria-label="Filter the losses"></span>';
}

function lossesStrip(lost, rows, demands, priced) {
  const dayAgoMs = nowServerMs() - 24 * 60 * 60 * 1000;
  const today = rows.filter((loss) => loss.lostAtMs >= dayAgoMs);
  const withDemand = rows.map((loss) => lossDemand(loss, demands)).filter(Boolean);
  const cost = withDemand.reduce((sum, demand) => sum + Number(demand.valueISK || 0), 0);
  const reshipped = withDemand.filter((demand) => demand.pilotIssued === true).length;
  const bySystem = new Map();
  for (const loss of rows) {
    const key = loss.systemName || (loss.systemID ? "system " + loss.systemID : "unknown");
    bySystem.set(key, (bySystem.get(key) || 0) + 1);
  }
  const worst = [...bySystem.entries()].sort((left, right) => right[1] - left[1])[0] || null;
  const campaigns = new Map();
  for (const loss of today) {
    if (loss.campaignName) campaigns.set(loss.campaignName, (campaigns.get(loss.campaignName) || 0) + 1);
  }
  const biggest = [...campaigns.entries()].sort((left, right) => right[1] - left[1])[0] || null;
  return '<div class="minitot">' + [
    tile("Lost 24h", num(lost.lastDay),
      biggest ? num(biggest[1]) + " in " + esc(biggest[0]) : "across every cause",
      lost.lastDay > 0 ? "badv" : ""),
    tile("Kept in the log", num(lost.total),
      "the runtime keeps " + num(lost.limit || 500) + " for " +
      Math.round((lost.retentionMs || 0) / 86400000 || 30) + " days"),
    priced
      ? tile("Replacement cost", iskShort(cost),
        num(withDemand.length) + " of " + num(rows.length) + " raised a demand")
      : tile("Replacement cost", "unread", lost.pricedReason || "the economy did not price these losses", "muted"),
    tile("To players", num(lost.playerCredited), "final blow credited",
      lost.playerCredited > 0 ? "accentv" : ""),
    priced
      ? tile("Re-shipped", num(reshipped),
        "of " + num(withDemand.length) + " &middot; " + num(withDemand.length - reshipped) + " without a confirmed issue",
        reshipped > 0 ? "okv" : "")
      : tile("Corporations", num(new Set(rows.map((loss) => loss.corporationID)).size), "have lost a hull here"),
    tile("Worst system", worst ? esc(worst[0]) : "--",
      worst ? num(worst[1]) + " of " + num(rows.length) + " losses" : "no losses kept"),
  ].join("") + "</div>";
}

function lossRow(loss, demands, joined, priced) {
  const system = loss.systemName
    ? entLink("system", loss.systemID, loss.systemName)
    : loss.systemID ? "system " + loss.systemID : '<span class="muted">unknown</span>';
  const demand = priced ? lossDemand(loss, demands) : null;
  return "<tr>" +
    '<td class="when" title="' + new Date(loss.lostAtMs).toISOString() + '">' +
      duration(nowServerMs() - loss.lostAtMs) + " ago</td>" +
    "<td>" + itemCell(loss.shipTypeID, loss.shipName) + "</td>" +
    "<td>" + (loss.pilotName
      ? entLink("pilot", loss.actorID, loss.pilotName, { tab: "fit" })
      : '<span class="muted">reconciled away</span>') + "</td>" +
    '<td class="muted">' + esc(String(loss.role || "--").replace(/_/g, " ")) + "</td>" +
    "<td>" + entLink("corp", loss.corporationID, loss.corporationName || "Corporation " + loss.corporationID) +
      (loss.flightID ? ' <span class="indwho">' + entLink("fleet", loss.flightID, loss.flightID) + "</span>" : "") +
      (joined || !loss.corporationID ? ""
        : ' <button type="button" class="golink" data-loss-corp="' + esc(loss.corporationID) +
          '" title="Narrow to this corporation">&#8942;</button>') + "</td>" +
    '<td class="rid">' + system + "</td>" +
    '<td class="num">' + secCell(loss.security) + "</td>" +
    "<td>" + lossCause(loss) + "</td>" +
    (priced
      ? '<td class="num">' + (demand ? iskShort(demand.valueISK) : '<span class="muted">--</span>') +
        "</td><td>" + replacementCell(demand) + "</td>"
      : "") +
    "</tr>";
}

function lossRollups(rows, demands) {
  const byHull = new Map();
  const bySystem = new Map();
  for (const loss of rows) {
    const demand = lossDemand(loss, demands);
    const hullKey = loss.shipTypeID + ":" + (loss.corporationID || 0);
    const hull = byHull.get(hullKey) || {
      typeID: loss.shipTypeID, name: loss.shipName, corporationID: loss.corporationID,
      corporationName: loss.corporationName || "Corporation " + (loss.corporationID || "unknown"),
      lost: 0, reshipped: 0, pending: 0, isk: 0,
    };
    hull.lost += 1;
    if (demand) {
      hull.isk += Number(demand.valueISK || 0);
      if (demand.pilotIssued === true) hull.reshipped += 1;
      else if (demand.currentNeed === true) hull.pending += 1;
    }
    byHull.set(hullKey, hull);
    const systemKey = loss.systemID || loss.systemName || "unknown";
    const system = bySystem.get(systemKey) || {
      systemID: loss.systemID, name: loss.systemName || (loss.systemID ? "system " + loss.systemID : "unknown"),
      security: loss.security, lost: 0, isk: 0, roles: new Map(), foes: new Map(),
    };
    system.lost += 1;
    if (demand) system.isk += Number(demand.valueISK || 0);
    const role = String(loss.role || "unknown").replace(/_/g, " ");
    system.roles.set(role, (system.roles.get(role) || 0) + 1);
    const foe = loss.killerCharacterID > 0
      ? "players" : (loss.opponentName || loss.campaignName ||
        (loss.cause === "physical" ? "on grid" : "encounters"));
    system.foes.set(foe, (system.foes.get(foe) || 0) + 1);
    bySystem.set(systemKey, system);
  }
  const top = (tally) => ([...tally.entries()].sort((left, right) => right[1] - left[1])[0] || ["--"])[0];
  const hulls = [...byHull.values()].sort((left, right) => right.lost - left.lost);
  const systems = [...bySystem.values()].sort((left, right) => right.lost - left.lost);
  const isk = (value) => (value ? iskShort(value) : '<span class="muted">--</span>');
  return '<div class="ind2">' +
    '<div class="rwrap"><div class="rhead"><b>By hull</b><span class="n">worst first</span></div>' +
    '<table class="rtable dense"><thead><tr><th>Hull</th><th class="num">Lost</th>' +
    '<th>Corporation</th><th class="num">Re-shipped</th><th class="num">Current waits</th>' +
    '<th class="num">Replacement ISK</th></tr></thead><tbody>' +
    (hulls.length
      ? hulls.map((hull) => "<tr><td>" + itemCell(hull.typeID, hull.name) + "</td>" +
        '<td class="num badv">' + num(hull.lost) + "</td>" +
        "<td>" + entLink("corp", hull.corporationID, hull.corporationName) + "</td>" +
        '<td class="num' + (hull.reshipped ? " okv" : " muted") + '">' + num(hull.reshipped) + "</td>" +
        '<td class="num' + (hull.pending ? " warnv" : " muted") + '">' + num(hull.pending) + "</td>" +
        '<td class="num">' + isk(hull.isk) + "</td></tr>").join("")
      : emptyRow(6, "No loss matches that.")) +
    "</tbody></table></div>" +
    '<div class="rwrap"><div class="rhead"><b>Where</b><span class="n">by system</span></div>' +
    '<table class="rtable dense"><thead><tr><th>System</th><th class="num">Sec</th>' +
    '<th class="num">Lost</th><th>Mostly</th><th class="num">Replacement ISK</th>' +
    "</tr></thead><tbody>" +
    (systems.length
      ? systems.map((system) => "<tr><td>" + entLink("system", system.systemID, system.name) + "</td>" +
        '<td class="num">' + secCell(system.security) + "</td>" +
        '<td class="num badv">' + num(system.lost) + "</td>" +
        '<td class="muted">' + esc(top(system.roles)) + "s, " + esc(top(system.foes)) + "</td>" +
        '<td class="num">' + isk(system.isk) + "</td></tr>").join("")
      : emptyRow(5, "No loss matches that.")) +
    "</tbody></table></div></div>";
}

export function renderLosses() {
  const message = el("lossmessage");
  if (!lossesData) {
    paint(el("lossstrip"), "");
    paint(el("lossbar"), "");
    paint(el("losstable"), "");
    paint(el("lossroll"), "");
    paint(message, lossProblem ? '<div class="errbox">' + esc(lossProblem) + "</div>"
      : '<div class="empty">Reading the loss log…</div>');
    return;
  }
  const lost = lossesData;
  const joined = lost.joined;
  if (!lost.available) {
    paint(el("lossstrip"), "");
    paint(el("lossroll"), "");
    paint(el("losstable"), "");
    // The bar stays when narrowed, so the way back out is still on screen.
    paint(el("lossbar"), lossFilter.corp ? lossesBar(lost) : "", renderLosses);
    paint(message, '<div class="empty">' + esc(lost.reason) + "</div>");
    return;
  }
  const priced = lost.priced;
  const demands = lost.demands || [];
  const rows = filterLosses(lost.rows || []);
  paint(message, lossProblem
    ? '<div class="errbox">' + esc(lossProblem) + " Showing the last read.</div>"
    : joined || priced ? ""
      : lost.pricedWarming ? '<div class="note">Every corporation&rsquo;s losses. Replacement costs are being computed after a restart or a long pause; they appear on the next read.</div>'
      : '<div class="note">Every corporation&rsquo;s losses. The replacement cost is unread: ' +
        esc(lost.pricedReason || "the economy did not price them.") + "</div>");
  paint(el("lossstrip"), lossesStrip(lost, rows, demands, priced), renderLosses);
  paint(el("lossbar"), lossesBar(lost), renderLosses);
  paint(el("losstable"),
    '<table class="rtable dense"><thead><tr><th>When</th><th>Hull</th><th>Pilot</th>' +
    '<th>Role</th><th>Corporation</th><th>Where</th><th class="num">Sec</th><th>How</th>' +
    (priced ? '<th class="num">Cost to replace</th><th>Replacement</th>' : "") +
    "</tr></thead><tbody>" +
    (rows.length
      ? rows.map((loss) => lossRow(loss, demands, joined, priced)).join("")
      : emptyRow(priced ? 10 : 8, (lost.rows || []).length
        ? "No loss matches that."
        : joined ? "No hull of this corporation's has been lost since the log began."
          : "No hull has been lost since the log began.")) +
    "</tbody></table>" +
    (lost.total > (lost.rows || []).length
      ? '<div class="note">' + num((lost.rows || []).length) + " newest of " + num(lost.total) + " kept</div>"
      : ""), renderLosses);
  paint(el("lossroll"), lossRollups(rows, demands), renderLosses);
}

// One read shape for both sources. `clusterRows` is kept across a narrowed
// read, so the corporation picker still lists everybody.
function fromCluster(answer) {
  const rows = answer.rows || [];
  // An older bridge sends no `replacementCosts`, and its rows no `replacement`:
  // unpriced, which the strip says, rather than priced at nothing.
  const priced = Boolean(answer.replacementCosts && answer.replacementCosts.available);
  return {
    joined: false,
    priced,
    pricedWarming: Boolean(answer.replacementCosts && answer.replacementCosts.warming),
    pricedReason: answer.replacementCosts ? answer.replacementCosts.reason
      : "this bridge prices losses one corporation at a time; narrow to one, or restart the server on a current build.",
    available: answer.available !== false,
    reason: answer.reason || "The living universe could not report its losses.",
    rows,
    clusterRows: rows,
    // Each row's own demand, in the shape the per-corporation detail sends, so
    // one join serves both reads.
    demands: priced
      ? rows.filter((loss) => loss.replacement)
        .map((loss) => ({ ...loss.replacement, encounterID: loss.encounterID, actorID: loss.actorID }))
      : [],
    total: answer.total || 0,
    lastDay: answer.lastDay || 0,
    playerCredited: answer.playerCredited || 0,
    limit: answer.limit || 0,
    retentionMs: answer.retentionMs || 0,
  };
}

function fromCorporation(answer, corporationID) {
  const detail = answer && answer.detail;
  const lost = detail && detail.lost;
  const clusterRows = (lossesData && lossesData.clusterRows) || [];
  if (!lost || !lost.available) {
    return {
      joined: true,
      available: false,
      corporationName: detail && detail.corporationName,
      clusterRows,
      rows: [],
      reason: lost && lost.error
        ? "The living universe could not report its losses: " + lost.error
        : answer && answer.source === "snapshot"
          ? "Losses are the running server's own log and are not in the game store. Start the server to read them."
          : "This bridge predates the loss log -- restart the server to get it.",
    };
  }
  return {
    joined: true,
    priced: true,
    available: true,
    corporationID,
    corporationName: detail.corporationName,
    rows: lost.rows || [],
    clusterRows,
    demands: detail.demands || [],
    total: lost.total || 0,
    lastDay: lost.lastDay || 0,
    playerCredited: lost.playerCredited || 0,
    limit: lost.limit || 0,
    retentionMs: lost.retentionMs || 0,
  };
}

// Answers whether it read, for the workspace's source line.
export async function pollLosses() {
  const corporationID = lossFilter.corp;
  try {
    const url = corporationID ? "api/industry?corporationID=" + corporationID : "api/losses";
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    // A narrowing that landed while this was in flight has moved on already.
    if (corporationID !== lossFilter.corp) return true;
    if (answer && answer.online === false) {
      lossProblem = "The bridge is down: " + (answer.error || "the server is not running") + ".";
      renderLosses();
      return false;
    }
    lossesData = corporationID ? fromCorporation(answer, corporationID) : fromCluster(answer);
    lossProblem = "";
  } catch (error) {
    lossProblem = "Cannot reach the panel server: " + error.message + ".";
    renderLosses();
    return false;
  }
  renderLosses();
  return true;
}

// Narrow to one corporation (or 0 for every one), and read it now: a narrowing
// is a different read, and the cost column should not wait out the poll.
export function narrowLosses(corporationID) {
  lossFilter.corp = Number(corporationID) || 0;
  renderLosses();
}

const FILTER_FIELDS = { lossq: "text", losscause: "cause", losswin: "window" };

export function lossFilterChanged(id, value) {
  if (FILTER_FIELDS[id]) {
    lossFilter[FILTER_FIELDS[id]] = value;
    renderLosses();
    return "render";
  }
  if (id === "losscorp") {
    narrowLosses(value);
    return "read";
  }
  return "";
}
