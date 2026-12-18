// ---- Hunts and hottest systems ----
// Who is hunting inside the claims, and where the cluster has been dangerous:
// two of the Conflict workspace's cards, both off /api/territory.
//
// This was the Territory tab. The claim itself -- its shape, its bases, the
// fleets crossing it -- is drawn on the Atlas, and a claim's reasons are the
// corporation inspector's Territory tab. What is here is Hunts, because a hunt
// is a decision with a reason attached, and a sequence of reasons is prose
// rather than geography; and the hottest systems, which say how their heat is
// counted.

import { duration, el, esc, paint, POLL_MS, secClass, tile } from "./core.js";
import { entLink } from "./links.js";

// Exported for the same reason the Industry tab's are: a test needs to read
// which view is showing without scraping it back out of the markup.
export let territory = null;
export let territoryView = "hunts";
export let helpCalls = null;
let callsAll = false;
let callsProblem = "";
let callsReadAtMs = -Infinity;
let callsInFlight = null;
let callsRequest = 0;
// How far back the areas count. Six hours is the payload's own default; the
// other two exist because "what happened while I was asleep" and "what is
// happening right now" are different questions and neither is the other's
// zoom level.
let windowMs = 0;
let expandedHuntID = "";

const VIEWS = [
  ["hunts", "Hunts"],
  ["calls", "Help calls"],
];

const WINDOWS = [
  [0, "6h (default)"],
  [60 * 60 * 1000, "1 hour"],
  [24 * 60 * 60 * 1000, "24 hours"],
];

// How old is too old to read as current. Nothing is hidden past it -- the whole
// argument of this tab is that old activity is still worth knowing about -- but
// it stops being drawn as if it were live.
const STALE_MS = 30 * 60 * 1000;

function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "--";
  return duration(ms) + " ago";
}

function ageCell(atMs, ageMs) {
  if (!atMs) return '<td class="when muted">never</td>';
  const stale = ageMs >= STALE_MS;
  return '<td class="when' + (stale ? " aged" : "") + '" title="' +
    esc(new Date(atMs).toISOString()) + '">' + esc(ageText(ageMs)) + "</td>";
}

// A system as the payload carries it: `systemName` and `security` beside the ID,
// with the ID printed when the SDE could not name it. core.js's `systemText`
// takes a different shape (`name`), and converting one into the other at every
// call site is how the two would drift.
function placeText(row) {
  if (!row || !row.systemID) return '<span class="muted">unknown</span>';
  const name = entLink("system", row.systemID, row.systemName || "system " + row.systemID);
  const sec = row.security === null || row.security === undefined
    ? ""
    : ' <span class="' + secClass(row.security) + '">' + row.security.toFixed(1) + "</span>";
  return name + sec;
}

function renderTotals() {
  const forces = territory.forces || { available: 0, committed: 0, grounded: 0, total: 0 };
  return '<div class="totals">' +
    tile("Hunting grounds", territory.areaCount || 0,
      "systems with recorded activity") +
    tile("Hunts", territory.activeHuntCount || 0,
      (territory.huntCount || 0) + " with the finished ones") +
    tile("Unanswered calls", territory.uncoveredCount || 0,
      (territory.unknownThreatCount || 0) + " with no measured attacker",
      territory.uncoveredCount > 0 ? "warnv" : "") +
    tile("Sightings", territory.liveSightingCount || 0,
      (territory.sightingCount || 0) + " kept, older ones included") +
    tile("Forces", forces.available + " free",
      forces.committed + " committed, " + forces.grounded + " grounded",
      forces.grounded > 0 ? "warnv" : "") +
    "</div>";
}

// ---- hunts -----------------------------------------------------------------

function renderContact(contact) {
  if (!contact) return '<span class="muted">no contact on file</span>';
  const where = contact.systemName ? esc(contact.systemName) : "system " + contact.systemID;
  const state = contact.expired
    ? '<span class="aged">expired</span>'
    : '<span class="okv">current</span>';
  return where + ' <span class="muted">' + esc(contact.source) + ", " +
    esc(contact.certainty) + "</span> " + state +
    ' <span class="muted">' + esc(ageText(contact.ageMs)) + "</span>";
}

