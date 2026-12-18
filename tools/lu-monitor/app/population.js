// ---- Population ----
// Who is out there, one table per question: Pilots, Fleets, Corporations and
// Workforce, with where the matched pilots are and the filters an operator
// keeps coming back to.
//
// Every row opens its entity in the inspector through the row's own `data-ent`,
// and the corporation, system and fleet cells inside it open theirs, because the
// page's one link listener takes the innermost mention. This view registers no
// link handler of its own.
//
// Filtering is the server's wherever the server caps. `/api/pilots` returns a
// page of the *filtered* set, so every filter here goes over the wire before the
// cap: filtering a returned hundred would report "no miners" whenever the first
// hundred pilots happened to be haulers. `/api/fleets` and `/api/industry` are
// not capped, so their extra filters narrow a complete answer on this side.
//
// Only the view showing polls, and only its own route: Pilots and Workforce read
// `/api/pilots`, Fleets `/api/fleets`, Corporations `/api/industry`. The region
// histogram is `/api/pilots/systems`, read when its filters change rather than
// on every poll, because it walks the whole population to answer.
//
// The Pilots table's Activity column sorts and filters on the server too, over
// the whole matched set before the page is cut: sorting the hundred rows on
// screen would put "hauling" at the top of page one and leave the pilots that
// are actually hauling on page four. The server's own tie-break (real ships,
// then in space, then docked, then actor id) keeps the order stable from one
// request to the next.

import { duration, el, esc, iskShort, markGood, noteRead, paint, secClass } from "./core.js";
import { fitLabel } from "./art.js";
import { entLink } from "./links.js";
import { MS_NAME, loadStarmap, mapIndexOf, mapRegionIDAt, mapRegionIndexByID, mapRegionIndexOf,
  mapRegionNameAt, mapSystemAt, starmapProblem, starmapReady } from "./map.js";
import { FLEET_STATES, normalizeFleet } from "./territoryMap.js";
import { atlasShowPopulation } from "./atlas.js";
import { openEntity } from "./inspector.js";
import { setPulse, tab } from "./shell.js";

export const POPULATION_VIEWS = [
  ["pilots", "Pilots"],
  ["fleets", "Fleets"],
  ["corps", "Corporations"],
  ["doctrines", "Doctrines"],
  ["workforce", "Workforce"],
];

export let populationView = "pilots";

// What each view last said about itself: the half that answered, when, and why
// the latest read could not be drawn. `atMs` is when the good read landed.
const sources = {};
const counts = {};

function noteSource(view, next) {
  sources[view] = { ...(sources[view] || {}), ...next };
}

function storage() {
  try { return globalThis.localStorage || null; } catch (error) { return null; }
}

/* ======================= Pilots and Workforce =======================

   One table, two row shapes. Pilots is the actor population with the fitted
   "Ship can" columns; Workforce is the Manufacturer role, which is minted by the
   economy with its own ID base, assigned to a station rather than to a flight,
   and carries no hull, fit, route or presence. The server returns the workers in
   the pilots route's shape, so the page swaps three ship columns for three that
   mean something about somebody standing in a factory. */

const MANUFACTURER_ROLE = "Manufacturer";

const ACTIVITY_LABELS = {
  manufacturing: "Building",
  copying: "Copying",
  research_material: "Researching material",
  research_time: "Researching time",
  idle: "Idle",
};

let peopleData = null;      // the last /api/pilots answer that could be drawn
let peopleReadAtMs = 0;     // when this browser received it (for "read N ago")
let peopleKey = "";         // the query it answered
let peopleRequest = 0;
let pilotsPage = 0;
let pilotsPageSize = 100;
let pilotsSystemID = 0;
let pilotsSystemMiss = "";
// The region the table is filtered to, as the SDE's regionID: the server
// filters on it, and a saved filter carries it to a page whose star map may
// order its regions differently.
let pilotsRegionID = 0;
let pilotsSearchTimer = 0;
const pilotsFilter = { role: "", hull: "", corp: "", presence: "", cargo: "", uncovered: "", activity: "" };
// The Activity column's order. Three states -- ascending, descending, and the
// server's default -- because "back to how it was" is a thing operators want.
const pilotsSort = { by: "", dir: "asc" };

const PILOT_FACETS = [
  { key: "role", id: "pfrole", any: "Any role", of: (facets) => facets.roles },
  { key: "hull", id: "pfhull", any: "Any hull", of: (facets) => facets.hullGroups },
  { key: "corp", id: "pfcorp", any: "Any corporation", of: (facets) => facets.corporations },
];

// What a ship pilot is doing, in the server's own keys (livingPilotActivity).
// Ranked the way the server ranks them, which is also the dropdown's order.
const PILOT_ACTIVITY = {
  hauling: "Hauling",
  delivering: "Delivering",
  to_pickup: "Travelling to pickup",
  loading: "Loading",
  working: "On duty",
  ganking: "Ganking",
  idle_ready: "Ready for work",
  blocked: "Blocked",
  idle: "Docked, no job",
  unknown: "Unknown",
};

const workforceView = () => populationView === "workforce";
const peopleView = () => populationView === "pilots" || populationView === "workforce";

function peopleQuery() {
  const parameters = new URLSearchParams();
  parameters.set("limit", String(pilotsPageSize));
  if (pilotsPage > 0) parameters.set("page", String(pilotsPage));
  const text = el("psearch").value.trim();
  if (text) parameters.set("q", text);
  if (pilotsSystemID) parameters.set("system", String(pilotsSystemID));
  if (pilotsRegionID && !workforceView()) parameters.set("region", String(pilotsRegionID));
  if (workforceView()) {
    parameters.set("role", MANUFACTURER_ROLE);
  } else {
    if (pilotsFilter.role) parameters.set("role", pilotsFilter.role);
    if (pilotsFilter.hull) parameters.set("hull", pilotsFilter.hull);
  }
  if (pilotsFilter.corp) parameters.set("corp", pilotsFilter.corp);
  if (pilotsFilter.presence) parameters.set("presence", pilotsFilter.presence);
  if (!workforceView() && pilotsFilter.cargo) parameters.set("cargo", pilotsFilter.cargo);
  if (!workforceView() && pilotsFilter.uncovered) parameters.set("uncovered", "1");
  // The activity filter and sort are ship questions; Workforce has its own
  // activity in the Presence slot, and sending both would filter workers on a
  // word they do not have.
  if (!workforceView() && pilotsFilter.activity) parameters.set("activity", pilotsFilter.activity);
  // A module is a ship question like hull: a workforce member has no fit to search.
  const moduleText = el("pmodule").value.trim();
  if (!workforceView() && moduleText) parameters.set("module", moduleText);
  if (!workforceView() && pilotsSort.by) {
    parameters.set("sort", pilotsSort.by);
    parameters.set("dir", pilotsSort.dir);
  }
  return parameters;
}

// Seconds for anything a player would count, minutes never: an align time is
// 4.2 s and a freighter's is 60, and both want one decimal rather than a clock.
function alignText(seconds) {
  if (!seconds) return '<span class="muted">--</span>';
  return seconds.toFixed(1) + " s";
}

function cargoText(physics) {
  if (!physics) return '<span class="muted">unknown</span>';
  const general = Math.round(physics.cargoM3).toLocaleString() + " m³";
  // A Miasmos carries 550 m³ of general cargo and 63,000 m³ of ore. Printing
  // only the first is how the fleet's whole hauling capacity goes missing.
  return physics.specialHoldM3 > 0
    ? general + ' <span class="sub">+ ' +
      Math.round(physics.specialHoldM3).toLocaleString() + " m³ holds</span>"
    : general;
}

function securityText(security) {
  return security === null || security === undefined
    ? ""
    : ' <span class="' + secClass(security) + '">' + security.toFixed(1) + "</span>";
}

