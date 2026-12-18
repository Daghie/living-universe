// ---- the command palette (Ctrl K) ----
// One box that finds anything the page can open: a system, a fleet, a pilot or
// a corporation. Enter opens the highlighted result in the inspector, and the
// top result carries its actions -- teleport, watch, open the Sandbox -- so the
// commonest thing an operator does after finding a place is one key away.
//
// It adds no route. Systems come off the star map the page already loaded,
// fleets off the last `/api/fleets` read, corporations off the names the fleet
// and territory reads carried. Pilots are the only thing asked for: they are
// five thousand rows in the server's memory, so the search is `/api/pilots?q=`
// with a short limit, sent once the typing pauses.

import { el, esc, paint, recentRead, secClass } from "./core.js";
import { MS_ID, MS_NAME, MS_SEC, loadStarmap, mapRegionName, mapSystems } from "./map.js";
import { chosenPilot } from "./hiring.js";
import { inspectorTeleport, openEntity } from "./inspector.js";
import { isWatched, toggleWatch } from "./watch.js";
import { openSandbox } from "./sandbox.js";

export let paletteOpen = false;
const PER_GROUP = 6;
const PILOT_LIMIT = 8;
const PILOT_DEBOUNCE_MS = 200;

let query = "";
let items = [];             // what Enter and the arrows move over, in drawn order
let highlight = 0;
let pilotRows = [];         // the last pilot search's answer, for `pilotQuery`
let pilotQuery = "";
let pilotProblem = "";
let pilotTimer = 0;

const matches = (text, needle) => String(text || "").toLowerCase().includes(needle);

function systemHits(needle) {
  const hits = [];
  for (const star of (mapSystems() || [])) {
    const name = String(star[MS_NAME] || "");
    if (!name) continue;
    const lower = name.toLowerCase();
    // A name that starts with what was typed beats one that merely holds it.
    const rank = lower === needle ? 0 : lower.startsWith(needle) ? 1 : lower.includes(needle) ? 2 : -1;
    if (rank < 0 && String(star[MS_ID]) !== needle) continue;
    hits.push({ rank: rank < 0 ? 0 : rank, star });
  }
  hits.sort((a, b) => a.rank - b.rank || String(a.star[MS_NAME]).localeCompare(String(b.star[MS_NAME])));
  return hits.slice(0, PER_GROUP).map(({ star }) => ({
    kind: "ent", type: "system", id: String(star[MS_ID]), label: String(star[MS_NAME]),
    systemID: Number(star[MS_ID]),
    html: '<span class="' + secClass(star[MS_SEC]) + '">' + Number(star[MS_SEC]).toFixed(1) + "</span> " +
      esc(star[MS_NAME]) + ' <span class="muted">' + esc(mapRegionName(star)) + "</span>",
  }));
}

function fleetRead() {
  return recentRead("api/fleets?all=1", Infinity);
}

function fleetHits(needle) {
  return ((fleetRead() || {}).fleets || []).filter((fleet) =>
    matches(fleet.flightID, needle) || matches(fleet.homeCorporationName, needle) || matches(fleet.family, needle))
    .slice(0, PER_GROUP)
    .map((fleet) => ({
      kind: "ent", type: "fleet", id: String(fleet.flightID),
      label: [fleet.homeCorporationName, fleet.family].filter(Boolean).join(" ") || String(fleet.flightID),
      systemID: Number(fleet.currentSystemID) || 0,
      html: esc([fleet.homeCorporationName, fleet.family].filter(Boolean).join(" ") || fleet.flightID) +
        ' <span class="muted">' + esc(fleet.flightID) + "</span>",
    }));
}

function corpHits(needle) {
  const corps = new Map();
  for (const fleet of (fleetRead() || {}).fleets || []) {
    if (fleet.homeCorporationID) corps.set(String(fleet.homeCorporationID), fleet.homeCorporationName);
  }
  for (const row of (recentRead("api/territory", Infinity) || {}).territories || []) {
    if (row.corporationID) corps.set(String(row.corporationID), row.corporationName);
  }
  return [...corps.entries()].filter(([id, name]) => matches(name, needle) || id === needle)
    .slice(0, PER_GROUP)
    .map(([id, name]) => ({ kind: "ent", type: "corp", id, label: name || "Corporation " + id,
      html: esc(name || "Corporation " + id) }));
}

function pilotHits() {
  if (pilotQuery !== query) return [];
  return pilotRows.slice(0, PILOT_LIMIT).map((pilot) => ({
    kind: "ent", type: "pilot", id: String(pilot.actorID), label: pilot.name || String(pilot.actorID),
    systemID: Number(pilot.systemID) || 0,
    html: esc(pilot.name || pilot.actorID) + ' <span class="muted">' +
      esc([pilot.shipLabel, pilot.corporationName].filter(Boolean).join(" · ")) + "</span>",
  }));
}

