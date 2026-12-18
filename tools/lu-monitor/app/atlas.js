// ---- the Atlas ----
// One stage for every map the panel used to draw.
//
// The Map tab, the Territory tab's map view, the map beside the Fitting ring and
// the Author tab were four `createMapView` stages over one cluster, each with its
// own bar, key and pinned card. This is the one that is left. What each of them
// was for is now a *layer* on it, and what each of them looked like is a *preset*
// -- one click puts the old picture back.
//
// THREE THINGS SHAPE THIS FILE
//
// **A layer is a request.** Every switch in the panel names the read it needs, and
// a switch that is off costs its read on the next poll: the pips and the ship
// fill are one population walk per corporation, the fleets one walk by flight,
// the ore bands one static read, your crews the contracts route. The base stage
// is the star map and the art (once each), the territory payload and the traffic
// snapshot. territoryMap.js owns the gates on its own loaders; this file owns the
// rest.
//
// **Two modes, one camera.** The claim layers and Author mode are two sets of
// hooks -- territoryHooks and authorHooks -- copied onto the one view in turn. A
// camera that was reading Tama goes on reading Tama when the brush comes out, and
// the dashed amber frame and the save bar are what say the stage now writes.
//
// **The inspector is the card.** A star, a fleet badge or a base opens in the
// inspector rather than in a card on the stage, and whatever the inspector has
// open is ringed here -- its system, its route when it is a fleet. The page's one
// teleport is on the inspector's action bar.
//
// The cross-module calls all happen inside function bodies. This module imports
// the inspector and the inspector imports it; territoryMap.js and author.js reach
// shell.js, which imports this. Nothing here touches another module's bindings at
// import time, which is what keeps the cycle from deciding what works.

import { clockSkewMs, duration, el, esc, markGood, noteRead, paint } from "./core.js";
import { loadArt } from "./art.js";
import {
  MAP_TIERS, MR_NAME, MS_ID, MS_NAME,
  loadMapConflicts, loadMapTraffic, loadStarmap, mapIndexOf, mapPalette, mapSystems,
  mapTrafficProblem, mapTrafficStatus, mapTrafficTipMarkup, setMapHoldings, starmapNamed,
  starmapProblem, starmapReady,
} from "./map.js";
import { atlas } from "./atlasView.js";
import {
  FLEET_BADGE_SCALE, applyTerritoryMapState, onTerritoryMapChange, pollTerritoryMap,
  renderTerritoryMap, setTerritoryData, setTerritoryFleetKind, setTerritoryMapOption,
  setTerritoryPinnedFleet, showTerritoryMap, territoryBadgeSettings, territoryFleetKinds,
  territoryHooks, territoryIconStyles, territoryLayerCounts, territoryLayerOn,
  territoryMapState, territoryPalette, territoryScopeEntity, territoryScopeOptions, territoryStatusLine,
  toggleTerritoryLayer,
} from "./territoryMap.js";
import { entLink } from "./links.js";
import { authorDirty, authorDiscard, authorHooks, pollAuthor, renderAuthor } from "./author.js";
import { inspectorCurrent, inspectorMapTarget, openEntity } from "./inspector.js";
import { frozen, selectTab, setPulse, tab } from "./shell.js";
import { renderTimebar, stopReplay } from "./timebar.js";

// Exported so a test can read what the stage is showing without scraping it out
// of a canvas, which cannot be scraped at all.
export let atlasMode = "layers";      // "layers" | "author"
export let atlasFill = "security";    // see FILLS
export let atlasNames = "stock";      // "stock" | "bases" | "all" | "none"
export let atlasMine = true;          // you and your crews
export let atlasPreset = "overview";  // the preset last applied, "" once anything is changed
export let atlasFollow = "";          // a flightID the camera follows, "" for none

let initialised = false;
let crews = null;          // the last /api/contracts answer, for the crew rings
let pendingCentre = null;  // { systemID, scale } waiting for the star map to land
let exitRefused = false;
// The ice/gas site list (#259 testing): read only when opened, never polled.
let sites = null;          // the last /api/resource-sites answer
let sitesOpen = false;
let sitesLoading = false;
const siteFilter = { kind: "all", band: "", type: "", spawned: "all" };
const SITE_ROW_LIMIT = 150;

/* ---- the fills ----
   One control for the colour of the stars, whichever module the buckets come
   from. The claim fills and the live role counts are territoryMap.js's palette;
   the snapshot traffic counts are map.js's, which the Map tab used to offer. */
const FILLS = [
  ["Stars", [
    ["security", "Security"],
    ["activity", "Recent activity"],
    ["ships", "Undocked density"],
  ]],
  ["Snapshot traffic", [
    ["traffic:pilots", "Pilots"],
    ["traffic:hostiles", "Hostiles"],
    ["traffic:camps", "Gate camps"],
    ["traffic:fights", "Fights"],
    ["traffic:materialized", "Real hulls"],
  ]],
  ["Live population", [
    ["role:pilots", "Pilots in space"],
    ["role:hauler", "Haulers in space"],
    ["role:miner", "Miners in space"],
    ["role:shuttle", "Shuttles in space"],
    ["role:police", "Security pilots in space"],
    ["role:mining_support", "Mining support in space"],
  ]],
];
const FILL_KEYS = new Set(FILLS.flatMap(([, rows]) => rows.map(([key]) => key)));