function renderTrace(hunt) {
  if (!hunt.trace.length) return '<div class="empty">No steps recorded.</div>';
  return '<ol class="trace">' + hunt.trace.map((step) =>
    "<li><code>" + esc(step.reason) + "</code> " +
    '<span class="muted">' + esc(step.phase) + " &middot; " +
    esc(ageText(step.ageMs)) + "</span></li>").join("") + "</ol>";
}

// The ledger's newest step: the runtime's own word for the last thing it did.
function lastStep(hunt) {
  const step = (hunt.trace || [])[(hunt.trace || []).length - 1];
  return step
    ? "<code>" + esc(step.reason) + '</code> <span class="muted">' + esc(ageText(step.ageMs)) + "</span>"
    : '<span class="muted">none</span>';
}

function renderHuntRow(hunt) {
  const journey = hunt.journey;
  const eta = journey && !journey.arrived && journey.dueAtMs
    ? esc(duration(journey.etaMs))
    : journey && journey.status === "arrived" ? "arrived" : "--";
  const expanded = expandedHuntID === hunt.huntID;
  const head = '<tr class="hunt-row' + (hunt.status === "ended" ? " hunt-ended" : "") +
    '" data-hunt="' + esc(hunt.huntID) + '">' +
    // The state opens the hunt's ledger in the inspector, beside the fleets it
    // names; the rest of the row folds the steps open here.
    "<td>" + entLink("hunt", hunt.huntID, hunt.status === "active" ? "active" : "ended",
      { className: hunt.status === "active" ? "okv" : "muted" }) + "</td>" +
    "<td>" + entLink("corp", hunt.corporationID, hunt.corporationName || ("corporation " + hunt.corporationID)) + "</td>" +
    "<td>" + esc(hunt.phase) + "</td>" +
    "<td><code>" + esc(hunt.reason) + "</code></td>" +
    "<td>" + renderContact(hunt.contact) + "</td>" +
    '<td class="num">' + hunt.supportCount + "</td>" +
    "<td>" + esc(eta) + "</td>" +
    "<td>" + lastStep(hunt) + "</td>" +
    ageCell(hunt.changedAtMs, hunt.ageMs) +
    "</tr>";
  if (!expanded) return head;
  const from = journey ? placeText(journey.origin) : '<span class="muted">--</span>';
  const to = journey ? placeText(journey.destination) : '<span class="muted">--</span>';
  return head + '<tr class="hunt-detail"><td colspan="9">' +
    '<div class="hunt-facts">' +
      "<div><span class=\"k\">Declared from</span><span class=\"v\">" +
        placeText(hunt.home) + "</span></div>" +
      "<div><span class=\"k\">Journey</span><span class=\"v\">" + from +
        " &rarr; " + to + "</span></div>" +
      "<div><span class=\"k\">Worth chasing</span><span class=\"v\">score " +
        hunt.estimate.score.toFixed(2) + ", strength " +
        hunt.estimate.strength.toFixed(1) + "</span></div>" +
      "<div><span class=\"k\">Pursuit</span><span class=\"v\">" +
        (hunt.pursuit ? hunt.pursuit.jumps + " jumps off route" : "on route") +
        ", " + hunt.retries + " retries</span></div>" +
      "<div><span class=\"k\">Inspect</span><span class=\"v\">" +
        entLink("hunt", hunt.huntID, "this hunt's ledger") + " &middot; leader " +
        entLink("fleet", hunt.leaderFlightID, hunt.leaderFlightID) + "</span></div>" +
    "</div>" + renderTrace(hunt) + "</td></tr>";
}

function renderHunts() {
  if (!territory.hunts.length) {
    return '<div class="empty">No pirate corporation has declared a hunt, and none has ' +
      "finished one recently.</div>";
  }
  return '<p class="note">Click a hunt for the steps it took. Every reason is the ' +
    "runtime's own word for what it did, so an abandoned hunt says why it was " +
    "abandoned rather than simply stopping.</p>" +
    '<div class="rwrap"><table class="rtable terr"><thead><tr>' +
    "<th>State</th><th>Who</th><th>Phase</th><th>Why</th><th>Contact</th>" +
    "<th>Support</th><th>ETA</th><th>Last step</th><th>Changed</th>" +
    "</tr></thead><tbody>" + territory.hunts.map(renderHuntRow).join("") +
    "</tbody></table></div>";
}

// ---- the tab ---------------------------------------------------------------

