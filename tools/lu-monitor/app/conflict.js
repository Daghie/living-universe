// ---- Conflict ----
// Who is fighting whom, right now and lately: the engagements under way with
// both sides as fleets, the hunts and the hottest systems (hunts.js), every
// corporation's losses (losses.js), every battle on record and what each side
// lost (battles.js), and the alliance war (allianceWar.js). This
// module owns the workspace: its engagements card, its headline strip, its
// source line and its poll. The cards own their own markup and their own read.
//
// Everything here is live. A fight exists only in the running conflict state,
// the loss ring and the alliance war are the runtime's memory, and the hunts are
// aged by the process that holds the population -- so a stopped server has no
// fights rather than stale ones, and every card keeps its last good read and
// says so rather than blanking.

import { duration, el, esc, markGood, noteRead, paint, secClass, tile } from "./core.js";
import { entLink } from "./links.js";
import { frozen, selectTab, setPulse, showAtlasPreset } from "./shell.js";
import { FLEET_STATES, normalizeFleet } from "./territoryMap.js";
import { hottestSystem, pollHunts, territory } from "./hunts.js";
import { allianceWarSummary, pollAllianceWar } from "./allianceWar.js";
import { lossFilterChanged, lossesData, narrowLosses, pollLosses } from "./losses.js";
import { battleFilterChanged, pollBattles } from "./battles.js";

export let conflicts = null;      // the last good /api/conflicts
let fleetsRead = null;            // the last /api/fleets?all=1, read only while there is a fight
let conflictProblem = "";
// Which of the workspace's reads answered on the last poll, and when the last
// one that did landed.
const lastReads = { engagements: null, hunts: null, war: null, losses: null, battles: null };
let readAtMs = 0;

// ---- engagements ----

// A fleet in a fight, by the side it is on. The runtime names an encounter's
// flights, not its sides, so a side is the faction (or the corporation, for a
// fleet with no faction) its flights fly for.
function sidesOf(encounter) {
  const fleets = ((fleetsRead && fleetsRead.fleets) || [])
    .filter((fleet) => fleet.encounterID && fleet.encounterID === encounter.encounterID)
    .map((raw) => ({ ...normalizeFleet(raw, null), homeFactionName: raw.homeFactionName || null }));
  const sides = new Map();
  for (const fleet of fleets) {
    const key = fleet.homeFactionName || fleet.homeCorporationName || "unaffiliated";
    if (!sides.has(key)) sides.set(key, []);
    sides.get(key).push(fleet);
  }
  return [...sides.entries()];
}

function sideMarkup([name, fleets]) {
  const hulls = fleets.reduce((sum, fleet) => sum + (fleet.pilotCount || 0), 0);
  return '<div class="side"><b>' + esc(name) + '</b> <span class="muted">' + hulls + " hull" +
    (hulls === 1 ? "" : "s") + "</span>" +
    '<div class="irows">' + fleets.map((fleet) => '<div class="irow">' +
      entLink("fleet", fleet.flightID, fleet.label) + '<span class="r">' +
      esc((FLEET_STATES[fleet.state] || ["", fleet.state])[1]) + " &middot; " +
      entLink("corp", fleet.corporationID, fleet.homeCorporationName || "") + "</span></div>").join("") +
    "</div></div>";
}

function engagementMarkup(encounter) {
  const sides = sidesOf(encounter);
  const place = entLink("system", encounter.systemID, encounter.systemName || "system " + encounter.systemID) +
    (encounter.security === null || encounter.security === undefined ? ""
      : ' <span class="' + secClass(encounter.security) + '">' + Number(encounter.security).toFixed(1) + "</span>");
  const sidesHtml = sides.length >= 2
    ? '<div class="sides">' + sideMarkup(sides[0]) + '<div class="vs">vs</div>' +
      sides.slice(1).map(sideMarkup).join('<div class="vs">and</div>') + "</div>"
    : sides.length === 1
      ? '<div class="sides">' + sideMarkup(sides[0]) + '<div class="vs">vs</div>' +
        '<div class="side muted">a side the population does not list as a fleet: a security ' +
        "response, a player or an ambient spawn</div></div>"
      : '<div class="empty">Neither side is a fleet the population lists: a security response, a ' +
        "player or an ambient spawn. " + (fleetsRead && fleetsRead.available === false
          ? esc(fleetsRead.reason || "The fleet read is unavailable.") : "") + "</div>";
  return '<div class="engage"><div class="ehead"><span class="badge b-hostile">' +
    esc(encounter.phase || "engaged") + "</span> " + place +
    ' <span class="muted">' + esc([encounter.battleClass, encounter.kind].filter(Boolean).join(" · ")) +
    " &middot; " + esc(encounter.shipCount) + " ships" +
    (encounter.observed ? " &middot; witnessed" : "") + "</span>" +
    '<span class="r cref">' + esc(encounter.encounterID) + " &middot; ends in " +
    esc(duration((encounter.endsInSeconds || 0) * 1000)) + "</span></div>" + sidesHtml + "</div>";
}

function renderEngagements() {
  const node = el("engage");
  if (!conflicts) {
    paint(node, conflictProblem ? '<div class="errbox">' + esc(conflictProblem) + "</div>"
      : '<div class="empty">Reading the fights…</div>');
    return;
  }
  if (conflicts.available === false) {
    paint(node, '<div class="empty">' + esc(conflicts.reason || "The conflict runtime is not reporting.") + "</div>");
    return;
  }
  const encounters = conflicts.encounters || [];
  paint(node, (conflictProblem
    ? '<div class="errbox">' + esc(conflictProblem) + " Showing the last read; a fight in it may be over.</div>"
    : "") +
    (encounters.length
      ? encounters.map(engagementMarkup).join("")
      : '<div class="empty">Nobody is fighting anywhere right now.</div>') +
    '<div class="note">Heat and fights on the map: <button type="button" class="golink" ' +
    'data-atlas-preset="combat">Combat preset on the Atlas</button>.</div>');
}