// A blocker code as words: AWAITING_CORPORATION_HULL_STOCK is the runtime's
// name for a state, and the operator wants the state.
function reasonText(code) {
  const words = String(code || "").replace(/_/g, " ").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

function numberText(value) {
  return Math.round(Number(value) || 0).toLocaleString();
}

function stationText(place) {
  if (!place) return '<span class="muted">not recorded</span>';
  const name = place.stationName || ("Station " + place.stationID);
  return esc(name) + (place.systemName
    ? ' <span class="sub">(' + esc(place.systemName) + ")</span>" : "");
}

// The estimate is the planner's, so it is labelled as one, and an estimate that
// has already passed says so rather than counting down through zero.
function etaText(etaAtMs, nowMs) {
  if (!etaAtMs) return "";
  const minutes = Math.round((etaAtMs - nowMs) / 60000);
  return minutes > 0
    ? "est. arrival in ~" + minutes + " min"
    : "past its planned arrival";
}

// What the pilot is doing. The label is the sort key, so it is the first thing
// in the cell; the reason a pilot is blocked goes beside it and not in a tooltip,
// because "blocked" with no reason is the thing this column exists to end.
// The job word, with "(Anomaly)" when the pilot's mining trip is at an ore anomaly and not a belt.
const jobLabel = (pilot) => (fitLabel(pilot.assignment) || "") +
  (pilot.onAnomaly && pilot.assignment === "mining" ? " (Anomaly)" : "");

// A ganking wing's stage, in place of the journey's own phase word.
const GANK_STAGE = {
  waiting: "Waiting out the timer", searching: "Searching public destinations", engaging: "Engaging",
};

function activityMarkup(pilot) {
  const activity = pilot.activity;
  if (!activity) {
    return "<td>" + entLink("fleet", pilot.flightID, jobLabel(pilot) || "--") +
      '<div class="sub">' + esc(fitLabel(pilot.phase) || "") + "</div></td>";
  }
  const label = PILOT_ACTIVITY[activity.key] || activity.label || fitLabel(activity.key);
  return '<td data-activity="' + esc(activity.key) + '">' +
    '<span class="ppill act-' + esc(activity.key) + '">' + esc(label) + "</span>" +
    (activity.blocker
      ? '<div class="sub reason">' + esc(reasonText(activity.blocker)) + "</div>"
      : "") +
    '<div class="sub">' + entLink("fleet", pilot.flightID, jobLabel(pilot)) +
      (activity.key === "ganking" && GANK_STAGE[activity.workStage]
        ? " &middot; " + esc(GANK_STAGE[activity.workStage]) + (activity.workDetail ? " &middot; " + esc(activity.workDetail) : "")
        : pilot.phase ? " &middot; " + esc(fitLabel(pilot.phase)) : "") + "</div>" +
    "</td>";
}

// The freight assignment behind an active pilot: what, from where, to where it
// finally ends, and which leg it is on. Everything printed here is a field of a
// job, a trade or a repositioning marker; a field the record does not carry is
// listed under "Not recorded" and never filled in.
function freightMarkup(pilot, nowMs) {
  const work = pilot.work;
  if (!work) return '<td class="sub muted">--</td>';
  const cargo = work.assignmentCargo || work.cargo || {};
  const planned = !cargo.aboard;
  const what = cargo.typeName || (cargo.typeID ? "Type " + cargo.typeID : "");
  const cargoLine = cargo.quantity
    ? '<div class="nm">Flight assignment: ' + numberText(cargo.quantity) + " &times; " + esc(what) + "</div>"
    : '<div class="nm muted">' + (what ? "hinted: " + esc(what) : "no cargo booked") + "</div>";
  const size = [
    cargo.volumeM3 ? numberText(cargo.volumeM3) + " m³" : "",
    cargo.valueISK ? numberText(cargo.valueISK) + " ISK" : "",
    planned && cargo.quantity ? "not yet aboard" : "",
  ].filter(Boolean).join(" &middot; ");
  const held = work.assignmentCargo ? work.cargo : null;
  const holdLine = '<div class="sub">This pilot’s hold: ' +
    (held?.custodyKnown ? numberText(held.quantity || 0) + " &times; " + esc(what) : "custody unavailable") + "</div>";
  const route = work.route;
  let leg = "";
  if (route) {
    const jump = route.currentIndex >= 0
      ? "jump " + route.currentIndex + " of " + route.jumps
      : "off its route (" + route.jumps + " jumps)";
    const heading = work.legTo ? " to " + stationText(work.legTo) : "";
    leg = '<div class="sub">Leg: ' + esc(reasonText(work.stage)) + " &middot; " + jump +
      (route.nextSystem && route.nextSystem.systemName
        ? " &rarr; " + esc(route.nextSystem.systemName) : "") + heading + "</div>";
  } else {
    leg = '<div class="sub">Leg: ' + esc(reasonText(work.stage)) + "</div>";
  }
  const ids = [
    work.jobID ? "job " + esc(work.jobID) : "",
    work.requestID ? "request " + esc(work.requestID) : "",
    work.purpose && work.purpose.label ? esc(work.purpose.label) : "",
  ].filter(Boolean).join(" &middot; ");
  const eta = etaText(work.etaAtMs, nowMs);
  return '<td class="freight">' + cargoLine +
    (size ? '<div class="sub">' + size + "</div>" : "") +
    holdLine +
    '<div class="sub">From ' + stationText(work.from) + "</div>" +
    '<div class="sub">Final: ' + stationText(work.to) +
      (work.kind === "reposition" ? " (hinted)" : "") + "</div>" +
    leg +
    (ids ? '<div class="id">' + ids + "</div>" : "") +
    (eta ? '<div class="sub">' + esc(eta) + " (planner's estimate)</div>" : "") +
    ((work.gaps || []).length
      ? '<div class="sub gap">Not recorded: ' + esc(work.gaps.join("; ")) + "</div>" : "") +
    "</td>";
}

function pilotRowMarkup(pilot, nowMs) {
  const physics = pilot.physics;
  // "hull" means the fit could not be built and these are catalogue numbers.
  // Every doctrine in the registry differs from its own fitted state, so the
  // difference is worth a colour rather than a footnote.
  const approx = physics && physics.source !== "fitted" ? " approx" : "";
  const presence = pilot.materialized === true
    ? '<span class="ppill real">real ship</span>'
    : pilot.phase === "docked"
      ? '<span class="ppill docked">docked</span>'
      : '<span class="ppill virtual">virtual</span>';
  const destinationName = entLink("system", pilot.destinationSystemID, pilot.destinationSystemName);
  const destination = pilot.destinationSystemName
    ? (pilot.destinationArrived
      ? '<span class="sub">at ' + destinationName + "</span>"
      : '<span class="sub">&rarr; ' + destinationName + "</span>")
    : '<span class="sub muted">no route</span>';
  return '<tr data-actor="' + esc(pilot.actorID) + '"' +
    (pilot.actorID ? ' data-ent="' + esc("pilot:" + pilot.actorID) + '"' : "") + ">" +
    '<td><div class="nm">' + esc(pilot.name || pilot.actorID) + "</div>" +
      '<div class="id">' + esc(pilot.actorID) + "</div></td>" +
    "<td>" + entLink("corp", pilot.corporationID, pilot.corporationName || pilot.factionName || "--") +
      '<div class="sub">' + esc(fitLabel(pilot.role) || "") + "</div></td>" +
    "<td>" + esc(pilot.shipLabel || "--") +
      '<div class="sub">' + esc(pilot.shipGroupName || "") + "</div></td>" +
    "<td>" + entLink("system", pilot.systemID, pilot.systemName || pilot.systemID || "--") +
      securityText(pilot.security) +
      "<div>" + destination + "</div></td>" +
    activityMarkup(pilot) +
    freightMarkup(pilot, nowMs) +
    '<td class="num' + approx + '">' + cargoText(physics) +
      '<div class="sub">' + (physics
        ? "align " + alignText(physics.alignSeconds) + " &middot; warp " +
          (physics.warpAU ? physics.warpAU.toFixed(1) : "--") + " AU/s"
        : "") + "</div></td>" +
    "<td>" + presence + "</td>" +
    "</tr>";
}

// One worker, in the columns that mean something for somebody with no ship.
//
// The three ship columns are replaced rather than blanked: a Ship column
// reading "--" on every row of a page is five columns of nothing, and a
// manufacturer's station, slots and job are three real answers that the ship
// shape has nowhere to put.
function workerRowMarkup(worker) {
  const job = (worker.jobs || [])[0];
  const others = Math.max(0, (worker.jobs || []).length - 1);
  const slots = [
    worker.manufacturingSlots ? worker.manufacturingSlots + " factory" : null,
    worker.scienceSlots ? worker.scienceSlots + " science" : null,
    worker.researchProjectSlots ? worker.researchProjectSlots + " R&amp;D" : null,
  ].filter(Boolean).join(" &middot; ");
  const activity = ACTIVITY_LABELS[worker.activity] || worker.activity || "--";
  const researchProfile = worker.researchProfile || {};
  const tier = worker.skillTier
    ? fitLabel(worker.skillTier) + " tier"
    : "R&D tier unavailable";
  const researchScope = researchProfile.scope
    ? fitLabel(researchProfile.scope) +
      (researchProfile.heritage ? " " + fitLabel(researchProfile.heritage) : "") +
      (researchProfile.activitySkillLevel
        ? " · invention skills " + researchProfile.activitySkillLevel
        : "")
    : "R&D profile unavailable";
  return '<tr data-worker="' + esc(String(worker.pilotID)) + '">' +
    '<td><div class="nm">' + esc(worker.name || worker.actorID) + "</div>" +
      '<div class="id">' + esc(worker.actorID) + "</div></td>" +
    "<td>" + entLink("corp", worker.corporationID, worker.corporationName || (worker.corporationID
      ? "Corporation " + worker.corporationID : "--")) +
      '<div class="sub">' + esc(tier) + " &middot; " +
        esc(fitLabel(worker.career) || "") + "</div></td>" +
    "<td>" + esc(worker.stationName || (worker.stationID
      ? "Station " + worker.stationID : "--")) +
      '<div class="sub">' + slots + "</div>" +
      '<div class="sub">' + esc(researchScope) + "</div></td>" +
    "<td>" + entLink("system", worker.systemID, worker.systemName || worker.systemID || "--") +
      securityText(worker.security) + "</td>" +
    "<td>" + esc(activity) +
      '<div class="sub">' + (job && job.productTypeName
        ? esc(job.productTypeName) + (job.runs ? " &times;" + job.runs : "")
        : "") + "</div></td>" +
    // How many lines this one person is holding. Mass-production skills buy
    // slots, so one worker on three jobs is normal and is the difference
    // between a busy station and an overstaffed one.
    '<td class="num">' + (worker.jobs || []).length +
      '<div class="sub">' + (others ? "+" + others + " more" : "") + "</div></td>" +
    "<td>" + (worker.busy
      ? '<span class="ppill real">working</span>'
      : '<span class="ppill virtual">idle</span>') + "</td>" +
    "</tr>";
}

// The workforce's own policy, off the answer the rows came in: how many people
// the identity join found, how many legacy projection rows are still waiting to
// be migrated onto one, and which R&D skill-policy revisions this page carries.
function renderWorkforcePolicy() {
  const node = el("ppolicy");
  if (!workforceView() || !peopleData || peopleData.online === false || peopleData.available === false) {
    node.hidden = true;
    return;
  }
  const revisions = [...new Set((peopleData.pilots || [])
    .map((worker) => worker.researchProfile && worker.researchProfile.policyRevision)
    .filter(Boolean))].sort((a, b) => a - b);
  const pending = Number(peopleData.pendingMigration) || 0;
  node.hidden = false;
  paint(node,
    "<span>" + (Number(peopleData.authoritativeCount) || Number(peopleData.scanned) || 0).toLocaleString() +
      " manufacturers on the payroll</span>" +
    (peopleData.projectionScanned !== undefined
      ? "<span>" + (Number(peopleData.projectionScanned) || 0).toLocaleString() + " economy rows read</span>"
      : "") +
    (pending
      ? '<span class="warnv">' + pending.toLocaleString() +
        " legacy rows not yet joined to a manufacturer</span>"
      : "<span>every economy row joined to a manufacturer</span>") +
    "<span>" + (revisions.length
      ? "R&amp;D skill policy r" + revisions.join(", r") + " on this page"
      : "no R&amp;D skill policy on this page") + "</span>");
}

function renderPeopleTable() {
  const wrap = el("pwrap");
  const message = el("pmessage");
  if (!peopleData) {
    wrap.hidden = true;
    message.innerHTML = '<div class="empty">Reading…</div>';
    return;
  }
  if (peopleData.online === false) {
    wrap.hidden = true;
    message.innerHTML = '<div class="errbox">' + esc(peopleData.error ||
      "The server is not running. Every pilot here lives in its memory, and " +
      "their fitted ships with them, so there is nothing to list while it is " +
      "down. The Server workspace still reads the last population written to disk.") +
      "</div>";
    return;
  }
  const rows = peopleData.pilots || [];
  if (!rows.length) {
    wrap.hidden = true;
    message.innerHTML = '<div class="empty">' +
      esc(peopleData.reason || "No pilot matches that.") + "</div>";
    return;
  }
  // An unknown query parameter on a route that exists is ignored rather than
  // refused, so a server older than the cargo filter hands back the whole list
  // and it looks like an answer. A row with no `carryingCargo` is the only thing
  // that gives it away, and saying so is the difference between "nothing is
  // loaded" and "nobody asked". (The Fitting picker's note, moved with it.)
  const unfiltered = pilotsFilter.cargo && !workforceView() &&
    rows.some((row) => row.carryingCargo === undefined);
  message.innerHTML = (pilotsSystemMiss
    ? '<div class="errbox">No system called "' + esc(pilotsSystemMiss) +
      '". Showing the whole cluster.</div>'
    : "") +
    (unfiltered
      ? '<div class="errbox">This server does not know the cargo filter yet, so the list below ' +
        "came back unfiltered. Restart it on a current build.</div>"
      : "");
  wrap.hidden = false;
  const workers = workforceView();
  // The server's clock where it reports one, so an estimate is judged against
  // the world's time and not the browser's.
  const nowMs = Number(peopleData.serverTime) || Date.now();
  paint(wrap,
    '<table class="ptable"><thead><tr>' +
    (workers
      ? "<th>Worker</th><th>Corporation</th><th>Station</th><th>Where</th>" +
        "<th>Doing</th><th>Lines</th><th>State</th>"
      : "<th>Pilot</th><th>Corporation</th><th>Ship</th><th>Where</th>" +
        sortHeaderMarkup() +
        "<th>Freight</th><th>Ship can</th><th>Presence</th>") +
    "</tr></thead><tbody>" +
    rows.map((row) => (workers ? workerRowMarkup(row) : pilotRowMarkup(row, nowMs))).join("") +
    "</tbody></table>",
    renderPeopleTable);
}

// The Activity header is a control. aria-sort says which way the rows are
// ordered *according to the server*: the arrow follows what the server
// applied, not what was clicked, so a runtime that cannot sort shows no arrow.
function sortHeaderMarkup() {
  const view = peopleData && peopleData.activityView;
  const applied = view && view.applied;
  if (view && view.available === false) return "<th>Doing</th>";
  const dir = applied && applied.by === "activity" ? applied.dir : "";
  const arrow = dir === "desc" ? " &#9660;" : dir === "asc" ? " &#9650;" : "";
  return '<th class="sortable" data-sort="activity" tabindex="0" ' +
    'aria-sort="' + (dir === "desc" ? "descending" : dir === "asc" ? "ascending" : "none") +
    '" title="Sort by what each pilot is doing. Click again to reverse, once more to reset.">' +
    "Activity" + arrow + "</th>";
}

function selectMarkup(node, html) {
  if (node.__painted !== html) { node.__painted = html; node.innerHTML = html; }
}

function renderPeopleFacets() {
  const facets = (peopleData && peopleData.facets) || null;
  const workers = workforceView();
  for (const facet of PILOT_FACETS) {
    const node = el(facet.id);
    if (workers && facet.key === "role") {
      // Workforce is the Manufacturer role, so the role is stated, not chosen.
      selectMarkup(node, '<option value="' + MANUFACTURER_ROLE + '" selected>' + MANUFACTURER_ROLE + "</option>");
      node.disabled = true;
      continue;
    }
    const chosen = pilotsFilter[facet.key];
    // Manufacturer is its own view, not a role among the ships.
    const values = ((facets && facet.of(facets)) || [])
      .filter((value) => facet.key !== "role" || value !== MANUFACTURER_ROLE);
    // Same rule the fitting picker uses: a chosen value that has dropped out of
    // the facet stays on the list, because removing it would widen the filter
    // to everyone while the control still read as set.
    const options = chosen && values.indexOf(chosen) < 0 ? [chosen].concat(values) : values;
    selectMarkup(node, '<option value="">' + esc(facet.any) + "</option>" +
      options.map((value) => '<option value="' + esc(value) + '"' +
        (value === chosen ? " selected" : "") + ">" +
        esc(fitLabel(value)) + "</option>").join(""));
    // Disabled rather than hidden on Workforce: hiding a control moves every one
    // beside it, and a set hull should stay visible as a filter that simply does
    // not apply to people with no ship.
    node.disabled = options.length === 0 || (workers && facet.key === "hull");
  }
  el("pfcargo").disabled = workers;
  el("pfcover").disabled = workers;
  // A workforce member has no ship to carry a module, so the box is greyed, with its text kept for the way back.
  el("pmodule").disabled = workers;
  el("pfcover").value = pilotsFilter.uncovered;
  renderActivityFilter();
  renderShipActivityFilter();
}

// The ship half's Activity dropdown, from the keys present in the set the other
// filters left. Disabled on Workforce, where the Presence slot already answers
// "what are they doing" in the workers' own words.
function renderShipActivityFilter() {
  const node = el("pfactivity");
  if (!node) return;
  const workers = workforceView();
  const chosen = pilotsFilter.activity;
  const values = (peopleData && peopleData.facets && peopleData.facets.activities) || [];
  const options = workers ? [] : chosen && values.indexOf(chosen) < 0 ? [chosen].concat(values) : values;
  selectMarkup(node, '<option value="">Anything</option>' +
    options.map((value) => '<option value="' + esc(value) + '"' +
      (value === chosen ? " selected" : "") + ">" +
      esc(PILOT_ACTIVITY[value] || fitLabel(value)) + "</option>").join(""));
  node.disabled = workers || options.length === 0;
}

// The Presence slot, which is a different question on each half of the
// population. Repopulated rather than duplicated, because a page carrying both
// a Presence and an Activity dropdown would have one of them greyed out at all
// times and the bar is already seven controls wide.
function renderActivityFilter() {
  const node = el("pfpresence");
  const label = el("pfpresencek");
  const workers = workforceView();
  const chosen = pilotsFilter.presence;
  const values = workers
    ? ((peopleData && peopleData.facets && peopleData.facets.activities) || [])
    : ["real", "virtual"];
  const options = chosen && values.indexOf(chosen) < 0 ? [chosen].concat(values) : values;
  const any = workers ? "Any activity" : "Everyone";
  const name = (value) => (workers
    ? ACTIVITY_LABELS[value] || value
    : value === "real" ? "Real ships" : "Virtual");
  selectMarkup(node, '<option value="">' + esc(any) + "</option>" +
    options.map((value) => '<option value="' + esc(value) + '"' +
      (value === chosen ? " selected" : "") + ">" + esc(name(value)) + "</option>").join(""));
  if (label) label.textContent = workers ? "Doing" : "Presence";
}

// b29 JOB M: the server serves its last /api/pilots answer (up to ~120 s old) while it builds
// the next one in slices. `ageMs` is the answer's age when the server sent it; add the time
// since this browser received it. Older than the server's reuse window (`cacheMs`) means a
// rebuild is running.
function peopleAgeText() {
  const ageMs = Number(peopleData && peopleData.ageMs);
  if (!Number.isFinite(ageMs) || ageMs < 0) return "";
  const cacheMs = Number(peopleData.cacheMs);
  return " \u00b7 read " + duration(ageMs + Math.max(0, Date.now() - peopleReadAtMs)) + " ago" +
    (Number.isFinite(cacheMs) && cacheMs > 0 && ageMs > cacheMs ? " (refreshing)" : "");
}

function renderPeoplePager() {
  const node = el("ppager");
  const count = el("pcount");
  if (!peopleData || peopleData.online === false || peopleData.available === false) {
    node.hidden = true;
    count.textContent = "";
    return;
  }
  const pages = Math.max(1, Number(peopleData.pages) || 1);
  const page = Math.max(0, Number(peopleData.page) || 0);
  const shown = (peopleData.pilots || []).length;
  const matched = Number(peopleData.matched) || 0;
  const population = workforceView() ? " on the payroll" : " in the cluster";
  count.textContent = matched
    ? shown.toLocaleString() + " of " + matched.toLocaleString() + " matching, " +
      "out of " + (Number(peopleData.scanned) || 0).toLocaleString() + population +
      " (filtered by the server, before the cap)" + peopleAgeText()
    : "";
  node.hidden = pages <= 1;
  paint(node,
    '<button data-page="prev"' + (page <= 0 ? " disabled" : "") + ">Previous</button>" +
    '<button data-page="next"' + (page >= pages - 1 ? " disabled" : "") + ">Next</button>" +
    '<span class="pwhere">Page ' + (page + 1).toLocaleString() + " of " +
      pages.toLocaleString() + "</span>",
    renderPeoplePager);
}

// The system box takes a name or an ID, the way the local space box does, and
// resolves it here because names.json is on this side and not in the server.
async function resolvePilotsSystem() {
  const text = el("psystem").value.trim();
  pilotsSystemMiss = "";
  if (!text) { pilotsSystemID = 0; return; }
  if (/^\d+$/.test(text)) { pilotsSystemID = parseInt(text, 10); return; }
  try {
    const response = await fetch("api/systems?q=" + encodeURIComponent(text),
      { cache: "no-store" });
    const hits = response.ok ? (await response.json()).systems || [] : [];
    pilotsSystemID = hits.length ? Number(hits[0].id) || 0 : 0;
    // A name that matches nothing must not quietly widen to the whole cluster
    // while the box still reads as a filter.
    if (!pilotsSystemID) pilotsSystemMiss = text;
  } catch (_error) {
    pilotsSystemID = 0;
  }
}

async function pollPeople() {
  const view = populationView;
  const query = peopleQuery().toString();
  const request = ++peopleRequest;
  let answer;
  let problem = "";
  try {
    const response = await fetch("api/pilots?" + query, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    answer = await response.json();
    if (answer && answer.online === false) problem = answer.error || "the server is not running";
  } catch (error) {
    problem = error.message;
    answer = { online: false, error: error.message };
  }
  // A filter moved while this was in the air; the newer read will paint.
  if (request !== peopleRequest) return;
  if (!problem) {
    peopleData = answer;
    peopleReadAtMs = Date.now();
    peopleKey = view + "?" + query;
    markGood();
    noteSource(view, { half: "live", atMs: Date.now(), problem: "" });
    counts[view] = Number(answer.scanned) || 0;
    return;
  }
  // Keep the last good page through a restart, like every other reader here,
  // but only while it answers the same question: rows under a changed filter
  // would read as the answer to it.
  if (peopleKey !== view + "?" + query) {
    peopleData = answer;
    peopleKey = view + "?" + query;
  }
  noteSource(view, { problem });
}

/* ---- where they are, by region ----

   `/api/pilots/systems` walks the whole matched set and returns the systems,
   which the page's own star map rolls up into regions. That route knows the
   role, hull, corporation and cargo filters and nothing else, so the search
   box, the system and the presence are said to be left out rather than
   silently ignored. A bar filters the table to its region in one click (the
   server takes `region`), and opens the region's systems for narrowing to one.
   The histogram itself is never narrowed by the region it is picking from. */

const REGIONS_REFRESH_MS = 60_000;
let regionsData = null;     // { key, atMs, systems, matched, problem }
let regionsRequest = 0;
// The picked bar, as a row index into the page's star map.
const regionPickedIndex = () => mapRegionIndexByID(pilotsRegionID);

function regionsKey() {
  const parameters = new URLSearchParams();
  if (pilotsFilter.role) parameters.set("role", pilotsFilter.role);
  if (pilotsFilter.corp) parameters.set("corp", pilotsFilter.corp);
  if (pilotsFilter.hull) parameters.set("hull", pilotsFilter.hull);
  if (pilotsFilter.cargo) parameters.set("cargo", pilotsFilter.cargo);
  if (el("pmodule").value.trim()) parameters.set("module", el("pmodule").value.trim());
  // With no filter the route answers nothing rather than the whole cluster
  // unless everyone is asked for by name.
  if (![...parameters.keys()].length) parameters.set("all", "1");
  return parameters.toString();
}

async function loadRegions() {
  const key = regionsKey();
  if (regionsData && regionsData.key === key && Date.now() - regionsData.atMs < REGIONS_REFRESH_MS) return;
  const request = ++regionsRequest;
  let next;
  try {
    const response = await fetch("api/pilots/systems?" + key, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    if (answer.online === false) throw new Error(answer.error || "the server is not running");
    next = answer.available === false
      ? { key, atMs: Date.now(), systems: [], matched: 0, problem: answer.reason || "Population unavailable." }
      : { key, atMs: Date.now(), systems: answer.systems || [], matched: Number(answer.matched) || 0, problem: "" };
  } catch (error) {
    // The last histogram stays, marked, while it still answers the same filters.
    next = regionsData && regionsData.key === key
      ? { ...regionsData, atMs: regionsData.atMs, problem: error.message }
      : { key, atMs: 0, systems: [], matched: 0, problem: error.message };
  }
  if (request !== regionsRequest) return;
  regionsData = next;
}

function regionRows() {
  const byRegion = new Map();
  let unplaced = 0;
  for (const row of (regionsData && regionsData.systems) || []) {
    const region = mapRegionIndexOf(row.systemID);
    const pilots = Number(row.pilots) || 0;
    if (region === null) { unplaced += pilots; continue; }
    const entry = byRegion.get(region) || { region, name: mapRegionNameAt(region), pilots: 0, systems: [] };
    entry.pilots += pilots;
    entry.systems.push(row);
    byRegion.set(region, entry);
  }
  const rows = [...byRegion.values()].sort((a, b) => b.pilots - a.pilots || a.name.localeCompare(b.name));
  return { rows, unplaced };
}

function systemName(systemID) {
  const star = mapSystemAt(mapIndexOf(systemID));
  return (star && star[MS_NAME]) || "System " + systemID;
}

function renderRegions() {
  const node = el("pregions");
  if (populationView !== "pilots" || !regionsData) { node.hidden = true; return; }
  node.hidden = false;
  if (!starmapReady()) {
    paint(node, '<div class="rhead">Where they are, by region: the star map is not loaded, so ' +
      "systems cannot be grouped into regions. " + esc(starmapProblem() || "") + "</div>");
    return;
  }
  const { rows, unplaced } = regionRows();
  const top = rows.length ? rows[0].pilots : 0;
  const partial = el("psearch").value.trim() || el("pmodule").value.trim() || pilotsSystemID || pilotsFilter.presence;
  const age = regionsData.atMs ? duration(Date.now() - regionsData.atMs) + " ago" : "never";
  const head = '<div class="rhead"><span>Where these ' + (Number(regionsData.matched) || 0).toLocaleString() +
    " are, by region</span>" +
    '<span class="muted">read ' + esc(age) + (regionsData.problem
      ? ' &middot; <span class="warnv">' + esc(regionsData.problem) + "</span>" : "") + "</span>" +
    '<button type="button" class="golink" data-patlas="1">Show on Atlas</button></div>' +
    (partial
      ? '<div class="rnote">Counted over the role, hull, corporation and cargo filters. ' +
        "The search box, the system and the presence are not applied to this histogram.</div>"
      : "");
  const pickedIndex = regionPickedIndex();
  if (!rows.length) {
    paint(node, head + (pilotsRegionID
      ? '<div class="rnote"><button type="button" class="golink" data-pregionclear="1">Every region</button></div>'
      : "") + '<div class="empty">' + esc(regionsData.problem ? "Nothing read." : "Nobody matched.") + "</div>");
    return;
  }
  const bars = rows.map((row) => '<button type="button" class="rbar' +
    (row.region === pickedIndex ? " on" : "") + '" data-pregion="' + row.region + '" aria-pressed="' +
    (row.region === pickedIndex) + '" title="' +
    esc((row.region === pickedIndex ? "Stop filtering to " : "Filter the table to ") + row.name + ": " +
      row.pilots.toLocaleString()) + '"><i style="height:' +
    Math.max(2, Math.round((row.pilots / top) * 40)) + 'px"></i><span>' + esc(row.name) +
    "</span><b>" + row.pilots.toLocaleString() + "</b></button>").join("");
  const picked = rows.find((row) => row.region === pickedIndex);
  // A region filtered to that has since emptied has no bar, and still filters.
  const pickedName = picked ? picked.name : pilotsRegionID ? mapRegionNameAt(pickedIndex) || "region " + pilotsRegionID : "";
  const filtering = pilotsRegionID
    ? '<div class="rnote">The table is filtered to <b>' + esc(pickedName) + "</b>. " +
      '<button type="button" class="golink" data-pregionclear="1">Every region</button></div>'
    : "";
  const systems = picked
    ? '<div class="rsys"><span class="muted">' + esc(picked.name) + " by system; pick one to narrow further:</span>" +
      picked.systems.slice().sort((a, b) => (Number(b.pilots) || 0) - (Number(a.pilots) || 0)).slice(0, 16)
        .map((row) => '<button type="button" class="golink" data-psys="' + esc(row.systemID) + '">' +
          esc(systemName(row.systemID)) + " " + (Number(row.pilots) || 0).toLocaleString() + "</button>").join("") +
      "</div>"
    : "";
  paint(node, head + filtering + '<div class="rbars">' + bars + "</div>" + systems +
    (unplaced ? '<div class="rnote">' + unplaced.toLocaleString() + " in systems the star map does not place.</div>" : ""));
}

/* ---- saved filters ----
   `/api/pilots` query parameters kept in this browser. The built-ins are the
   ones the route can express on its own, plus one that is the Fleets view's:
   a convoy's worth is a fleet's, not a pilot's. Anything else an operator sets
   can be saved beside them. */

const FILTER_STORE = "luMonitor.population.filters";
const FILTER_LIMIT = 20;
const CONVOY_WORTH_ISK = 1_000_000_000;
const BUILT_IN_FILTERS = [
  { key: "grid", name: "On grid now", filter: { presence: "real" } },
  { key: "cargo", name: "Carrying cargo", filter: { cargo: "carrying" } },
  { key: "uncovered", name: "Uncovered pilots", filter: { uncovered: "uncovered" } },
  { key: "convoys", name: "Convoys over 1 B", fleets: { value: CONVOY_WORTH_ISK } },
];
const FILTER_KEYS = ["q", "system", "region", "role", "hull", "corp", "presence", "cargo", "uncovered", "activity", "module"];

function currentFilter() {
  return {
    q: el("psearch").value.trim(),
    system: el("psystem").value.trim(),
    region: pilotsRegionID ? String(pilotsRegionID) : "",
    role: pilotsFilter.role,
    hull: pilotsFilter.hull,
    corp: pilotsFilter.corp,
    presence: pilotsFilter.presence,
    cargo: pilotsFilter.cargo,
    uncovered: pilotsFilter.uncovered,
    activity: pilotsFilter.activity,
    module: el("pmodule").value.trim(),
  };
}

const sameFilter = (a, b) => FILTER_KEYS.every((key) => String(a[key] || "") === String(b[key] || ""));

export function savedFilters() {
  const store = storage();
  if (!store) return [];
  try {
    const list = JSON.parse(store.getItem(FILTER_STORE) || "[]");
    return Array.isArray(list)
      ? list.filter((entry) => entry && typeof entry.name === "string" && entry.filter) : [];
  } catch (error) {
    return [];
  }
}

function writeSavedFilters(list) {
  const store = storage();
  if (store) store.setItem(FILTER_STORE, JSON.stringify(list.slice(0, FILTER_LIMIT)));
}

function describeFilter(filter) {
  const regionIndex = filter.region ? mapRegionIndexByID(filter.region) : null;
  return [
    filter.q ? "“" + filter.q + "”" : "",
    filter.system,
    filter.region ? mapRegionNameAt(regionIndex) || "region " + filter.region : "",
    filter.role ? fitLabel(filter.role) : "",
    filter.hull,
    filter.corp,
    filter.presence === "real" ? "real ships" : filter.presence === "virtual" ? "virtual" : "",
    filter.cargo ? "carrying" : "",
    filter.uncovered ? "waiting for cover" : "",
    filter.activity ? PILOT_ACTIVITY[filter.activity] || fitLabel(filter.activity) : "",
    filter.module ? "fitted: " + filter.module : "",
  ].filter(Boolean).join(" · ");
}

function renderSaved() {
  const node = el("psaved");
  if (populationView !== "pilots") { node.hidden = true; return; }
  node.hidden = false;
  const now = currentFilter();
  const chip = (attrs, name, on, removable) => '<span class="pchip' + (on ? " on" : "") + '">' +
    '<button type="button" ' + attrs + ">" + esc(name) + "</button>" +
    (removable ? removable : "") + "</span>";
  const user = savedFilters();
  const any = FILTER_KEYS.some((key) => now[key]);
  const saved = user.some((entry) => sameFilter(entry.filter, now));
  paint(node, '<span class="k">Saved</span>' +
    BUILT_IN_FILTERS.map((entry) => chip('data-pfilter="' + entry.key + '"', entry.name,
      Boolean(entry.filter) && sameFilter({ ...entry.filter }, now), "")).join("") +
    user.map((entry, index) => chip('data-pfilter="user:' + index + '"', entry.name,
      sameFilter(entry.filter, now),
      '<button type="button" class="x" data-pfilterdel="' + index + '" aria-label="Forget ' +
        esc(entry.name) + '">&times;</button>')).join("") +
    '<button type="button" class="golink" data-pfiltersave="1"' + (!any || saved ? " disabled" : "") +
      ">Save these filters</button>");
}

async function applyFilter(filter) {
  el("psearch").value = filter.q || "";
  el("psystem").value = filter.system || "";
  el("pmodule").value = filter.module || "";
  for (const key of ["role", "hull", "corp", "presence", "cargo", "uncovered", "activity"]) pilotsFilter[key] = filter[key] || "";
  el("pfcargo").value = pilotsFilter.cargo;
  el("pfcover").value = pilotsFilter.uncovered;
  pilotsRegionID = Number(filter.region) || 0;
  pilotsPage = 0;
  await resolvePilotsSystem();
  if (populationView !== "pilots") populationView = "pilots";
  return pollPopulation();
}

/* ============================= Fleets ============================= */

let fleetsData = null;      // { rows, scope }
let fleetsPage = 0;
const FLEETS_PAGE_SIZE = 100;
const fleetsFilter = { family: "", state: "", corp: "", where: "", hulls: 0, value: 0 };
// The cargo-worth floor survives a reload: "convoys over a billion" is a
// standing question, not a one-off search. Read on first use rather than at
// import, which only registers listeners.
const FLEET_VALUE_STORE = "luMonitor.population.fleetValue";
let fleetValueLoaded = false;

function loadFleetValue() {
  if (fleetValueLoaded) return;
  fleetValueLoaded = true;
  const store = storage();
  const saved = store ? Number(store.getItem(FLEET_VALUE_STORE)) : 0;
  if (saved > 0) fleetsFilter.value = saved;
}

function setFleetValue(value) {
  fleetValueLoaded = true;
  fleetsFilter.value = Math.max(0, Number(value) || 0);
  const store = storage();
  if (store) store.setItem(FLEET_VALUE_STORE, String(fleetsFilter.value));
}
// Corporation ID -> name, off every fleet read, so the picker still lists every
// corporation while it is scoped to one.
const fleetCorps = new Map();

async function pollFleets() {
  const scope = fleetsFilter.corp;
  const query = scope ? "corp=" + encodeURIComponent(scope) : "all=1";
  let problem = "";
  let answer = null;
  try {
    const response = await fetch("api/fleets?" + query, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    answer = await response.json();
    noteRead("api/fleets?" + query, answer);
    if (answer.online === false) problem = "The bridge is down: " + (answer.error || "the server is not running") + ".";
    else if (answer.available === false) problem = answer.reason || "The server has no fleets to list.";
  } catch (error) {
    problem = "Cannot reach the panel server: " + error.message + ".";
  }
  if (problem) {
    if (!fleetsData || fleetsData.scope !== scope) fleetsData = { rows: null, scope };
    noteSource("fleets", { problem });
    return;
  }
  const rows = (answer.fleets || []).map((raw) => ({
    ...normalizeFleet(raw, null),
    destinationSystemID: Number(raw.destinationSystemID) || 0,
    destinationArrived: raw.destinationArrived === true,
  }));
  for (const row of rows) {
    if (row.corporationID) fleetCorps.set(String(row.corporationID), row.homeCorporationName || "Corporation " + row.corporationID);
  }
  fleetsData = { rows, scope };
  markGood();
  noteSource("fleets", { half: "live", atMs: Date.now(), problem: "" });
  if (!scope) counts.fleets = rows.length;
}

function fleetWhere(row) {
  const region = mapRegionIndexOf(row.systemID);
  return (systemName(row.systemID) + " " + (region === null ? "" : mapRegionNameAt(region)) + " " + row.systemID)
    .toLowerCase();
}

function filteredFleets() {
  loadFleetValue();
  const where = fleetsFilter.where.trim().toLowerCase();
  return ((fleetsData && fleetsData.rows) || []).filter((row) =>
    (!fleetsFilter.family || row.family === fleetsFilter.family) &&
    (!fleetsFilter.state || row.state === fleetsFilter.state) &&
    (!where || fleetWhere(row).includes(where)) &&
    (!fleetsFilter.hulls || row.pilotCount >= fleetsFilter.hulls) &&
    (!fleetsFilter.value || row.cargoValueISK >= fleetsFilter.value));
}

function renderFleetFacets() {
  loadFleetValue();
  el("fvalue").value = String(fleetsFilter.value || 0);
  const rows = (fleetsData && fleetsData.rows) || [];
  const families = [...new Set(rows.map((row) => row.family).filter(Boolean))].sort();
  if (fleetsFilter.family && !families.includes(fleetsFilter.family)) families.unshift(fleetsFilter.family);
  selectMarkup(el("ffamily"), '<option value="">Any family</option>' + families.map((value) =>
    '<option value="' + esc(value) + '"' + (value === fleetsFilter.family ? " selected" : "") + ">" +
    esc(fitLabel(value)) + "</option>").join(""));
  selectMarkup(el("fstate"), '<option value="">Any state</option>' + Object.entries(FLEET_STATES).map(([key, [, label]]) =>
    '<option value="' + esc(key) + '"' + (key === fleetsFilter.state ? " selected" : "") + ">" +
    esc(label) + "</option>").join(""));
  const corps = [...fleetCorps.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  if (fleetsFilter.corp && !fleetCorps.has(fleetsFilter.corp)) corps.unshift([fleetsFilter.corp, "Corporation " + fleetsFilter.corp]);
  selectMarkup(el("fcorp"), '<option value="">Every corporation</option>' + corps.map(([id, name]) =>
    '<option value="' + esc(id) + '"' + (id === fleetsFilter.corp ? " selected" : "") + ">" +
    esc(name) + "</option>").join(""));
}

function fleetRowMarkup(row) {
  const state = FLEET_STATES[row.state] || ["", row.state || "--"];
  const heading = row.destinationSystemID && row.destinationSystemID !== row.systemID
    ? '<div class="sub">' + (row.destinationArrived ? "at " : "&rarr; ") +
      entLink("system", row.destinationSystemID, systemName(row.destinationSystemID)) + "</div>"
    : "";
  return '<tr data-ent="' + esc("fleet:" + row.flightID) + '">' +
    '<td><div class="nm">' + esc(row.label || row.flightID) + "</div>" +
      '<div class="id">' + esc(row.flightID) + "</div></td>" +
    "<td>" + entLink("corp", row.corporationID, row.homeCorporationName || "--") + "</td>" +
    "<td>" + esc(fitLabel(row.family) || "--") + "</td>" +
    '<td><span class="badge ' + esc(state[0]) + '">' + esc(state[1]) + "</span></td>" +
    "<td>" + entLink("system", row.systemID, row.systemID ? systemName(row.systemID) : "--") + heading + "</td>" +
    '<td class="num">' + row.pilotCount.toLocaleString() + "</td>" +
    '<td class="num">' + (row.cargoValueISK > 0 ? esc(iskShort(row.cargoValueISK)) : '<span class="muted">--</span>') + "</td>" +
    "<td>" + esc(fitLabel(row.activity) || "--") + "</td>" +
    "</tr>";
}

function renderFleets() {
  renderFleetFacets();
  const wrap = el("fwrap");
  const message = el("fmessage");
  const pager = el("fpager");
  const count = el("fcount");
  const source = sources.fleets || {};
  if (!fleetsData || !fleetsData.rows) {
    wrap.hidden = true;
    pager.hidden = true;
    count.textContent = "";
    message.innerHTML = source.problem
      ? '<div class="errbox">' + esc(source.problem) + " Fleets are the running server's; there is no copy on disk.</div>"
      : '<div class="empty">Reading…</div>';
    return;
  }
  const rows = filteredFleets();
  const pages = Math.max(1, Math.ceil(rows.length / FLEETS_PAGE_SIZE));
  fleetsPage = Math.min(fleetsPage, pages - 1);
  const shown = rows.slice(fleetsPage * FLEETS_PAGE_SIZE, (fleetsPage + 1) * FLEETS_PAGE_SIZE);
  count.textContent = rows.length.toLocaleString() + " of " + fleetsData.rows.length.toLocaleString() +
    (fleetsData.scope ? " this corporation has out" : " fleets out");
  if (!shown.length) {
    wrap.hidden = true;
    pager.hidden = true;
    message.innerHTML = '<div class="empty">No fleet matches that.</div>';
    return;
  }
  message.innerHTML = "";
  wrap.hidden = false;
  paint(wrap, '<table class="ptable"><thead><tr><th>Fleet</th><th>Corporation</th><th>Family</th>' +
    "<th>State</th><th>Where</th><th>Hulls</th><th>Cargo worth</th><th>Doing</th></tr></thead><tbody>" +
    shown.map(fleetRowMarkup).join("") + "</tbody></table>");
  pager.hidden = pages <= 1;
  paint(pager,
    '<button data-page="prev"' + (fleetsPage <= 0 ? " disabled" : "") + ">Previous</button>" +
    '<button data-page="next"' + (fleetsPage >= pages - 1 ? " disabled" : "") + ">Next</button>" +
    '<span class="pwhere">Page ' + (fleetsPage + 1) + " of " + pages + "</span>");
}

/* ========================== Corporations ========================== */

// The /api/industry summary rows, which have two halves: the bridge when the
// server is up, and the game store's rows when it is not.
let corpsData = null;

async function pollCorps() {
  try {
    const response = await fetch("api/industry", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    const answered = answer && answer.source !== "none" && answer.online !== false;
    if (!answered) {
      noteSource("corps", { problem: (answer && (answer.reason || answer.error)) || "The server is not reachable." });
      return;
    }
    corpsData = answer;
    markGood(answer.serverTime);
    noteSource("corps", {
      half: answer.source === "snapshot" ? "snapshot" : "live",
      atMs: Date.now(),
      snapshotAgeMs: answer.source === "snapshot" && answer.snapshot ? answer.snapshot.ageMs : null,
      cachedAgeMs: answer.ageMs || 0,
      problem: "",
    });
    counts.corps = (answer.corporations || []).length;
  } catch (error) {
    noteSource("corps", { problem: "Cannot reach the panel server: " + error.message + "." });
  }
}

function corpRowMarkup(row) {
  const cover = row.replacement
    ? esc(row.replacement.coveragePercent) + "%" +
      (row.replacement.withGaps ? ' <span class="sub warnv">' + esc(row.replacement.withGaps) + " uncovered</span>" : "")
    : '<span class="muted">not read</span>';
  return '<tr data-ent="' + esc("corp:" + row.corporationID) + '">' +
    '<td><div class="nm">' + esc(row.corporationName || "Corporation " + row.corporationID) + "</div>" +
      '<div class="id">' + esc(row.corporationID) + "</div></td>" +
    "<td>" + entLink("system", row.hqSystemID, row.hqSystemName || (row.hqSystemID ? systemName(row.hqSystemID) : "--")) + "</td>" +
    '<td class="num">' + esc(row.stationCount) + "</td>" +
    '<td class="num">' + (row.materials && row.materials.fillPercent !== undefined
      ? esc(row.materials.fillPercent) + "%" : '<span class="muted">--</span>') + "</td>" +
    '<td class="num">' + esc(row.activeJobs) + '<div class="sub">' + esc(row.stalledJobs) + " stalled</div></td>" +
    '<td class="num">' + esc(row.unitsBuiltLastDay) + '<div class="sub">in ' + esc(row.jobsBuiltLastDay) + " jobs</div></td>" +
    "<td>" + cover + "</td>" +
    '<td class="num">' + (row.losses ? esc(row.losses.total) + '<div class="sub">' + esc(row.losses.lastDay) +
      " last day</div>" : '<span class="muted">not read</span>') + "</td>" +
    "</tr>";
}

function renderCorps() {
  const wrap = el("cwrap");
  const message = el("cmessage");
  const count = el("ccount");
  const source = sources.corps || {};
  if (!corpsData) {
    wrap.hidden = true;
    count.textContent = "";
    message.innerHTML = source.problem
      ? '<div class="errbox">' + esc(source.problem) + "</div>"
      : '<div class="empty">Reading…</div>';
    return;
  }
  const text = el("csearch").value.trim().toLowerCase();
  const all = corpsData.corporations || [];
  const rows = all.filter((row) => !text ||
    String(row.corporationName || "").toLowerCase().includes(text) ||
    String(row.hqSystemName || "").toLowerCase().includes(text));
  count.textContent = rows.length.toLocaleString() + " of " + all.length.toLocaleString() +
    " corporations, biggest producer first";
  if (!rows.length) {
    wrap.hidden = true;
    message.innerHTML = '<div class="empty">' + esc(all.length ? "No corporation matches that." :
      "No corporation runs industry the chain can see.") + "</div>";
    return;
  }
  message.innerHTML = "";
  wrap.hidden = false;
  paint(wrap, '<table class="ptable"><thead><tr><th>Corporation</th><th>Headquarters</th><th>Stations</th>' +
    "<th>Supplied</th><th>Jobs</th><th>Built, last day</th><th>Replacement cover</th><th>Losses</th>" +
    "</tr></thead><tbody>" + rows.map(corpRowMarkup).join("") + "</tbody></table>", renderCorps);
}

/* =========================== Doctrines ===========================

   Every doctrine the tree authors, with its hull, the hull's class and the two
   lint rules the server runs: a weapon whose size is not the hull's, and a fit
   that resolves only to the hull's own numbers. Neither replaces
   validateDoctrine, which proves a fit legal; these catch a legal fit that is
   not the one meant (docs/SHIP-DOCTRINES.md).

   The server walks the catalogs once per run, but who flies each doctrine
   changes with every loss, so the pilot counts are re-read on a slow clock
   while the view is open rather than on every poll. A count the server could
   not make says "not counted" rather than a zero that would claim nobody flies
   the fit.

   A row opens a pilot flying the doctrine. No route lists pilots by doctrine,
   so the row asks /api/pilots for pilots in the doctrine's hull and opens the
   first whose doctrine it is: one request, on the click. */

let doctrinesData = null;
let doctrinesReadAtMs = 0;
let doctrinesNote = "";
const DOCTRINE_PILOT_PAGE = 250;
const DOCTRINES_REFRESH_MS = 30_000;

async function pollDoctrines() {
  if (doctrinesData && Date.now() - doctrinesReadAtMs < DOCTRINES_REFRESH_MS) return;
  try {
    const response = await fetch("api/doctrines", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    if (answer.online === false) {
      noteSource("doctrines", { problem: "The bridge is down: " + (answer.error || "the server is not running") + "." });
      return;
    }
    if (answer.available === false) {
      noteSource("doctrines", { problem: answer.reason || "The server cannot list its doctrines." });
      return;
    }
    doctrinesData = answer;
    doctrinesReadAtMs = Date.now();
    counts.doctrines = (answer.doctrines || []).length;
    noteSource("doctrines", { half: "live", atMs: Date.now(), cachedAgeMs: answer.ageMs || 0, problem: "" });
  } catch (error) {
    noteSource("doctrines", { problem: "Cannot reach the panel server: " + error.message + "." });
  }
}

function doctrineRowMarkup(row) {
  const lint = row.lint || [];
  return '<tr data-doctrine="' + esc(row.doctrineID) + '" title="Open a pilot flying this doctrine">' +
    '<td><div class="nm">' + esc(row.name || row.doctrineID) + '</div><div class="id">' + esc(row.doctrineID) +
      " &middot; " + esc(row.catalog) + "</div></td>" +
    "<td>" + esc(row.hullName || "--") + "</td>" +
    "<td>" + esc(row.hullClass || "--") + "</td>" +
    '<td class="num">' + (row.pilotCount === null || row.pilotCount === undefined
      ? '<span class="muted">not counted</span>' : esc(Number(row.pilotCount).toLocaleString())) + "</td>" +
    "<td>" + (lint.length
      ? lint.map((entry) => '<div><span class="badge warnb">check</span> <span class="muted">' +
        esc(entry.message) + "</span></div>").join("")
      : '<span class="badge goodb">sizes match</span>') + "</td>" +
    "</tr>";
}

function renderDoctrines() {
  const wrap = el("dwrap");
  const message = el("dmessage");
  const count = el("dcount");
  const note = el("dnote");
  const source = sources.doctrines || {};
  if (!doctrinesData) {
    wrap.hidden = true;
    note.hidden = true;
    count.textContent = "";
    message.innerHTML = source.problem
      ? '<div class="errbox">' + esc(source.problem) + " The doctrines are the running server's.</div>"
      : '<div class="empty">Reading…</div>';
    return;
  }
  const text = el("dsearch").value.trim().toLowerCase();
  const flaggedOnly = el("dlint").value === "flagged";
  const all = doctrinesData.doctrines || [];
  const rows = all.filter((row) => (!flaggedOnly || (row.lint || []).length) && (!text ||
    [row.name, row.doctrineID, row.hullName, row.hullClass, row.catalog].some((value) =>
      String(value || "").toLowerCase().includes(text))));
  count.textContent = rows.length.toLocaleString() + " of " + all.length.toLocaleString() +
    " doctrines, " + Number(doctrinesData.flagged || 0).toLocaleString() + " flagged";
  const checks = doctrinesData.checks || {};
  const unread = ["weaponSize", "hullNumbers"].map((key) => checks[key])
    .filter((check) => check && check.available === false).map((check) => check.reason);
  const notes = [
    ...unread,
    doctrinesData.pilotCounts && doctrinesData.pilotCounts.available === false
      ? "Pilots: " + doctrinesData.pilotCounts.reason
      : doctrinesData.pilotCounts && doctrinesData.pilotCounts.available
        ? "Pilots are counted off the live population (" +
          Number(doctrinesData.pilotCounts.pilots || 0).toLocaleString() + " pilots), re-read every " +
          duration(DOCTRINES_REFRESH_MS) + "."
        : "",
    "The lint does not replace validateDoctrine, which proves a fit legal; it flags a legal fit that is " +
      "probably not the one meant.",
    doctrinesNote,
  ].filter(Boolean);
  note.hidden = false;
  paint(note, notes.map(esc).join("<br>"));
  if (!rows.length) {
    wrap.hidden = true;
    message.innerHTML = '<div class="empty">No doctrine matches that.</div>';
    return;
  }
  message.innerHTML = "";
  wrap.hidden = false;
  paint(wrap, '<table class="ptable"><thead><tr><th>Doctrine</th><th>Hull</th><th>Class</th>' +
    "<th>Pilots</th><th>Lint</th></tr></thead><tbody>" + rows.map(doctrineRowMarkup).join("") +
    "</tbody></table>", renderDoctrines);
}

// Exported so a test can follow a row without a click.
export async function openDoctrinePilot(doctrineID) {
  const doctrine = ((doctrinesData && doctrinesData.doctrines) || []).find((row) => row.doctrineID === doctrineID);
  if (!doctrine) return false;
  const hull = doctrine.hullName || "";
  doctrinesNote = "Looking for a pilot flying " + (doctrine.name || doctrineID) + "…";
  renderDoctrines();
  try {
    const response = await fetch("api/pilots?q=" + encodeURIComponent(hull) + "&limit=" + DOCTRINE_PILOT_PAGE,
      { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    const pilot = ((answer && answer.pilots) || []).find((row) => row.doctrineID === doctrineID);
    if (pilot) {
      doctrinesNote = "";
      renderDoctrines();
      openEntity("pilot", pilot.actorID, "fit", pilot.name || "");
      return true;
    }
    doctrinesNote = answer && answer.online === false
      ? "Pilots are the running server's, and the bridge is down."
      : "Nobody among the first " + DOCTRINE_PILOT_PAGE + " pilots in a " + (hull || "hull of this type") +
        " flies " + (doctrine.name || doctrineID) + " right now.";
  } catch (error) {
    doctrinesNote = "Cannot reach the panel server: " + error.message + ".";
  }
  renderDoctrines();
  return false;
}

el("popdoctrines").addEventListener("click", (event) => {
  const row = event.target && typeof event.target.closest === "function"
    ? event.target.closest("tr[data-doctrine]") : null;
  if (row) openDoctrinePilot(row.dataset.doctrine);
});
el("dsearch").addEventListener("input", () => renderDoctrines());
el("dlint").addEventListener("change", () => renderDoctrines());

/* ========================= the workspace ========================= */

function renderSeg() {
  paint(el("popseg"), POPULATION_VIEWS.map(([key, label]) =>
    '<button type="button" role="tab" data-popview="' + key + '"' +
    (key === populationView ? ' class="on" aria-selected="true"' : ' aria-selected="false"') + ">" +
    esc(label) + (counts[key] ? '<span class="n">' + counts[key].toLocaleString() + "</span>" : "") +
    "</button>").join(""));
}

// Which half answered and how old it is, for the view showing. Pilots, Fleets
// and Workforce are live-only: the pilots and their fitted ships live in the
// running server's memory, so a stopped server costs the answer rather than its
// freshness. Corporations fall back to the game store.
export function renderPopulationSource() {
  const node = el("popsrc");
  const source = sources[populationView];
  if (!source) { paint(node, '<span class="srcpill">reading…</span>'); return; }
  const age = source.atMs ? duration(Date.now() - source.atMs) + " ago" : "";
  const half = source.half === "snapshot"
    ? '<span class="srcpill snap">snapshot</span> game store, ' +
      (source.snapshotAgeMs === null || source.snapshotAgeMs === undefined
        ? "age unknown" : duration(source.snapshotAgeMs) + " old") + ", read " + esc(age)
    : source.half === "live"
      ? '<span class="srcpill live">live</span> from the server, read ' + esc(age) +
        (source.cachedAgeMs ? " (the server's copy is " + duration(source.cachedAgeMs) + " old)" : "")
      : "";
  const problem = source.problem
    ? '<span class="srcpill down">down</span> ' + esc(source.problem) +
      (source.atMs ? " Showing the read from " + esc(age) + "." : " Nothing read yet.")
    : "";
  paint(node, problem || half);
}

export function renderPopulation() {
  renderSeg();
  const people = peopleView();
  el("poppeople").hidden = !people;
  el("popfleets").hidden = populationView !== "fleets";
  el("popcorps").hidden = populationView !== "corps";
  el("popdoctrines").hidden = populationView !== "doctrines";
  if (people) {
    renderPeopleTable();
    renderPeopleFacets();
    renderPeoplePager();
    renderWorkforcePolicy();
    renderSaved();
    renderRegions();
  } else if (populationView === "fleets") {
    renderFleets();
  } else if (populationView === "doctrines") {
    renderDoctrines();
  } else {
    renderCorps();
  }
  renderPopulationSource();
}

export async function pollPopulation() {
  if (populationView === "fleets") {
    await loadStarmap();
    await pollFleets();
  } else if (populationView === "corps") {
    await pollCorps();
  } else if (populationView === "doctrines") {
    await pollDoctrines();
  } else {
    await pollPeople();
    if (populationView === "pilots") {
      await loadStarmap();
      await loadRegions();
    }
  }
  renderPopulation();
  setPulse();
}

export function selectPopulationView(view) {
  if (!POPULATION_VIEWS.some(([key]) => key === view) || view === populationView) return Promise.resolve();
  const crossing = (view === "workforce") !== workforceView();
  populationView = view;
  // Presence and activity share a slot and neither value transfers: "real" is
  // not an activity and "copying" is not a presence.
  if (crossing) pilotsFilter.presence = "";
  pilotsPage = 0;
  renderPopulation();
  return tab === "population" ? pollPopulation() : Promise.resolve();
}

// ---- controls ----

function refilter() {
  pilotsPage = 0;
  return pollPopulation();
}

el("popseg").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-popview]");
  if (button) selectPopulationView(button.dataset.popview);
});

el("psearch").addEventListener("input", () => {
  // Debounced for the reason the picker is: the server walks five thousand
  // actors for every query, and a keystroke is not a decision.
  clearTimeout(pilotsSearchTimer);
  pilotsSearchTimer = setTimeout(() => { pilotsPage = 0; pollPopulation(); }, 250);
});

el("pmodule").addEventListener("input", () => {
  clearTimeout(pilotsSearchTimer);
  pilotsSearchTimer = setTimeout(() => { pilotsPage = 0; pollPopulation(); }, 250);
});

el("psystem").addEventListener("input", () => {
  clearTimeout(pilotsSearchTimer);
  pilotsSearchTimer = setTimeout(async () => {
    await resolvePilotsSystem();
    pilotsPage = 0;
    pollPopulation();
  }, 250);
});

for (const facet of PILOT_FACETS) {
  el(facet.id).addEventListener("change", (event) => {
    pilotsFilter[facet.key] = event.target.value;
    // The old Pilots tab carried Manufacturer as a role. It is its own view now.
    if (facet.key === "role" && event.target.value === MANUFACTURER_ROLE) {
      pilotsFilter.role = "";
      selectPopulationView("workforce");
      return;
    }
    refilter();
  });
}

el("pfpresence").addEventListener("change", (event) => {
  pilotsFilter.presence = event.target.value;
  pilotsPage = 0;
  pollPopulation();
});

el("pfactivity").addEventListener("change", (event) => {
  pilotsFilter.activity = event.target.value;
  refilter();
});

// Ascending, descending, then back to the server's default order. The page
// resets: page 4 of one order is not page 4 of another.
function cycleActivitySort() {
  if (pilotsSort.by !== "activity") { pilotsSort.by = "activity"; pilotsSort.dir = "asc"; }
  else if (pilotsSort.dir === "asc") pilotsSort.dir = "desc";
  else { pilotsSort.by = ""; pilotsSort.dir = "asc"; }
  refilter();
}

el("pwrap").addEventListener("click", (event) => {
  const header = event.target && event.target.closest && event.target.closest("th[data-sort]");
  if (header) cycleActivitySort();
});

el("pwrap").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const header = event.target && event.target.closest && event.target.closest("th[data-sort]");
  if (!header) return;
  if (event.preventDefault) event.preventDefault();
  cycleActivitySort();
});

el("pfcargo").addEventListener("change", (event) => {
  pilotsFilter.cargo = event.target.value;
  refilter();
});

el("pfcover").addEventListener("change", (event) => {
  pilotsFilter.uncovered = event.target.value;
  refilter();
});

el("ppagesize").addEventListener("change", (event) => {
  pilotsPageSize = Math.max(1, parseInt(event.target.value, 10) || 100);
  // A page size change with the page index kept would land somewhere nobody
  // asked for: page 4 of 50 is not page 4 of 250.
  pilotsPage = 0;
  pollPopulation();
});

el("ppager").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-page]");
  if (!button || button.disabled) return;
  const pages = Math.max(1, Number(peopleData && peopleData.pages) || 1);
  pilotsPage = button.dataset.page === "prev"
    ? Math.max(0, pilotsPage - 1)
    : Math.min(pages - 1, pilotsPage + 1);
  pollPopulation();
});

el("psaved").addEventListener("click", (event) => {
  const forget = event.target.closest("button[data-pfilterdel]");
  if (forget) {
    const list = savedFilters();
    list.splice(Number(forget.dataset.pfilterdel), 1);
    writeSavedFilters(list);
    renderSaved();
    return;
  }
  const save = event.target.closest("button[data-pfiltersave]");
  if (save && !save.disabled) {
    const filter = currentFilter();
    writeSavedFilters([{ name: describeFilter(filter), filter }].concat(savedFilters()));
    renderSaved();
    return;
  }
  const pick = event.target.closest("button[data-pfilter]");
  if (!pick) return;
  const key = pick.dataset.pfilter;
  const entry = key.startsWith("user:")
    ? savedFilters()[Number(key.slice(5))]
    : BUILT_IN_FILTERS.find((candidate) => candidate.key === key);
  if (entry && entry.fleets) applyFleetFilter(entry.fleets);
  else if (entry) applyFilter(entry.filter);
});

// A built-in that is a question about fleets: the Fleets view, with its cargo
// floor set and nothing else narrowing it.
export function applyFleetFilter({ value = 0 } = {}) {
  Object.assign(fleetsFilter, { family: "", state: "", where: "", hulls: 0 });
  el("fwhere").value = "";
  el("fhulls").value = "0";
  setFleetValue(value);
  fleetsPage = 0;
  if (populationView === "fleets") { renderFleets(); return Promise.resolve(); }
  return selectPopulationView("fleets");
}

el("pregions").addEventListener("click", (event) => {
  const system = event.target.closest("button[data-psys]");
  if (system) {
    el("psystem").value = system.dataset.psys;
    pilotsSystemID = Number(system.dataset.psys) || 0;
    pilotsSystemMiss = "";
    pilotsPage = 0;
    pollPopulation();
    return;
  }
  const region = event.target.closest("button[data-pregion]");
  if (region || event.target.closest("button[data-pregionclear]")) {
    const regionID = region ? mapRegionIDAt(Number(region.dataset.pregion)) : 0;
    pilotsRegionID = regionID && regionID !== pilotsRegionID ? regionID : 0;
    // A system outside the new region would empty the table; the region is
    // the question now, and its systems are listed under the bars.
    if (pilotsSystemID) {
      el("psystem").value = "";
      pilotsSystemID = 0;
      pilotsSystemMiss = "";
    }
    pilotsPage = 0;
    pollPopulation();
    return;
  }
  if (event.target.closest("button[data-patlas]")) {
    // The corporation filter holds a name; the Atlas scopes by ID, which the
    // page's own rows carry.
    const named = ((peopleData && peopleData.pilots) || [])
      .find((pilot) => pilot.corporationName === pilotsFilter.corp && pilot.corporationID);
    atlasShowPopulation({ role: pilotsFilter.role, corporationID: named ? named.corporationID : 0 });
  }
});

for (const [id, key] of [["ffamily", "family"], ["fstate", "state"]]) {
  el(id).addEventListener("change", (event) => {
    fleetsFilter[key] = event.target.value;
    fleetsPage = 0;
    renderFleets();
  });
}

el("fcorp").addEventListener("change", (event) => {
  // The one fleet filter the server takes: a corporation's fleets are one
  // corporation's walk rather than everybody's.
  fleetsFilter.corp = event.target.value;
  fleetsPage = 0;
  pollPopulation();
});

el("fhulls").addEventListener("change", (event) => {
  fleetsFilter.hulls = Number(event.target.value) || 0;
  fleetsPage = 0;
  renderFleets();
});

el("fvalue").addEventListener("change", (event) => {
  setFleetValue(event.target.value);
  fleetsPage = 0;
  renderFleets();
});

el("fwhere").addEventListener("input", (event) => {
  fleetsFilter.where = event.target.value;
  fleetsPage = 0;
  renderFleets();
});

el("fpager").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-page]");
  if (!button || button.disabled) return;
  fleetsPage = Math.max(0, fleetsPage + (button.dataset.page === "prev" ? -1 : 1));
  renderFleets();
});

el("csearch").addEventListener("input", () => renderCorps());