const NAMES = [
  ["stock", "By zoom"],
  ["bases", "Bases only"],
  ["all", "Every system"],
  ["none", "None"],
];

const trafficMode = () => (atlasFill.startsWith("traffic:") ? atlasFill.slice(8) : "");

// The claim module's two options a fill is spelled in.
function fillOptions(fill) {
  if (fill === "activity" || fill === "ships") return { fill, colour: "sec" };
  if (fill.startsWith("role:")) return { fill: "territory", colour: fill.slice(5) };
  return { fill: "territory", colour: "sec" };
}

/* ---- the layers ----
   In the order the mockup lists them, which is the order they are painted from
   the ground up. `count` names the figure at the end of the row. */
const LAYERS = [
  { key: "claims", label: "Territory claims", swatch: "claim" },
  { key: "hunts", label: "Pirate hunting grounds", sub: true },
  { key: "bases", label: "Bases &amp; HQs", swatch: "base", count: "bases" },
  { key: "fleets", label: "Fleets", swatch: "fleet", count: "fleets" },
  { key: "routes", label: "Routes", sub: true },
  { key: "flow", label: "Flow per gate", sub: true },
  { key: "ore", label: "Ore &amp; moon goo", swatch: "ore" },
  { key: "heat", label: "Activity heat", swatch: "heat" },
  { key: "mine", label: "You &amp; your crews", swatch: "mine" },
  { key: "ships", label: "Hull pips (exact positions)", swatch: "pip" },
];

const layerOn = (key) => (key === "mine" ? atlasMine : territoryLayerOn(key));

/* ---- the presets ----
   Each reproduces one old view, and the built-ins are read-only: a preset that
   an operator could overwrite is a "put the old map back" button that stops
   doing that the first time somebody saves over it. */
// The badge marker and corner, the fleet-type filter and the key's fold are not
// here: they are remembered settings, and no preset touches them.
const OFF = { claims: false, hunts: false, bases: false, heat: false, fleets: false,
  routes: false, flow: false, ore: false, ships: false };

export const ATLAS_PRESETS = [
  { key: "overview", label: "Overview",
    state: { fill: "security", names: "stock", mine: true, territory: { ...OFF } } },
  { key: "territory", label: "Territory",
    state: { fill: "security", names: "bases", mine: true,
      territory: { ...OFF, claims: true, hunts: true, bases: true, fleets: true, routes: true } } },
  { key: "traffic", label: "Traffic",
    state: { fill: "traffic:pilots", names: "stock", mine: true,
      territory: { ...OFF, fleets: true, flow: true, pick: "factions:all" } } },
  { key: "combat", label: "Combat",
    state: { fill: "traffic:fights", names: "stock", mine: true,
      territory: { ...OFF, heat: true, fleets: true, hunts: true, routes: true } } },
  { key: "economy", label: "Economy",
    state: { fill: "role:miner", names: "bases", mine: false,
      territory: { ...OFF, bases: true, fleets: true, flow: true, ore: true } } },
  { key: "mine", label: "My crews",
    state: { fill: "security", names: "stock", mine: true, territory: { ...OFF, bases: true } } },
];

const PRESET_STORE = "luMonitor.atlas.presets";

function storage() {
  try { return globalThis.localStorage || null; } catch (error) { return null; }
}

export function atlasUserPresets() {
  const store = storage();
  if (!store) return [];
  try {
    const list = JSON.parse(store.getItem(PRESET_STORE) || "[]");
    return Array.isArray(list)
      ? list.filter((entry) => entry && typeof entry.name === "string" && entry.state) : [];
  } catch (error) {
    return [];
  }
}

function writeUserPresets(list) {
  const store = storage();
  if (store) store.setItem(PRESET_STORE, JSON.stringify(list));
}

function currentState() {
  return { fill: atlasFill, names: atlasNames, mine: atlasMine, territory: territoryMapState() };
}

// One preset's state onto the stage. The territory half goes through the claim
// module's own setter, which is what asks for whichever walks the new layers
// need -- once, rather than once per switch.
function applyState(state, key) {
  const next = state || {};
  atlasFill = FILL_KEYS.has(next.fill) ? next.fill : "security";
  atlasNames = NAMES.some(([value]) => value === next.names) ? next.names : "stock";
  atlasMine = next.mine !== false;
  atlasFollow = "";
  atlasPreset = key || "";
  const options = fillOptions(atlasFill);
  const territory = { ...(next.territory || {}), fill: options.fill, colour: options.colour,
    names: atlasNames === "stock" ? "none" : atlasNames };
  applyLabels();
  // The crews are read only while the Atlas is the tab showing; a preset applied
  // at boot is not a reason to read anything.
  return applyTerritoryMapState(territory)
    .then(() => (atlasMine && tab === "atlas" ? loadCrews() : null))
    .then(() => { if (!atlasMine) crews = null; renderAtlas(); });
}

