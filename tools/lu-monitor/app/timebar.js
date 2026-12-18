// ---- the Atlas's time bar and replay ----
// Under the stage: the activity window the server ages its heat over, with
// every event the feed holds plotted across it as a tick, a scrubber over the
// window and a play/pause button that plays the window's heat back to now.
//
// The replay runs here, over the feed's records, and recomputes heat the way the
// server does -- each event's published weight, halved every published
// half-life -- so it reads the numbers the server sent rather than inventing a
// decay of its own. Two things it cannot do, and says: positions are not
// recorded, so nothing moves; and sightings and threat reports are not in the
// feed, so the replayed heat is losses and hunts only and runs cooler than the
// live layer's.
//
// A tick is a door: hovering it says what happened, when, where and to whom,
// and clicking it opens the event's subject in the inspector and flies the
// stage to its system.

import { duration, el, esc, paint } from "./core.js";
import { FEED_KINDS, feedEvents, refName } from "./feed.js";
import {
  setTerritoryHeatOverride, territoryActivitySettings, territoryLayerOn, toggleTerritoryLayer,
} from "./territoryMap.js";
import { atlasCentreOn } from "./atlas.js";
import { openEntity } from "./inspector.js";

const REPLAY_WALL_MS = 24_000;
const FRAME_MS = 200;
const MAX_TICKS = 400;

export let replayAtMs = 0;     // the replayed moment, 0 while live
export let replayPlaying = false;
let playFromMs = 0;            // where the current run of play started, in replayed time
let playStartedAt = 0;         // and when, in wall time
let replayTimer = 0;
let dragging = false;
let hoverKey = "";             // the tick under the pointer, by event key

const systemOf = (event) => {
  const ref = (event.refs || []).find((entry) => entry.type === "system" && entry.id);
  return ref ? Number(ref.id) || 0 : 0;
};

// Heat per system at `atMs`, from the feed's losses and hunts. A hunt is counted
// once, at its first ledger step, which is where the server counts it: at the
// hunt's start, in the system it was declared on.
export function replayHeatAt(atMs, events, settings) {
  if (!settings || !settings.halfLifeMs) return [];
  const floor = atMs - (settings.windowMs || Infinity);
  const firstStep = new Map();
  for (const event of events) {
    if (event.kind !== "hunt") continue;
    const hunt = (event.refs || []).find((ref) => ref.type === "hunt");
    const key = hunt ? hunt.id : event.key;
    if (!firstStep.has(key) || firstStep.get(key).atMs > event.atMs) firstStep.set(key, event);
  }
  const counted = new Set(firstStep.values());
  const areas = new Map();
  for (const event of events) {
    if (event.kind === "hunt" && !counted.has(event)) continue;
    const weight = Number((settings.eventWeights || {})[event.kind]) || 0;
    if (!weight || event.atMs > atMs || event.atMs < floor) continue;
    const systemID = systemOf(event);
    if (!systemID) continue;
    const area = areas.get(systemID) || { systemID, weight: 0 };
    area.weight += weight * Math.pow(0.5, (atMs - event.atMs) / settings.halfLifeMs);
    areas.set(systemID, area);
  }
  return [...areas.values()];
}

// One frame of the replay, at `atMs`. Exported so a test can step it without a
// timer.
export function replayStep(atMs) {
  replayAtMs = atMs;
  setTerritoryHeatOverride(replayHeatAt(atMs, feedEvents(), territoryActivitySettings()));
  renderTimebar();
}

// The halos are the heat layer's, so a replay with the layer off would play to
// an empty stage.
function heatOn() {
  if (!territoryLayerOn("heat")) toggleTerritoryLayer("heat");
}

function clearTimer() {
  if (replayTimer) clearInterval(replayTimer);
  replayTimer = 0;
}