function renderBar() {
  const tabs = VIEWS.map(([key, label]) =>
    '<button type="button" data-terrview="' + key + '" aria-selected="' +
    (territoryView === key) + '">' + esc(label) + "</button>").join("");
  const windows = WINDOWS.map(([value, label]) =>
    '<option value="' + value + '"' + (windowMs === value ? " selected" : "") +
    ">" + esc(label) + "</option>").join("");
  // The window sits on the tab row rather than under it. It is one control, and
  // a line of its own for one control is height taken off the stage below --
  // which on this tab is the thing being read.
  if (territoryView === "calls") return '<div class="subnav">' + tabs +
    '<label class="terr-window"><input id="callsall" type="checkbox"' + (callsAll ? " checked" : "") +
    '> All calls (include NPC attackers)</label><button type="button" data-calls-refresh>Refresh</button></div>';
  return '<div class="subnav">' + tabs +
    '<label class="terr-window"><span class="k">Window</span>' +
    '<select id="terrwindow">' + windows + "</select></label></div>";
}

function renderView() {
  return renderHunts();
}

// ---- hottest systems ----
// The areas, hottest first, with how the heat is counted stated on the card:
// the weights and the half-life are the server's, published on the same read,
// and a number whose recipe is hidden is a number nobody can argue with.

const HOT_ROWS = 8;

function weightsText() {
  const weights = territory.eventWeights || {};
  const parts = Object.entries(weights).map(([kind, weight]) => kind + " " + weight);
  return (parts.length ? parts.join(" &middot; ") : "weights not published") +
    " &middot; half-life " + esc(duration(territory.halfLifeMs)) +
    " &middot; window " + esc(duration(territory.windowMs));
}

function renderHottest() {
  const areas = (territory.areas || []).slice()
    .sort((left, right) => Number(right.weight || 0) - Number(left.weight || 0)).slice(0, HOT_ROWS);
  return '<div class="rhead"><b>Hottest systems</b><span class="n">' + weightsText() + "</span></div>" +
    (areas.length
      ? '<div class="irows">' + areas.map((area) => '<div class="irow' +
        (area.ageMs >= STALE_MS ? " aged" : "") + '">' + placeText(area) +
        '<span class="r"><b>' + esc(Number(area.weight || 0).toFixed(1)) + "</b> &middot; " +
        esc(area.losses || 0) + " lost, " + esc(area.sightings || 0) + " seen, " +
        esc(area.hunts || 0) + " hunted &middot; " + esc(ageText(area.ageMs)) + "</span></div>").join("") +
        "</div>"
      : '<div class="empty">Nothing has happened anywhere inside the window.</div>');
}

// The top of the list, for the workspace's headline strip.
export function hottestSystem() {
  if (!territory || !territory.available) return null;
  return (territory.areas || []).reduce((best, area) =>
    (!best || Number(area.weight || 0) > Number(best.weight || 0) ? area : best), null);
}

export function renderHuntsCard() {
  if (territoryView === "calls") {
    paint(el("terrbar"), renderBar(), renderHuntsCard);
    paint(el("terrbody"), renderHelpCalls(), renderHuntsCard);
    el("terrmessage").innerHTML = "";
    el("hotsys").innerHTML = "";
    return;
  }
  if (!territory) return;
  if (!territory.available) {
    el("terrbar").innerHTML = "";
    el("terrbody").innerHTML = "";
    el("hotsys").innerHTML = "";
    el("terrmessage").innerHTML = '<div class="empty">' +
      esc(territory.reason || "The living universe is not reporting territorial activity.") +
      "</div>";
    return;
  }
  el("terrmessage").innerHTML = "";
  paint(el("terrbar"), renderTotals() + renderBar(), renderHuntsCard);
  paint(el("terrbody"), renderView(), renderHuntsCard);
  paint(el("hotsys"), renderHottest(), renderHuntsCard);
}

// The three listeners sit on the two containers rather than on the controls,
// and are registered once at import. Both containers are repainted whole on
// every poll, so a handler bound to a button would be bound to a node that
// stopped existing a few seconds later.
el("terrbar").addEventListener("click", (event) => {
  if (event.target.closest("button[data-calls-refresh]")) { pollHelpCalls(true); return; }
  const button = event.target.closest("button[data-terrview]");
  if (!button) return;
  territoryView = button.dataset.terrview;
  if (territoryView === "calls") { renderHuntsCard(); pollHelpCalls(true); return; }
  // No fetch. Every view is drawn from the one payload already in hand; only
  // the window changes what has to be asked for.
  renderHuntsCard();
});