export function applyAtlasPreset(key) {
  init();
  const builtIn = ATLAS_PRESETS.find((entry) => entry.key === key);
  if (builtIn) return applyState(builtIn.state, builtIn.key);
  if (String(key).startsWith("user:")) {
    const entry = atlasUserPresets()[Number(String(key).slice(5))];
    if (entry) return applyState(entry.state, key);
  }
  return Promise.resolve();
}

// ---- the stage's hooks ----

const HOOKS = ["paletteOf", "paintUnder", "paintOver", "paintTiles", "tipRegion", "tipMarkup",
  "overlayAt", "tipOverlay", "onOverlayPick", "onPick", "onGo", "onPin", "dragMode", "onLasso",
  "onRegionPick", "keyMarkup"];

function applyLabels() {
  atlas.labels = atlasMode === "author" ? true : atlasNames === "stock";
}

function applyMode() {
  for (const key of HOOKS) atlas[key] = null;
  atlas.lasso = null;
  if (atlasMode === "author") {
    Object.assign(atlas, authorHooks);
  } else {
    Object.assign(atlas, territoryHooks);
    // The fill is one control whichever module owns its buckets.
    atlas.paletteOf = () => (trafficMode() ? mapPalette(trafficMode()) : territoryPalette());
    // The claim hover says what stands in a star; the traffic lines say who is
    // passing through it and whether anybody is shooting. Both, in that order.
    atlas.tipMarkup = (row) => territoryHooks.tipMarkup(row) + mapTrafficTipMarkup(row);
    atlas.onPick = (row) => {
      if (row) openEntity("system", row[MS_ID], "", row[MS_NAME] || "");
    };
    atlas.onOverlayPick = (token) => {
      const text = String(token || "");
      if (text.startsWith("fleet:")) {
        setTerritoryPinnedFleet(text.slice(6));
        openEntity("fleet", text.slice(6));
        return;
      }
      if (text.startsWith("base:")) { openEntity("base", text.slice(5)); return; }
      if (territoryHooks.onOverlayPick) territoryHooks.onOverlayPick(text);
    };
  }
  applyLabels();
}

// Whatever the inspector has open, ringed; your crews ringed beside it; and a
// fleet's route drawn under the stars.
function applyMarks() {
  const target = inspectorMapTarget();
  const rings = [];
  if (target && target.systemID) rings.push({ kind: "focus", systemID: target.systemID });
  // Where a pilot or a fleet is heading and where it is based, in the Fitting
  // map's colours: three facts that disagree constantly, so three rings.
  if (target && target.destinationSystemID && target.destinationSystemID !== target.systemID) {
    rings.push({ kind: "destination", systemID: target.destinationSystemID });
  }
  if (target && target.homeSystemID) rings.push({ kind: "home", systemID: target.homeSystemID });
  if (atlasMine && atlasMode === "layers") {
    for (const systemID of crewSystemIDs()) rings.push({ kind: "crew", systemID });
  }
  atlas.ownPilot = atlasMine || atlasMode === "author";
  atlas.setMarks({ route: (target && target.routeSystemIDs) || [], rings });
  // The open fleet is lit from the moment it opens, not from when its read lands.
  const open = inspectorCurrent();
  const openFleet = open && open.type === "fleet" ? open.id : "";
  setTerritoryPinnedFleet(openFleet);
  // Following ends the moment the inspector is showing something else: a camera
  // chasing a fleet nobody is looking at any more is a camera nobody can use.
  if (atlasFollow && openFleet !== atlasFollow) atlasFollow = "";
  if (atlasFollow && target && target.systemID) centre(target.systemID, FLEET_BADGE_SCALE + 0.2);
}

function centre(systemID, scale) {
  const index = mapIndexOf(systemID);
  if (index === null || !atlas.camera) {
    pendingCentre = { systemID, scale };
    return;
  }
  pendingCentre = null;
  atlas.centreOn(index, { scale: Math.max(atlas.camera.scale, scale) });
}

function init() {
  if (initialised) return;
  initialised = true;
  atlas.active = () => tab === "atlas";
  atlas.onZoomed = followZoom;
  onTerritoryMapChange(renderAtlas);
  applyMode();
  const overview = ATLAS_PRESETS[0];
  applyState(overview.state, overview.key);
}

/* The bit of the bar that follows the camera rather than the poll: which region
   you are over. Written into the node the bar already painted rather than
   repainting it, because a bar repainted every frame is a search box that loses
   its focus every frame. The wheel is the only zoom control, so the bar names no
   tier of its own. */
function followZoom(tier) {
  const bar = el("atlasbar");
  if (!bar) return;
  const where = bar.querySelector(".where");
  if (!where) return;
  const region = tier.key === "cluster" ? null : atlas.regionUnderCamera();
  where.textContent = region && region[MR_NAME] ? "over " + region[MR_NAME] : "";
}