// Play from where the head is, or from the window's start when live or at the
// end. Reaching now is the end of the replay: the stage goes back to live.
export function playReplay() {
  const settings = territoryActivitySettings();
  if (!settings) return false;
  clearTimer();
  heatOn();
  const start = Date.now() - settings.windowMs;
  const from = replayAtMs && replayAtMs < Date.now() - FRAME_MS ? Math.max(start, replayAtMs) : start;
  playFromMs = from;
  playStartedAt = Date.now();
  replayPlaying = true;
  replayStep(from);
  replayTimer = setInterval(() => {
    const at = playFromMs + ((Date.now() - playStartedAt) / REPLAY_WALL_MS) * settings.windowMs;
    if (at >= Date.now()) { stopReplay(); return; }
    replayStep(at);
  }, FRAME_MS);
  return true;
}

// Kept for a caller that means "from the top".
export function startReplay() {
  stopReplay();
  return playReplay();
}

// Hold the head where it is. The heat stays at the replayed moment.
export function pauseReplay() {
  clearTimer();
  if (!replayPlaying) return;
  replayPlaying = false;
  renderTimebar();
}

// Put the head at `atMs`, paused: what dragging and clicking the track do.
export function seekReplay(atMs) {
  const settings = territoryActivitySettings();
  if (!settings) return false;
  clearTimer();
  replayPlaying = false;
  heatOn();
  const now = Date.now();
  replayStep(Math.max(now - settings.windowMs, Math.min(now - 1, atMs)));
  return true;
}

// Back to live: the server's heat, no head.
export function stopReplay() {
  clearTimer();
  replayPlaying = false;
  dragging = false;
  if (!replayAtMs) return;
  replayAtMs = 0;
  setTerritoryHeatOverride(null);
  renderTimebar();
}