el("terrbar").addEventListener("change", (event) => {
  if (event.target.id === "callsall") {
    callsAll = event.target.checked === true;
    helpCalls = null;
    callsProblem = "";
    renderHuntsCard();
    pollHelpCalls(true);
    return;
  }
  if (event.target.id !== "terrwindow") return;
  windowMs = Number(event.target.value) || 0;
  pollHunts();
});

el("terrbody").addEventListener("click", (event) => {
  // A mention inside a row opens the inspector; it is not a request to fold.
  if (event.target.closest("[data-ent]")) return;
  const row = event.target.closest("tr[data-hunt]");
  if (!row) return;
  expandedHuntID = expandedHuntID === row.dataset.hunt ? "" : row.dataset.hunt;
  renderHuntsCard();
});

// Answers whether a report landed, for the workspace's source line.
export async function pollHunts() {
  if (territoryView === "calls") return pollHelpCalls();
  try {
    const query = windowMs > 0 ? "?window=" + windowMs : "";
    const response = await fetch("api/territory" + query, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const next = await response.json();
    // A stopped server keeps the last report on screen rather than blanking it,
    // and here it matters more than most, because everything on this card is
    // already historical.
    if (next && next.online === false) {
      if (!territory) {
        el("terrmessage").innerHTML = '<div class="errbox">The bridge is down: ' +
          esc(next.error || "the server is not running") + ".</div>";
      }
      return false;
    }
    territory = next;
  } catch (error) {
    if (!territory) {
      el("terrmessage").innerHTML = '<div class="errbox">Cannot reach the panel server: ' +
        esc(error.message) + "</div>";
    }
    return false;
  }
  renderHuntsCard();
  return true;
}

function helpPlace(row) {
  return row?.systemID ? entLink("system", row.systemID, row.systemName || "system " + row.systemID) : "unknown";
}

function helpEta(ms) {
  if (ms === null || ms === undefined) return "unknown";
  return ms < 3_600_000 ? Math.floor(ms / 60_000) + "m " + Math.floor(ms % 60_000 / 1000) + "s" : duration(ms);
}

function helpWingRows(wings) {
  return '<div class="rwrap"><table class="rtable help-wings"><thead><tr>' +
    '<th>Wing</th><th>Why</th><th>Target</th><th>Where</th><th>Destination</th><th>Jumps left</th><th>Rough ETA</th><th>Status</th>' +
    '</tr></thead><tbody>' + wings.map(wing => '<tr><td>' +
      entLink("fleet", wing.flightID, wing.label || wing.flightID) + '</td><td>' + esc(wing.reason) +
      '</td><td>' + esc(wing.targetName || "—") + '</td><td>' + helpPlace(wing.current) + '</td><td>' + helpPlace(wing.destination) +
      '</td><td>' + (wing.jumpsRemaining === null || wing.jumpsRemaining === undefined ? "unknown" : esc(wing.jumpsRemaining)) +
      '</td><td>' + esc(helpEta(wing.etaMs)) +
      '</td><td>' + esc(wing.status || "unknown") +
      (wing.phase ? ' (' + esc(wing.phase) + ')' : '') +
      (wing.failReasonText ? ' — ' + esc(wing.failReasonText) : '') + '</td></tr>').join("") +
    '</tbody></table></div>';
}

function renderHelpCalls() {
  const problem = callsProblem ? '<div class="errbox">' + esc(callsProblem) +
    (helpCalls ? ' Showing the last read; these wings may have moved.' : '') + '</div>' : '';
  if (!helpCalls) return problem || '<div class="empty">Reading help calls…</div>';
  if (helpCalls.available === false) return problem + '<div class="empty">' +
    esc(helpCalls.reason || "Help calls is not available in this build.") + '</div>';
  const calls = helpCalls.calls || [];
  return problem + '<p class="note">' + (callsAll ? 'Calls against players and NPCs.' : 'Calls against your characters.') +
    ' Read when opened, then at most every 10 seconds while this view is open. ETA is a rough travel estimate.</p>' +
    (helpCalls.omittedCalls > 0 ? '<p class="note">' + esc(helpCalls.omittedCalls) + ' additional calls omitted from this read; live calls are shown first.</p>' : '') +
    (calls.length ? calls.map(call => '<section class="help-call"><p><b>' + esc(call.callerName || call.firstVictim) +
      '</b> called ' + esc(call.factionName || "its faction") + ' after being attacked by <b>' + esc(call.attackerName) +
      '</b> in ' + helpPlace(call.attackSystem) + ' <span class="badge">' + esc(call.status) + '</span>' +
      (call.endReasonText ? ' — ' + esc(call.endReasonText) : '') + '</p>' +
      (call.wings?.length ? helpWingRows(call.wings) : '<div class="empty">No wings have answered this call yet.</div>') +
      '</section>').join("") : '<div class="empty">No help calls against ' + (callsAll ? 'players or NPCs' : 'your characters') + '.</div>') +
    renderHelpSightings();
}

function renderHelpSightings() {
  const sightings = helpCalls.sightings || [];
  const hunts = helpCalls.hunts || [];
  return '<h3>Sighted</h3>' + (helpCalls.sightingsAvailable === false
    ? '<p class="note">' + esc(helpCalls.sightingsReason || "Sightings are not available in this build.") + '</p>'
    : sightings.length ? '<div class="rwrap"><table class="rtable"><thead><tr><th>Who</th><th>Where</th><th>When</th>' +
      '<th>Reporter</th><th>Response</th></tr></thead><tbody>' + sightings.map(row => '<tr><td>' +
        esc(row.characterName) + '</td><td>' + helpPlace(row.system) + '</td><td>' +
        esc(new Date(row.sightedAtMs).toLocaleTimeString()) + '</td><td>' +
        entLink("fleet", row.reporterFlightID, row.reporterName || row.reporterFlightID) + '</td><td>' +
        ((row.responseActive ?? row.huntStarted) ? 'hunt active' : 'no hunt in this read') + '</td></tr>').join("") + '</tbody></table></div>'
      : '<div class="empty">No recent sightings.</div>') +
    '<h3>Hunts after sightings</h3>' + (helpCalls.omittedHunts > 0 ? '<p class="note">' +
      esc(helpCalls.omittedHunts) + ' additional hunts omitted from this read.</p>' : '') +
    (hunts.length ? hunts.map(hunt => '<section class="help-call"><p><b>' + esc(hunt.factionName) +
      '</b> — ' + esc(hunt.phase) + '</p>' +
      (hunt.omittedMembers > 0 ? '<p class="note">' + esc(hunt.omittedMembers) + ' additional members omitted from this hunt.</p>' : '') +
      helpWingRows(hunt.wings || []) + '</section>').join("")
      : '<div class="empty">No current hunts against ' + (callsAll ? 'players or NPCs' : 'your characters') + '.</div>');
}

// Driven by the workspace's existing poll: no timer and no background read.
export async function pollHelpCalls(force = false) {
  if (territoryView !== "calls") return false;
  if (callsInFlight && callsInFlight.all === callsAll) return callsInFlight.promise;
  if (!force && Date.now() - callsReadAtMs < Math.max(10_000, POLL_MS)) return !callsProblem;
  callsReadAtMs = Date.now();
  const request = ++callsRequest;
  const all = callsAll;
  const promise = (async () => {
    try {
      const response = await fetch("api/calls" + (all ? "?all=1" : ""), { cache: "no-store" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const next = await response.json();
      if (request !== callsRequest) return false;
      if (next?.online === false) {
        if (/HTTP 404\b/.test(next.error || "")) {
          helpCalls = { available: false, reason: "Help calls is not available in this build." };
          callsProblem = "";
        } else callsProblem = "The bridge is down: " + (next.error || "the server is not running");
      } else { helpCalls = next; callsProblem = ""; }
    } catch (error) {
      if (request !== callsRequest) return false;
      if (/HTTP 404\b/.test(error.message)) {
        helpCalls = { available: false, reason: "Help calls is not available in this build." };
        callsProblem = "";
      } else callsProblem = "Cannot read help calls: " + error.message;
    }
    if (request === callsRequest) { callsInFlight = null; renderHuntsCard(); }
    return !callsProblem;
  })();
  callsInFlight = { all, promise };
  return promise;
}