// ---- reads ----

async function loadTerritoryRead() {
  try {
    const response = await fetch("api/territory", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    // A stopped server keeps the last report for the claim layers -- a claim is
    // decided at world build and does not stop being true when the server does --
    // but the tile wash is dropped, on map.js's rule for the holdings.
    if (answer && answer.online === false) { setMapHoldings(null); return; }
    markGood(answer && answer.serverTime);
    setTerritoryData(answer);
    setMapHoldings(answer);
  } catch (error) {
    setMapHoldings(null);
  }
}

async function loadCrews() {
  if (!atlasMine) { crews = null; return; }
  try {
    const response = await fetch("api/contracts", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    crews = await response.json();
    noteRead("api/contracts", crews);
  } catch (error) {
    // No crews rather than the last crews: a ring left on a system a crew has
    // flown out of is a crew drawn where it is not.
    crews = null;
  }
}

function crewSystemIDs() {
  const out = new Set();
  for (const contract of (crews && crews.contracts) || []) {
    if (contract.isActive === false) continue;
    const system = contract.location && contract.location.currentSystem;
    const systemID = Number(system && system.id) || 0;
    if (systemID) out.add(systemID);
  }
  return [...out];
}

export async function pollAtlas() {
  init();
  await loadStarmap();
  await loadArt();
  if (atlasMode === "author") {
    // An editor is not a reader: the context and the document are read once and
    // every call after that does nothing, because re-reading would eat the edits.
    await pollAuthor();
    renderAtlas();
    setPulse();
    return;
  }
  await loadMapTraffic();
  if (trafficMode() === "fights") await loadMapConflicts();
  await loadTerritoryRead();
  await loadCrews();
  await pollTerritoryMap();
  renderAtlas();
  setPulse();
}

// ---- arriving and leaving ----

export function atlasArrive() {
  init();
  // The claim module is told it is on screen without reading on arrival: the
  // shell polls the tab straight after this, and that poll is the read.
  showTerritoryMap(atlasMode === "layers", { read: false });
  atlas.arrive();
  renderAtlas();
}

export function atlasLeave() {
  if (!initialised) return;
  // A replay nobody is watching is a timer repainting a hidden stage.
  stopReplay();
  showTerritoryMap(false);
}

// ---- Author mode ----

export function atlasEnterAuthoring() {
  init();
  if (atlasMode === "author") return;
  atlasMode = "author";
  exitRefused = false;
  stopReplay();
  showTerritoryMap(false);
  applyMode();
  renderAtlas();
  if (!frozen) pollAtlas();
}

// Leaving with unsaved edits asks first, and a page that cannot ask -- no
// `confirm`, as under test -- refuses rather than throwing the work away.
export function atlasExitAuthoring() {
  if (atlasMode !== "author") return true;
  if (authorDirty()) {
    const ask = globalThis.confirm;
    const agreed = typeof ask === "function"
      ? Boolean(ask("Leave Author mode? The unsaved edits to startingMap.json will be discarded."))
      : false;
    if (!agreed) {
      exitRefused = true;
      renderAtlas();
      return false;
    }
    authorDiscard();
  }
  atlasMode = "layers";
  exitRefused = false;
  applyMode();
  showTerritoryMap(tab === "atlas", { read: false });
  renderAtlas();
  if (!frozen) pollAtlas();
  return true;
}

// ---- from the inspector ----

// Called by the inspector every time it draws, from a function body, so the
// import cycle between the two never meets a half-evaluated module.
export function atlasInspectorChanged() {
  init();
  // Only while the Atlas is showing: the inspector redraws on every poll, and a
  // hidden stage has nothing to ring. Arriving applies the marks again.
  if (tab === "atlas") applyMarks();
}

export function atlasShowTarget() {
  init();
  const target = inspectorMapTarget();
  if (!target || !target.systemID) return;
  if (tab !== "atlas") selectTab("atlas");
  centre(target.systemID, target.type === "fleet" ? FLEET_BADGE_SCALE + 0.2 : MAP_TIERS[2].scale);
  applyMarks();
}

// Follow a fleet: re-centre each time the inspector's own read of it lands. That
// read is already one request per poll, so following adds none.
export function atlasFollowFleet(flightID) {
  init();
  atlasFollow = String(flightID || "");
  atlasShowTarget();
}

// A corporation's claim and bases, on the stage.
export function atlasPaintCorp(corporationID) {
  init();
  if (tab !== "atlas") selectTab("atlas");
  if (atlasMode === "author") return Promise.resolve();
  atlasPreset = "";
  return applyTerritoryMapState({ pick: "corp:" + corporationID, claims: true, bases: true });
}

// A faction's corporations' claims and bases, as the scope picker's faction
// option draws them: the union of its corporations, which is all a faction is.
export function atlasPaintFaction(factionID) {
  init();
  if (tab !== "atlas") selectTab("atlas");
  if (atlasMode === "author") return Promise.resolve();
  atlasPreset = "";
  return applyTerritoryMapState({ pick: "faction:" + factionID, claims: true, bases: true });
}

// Population's "Show on Atlas": the matched set as the live population fill,
// for the role it is filtered to where the Atlas has a fill for that role, and
// scoped to its corporation when it is filtered to one.
export function atlasShowPopulation({ role = "", corporationID = 0 } = {}) {
  init();
  if (tab !== "atlas") selectTab("atlas");
  if (atlasMode === "author") return Promise.resolve();
  const wanted = "role:" + (role || "pilots");
  atlasFill = FILL_KEYS.has(wanted) ? wanted : "role:pilots";
  atlasPreset = "";
  const options = fillOptions(atlasFill);
  return applyTerritoryMapState({
    fill: options.fill,
    colour: options.colour,
    ...(corporationID ? { pick: "corp:" + corporationID } : {}),
  }).then(renderAtlas);
}

// Centre on one system from a view that already knows where it is, without
// waiting on the inspector's read of whatever it opened.
export function atlasCentreOn(systemID) {
  init();
  if (!Number(systemID)) return;
  if (tab !== "atlas") selectTab("atlas");
  centre(Number(systemID), MAP_TIERS[2].scale);
  applyMarks();
}

// ---- drawing ----

// The scope a select cannot link: the picked faction or corporation, opened in
// the inspector from under the picker.
function scopeEntityLink() {
  const scope = territoryScopeEntity();
  return scope
    ? '<div class="lyrnote">' + entLink(scope.type, scope.id, "Open " + scope.label) + "</div>"
    : "";
}

function swatch(kind) {
  const cls = { claim: "sw-claim", base: "sw-base", fleet: "sw-fleet", ore: "sw-ore",
    heat: "sw-heat", mine: "sw-mine", pip: "sw-pip" }[kind];
  return cls ? '<span class="sw ' + cls + '"></span>' : '<span class="sw"></span>';
}

/* The fleet-type filter, under the Fleets layer and its two sub-switches. It is
   also the fleet key: each row wears the glyph that kind's badges wear, under
   the current marker. Offered while anything draws fleets; the count is every
   fleet of that kind the walk holds, shown or not. */
function kindRows() {
  if (!layerOn("fleets") && !layerOn("flow")) return "";
  return '<div class="kinds" role="group" aria-label="Fleet types">' + territoryFleetKinds().map((row) =>
    '<button type="button" class="lyr sub kind" data-atlaskind="' + esc(row.kind) + '" aria-pressed="' +
    row.shown + '"><span class="cb"></span>' + row.glyph + "<span>" + esc(row.label) + "</span>" +
    (row.count ? '<span class="r">' + Number(row.count).toLocaleString() + "</span>" : "") +
    "</button>").join("") + "</div>";
}

function renderLayers() {
  const counts = territoryLayerCounts();
  const users = atlasUserPresets();
  const presetButton = (key, label) => '<button type="button" data-atlaspreset="' + esc(key) + '"' +
    (atlasPreset === key ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">" +
    esc(label) + "</button>";
  const fillSelect = '<select class="sel" id="atlasfill">' + FILLS.map(([group, rows]) =>
    '<optgroup label="' + esc(group) + '">' + rows.map(([value, label]) =>
      '<option value="' + value + '"' + (atlasFill === value ? " selected" : "") + ">" +
      esc(label) + "</option>").join("") + "</optgroup>").join("") + "</select>";
  const namesSelect = '<select class="sel" id="atlasnames">' + NAMES.map(([value, label]) =>
    '<option value="' + value + '"' + (atlasNames === value ? " selected" : "") + ">" +
    esc(label) + "</option>").join("") + "</select>";
  const styles = territoryIconStyles();
  const badges = territoryBadgeSettings();

  paint(el("atlaslayers"),
    '<div class="grp"><div class="h">Presets</div>' +
      '<div class="presets">' + ATLAS_PRESETS.map((entry) => presetButton(entry.key, entry.label)).join("") +
        users.map((entry, index) => '<span class="upreset">' + presetButton("user:" + index, entry.name) +
          '<button type="button" class="x" data-atlaspresetdel="' + index + '" title="Forget ' +
          esc(entry.name) + '">&times;</button></span>').join("") +
      "</div>" +
      '<div class="presave"><input type="text" id="atlaspresetname" placeholder="Name this view" ' +
        'autocomplete="off" spellcheck="false" aria-label="Name for a saved view">' +
        '<button type="button" data-atlaspresetsave="1">Save view</button></div>' +
    "</div>" +
    '<div class="grp"><div class="h">Scope</div>' +
      '<select class="sel" id="atlasscope" aria-label="Whose claim">' + territoryScopeOptions() + "</select>" +
      scopeEntityLink() +
    "</div>" +
    '<div class="grp"><div class="h">Stars</div>' +
      '<label class="lyrsel"><span>Fill</span>' + fillSelect + "</label>" +
      '<label class="lyrsel"><span>Names</span>' + namesSelect + "</label>" +
    "</div>" +
    '<div class="grp"><div class="h">Layers</div>' +
      LAYERS.map((row) => {
        const on = layerOn(row.key);
        const count = row.count ? counts[row.count] : null;
        return '<button type="button" class="lyr' + (row.sub ? " sub" : "") + '" data-atlaslayer="' +
          row.key + '" aria-pressed="' + on + '"><span class="cb"></span>' +
          (row.sub ? "" : swatch(row.swatch)) + "<span>" + row.label + "</span>" +
          (count ? '<span class="r">' + Number(count).toLocaleString() + "</span>" : "") + "</button>" +
          (row.key === "flow" ? kindRows() : "");
      }).join("") +
    "</div>" +
    '<div class="grp"><div class="h">Fleet badges</div>' +
      (styles.length
        ? '<label class="lyrsel"><span>Marker</span><select class="sel" id="atlasicons">' +
          styles.map(([value, label]) => '<option value="' + value + '"' +
            (badges.icons === value ? " selected" : "") + ">" + esc(label) + "</option>").join("") +
          "</select></label>"
        : "") +
      '<label class="lyrsel"><span>Corner</span><select class="sel" id="atlascorner">' +
        '<option value="count"' + (badges.corner === "tier" ? "" : " selected") + ">Ship count</option>" +
        '<option value="tier"' + (badges.corner === "tier" ? " selected" : "") + ">Tier I&ndash;IV</option>" +
      "</select></label>" +
    "</div>" + sitesGroup(),
    renderLayers);
}

// ---- ice and gas sites ----
//
// Where testers can find a site without visiting systems until one spawns. A
// gas group nobody has visited lists the system its site will appear in.

async function loadSites() {
  sitesLoading = true;
  renderLayers();
  try {
    const response = await fetch("api/resource-sites", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    sites = await response.json();
    noteRead("api/resource-sites", sites);
  } catch (error) {
    sites = { available: false, error: "Could not read the site list: " + error.message };
  }
  sitesLoading = false;
  renderLayers();
}

function siteText(row) {
  const now = Date.now() + clockSkewMs;
  const amount = (row) => Number(row.remaining || 0).toLocaleString() + " / " +
    Number(row.original || 0).toLocaleString() + " units";
  if (row.kind === "curse") {
    return row.live + " of " + row.sites + " ore sites live" + (row.live ? " &middot; " + amount(row) : "") +
      (row.minedOut ? " &middot; " + row.minedOut + " mined out" : "") +
      (row.nextRenewAtMs ? " &middot; next renews in " + esc(duration(Math.max(0, row.nextRenewAtMs - now))) : "");
  }
  if (row.kind === "ice") {
    return esc((row.types || []).join(", ") || "ice") + " &middot; " + (row.active
      ? row.active + " belt" + (row.active === 1 ? "" : "s") + " live"
      : "belts appear when a ship enters");
  }
  if (row.state === "not_spawned") return "gas site appears when a ship enters";
  const types = esc((row.types || []).join(", ") || "gas");
  if (["completed", "failed", "despawned"].includes(row.state)) {
    return esc(row.siteName || "Gas site") + " &middot; " + types + " &middot; depleted" +
      (row.respawnAtMs ? "; a new site in its group after " + esc(duration(Math.max(0, row.respawnAtMs - now))) : "");
  }
  return esc(row.siteName || "Gas site") + " &middot; " + types + " &middot; " + amount(row) + " &middot; " +
    (row.defended ? "defended" : "undefended");
}

function sitesGroup() {
  const head = '<div class="grp atlassites"><div class="h">Ice &amp; gas sites</div>';
  if (!sitesOpen) {
    return head + '<button type="button" class="lyr" data-atlassites="open"><span>Show where sites are</span></button></div>';
  }
  const refresh = '<button type="button" class="lyr sub" data-atlassites="refresh"><span>Read again</span></button>' +
    '<button type="button" class="lyr sub" data-atlassites="close"><span>Hide list</span></button>';
  if (!sites) return head + '<div class="empty">' + (sitesLoading ? "Reading sites&hellip;" : "No site list yet.") + "</div>" + refresh + "</div>";
  if (sites.online === false || sites.available === false) {
    return head + '<div class="empty">' + esc(sites.error || "The site list needs the running server.") + "</div>" + refresh + "</div>";
  }
  const rows = [...(sites.gas || []), ...(sites.ice || []), ...(sites.curse || [])];
  const bands = [...new Set(rows.map((row) => row.band).filter(Boolean))].sort();
  const types = [...new Set(rows.filter((row) => siteFilter.kind === "all" || row.kind === siteFilter.kind)
    .flatMap((row) => row.types || []))].sort();
  if (siteFilter.type && !types.includes(siteFilter.type)) siteFilter.type = "";
  const shown = rows.filter((row) => (siteFilter.kind === "all" || row.kind === siteFilter.kind) &&
    (!siteFilter.band || row.band === siteFilter.band) &&
    (!siteFilter.type || (row.types || []).includes(siteFilter.type)) &&
    (siteFilter.spawned === "all" || row.state !== "not_spawned"));
  const select = (id, label, value, options) => '<label class="lyrsel"><span>' + label + '</span><select class="sel" id="' +
    id + '">' + options.map(([key, text]) => '<option value="' + esc(key) + '"' + (value === key ? " selected" : "") +
    ">" + esc(text) + "</option>").join("") + "</select></label>";
  const counts = sites.counts || {};
  return head +
    '<div class="note">' + Number(counts.gasLive || 0).toLocaleString() + " gas live &middot; " +
      Number(counts.gasNotSpawned || 0).toLocaleString() + " gas not spawned &middot; " +
      Number(counts.iceSystemsActive || 0).toLocaleString() + " of " + Number(counts.iceSystems || 0).toLocaleString() +
      " ice systems live" + (sites.curse ? " &middot; " + Number(counts.curseSitesLive || 0).toLocaleString() + " of " +
      Number(counts.curseSites || 0).toLocaleString() + " Curse ore sites live" : "") + "</div>" +
    select("atlassitekind", "Kind", siteFilter.kind, [["all", "All kinds"], ["gas", "Gas"], ["ice", "Ice"], ["curse", "Curse ore"]]) +
    select("atlassiteband", "Band", siteFilter.band, [["", "Any band"], ...bands.map((band) => [band, band])]) +
    select("atlassitetype", "Type", siteFilter.type, [["", "Any type"], ...types.map((type) => [type, type])]) +
    select("atlassitespawned", "Show", siteFilter.spawned, [["all", "Spawned and not yet"], ["spawned", "Spawned only"]]) +
    '<div class="sitelist">' + shown.slice(0, SITE_ROW_LIMIT).map((row) =>
      '<button type="button" class="siterow" data-atlassite="' + esc(row.systemID) + '" title="Centre the map on ' +
      esc(row.systemName) + '"><b>' + esc(row.systemName) + '</b> <span class="muted">' + esc(row.band || "") + " " +
      esc(row.kind) + "</span><span>" + siteText(row) + "</span></button>").join("") +
    (shown.length ? "" : '<div class="empty">No site matches these filters.</div>') +
    (shown.length > SITE_ROW_LIMIT ? '<div class="note">Showing ' + SITE_ROW_LIMIT + " of " +
      shown.length.toLocaleString() + "; narrow it with the filters.</div>" : "") + "</div>" +
    (sites.note ? '<div class="note">' + esc(sites.note) + "</div>" : "") + refresh + "</div>";
}

function renderBar() {
  const author = atlasMode === "author";
  paint(el("atlasbar"),
    "<h2>New Eden</h2>" +
    '<span class="where"></span>' +
    '<span class="mapfind">' +
      '<input type="search" id="atlasq" placeholder="Find a system" ' +
        'autocomplete="off" spellcheck="false" aria-label="Find a solar system">' +
      '<span id="atlashits">' + atlas.renderHits() + "</span>" +
    "</span>" +
    '<label><input type="checkbox" id="atlasjumps"' + (atlas.jumps ? " checked" : "") + "> Gates</label>" +
    '<span class="grow"></span>' +
    '<button class="frz" data-maphome="1">My pilot</button>' +
    '<button type="button" class="frz atlasauth" data-atlasauthor="1" aria-pressed="' + author + '"' +
      (author ? " disabled" : "") + ' title="Paint the hand-authored starting map">Author</button>' +
    (author ? "" : territoryStatusLine() + mapTrafficStatus({ fights: trafficMode() === "fights" })),
    renderBar);
  if (atlas.camera) followZoom(atlas.tier());
}

function renderAlerts() {
  const lines = [];
  if (starmapProblem()) lines.push('<div class="errbox">' + esc(starmapProblem()) + "</div>");
  else if (starmapReady() && !starmapNamed()) {
    lines.push('<div class="errbox">names.json is missing, so the stars have no names. ' +
      "Run: node build_names.js names.json</div>");
  } else if (atlasMode === "layers" && mapTrafficProblem()) {
    lines.push('<div class="empty">' + esc(mapTrafficProblem()) + "</div>");
  }
  if (exitRefused && atlasMode === "author") {
    lines.push('<div class="errbox">Still authoring: leaving would discard the unsaved edits. ' +
      "Save them first, or confirm the discard when asked.</div>");
  }
  paint(el("atlasalerts"), lines.join(""));
}

export function renderAtlas() {
  init();
  const author = atlasMode === "author";
  const frame = el("atlas");
  if (frame) frame.classList.toggle("authoring", author);
  el("atlaslayers").hidden = author;
  el("atlasauthor").hidden = !author;
  el("atlassave").hidden = !author;
  // The time bar is the heat layer's clock, and Author mode has no heat.
  el("atlastime").hidden = author;
  if (!author) renderTimebar();
  renderAlerts();
  renderBar();
  applyMarks();
  if (author) {
    renderAuthor();
  } else {
    renderLayers();
    renderTerritoryMap();
    atlas.renderKey();
  }
  atlas.measure();
  if (!atlas.camera) atlas.fit();
  if (pendingCentre && starmapReady() && atlas.camera) centre(pendingCentre.systemID, pendingCentre.scale);
  atlas.schedule();
}

// ---- interaction ----
//
// Bound once at import to the containers, never to the controls inside them:
// each is repainted whole, so a handler on a button is a handler on a node that
// stopped existing between two polls. Every handler starts with `init()` for the
// same reason every export does.

function edited() {
  atlasPreset = "";
}

el("atlaslayers").addEventListener("click", (event) => {
  init();
  const preset = event.target.closest("button[data-atlaspreset]");
  if (preset) { applyAtlasPreset(preset.dataset.atlaspreset); return; }
  const forget = event.target.closest("button[data-atlaspresetdel]");
  if (forget) {
    const list = atlasUserPresets();
    list.splice(Number(forget.dataset.atlaspresetdel) || 0, 1);
    writeUserPresets(list);
    if (atlasPreset.startsWith("user:")) atlasPreset = "";
    renderLayers();
    return;
  }
  if (event.target.closest("button[data-atlaspresetsave]")) {
    const box = el("atlaspresetname");
    const name = String((box && box.value) || "").trim() || "View " + (atlasUserPresets().length + 1);
    const list = atlasUserPresets().filter((entry) => entry.name !== name);
    list.push({ name, state: currentState() });
    writeUserPresets(list);
    if (box) box.value = "";
    atlasPreset = "user:" + (list.length - 1);
    renderLayers();
    return;
  }
  const siteControl = event.target.closest("button[data-atlassites]");
  if (siteControl) {
    const action = siteControl.dataset.atlassites;
    sitesOpen = action !== "close";
    if (sitesOpen) loadSites(); else renderLayers();
    return;
  }
  const site = event.target.closest("button[data-atlassite]");
  if (site) {
    const systemID = Number(site.dataset.atlassite) || 0;
    if (systemID) { atlasCentreOn(systemID); openEntity("system", systemID); }
    return;
  }
  // A remembered setting, not a view: the preset stays lit.
  const kind = event.target.closest("button[data-atlaskind]");
  if (kind) {
    const key = kind.dataset.atlaskind;
    setTerritoryFleetKind(key, !territoryFleetKinds().find((row) => row.kind === key)?.shown);
    return;
  }
  const layer = event.target.closest("button[data-atlaslayer]");
  if (!layer) return;
  edited();
  const key = layer.dataset.atlaslayer;
  if (key === "mine") {
    atlasMine = !atlasMine;
    if (!atlasMine) crews = null;
    renderAtlas();
    if (atlasMine) loadCrews().then(renderAtlas);
    return;
  }
  toggleTerritoryLayer(key);
});

el("atlaslayers").addEventListener("input", (event) => {
  init();
  const id = event.target.id;
  const value = event.target.value;
  if (id === "atlasscope") { edited(); setTerritoryMapOption("pick", value); return; }
  // The site list's filters are its own, not part of a view.
  const siteKey = { atlassitekind: "kind", atlassiteband: "band", atlassitetype: "type", atlassitespawned: "spawned" }[id];
  if (siteKey) { siteFilter[siteKey] = value; renderLayers(); return; }
  if (id === "atlasfill") {
    edited();
    atlasFill = FILL_KEYS.has(value) ? value : "security";
    const options = fillOptions(atlasFill);
    setTerritoryMapOption("fill", options.fill);
    setTerritoryMapOption("colour", options.colour);
    // The fights fill is the one snapshot fill with a read of its own.
    if (trafficMode() === "fights") loadMapConflicts().then(renderAtlas);
    renderAtlas();
    return;
  }
  if (id === "atlasnames") {
    edited();
    atlasNames = NAMES.some(([key]) => key === value) ? value : "stock";
    applyLabels();
    setTerritoryMapOption("names", atlasNames === "stock" ? "none" : atlasNames);
    return;
  }
  // The badge settings are remembered, not part of a view, so neither un-lights
  // the preset.
  if (id === "atlasicons") { setTerritoryMapOption("icons", value); return; }
  if (id === "atlascorner") {
    if ((value === "tier") !== territoryLayerOn("tier")) toggleTerritoryLayer("tier");
  }
});

el("atlasbar").addEventListener("click", (event) => {
  init();
  if (event.target.closest("button[data-atlasauthor]")) { atlasEnterAuthoring(); return; }
  // A search hit is a system, so it opens there as well as pinning the star.
  const hit = event.target.closest("button[data-mapjump]");
  if (hit && atlasMode === "layers") {
    const star = mapSystems()[Number(hit.dataset.mapjump)];
    if (star) openEntity("system", star[MS_ID], "", star[MS_NAME] || "");
  }
  if (atlas.handleBarClick(event)) renderBar();
});

el("atlasbar").addEventListener("input", (event) => {
  init();
  atlas.handleBarInput(event);
});

el("atlassave").addEventListener("click", (event) => {
  if (event.target.closest("button[data-atlasexit]")) atlasExitAuthoring();
});