function clock(atMs) {
  const date = new Date(atMs);
  const pad = (n) => String(n).padStart(2, "0");
  return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

// The events inside the window, newest first as the feed holds them, capped.
function ticksIn(start, now) {
  return feedEvents().filter((event) => event.atMs >= start && event.atMs <= now).slice(0, MAX_TICKS);
}

const eventByKey = (key) => feedEvents().find((event) => event.key === key) || null;

// What the hover card says: the kind, the time, the system and everyone named.
export function tickCardMarkup(event) {
  const refs = event.refs || [];
  const system = refs.find((ref) => ref.type === "system" && ref.id);
  const named = refs.filter((ref) => ref.type !== "system" && (ref.name || ref.id))
    .map((ref) => refName(ref));
  return '<b>' + esc(FEED_KINDS[event.kind] || event.kind) + "</b> " + esc(clock(event.atMs)) +
    (system ? " &middot; " + esc(refName(system)) : "") +
    (named.length ? '<div class="who">' + named.map(esc).join(", ") + "</div>" : "");
}

// The event's subject: its sentence's first named entity, which is who the
// feed's line is about. The system when nothing else is named.
function subjectOf(event) {
  const refs = (event.refs || []).filter((ref) => ref.id !== null && ref.id !== undefined && ref.id !== "");
  return refs.find((ref) => ref.type !== "system") || refs[0] || null;
}

export function openTick(key) {
  const event = eventByKey(key);
  if (!event) return false;
  const subject = subjectOf(event);
  if (subject) openEntity(subject.type, subject.id, "", subject.name || "");
  const systemID = systemOf(event);
  if (systemID) atlasCentreOn(systemID);
  return true;
}

export function renderTimebar() {
  const node = el("atlastime");
  if (!node) return;
  const settings = territoryActivitySettings();
  if (!settings) {
    paint(node, '<span class="muted">Activity window</span> <span class="muted">waiting for the first ' +
      "territory read, which publishes the window, the weights and the half-life</span>" +
      '<button type="button" class="frz" disabled>Play</button>');
    return;
  }
  const now = Date.now();
  const start = now - settings.windowMs;
  const ticks = ticksIn(start, now);
  const at = (atMs) => Math.max(0, Math.min(100, ((atMs - start) / settings.windowMs) * 100)).toFixed(2);
  const hovered = hoverKey ? ticks.find((event) => event.key === hoverKey) : null;
  const replaying = replayAtMs > 0;
  paint(node,
    '<button type="button" class="frz play" data-replay="' + (replayPlaying ? "pause" : "play") + '" title="' +
      (replayPlaying ? "Pause the replay" : "Play the window's activity back") + '">' +
      (replayPlaying ? "&#10074;&#10074; Pause" : "&#9654; Play") + "</button>" +
    '<span class="muted">Activity window</span> <b>' + esc(duration(settings.windowMs)) + "</b>" +
    ' <span class="muted">&middot; half-life ' + esc(duration(settings.halfLifeMs)) + "</span>" +
    '<div class="scrub" data-scrub="1" title="Drag to replay"><div class="track"></div>' +
      ticks.map((event) => '<span class="ev k-' + esc(event.kind) + (event.key === hoverKey ? " on" : "") +
        '" data-tick="' + esc(event.key) + '" style="left:' + at(event.atMs) + '%"></span>').join("") +
      (replaying ? '<span class="head" style="left:' + at(replayAtMs) + '%"></span>' : "") +
      (hovered ? '<div class="tcard" style="left:' + at(hovered.atMs) + '%">' + tickCardMarkup(hovered) + "</div>" : "") +
    "</div>" +
    '<span class="muted">' + (replaying ? "replaying " + esc(clock(replayAtMs)) : "now") + "</span>" +
    (replaying ? '<button type="button" class="frz" data-replay="live">Live</button>' : "") +
    '<span class="tnote">' + ticks.length + " events. Positions are not recorded, so only activity replays: " +
      "losses and hunts from the feed. Sightings and threat reports are not in it, so replayed heat runs " +
      "cooler than the live layer.</span>");
}

// ---- interaction ----
//
// Bound once to the bar, which is repainted whole. A drag follows the pointer on
// the document rather than on the track, because the track is replaced by every
// frame the drag itself paints.

const closestOf = (event, selector) => (event.target && typeof event.target.closest === "function"
  ? event.target.closest(selector) : null);

function seekToPointer(event) {
  const settings = territoryActivitySettings();
  const scrub = el("atlastime").querySelector(".scrub");
  if (!settings || !scrub || typeof scrub.getBoundingClientRect !== "function") return;
  const rect = scrub.getBoundingClientRect();
  if (!rect.width) return;
  const share = Math.max(0, Math.min(1, (Number(event.clientX) - rect.left) / rect.width));
  seekReplay(Date.now() - settings.windowMs + share * settings.windowMs);
}

el("atlastime").addEventListener("click", (event) => {
  const tick = closestOf(event, "[data-tick]");
  if (tick) { openTick(tick.dataset.tick); return; }
  const button = closestOf(event, "[data-replay]");
  if (!button) return;
  const what = button.dataset.replay;
  if (what === "pause") pauseReplay();
  else if (what === "live") stopReplay();
  else playReplay();
});

el("atlastime").addEventListener("pointerdown", (event) => {
  if (closestOf(event, "[data-tick]") || !closestOf(event, "[data-scrub]")) return;
  dragging = true;
  seekToPointer(event);
  if (typeof event.preventDefault === "function") event.preventDefault();
});

document.addEventListener("pointermove", (event) => {
  if (dragging) seekToPointer(event);
});

document.addEventListener("pointerup", () => { dragging = false; });

el("atlastime").addEventListener("mouseover", (event) => {
  const tick = closestOf(event, "[data-tick]");
  // A tick changes the card; a gap between ticks leaves it; anywhere off the
  // track takes it away.
  const key = tick ? String(tick.dataset.tick || "")
    : closestOf(event, "[data-scrub]") ? hoverKey : "";
  if (key === hoverKey) return;
  hoverKey = key;
  renderTimebar();
});

el("atlastime").addEventListener("mouseleave", () => {
  if (!hoverKey) return;
  hoverKey = "";
  renderTimebar();
});