async function pollEngagements() {
  try {
    const response = await fetch("api/conflicts", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const next = await response.json();
    if (next && next.online === false) {
      conflictProblem = "The bridge is down: " + (next.error || "the server is not running") + ".";
      renderEngagements();
      return false;
    }
    conflicts = next;
    conflictProblem = "";
    noteRead("api/conflicts", next);
  } catch (error) {
    conflictProblem = "Cannot reach the panel server: " + error.message + ".";
    renderEngagements();
    return false;
  }
  // The sides are the population's flights, walked only while there is a fight
  // to pair them to: a quiet cluster costs this workspace no population walk.
  if ((conflicts.encounters || []).length) {
    try {
      const response = await fetch("api/fleets?all=1", { cache: "no-store" });
      if (response.ok) {
        fleetsRead = await response.json();
        noteRead("api/fleets?all=1", fleetsRead);
      }
    } catch (_error) {
      // The fights still draw; they just cannot name their fleets.
    }
  } else {
    fleetsRead = null;
  }
  renderEngagements();
  return true;
}

// ---- the strip and the source line ----

function renderStrip() {
  const encounters = (conflicts && conflicts.encounters) || [];
  const hottest = hottestSystem();
  const war = allianceWarSummary();
  const hunts = territory && territory.available ? territory.activeHuntCount || 0 : null;
  const lost = lossesData && lossesData.available ? lossesData : null;
  paint(el("confstrip"), '<div class="totals">' + [
    tile("Engagements now", conflicts && conflicts.available !== false ? encounters.length : "--",
      encounters.reduce((sum, encounter) => sum + (encounter.shipCount || 0), 0) + " ships in them",
      encounters.length ? "badv" : ""),
    tile("Lost 24h", lost ? Number(lost.lastDay || 0).toLocaleString() : "--",
      lost ? (lost.joined ? "this corporation's" : "every corporation's") : "not read",
      lost && lost.lastDay ? "badv" : ""),
    tile("Hunts active", hunts === null ? "--" : hunts,
      territory && territory.available ? (territory.huntCount || 0) + " with the finished ones" : "not read"),
    tile("Hottest system", hottest
      ? entLink("system", hottest.systemID, hottest.systemName || hottest.systemID) : "--",
      hottest ? "heat " + Number(hottest.weight || 0).toFixed(1) : "nothing inside the window"),
    tile("To players", lost ? Number(lost.playerCredited || 0).toLocaleString() : "--", "final blows credited"),
    tile("Alliance war", war.value, war.note, war.tone || ""),
  ].join("") + "</div>");
}

export function renderConflictSource() {
  const node = el("confsrc");
  if (!node) return;
  const age = readAtMs ? duration(Date.now() - readAtMs) + " ago" : "";
  const names = { engagements: "fights", hunts: "hunts", war: "alliance war", losses: "losses", battles: "battles" };
  const down = Object.keys(lastReads).filter((key) => lastReads[key] === false).map((key) => names[key]);
  if (!readAtMs && !down.length) { paint(node, '<span class="srcpill">reading…</span>'); return; }
  paint(node, (readAtMs
    ? '<span class="srcpill live">live</span> from the server, read ' + esc(age) +
      ". Nothing here is in the game store, so there is no snapshot half."
    : "") +
    (down.length
      ? ' <span class="srcpill down">down</span> ' + esc(down.join(", ")) +
        (readAtMs ? ": showing the last read of each." : ": nothing read yet.")
      : ""));
}

export async function pollConflict() {
  const [engagements, hunts, war, losses, battles] = await Promise.all([
    pollEngagements(), pollHunts(), pollAllianceWar(), pollLosses(), pollBattles(),
  ]);
  Object.assign(lastReads, { engagements, hunts, war, losses, battles });
  if (engagements || hunts || war || losses || battles) {
    readAtMs = Date.now();
    markGood(conflicts && conflicts.serverTime);
  }
  renderStrip();
  renderConflictSource();
  setPulse();
}

// Economy's Shortfalls: this corporation's losses, joined to what they cost.
// A narrowing is an explicit request, so it reads even on a frozen page.
export function openConflictLosses(corporationID) {
  narrowLosses(corporationID);
  selectTab("conflict");
  if (frozen) pollLosses().then(() => { renderStrip(); renderConflictSource(); });
}

const target = (event, selector) =>
  event.target && typeof event.target.closest === "function" ? event.target.closest(selector) : null;

el("ws-conflict").addEventListener("click", (event) => {
  const preset = target(event, "[data-atlas-preset]");
  if (preset) { showAtlasPreset(preset.dataset.atlasPreset); return; }
  const corp = target(event, "[data-loss-corp]");
  if (corp) {
    narrowLosses(corp.dataset.lossCorp);
    pollLosses().then(renderStrip);
  }
});

function filterEvent(event) {
  const id = event.target && event.target.id;
  if (lossFilterChanged(id, event.target.value) === "read") pollLosses().then(renderStrip);
  else if (battleFilterChanged(id, event.target.value) === "read") pollBattles();
}

el("ws-conflict").addEventListener("change", filterEvent);
el("ws-conflict").addEventListener("input", filterEvent);