// The top result's actions. A teleport needs a system to land in, so it is
// offered for a system, or for a fleet or pilot the reads placed.
function actionsFor(top) {
  if (!top) return [];
  const actions = [];
  const actor = chosenPilot();
  const systemID = top.systemID || 0;
  if (systemID) {
    const star = (mapSystems() || []).find((row) => Number(row[MS_ID]) === systemID);
    const place = (star && star[MS_NAME]) || (top.type === "system" ? top.label : "System " + systemID);
    actions.push({
      kind: "act", act: "teleport", systemID, place,
      html: "&#8599; Teleport " + (actor ? "<b>" + esc(actor.characterName) + "</b>" : "the acting character") +
        " to " + esc(place) + ' <span class="r">' + (actor ? "moves them" : "nobody logged in") + "</span>",
    });
    actions.push({
      kind: "act", act: "sandbox", systemID, place,
      html: '<span class="warnv">&#9888; Spawn rats in ' + esc(place) + '&hellip;</span> <span class="r">Sandbox</span>',
    });
  }
  const watched = isWatched(top.type, top.id);
  actions.push({
    kind: "act", act: "watch", ref: top,
    html: (watched ? "&#9733; Stop watching " : "&#9734; Watch ") + esc(top.label),
  });
  return actions;
}

function group(title, rows) {
  if (!rows.length) return "";
  return '<div class="g"><div class="gh">' + esc(title) + "</div>" + rows.map((row) => {
    const index = items.push(row) - 1;
    return '<div class="it' + (index === highlight ? " hl" : "") + '" data-palitem="' + index + '">' +
      row.html + "</div>";
  }).join("") + "</div>";
}

export function renderPalette() {
  const node = el("palette");
  if (!node) return;
  node.hidden = !paletteOpen;
  if (!paletteOpen) return;
  const needle = query.trim().toLowerCase();
  items = [];
  if (!needle) {
    paint(el("palres"), '<div class="empty">Type a system, fleet, pilot or corporation.</div>');
    return;
  }
  const systems = systemHits(needle);
  const fleets = fleetHits(needle);
  const pilots = pilotHits();
  const corps = corpHits(needle);
  const top = systems[0] || fleets[0] || pilots[0] || corps[0] || null;
  if (highlight >= systems.length + fleets.length + pilots.length + corps.length + actionsFor(top).length) highlight = 0;
  const body = group("Systems", systems) + group("Fleets", fleets) + group("Pilots", pilots) +
    group("Corporations", corps) + group(top ? "Actions for " + top.label : "Actions", actionsFor(top));
  const pilotNote = pilotProblem && pilotQuery === query
    ? '<div class="note">' + esc(pilotProblem) + "</div>"
    : pilotQuery !== query ? '<div class="note muted">Searching pilots…</div>' : "";
  paint(el("palres"), (body || '<div class="empty">Nothing on the page matches that.</div>') + pilotNote);
}

// The one request the palette makes. Exported so a test can send it without a
// timer; the input handler reaches it through the debounce.
export async function searchPilots(text) {
  const wanted = String(text || "").trim();
  if (!wanted) { pilotRows = []; pilotQuery = text; pilotProblem = ""; renderPalette(); return; }
  try {
    const response = await fetch("api/pilots?q=" + encodeURIComponent(wanted) + "&limit=" + PILOT_LIMIT,
      { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    if (query !== text) return;
    pilotQuery = text;
    pilotRows = answer && answer.online !== false && answer.available !== false ? answer.pilots || [] : [];
    pilotProblem = answer && answer.online === false
      ? "Pilots are the running server's, and the bridge is down."
      : answer && answer.available === false ? answer.reason || "The server has no pilots to search." : "";
  } catch (error) {
    if (query !== text) return;
    pilotQuery = text;
    pilotRows = [];
    pilotProblem = "Cannot reach the panel server: " + error.message + ".";
  }
  renderPalette();
}

export function setPaletteQuery(text) {
  query = String(text || "");
  highlight = 0;
  renderPalette();
  clearTimeout(pilotTimer);
  pilotTimer = setTimeout(() => searchPilots(query), PILOT_DEBOUNCE_MS);
}

export function openPalette() {
  paletteOpen = true;
  renderPalette();
  const box = el("palq");
  if (box && typeof box.focus === "function") box.focus();
  // The systems are the star map's; a page that has not drawn the Atlas yet
  // loads it now, once.
  loadStarmap().then(renderPalette);
}

export function closePalette() {
  paletteOpen = false;
  renderPalette();
}

export function activatePaletteItem(index) {
  const item = items[Number(index)];
  if (!item) return;
  closePalette();
  if (item.kind === "ent") { openEntity(item.type, item.id, "", item.label); return; }
  if (item.act === "teleport") {
    openEntity("system", String(item.systemID), "", item.place);
    inspectorTeleport();
  } else if (item.act === "sandbox") {
    openSandbox({ via: "rats", systemID: item.systemID, place: item.place });
  } else if (item.act === "watch") {
    toggleWatch(item.ref.type, item.ref.id, item.ref.label);
  }
}

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === "k") {
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (paletteOpen) closePalette(); else openPalette();
    return;
  }
  if (!paletteOpen) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (typeof event.preventDefault === "function") event.preventDefault();
    const count = items.length || 1;
    highlight = (highlight + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
    renderPalette();
  } else if (event.key === "Enter") {
    if (typeof event.preventDefault === "function") event.preventDefault();
    activatePaletteItem(highlight);
  }
});

el("palq").addEventListener("input", (event) => setPaletteQuery(event.target.value));
el("palopen").addEventListener("click", () => openPalette());

el("palette").addEventListener("click", (event) => {
  const target = event.target;
  if (!target) return;
  const item = typeof target.closest === "function" ? target.closest("[data-palitem]") : null;
  if (item) { activatePaletteItem(item.dataset.palitem); return; }
  // A click on the scrim, outside the box, dismisses it.
  if (target.id === "palette") closePalette();
});
