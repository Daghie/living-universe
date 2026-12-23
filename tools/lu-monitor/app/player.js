// ---- The player Monitor (b23 O6) ----
// The page the panel serves until somebody switches to Debug: the market, LU killmails, the star
// map and the four sandbox options, and nothing about what factions or AI pilots are doing.
//
// Self-contained on purpose: it imports no operator module (those read faction data and the
// operator page's shell), and it reads only the routes panel.js answers in player mode --
// api/player/*, api/map and api/mode. The server strips debug data from api/player/* on its own,
// so this page could not show it even if it asked.
//
// Cost: only the open view polls. Market every 15 s, Killmails every 30 s, the options when
// opened and after a save; the star map once per page load. "Refresh now" reads the open view once.
//
// Layout A (#561, owner 18 Nov): top tabs, a status pill (server online, how old the read is), a
// status line under the tabs saying what the open view shows, and a "Debug mode" button that asks
// first in a box of the page's own.

import { mountStationView } from "./playerStation.js";
import { killKeyFromHash, showKillmail } from "./playerKillmail.js";
import { killHash, killTableHtml, topKillsHtml } from "./playerKills.js";
import { loadArt, thumb } from "./art.js";
import { mountTools } from "./playerTools.js";
import { mountFeatureSettings } from "./playerFeatures.js";
import { mountMarket, sinceText } from "./playerMarket.js";
import { neighboursFromMap } from "./playerJumps.js";

const KILLS_POLL_MS = 30_000;

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));

export const VIEWS = ["home", "market", "kills", "atlas", "sandbox"];
export let view = "home";

const VIEW_TITLE = { market: "Market", kills: "Killmails", atlas: "Atlas", sandbox: "Sandbox options" };
const POLL_TEXT = { market: "Updates every minute", kills: "Updates every 30 s", atlas: "",
  sandbox: "Read when opened and after a save" };

// ---------- formatting ----------
export function isk(value) {
  const number = Number(value) || 0;
  if (Math.abs(number) >= 1e9) return (number / 1e9).toFixed(2) + " B";
  if (Math.abs(number) >= 1e6) return (number / 1e6).toFixed(2) + " M";
  if (Math.abs(number) >= 1e3) return (number / 1e3).toFixed(1) + " K";
  return number.toFixed(2);
}

export function secCell(security) {
  if (security === null || security === undefined || !Number.isFinite(Number(security))) return "";
  const value = Number(security);
  const shown = Math.round(value * 10) / 10;
  const band = shown >= 0.5 ? "sec-hi" : shown > 0 ? "sec-lo" : "sec-null";
  return `<span class="${band}">${shown.toFixed(1)}</span>`;
}

function ago(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return seconds + " s ago";
  if (seconds < 5400) return Math.round(seconds / 60) + " min ago";
  if (seconds < 172800) return Math.round(seconds / 3600) + " h ago";
  return Math.round(seconds / 86400) + " d ago";
}

async function readJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  return { status: response.status, body };
}

// ---------- status pill and status line ----------
// The pill says whether the game server answered the last read and how old that read is; the line
// under the tabs says what the open view shows. Neither reads anything of its own.
let lastAnswer = null;
let lastReadAtMs = 0;

function noteRead(answer) {
  lastAnswer = answer;
  lastReadAtMs = Date.now();
}

export function statusHtml(answer, readAtMs, nowMs = Date.now()) {
  if (!answer) return '<span class="dot wait"></span>Connecting...';
  if (answer.online === false) return '<span class="dot off"></span>Server offline';
  return `<span class="dot"></span>Server online &middot; read ${esc(ago(Math.max(0, nowMs - readAtMs)))}`;
}

/** The status line's parts for the open view: `[text, ...]`, each shown after a dot. */
export function contextParts(which) {
  if (which === "kills" && killAnswer && killAnswer.available !== false && killAnswer.online !== false) {
    // Two windows (contract v1): grid kills are kept `retentionMs`, off-grid battles `offgrid.retentionMs`.
    const days = Math.round(n(killAnswer.retentionMs) / 86_400_000);
    const offDays = Math.round(n((killAnswer.offgrid || {}).retentionMs) / 86_400_000);
    const counts = killAnswer.counts;
    const window = days && offDays && offDays !== days ? `on grid last ${days} days, off grid last ${offDays} days`
      : days ? `last ${days} days` : "";
    return [window,
      counts ? `<b>${n(counts.grid).toLocaleString("en-US")}</b> on-grid kills` : `<b>${n(killAnswer.total).toLocaleString("en-US")}</b> kills`,
      counts ? `<b>${n(counts.offgrid).toLocaleString("en-US")}</b> virtual kills` : ""].filter(Boolean);
  }
  if (which === "atlas" && starmap) return [`<b>${n((starmap.systems || []).length).toLocaleString("en-US")}</b> systems`];
  if (which === "sandbox") return ["changes apply to everyone on this server"];
  return market ? market.context() : [];
}

// The landing page and the Atlas have no header, so they say the server's state in a bottom corner.
export function mapStatusHtml(answer) {
  if (!answer) return "Server Status: <b>...</b>";
  return answer.online === false ? 'Server Status: <b class="bad">OFFLINE</b>' : 'Server Status: <b class="good">ONLINE</b>';
}

// ---------- the character in the corner (Atlas menu, Market) ----------
let characterAtMs = 0;
let characters = [];   // everyone logged in, from the last read

// With more than one character logged in the corner opens a list (three rows, then it scrolls).
function drawCharMenu(list, currentID) {
  const menu = $("charmenu");
  const many = list.length > 1;
  $("charbox").classList.toggle("many", many);
  if (!many) { menu.hidden = true; menu.innerHTML = ""; return; }
  menu.innerHTML = list.map((c) => `<button type="button" role="option" data-char="${n(c.characterID)}" aria-selected="${n(c.characterID) === currentID}">` +
    `<img src="${esc(c.portraitUrl || "")}" alt="" width="38" height="38">${esc(c.characterName)}</button>`).join("");
}

async function chooseCharacter(characterID) {
  $("charmenu").hidden = true;
  // Only the portrait fades out, changes while hidden, then fades back in (the CSS holds the timing).
  $("charbox").classList.add("swap");
  const faded = new Promise((done) => setTimeout(done, 220));
  try {
    await readJson("api/player/character", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ characterID }) });
    await loadCharacter(true);
    if (market && market.characterChanged) market.characterChanged();
    await faded;
  } finally { $("charbox").classList.remove("swap"); }
}

export function characterHtml(answer) {
  const character = answer && answer.character;
  if (!character) return null;
  const wallet = Number.isFinite(Number(character.balance)) ? `WALLET: ${Math.round(Number(character.balance)).toLocaleString("en-US")} ISK` : "";
  return { name: String(character.characterName || ""), wallet, portrait: String(character.portraitUrl || "") };
}

export async function loadCharacter(force = false) {
  if (!force && Date.now() - characterAtMs < 60_000) return;
  characterAtMs = Date.now();
  let shown = null;
  let reason = "Game server off";
  $("charwallet").textContent = "Checking...";
  try {
    const answer = (await readJson("api/player/character")).body;
    shown = characterHtml(answer);
    characters = shown && Array.isArray(answer.characters) ? answer.characters : [];
    if (shown) shown.id = Number(answer.character.characterID) || 0;
    if (!shown) reason = answer && answer.online === false ? (/no such route/i.test(String(answer.error || "")) ? "Restart the game server" : "Game server off") : "No one is logged in";
  } catch (_error) { shown = null; }
  // Nobody to show: "Guest" with a Click to Login line (the tooltip says why); a click reads again.
  $("charbox").hidden = false;
  drawCharMenu(shown ? characters : [], shown ? shown.id : 0);
  $("charbox").classList.toggle("loggedout", !shown);
  $("charbox").title = shown ? "" : reason + ". Click to check again.";
  $("charname").textContent = shown ? shown.name : "Guest";
  $("charwallet").textContent = shown ? shown.wallet : "Click to Login";
  if (!shown) { $("charportrait").setAttribute("src", GUEST_PORTRAIT); return; }
  if (shown.portrait && $("charportrait").getAttribute("src") !== shown.portrait) $("charportrait").setAttribute("src", shown.portrait);
}

// The game's own placeholder portrait (the image server's default hi.jpg), shown while nobody is logged in.
const GUEST_PORTRAIT = "app/playerGuest.webp";

export function renderStatus() {
  $("status").innerHTML = statusHtml(lastAnswer, lastReadAtMs);
  // Written only on a change, so the pulsing dot is not restarted by the 5 s tick.
  const mapStatus = mapStatusHtml(lastAnswer);
  for (const id of ["homestatus", "mapstatus"]) if ($(id).innerHTML !== mapStatus) $(id).innerHTML = mapStatus;
  // The age of that answer, worded as in the other views' header; kept apart so it can change every tick.
  if (view === "market" && market) market.tick();
  if (view === "kills") $("krefreshage").textContent = killReadAtMs ? "Time since last refresh: " + sinceText(Date.now() - killReadAtMs) : "";
  const age = lastAnswer && lastAnswer.online !== false ? `&middot; read ${esc(ago(Math.max(0, Date.now() - lastReadAtMs)))}` : "";
  for (const id of ["homeage", "mapage"]) $(id).innerHTML = age;
  $("ctxtitle").innerHTML = esc(VIEW_TITLE[view] || "");
  $("ctxinfo").innerHTML = contextParts(view).map((part) => `<span class="sep">${part}</span>`).join("");
  $("ctxpoll").innerHTML = esc(POLL_TEXT[view] || "");
  $("refresh").hidden = view === "atlas";
}

function offlineText(body) {
  if (!body) return "No answer.";
  if (body.error === "PLAYER_MODE") return body.message || "Not available in the player Monitor.";
  return body.error || body.message || "The server is not running.";
}

// ---------- star map (shared by the market's region list and the Atlas) ----------
let starmap = null;
let starmapProblem = "";
let starmapLoading = null;

export function loadStarmap() {
  if (starmap || starmapLoading) return starmapLoading || Promise.resolve(starmap);
  starmapLoading = readJson("api/map").then(({ body }) => {
    if (!body || !Array.isArray(body.systems)) {
      starmapProblem = (body && body.message) || "The star map is not built on this install.";
    } else {
      starmap = body;
    }
    return starmap;
  }).catch((error) => {
    starmapProblem = "Cannot reach the panel server: " + error.message;
    return null;
  }).finally(() => { starmapLoading = null; });
  return starmapLoading;
}

// ---------- Market (#558 option A: playerMarket.js) ----------
let market = null;

function regionNameOf(regionID) {
  if (!starmap || !regionID) return "";
  const row = (starmap.regions || []).find((entry) => n(entry[0]) === regionID);
  return row && row[4] ? String(row[4]) : "";
}

// The Market starts when it is first opened, so the landing page reads none of it.
let marketStarted = false;

export async function pollMarket(force = false) {
  if (!market) return;
  if (!marketStarted) {
    marketStarted = true;
    await loadStarmap();
    market.regionsReady();
    return;
  }
  await market.poll(force);
}

// ---------- Killmails (#561: restyled, with on-grid kills and off-grid battles) ----------
// Player-versus-LU kills fought on a grid, and LU losses settled off grid (owner 18 Nov: shown like a
// real killmail, with the fit and the attackers). The filter is the server's (kind=...), so the
// pages and counts stay right; the search box narrows the rows on this page only.
// The table scrolls; the server answers 50 kills a page, and scrolling near the end asks for one more.
const KILL_PAGES_MAX = 20;
let killPages = 1;
let killSearch = "";
let killSort = "time";
let killDir = "desc";
let killSearchTimer = 0;
let killAnswer = null;
let killReadAtMs = 0;
let killKey = "";

export { killHash, killTableHtml };

// The region a system is in, from the star map (systems carry a region ID and, last, their name).
function regionOfSystem(systemName) {
  if (!starmap || !systemName) return "";
  const row = (starmap.systems || []).find((entry) => entry[6] === systemName);
  return row ? regionNameOf(n(row[4])) : "";
}

// The rows are redrawn only after a read, a sort or a search: the 5 s tick leaves them alone, so a focused
// row keeps its focus (b29 review).
function renderKills() {
  drawKillRows();
}

// A read (every 30 s) redraws the rows; a row or its ship link that had the keyboard focus gets it back
// (same kill, same kind of element), the way the search box keeps its own (b29 final review).
function focusedKillRow() {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const table = $("killtable");
  if (!active || !table || !table.contains || !table.contains(active) || !active.getAttribute) return null;
  const key = active.getAttribute("data-kill");
  return key ? { key, tag: String(active.tagName || "") } : null;
}

function restoreKillRowFocus(focused) {
  if (!focused) return;
  for (const node of $("killtable").querySelectorAll("[data-kill]")) {
    if (node.getAttribute("data-kill") === focused.key && String(node.tagName || "") === focused.tag) {
      if (node.focus) node.focus({ preventScroll: true });
      return;
    }
  }
}

function drawKillRows() {
  if (!killAnswer) { $("killnotes").innerHTML = "Reading killmails..."; $("killtable").innerHTML = ""; return; }
  if (killAnswer.online === false || killAnswer.ok === false) {
    $("killnotes").innerHTML = `<span class="bad">${esc(offlineText(killAnswer))}</span>`;
    $("killtable").innerHTML = "";
    $("killtop").innerHTML = "";
    return;
  }
  if (killAnswer.available === false) {
    $("killnotes").innerHTML = `<span class="bad">${esc(killAnswer.reason || "Killmails are not available.")}</span>`;
  } else {
    $("killnotes").innerHTML = "";
  }
  const rows = killAnswer.rows || [];
  const focused = focusedKillRow();
  $("killtop").innerHTML = topKillsHtml(killAnswer.top, (typeID) => thumb("kship", "render", typeID));
  $("killtable").innerHTML = killTableHtml(rows, { nowMs: n(killAnswer.serverTime) || Date.now(), sort: killSort, dir: killDir, searching: Boolean(killSearch.trim()), regionOf: regionOfSystem });
  restoreKillRowFocus(focused);
}

export async function pollKills(force = false) {
  const key = [killPages, killSort, killDir, killSearch.trim()].join(":");
  if (!force && killKey === key && killAnswer && Date.now() - killReadAtMs < KILLS_POLL_MS) return;
  killKey = key;
  try {
    const query = (killSort === "time" ? "" : "&sort=" + killSort) + (killDir === "asc" ? "&dir=asc" : "") +
      (killSearch.trim() ? "&q=" + encodeURIComponent(killSearch.trim()) : "");
    // The ship pictures and the region names come from the client art and the star map, read once.
    const [answers] = await Promise.all([
      Promise.all(Array.from({ length: killPages }, (_, page) => readJson("api/player/killmails?page=" + page + query))),
      loadArt().catch(() => null), loadStarmap()]);
    // The first page carries the top six and the totals; the rest add their rows.
    const first = answers[0].body;
    const body = first && first.rows
      ? { ...first, rows: answers.flatMap((answer, page) => (answer.body && answer.body.page === page ? answer.body.rows || [] : [])) }
      : first;
    // A slower, older search must not overwrite a newer one.
    if (key !== killKey) return;
    killAnswer = body;
  } catch (error) {
    killAnswer = { online: false, error: "Cannot reach the panel server: " + error.message };
  }
  killReadAtMs = Date.now();
  noteRead(killAnswer);
  if (view === "kills") { renderKills(); renderStatus(); }
}

// b26 #532: one killmail in place of the list; `#kill=<id>` (or `#killref=<ref>` for an off-grid
// battle) in the address, so Back returns. A bare number still means `kill=<number>`.
let openKillKey = "";

export function openKill(key) {
  openKillKey = /^\d+$/.test(String(key || "")) ? (n(key) ? "kill=" + n(key) : "") : String(key || "");
  $("killhead").hidden = Boolean(openKillKey);
  $("killlist").hidden = Boolean(openKillKey);
  $("killdetail").hidden = !openKillKey;
  if (!openKillKey) { $("killdetail").innerHTML = ""; return null; }
  return showKillmail($("killdetail"), openKillKey, { readJson });
}

function goKill(key) {
  if (typeof location !== "undefined" && "hash" in location) location.hash = key;
  openKill(key);
}

function followHash() {
  const key = typeof location !== "undefined" ? killKeyFromHash(location.hash) : "";
  if (key && view !== "kills") selectView("kills");
  // #531: an item link (#item=...) opens the Market view; the Market reads the rest.
  if (!key && typeof location !== "undefined" && /(^#|&)item=\d/.test(location.hash) && view !== "market") selectView("market");
  if (key !== openKillKey) openKill(key);
}

// ---------- Sandbox options ----------
let settingsAnswer = null;
let settingsDraft = {};
let settingsMessage = "";
let saving = false;

// The same range check the server makes, so a bad value is said before anything is sent. The
// server checks again and is the one that decides.
export function checkSettingInput(setting, text) {
  const raw = String(text ?? "").replace(/[\s,_]/g, "");
  if (!raw) return { error: "Enter a number." };
  const value = Number(raw);
  if (!Number.isFinite(value)) return { error: `${setting.label} takes a number.` };
  if (setting.integer && !Number.isInteger(value)) return { error: `${setting.label} takes a whole number.` };
  const minimum = setting.minimum ?? null, maximum = setting.maximum ?? null;
  const tooLow = minimum !== null && (setting.exclusiveMinimum ? value <= minimum : value < minimum);
  if (tooLow || (maximum !== null && value > maximum)) {
    return { error: `${setting.label} must be ${setting.allowed || "in range"}.` };
  }
  return { value };
}

function shownValue(setting, value) {
  return setting.unit === "ISK" ? Number(value).toLocaleString("en-US") + " ISK" : value + "x";
}

export function settingsHtml(answer) {
  return (answer.settings || []).map((setting) => {
    if (setting.control === "slider") {
      const value = Object.prototype.hasOwnProperty.call(settingsDraft, setting.id) ? settingsDraft[setting.id] : setting.value;
      const dirty = value !== setting.value;
      const min = setting.minimum ?? 0.5;
      const max = setting.maximum ?? 10;
      const step = setting.step ?? 0.5;
      const shown = shownValue(setting, value);
      const disabled = setting.locked ? " disabled" : "";
      return `<div class="setting panel${setting.locked ? " locked" : ""}"><h3><label for="set-${esc(setting.id)}">${esc(setting.label)}</label>` +
        `<output class="now" id="set-val-${esc(setting.id)}" for="set-${esc(setting.id)}">${esc(shown)}</output></h3>` +
        `<div class="note">${esc(setting.note)}</div><div class="note">Allowed: ${esc(setting.allowed || "")}</div>` +
        (setting.locked ? '<div class="note bad">Fixed by the server\'s start-up settings; it cannot be changed here.</div>' : "") +
        `<div class="row slider-row"><span class="sbound">${esc(shownValue(setting, min))}</span>` +
        `<input type="range" id="set-${esc(setting.id)}" data-slider="${esc(setting.id)}"` +
        ` min="${esc(min)}" max="${esc(max)}" step="${esc(step)}" value="${esc(value)}" aria-valuetext="${esc(shown)}"${disabled}>` +
        `<span class="sbound">${esc(shownValue(setting, max))}</span>` +
        `<button type="button" id="set-apply-${esc(setting.id)}" data-apply="${esc(setting.id)}"${setting.locked || !dirty ? " disabled" : ""}>Apply</button></div></div>`;
    }
    const presets = (setting.choices || []).map((choice) =>
      `<button type="button" class="chip" data-setting="${esc(setting.id)}" data-value="${choice}"` +
      ` aria-pressed="${choice === setting.value}"${setting.locked ? " disabled" : ""}>` +
      `${esc(shownValue(setting, choice))}</button>`).join("");
    // #561 Sandbox cards: one card per option, its value large in the corner.
    return `<div class="setting panel${setting.locked ? " locked" : ""}"><h3><span>${esc(setting.label)}</span>` +
      `<span class="now">${esc(shownValue(setting, setting.value))}</span></h3>` +
      `<div class="note">${esc(setting.note)}</div><div class="note">Allowed: ${esc(setting.allowed || "")}</div>` +
      (setting.locked ? '<div class="note bad">Fixed by the server\'s start-up settings; it cannot be changed here.</div>' : "") +
      `<div class="row">${presets}<input id="set-${esc(setting.id)}" size="10" placeholder="Custom" aria-label="Custom value"${setting.locked ? " disabled" : ""}>` +
      `<button type="button" data-apply="${esc(setting.id)}"${setting.locked ? " disabled" : ""}>Apply</button></div></div>`;
  }).join("");
}

function renderSettings() {
  if (!settingsAnswer) { $("settings").innerHTML = "Reading the options..."; return; }
  if (settingsAnswer.online === false || !Array.isArray(settingsAnswer.settings)) {
    $("settings").innerHTML = `<p class="bad">${esc(offlineText(settingsAnswer))}</p>`;
  } else {
    $("settings").innerHTML = settingsHtml(settingsAnswer);
  }
  $("settingsnotes").innerHTML = settingsMessage;
}

export async function pollSettings() {
  try {
    const { body } = await readJson("api/player/settings");
    if (!saving) settingsAnswer = body;
  } catch (error) {
    if (!saving) settingsAnswer = { online: false, error: "Cannot reach the panel server: " + error.message };
  }
  if (!saving) noteRead(settingsAnswer);
  if (view === "sandbox") { renderSettings(); renderStatus(); }
}

export async function saveSetting(id, value) {
  if (!settingsAnswer || !settingsAnswer.revision || saving) return;
  saving = true;
  try {
    const { body } = await readJson("api/player/settings", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: settingsAnswer.revision, changes: { [id]: value } }),
    });
    if (body && Array.isArray(body.settings)) { settingsAnswer = body; delete settingsDraft[id]; }
    const applied = (body && body.applied) || [];
    const refused = (body && body.refused) || [];
    settingsMessage = applied.map((entry) => `<span class="ok">${esc(entry.message)}</span>`)
      .concat(refused.map((entry) => `<span class="bad">${esc(entry.error)}</span>`))
      .concat(body && body.error === "REVISION_CONFLICT" ? [`<span class="bad">${esc(body.message)}</span>`] : [])
      .concat(body && body.online === false ? [`<span class="bad">${esc(offlineText(body))}</span>`] : [])
      .join("<br>") || "Nothing changed.";
  } catch (error) {
    settingsMessage = `<span class="bad">Cannot reach the panel server: ${esc(error.message)}</span>`;
  } finally {
    saving = false;
  }
  renderSettings();
}

// ---------- Atlas: the star map only ----------
// Security colours, gates, region names and system names. No layers: nothing about who is where,
// and nothing about ore, ice, gas or moons.
const camera = { x: 0, y: 0, scale: 0, ready: false };
let selected = null;
let hovered = null;
let dragging = null;

function securityColour(security) {
  const value = Math.round(Number(security) * 10) / 10;
  // The draft's muted bands: high-sec teal, low-sec olive, null-sec dusty rose.
  if (value >= 0.5) return "#58bdb4";
  if (value > 0) return "#bdb66c";
  return "#b07d84";
}

function canvasSize(canvas) {
  const box = canvas.getBoundingClientRect();
  const ratio = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  return { width: box.width, height: box.height, ratio };
}

// Zoom and pan limits, the same rules as the operator Atlas (app/map.js): the
// floor is just past the scale where the whole cluster is in view, the ceiling
// is the operator's, and the cluster may be nudged only slightly off the stage.
// Kept as copies here because this page imports no operator module.
const ATLAS_MAX_SCALE = 2.5;
const ATLAS_MIN_SCALE_FACTOR = 1.02;
const ATLAS_PAN_MARGIN = 0.1;

function fitScale(size) {
  const width = n(starmap.width) || 1, height = n(starmap.height) || 1;
  return Math.min(size.width / width, size.height / height) * 0.95;
}

function minScale(size) {
  return fitScale(size) * ATLAS_MIN_SCALE_FACTOR;
}

// Keep the cluster on screen, give or take a little, on one axis. camera.x is
// the cluster's left edge on screen; the bounds say how far it may sit past the
// stage's edge.
function clampAxis(offset, stageSize, span) {
  const margin = stageSize * ATLAS_PAN_MARGIN;
  const low = Math.min(-margin, stageSize - span - margin);
  const high = Math.max(margin, stageSize + margin - span);
  return Math.max(low, Math.min(high, offset));
}

function clampCamera(size) {
  const width = (n(starmap.width) || 1) * camera.scale;
  const height = (n(starmap.height) || 1) * camera.scale;
  camera.x = clampAxis(camera.x, size.width, width);
  camera.y = clampAxis(camera.y, size.height, height);
}

function fitCamera(size) {
  const width = n(starmap.width) || 1, height = n(starmap.height) || 1;
  camera.scale = fitScale(size);
  camera.x = (size.width - width * camera.scale) / 2;
  camera.y = (size.height - height * camera.scale) / 2;
  camera.ready = true;
}

const screenOf = (row) => [camera.x + row[1] * camera.scale, camera.y + row[2] * camera.scale];

export function drawAtlas() {
  const canvas = $("atlas");
  const context = canvas.getContext ? canvas.getContext("2d") : null;
  if (!context) return;
  if (!starmap) {
    $("atlascard").innerHTML = esc(starmapProblem || "Loading the star map...");
    $("atlascard").hidden = false;
    return;
  }
  const size = canvasSize(canvas);
  // Assigning the backing size clears the canvas and costs a reallocation, so
  // only do it when the stage has actually changed size.
  const pixelWidth = Math.round(size.width * size.ratio);
  const pixelHeight = Math.round(size.height * size.ratio);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  context.setTransform(size.ratio, 0, 0, size.ratio, 0, 0);
  if (!camera.ready) fitCamera(size);
  else {
    // A resized stage can leave the old scale outside the limits; pull it back in.
    camera.scale = Math.min(ATLAS_MAX_SCALE, Math.max(minScale(size), camera.scale));
    clampCamera(size);
  }
  context.fillStyle = "#17181c";
  context.fillRect(0, 0, size.width, size.height);
  const systems = starmap.systems;
  context.strokeStyle = "rgba(112, 146, 172, 0.34)";
  context.lineWidth = 1;
  context.beginPath();
  for (const [left, right] of starmap.edges || []) {
    const a = systems[left], b = systems[right];
    if (!a || !b) continue;
    const [ax, ay] = screenOf(a), [bx, by] = screenOf(b);
    context.moveTo(ax, ay);
    context.lineTo(bx, by);
  }
  context.stroke();
  const radius = Math.max(1.6, Math.min(4, camera.scale * 4));
  for (const row of systems) {
    const [x, y] = screenOf(row);
    if (x < -5 || y < -5 || x > size.width + 5 || y > size.height + 5) continue;
    context.fillStyle = securityColour(row[3]);
    context.fillRect(x - radius / 2, y - radius / 2, radius, radius);
  }
  context.font = "12px Segoe UI, system-ui, sans-serif";
  if (camera.scale * 1000 < 1500) {
    context.fillStyle = "rgba(238, 242, 246, 0.9)";
    context.textAlign = "center";
    for (const row of starmap.regions || []) {
      if (!row[4]) continue;
      const [x, y] = screenOf(row);
      context.fillText(String(row[4]), x, y);
    }
    context.textAlign = "start";
  } else {
    context.fillStyle = "rgba(214, 222, 231, 0.85)";
    for (const row of systems) {
      const [x, y] = screenOf(row);
      if (x < 0 || y < 0 || x > size.width || y > size.height || !row[6]) continue;
      context.fillText(String(row[6]), x + 4, y - 3);
    }
  }
  for (const [mark, colour] of [[hovered, "#ffffff"], [selected, "#f0a848"]]) {
    if (!mark) continue;
    const [x, y] = screenOf(mark);
    context.strokeStyle = colour;
    context.beginPath();
    context.arc(x, y, 7, 0, Math.PI * 2);
    context.stroke();
  }
  describeSystem(selected || hovered);
}

// The Statistics panel: counts from the map itself, so it costs no read.
export function mapStatsHtml(map) {
  const systems = (map && map.systems) || [];
  const band = { high: 0, low: 0, none: 0 };
  for (const row of systems) {
    const value = Math.round(Number(row[3]) * 10) / 10;
    band[value >= 0.5 ? "high" : value > 0 ? "low" : "none"] += 1;
  }
  return [["Systems", systems.length], ["Regions", ((map && map.regions) || []).length], ["Stargate links", ((map && map.edges) || []).length],
    ["High-sec", band.high], ["Low-sec", band.low], ["Null-sec", band.none]]
    .map(([label, count]) => `<dt>${label}</dt><dd>${count.toLocaleString("en-US")}</dd>`).join("");
}

function describeSystem(row) {
  $("atlascard").hidden = !row;
  if (!row) { $("atlascard").innerHTML = ""; return; }
  $("atlascard").innerHTML = `<b>${esc(row[6] || "System " + row[0])}</b> ${secCell(row[3])}` +
    `<br><span class="notes">${esc(regionNameOf(n(row[4])) || "")}</span>`;
}

function systemAt(x, y) {
  if (!starmap) return null;
  let best = null, bestDistance = 64;
  for (const row of starmap.systems) {
    const [sx, sy] = screenOf(row);
    const distance = (sx - x) ** 2 + (sy - y) ** 2;
    if (distance < bestDistance) { best = row; bestDistance = distance; }
  }
  return best;
}

// Redraws are coalesced to one per animation frame. A wheel or mouse event only
// moves the camera; the picture is painted once when the browser is ready for it.
let atlasFrame = 0;
function requestAtlasDraw() {
  if (atlasFrame) return;
  atlasFrame = requestAnimationFrame(() => { atlasFrame = 0; drawAtlas(); });
}

function bindAtlas() {
  const canvas = $("atlas");
  const point = (event) => {
    const box = canvas.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  };
  canvas.addEventListener("mousedown", (event) => {
    const [x, y] = point(event);
    dragging = { x, y, cx: camera.x, cy: camera.y, moved: false };
  });
  canvas.addEventListener("mousemove", (event) => {
    const [x, y] = point(event);
    if (dragging) {
      if (Math.abs(x - dragging.x) + Math.abs(y - dragging.y) > 3) dragging.moved = true;
      if (dragging.moved) $("maphint").classList.add("gone");
      camera.x = dragging.cx + x - dragging.x;
      camera.y = dragging.cy + y - dragging.y;
      clampCamera(canvasSize(canvas));
      requestAtlasDraw();
    } else {
      // Only repaint when the hovered star actually changes, not on every pixel.
      const next = systemAt(x, y);
      if (next !== hovered) {
        hovered = next;
        requestAtlasDraw();
      }
    }
  });
  canvas.addEventListener("mouseup", (event) => {
    const [x, y] = point(event);
    if (dragging && !dragging.moved) selected = systemAt(x, y);
    dragging = null;
    requestAtlasDraw();
  });
  canvas.addEventListener("mouseleave", () => { dragging = null; hovered = null; requestAtlasDraw(); });
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    $("maphint").classList.add("gone");
    const [x, y] = point(event);
    if (!camera.ready || !starmap) return;
    const size = canvasSize(canvas);
    // The same smooth exponential zoom the operator Atlas uses (app/map.js), so a
    // trackpad's many small deltas and a wheel's big ones both feel even.
    const wanted = Math.exp(-event.deltaY * 0.0016);
    const next = Math.max(minScale(size), Math.min(ATLAS_MAX_SCALE, camera.scale * wanted));
    const factor = next / camera.scale;
    camera.x = x - (x - camera.x) * factor;
    camera.y = y - (y - camera.y) * factor;
    camera.scale = next;
    clampCamera(size);
    requestAtlasDraw();
  }, { passive: false });
}

// ---------- views ----------
export function selectView(next) {
  view = VIEWS.includes(next) ? next : "home";
  for (const id of VIEWS) $("view-" + id).hidden = id !== view;
  // These two views take the whole window, without the header (playerHome.css).
  for (const id of ["home", "atlas", "market", "kills", "sandbox"]) document.body.classList.toggle("on-" + id, view === id);
  for (const button of document.querySelectorAll("#mapnav .links button[data-view]")) {
    if (button.dataset.view === view) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  }
  if (view === "market" && market) market.shown();
  for (const button of document.querySelectorAll("#tabs button")) {
    button.setAttribute("aria-selected", String(button.dataset.view === view));
  }
  renderStatus();
  return pollView(true);
}

function settingsInputFocused() {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const box = $("settings");
  return Boolean(active && box && box.contains && box.contains(active) &&
    String(active.tagName || "").toUpperCase() === "INPUT");
}

export function pollView(force = false) {
  // The header on these two has the character in its corner; one read a minute.
  if (view === "market" || view === "atlas" || view === "kills" || view === "sandbox") loadCharacter();
  // The Market keeps its own once-a-minute pace (the server's cache); only Refresh now forces it.
  if (view === "market") return pollMarket(false);
  if (view === "kills") { if (force) renderKills(); return pollKills(force); }
  if (view === "sandbox") {
    if (force || !settingsInputFocused()) renderSettings();
    if (force && features) features.load();
    return force ? pollSettings() : null;
  }
  // The corner status needs an answer no older than 30 s; the options read is the cheapest one.
  if ((view === "home" || view === "atlas") && (!lastAnswer || Date.now() - lastReadAtMs >= 30_000)) pollSettings().then(renderStatus);
  if (view === "atlas") {
    return loadStarmap().then(() => { if (starmap) $("statslist").innerHTML = mapStatsHtml(starmap); drawAtlas(); renderStatus(); });
  }
  return null;
}

// Debug: one confirmation, no password (owner, 14 Nov). The header button opens the page's own
// box; only "Switch to Debug" makes the switch, which is the panel server's, so the debug routes
// stay closed until it is made.
export function askDebug(open = true) {
  $("debugask").hidden = !open;
  if (open && $("debugno").focus) $("debugno").focus();
}

export async function switchToDebug() {
  askDebug(false);
  await fetch("api/mode", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "debug" }) });
  location.reload();
  return true;
}

let features = null;

export function boot() {
  features = mountFeatureSettings({ node: $("features"), apiBase: "api/player/features", prefix: "p" });
  $("tabs").addEventListener("click", (event) => {
    const button = event.target && event.target.closest ? event.target.closest("button[data-view]") : null;
    if (button) selectView(button.dataset.view);
  });
  $("killtools").addEventListener("input", (event) => {
    if (!event.target || event.target.id !== "ksearch") return;
    killSearch = String(event.target.value || "");
    killPages = 1;
    $("killtable").scrollTop = 0;
    // Searched on the server, so wait for a pause in the typing.
    clearTimeout(killSearchTimer);
    killSearchTimer = setTimeout(() => pollKills(true), 250);
  });
  $("killtop").addEventListener("click", (event) => {
    const card = event.target && event.target.closest ? event.target.closest("[data-kill]") : null;
    if (!card) return;
    if (event.preventDefault) event.preventDefault();
    goKill(card.dataset.kill);
  });
  $("killtable").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const row = event.target && event.target.closest ? event.target.closest("[data-kill]") : null;
    if (row) goKill(row.dataset.kill);
  });
  $("killtable").addEventListener("click", (event) => {
    const head = event.target && event.target.closest ? event.target.closest("button[data-ksort]") : null;
    if (head) {
      // The same column again turns it round; a new one starts at its usual end.
      const sort = head.dataset.ksort;
      const first = ["ship", "location", "victim", "final"].includes(sort) ? "asc" : "desc";
      killDir = sort === killSort ? (killDir === "asc" ? "desc" : "asc") : first;
      killSort = sort;
      killPages = 1;
    $("killtable").scrollTop = 0;
      pollKills(true);
      return;
    }
    const link = event.target && event.target.closest ? event.target.closest("[data-kill]") : null;
    if (!link) return;
    if (event.preventDefault) event.preventDefault();
    goKill(link.dataset.kill);
  });
  // A portrait or logo that will not load shows the placeholder instead (image errors do not bubble).
  $("killdetail").addEventListener("error", (event) => {
    const image = event.target;
    const spare = image && image.dataset ? image.dataset.nopicture : "";
    if (!spare) return;
    delete image.dataset.nopicture;
    image.src = spare;
  }, true);
  $("killdetail").addEventListener("click", (event) => {
    const back = event.target && event.target.closest ? event.target.closest("a[data-killback]") : null;
    if (!back) return;
    if (event.preventDefault) event.preventDefault();
    if (typeof location !== "undefined" && "hash" in location) location.hash = "";
    openKill("");
  });
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("hashchange", followHash);
  }
  $("killtable").addEventListener("scroll", () => {
    const table = $("killtable");
    if (table.scrollTop + table.clientHeight < table.scrollHeight - 120) return;
    // Only once the last page asked for has arrived, and only while there is more.
    const loaded = killAnswer && killAnswer.rows ? killAnswer.rows.length : 0;
    if (loaded < killPages * 50 || loaded >= n(killAnswer && killAnswer.total) || killPages >= KILL_PAGES_MAX) return;
    killPages += 1;
    pollKills(true);
  });
  $("settings").addEventListener("input", (event) => {
    const slider = event.target && event.target.closest ? event.target.closest("input[data-slider]") : null;
    if (!slider || !settingsAnswer) return;
    const setting = (settingsAnswer.settings || []).find((entry) => entry.id === slider.dataset.slider);
    if (!setting || setting.locked) return;
    const next = Number(slider.value);
    if (!Number.isFinite(next)) return;
    if (next === setting.value) delete settingsDraft[setting.id];
    else settingsDraft[setting.id] = next;
    const shown = shownValue(setting, next);
    const out = $("set-val-" + setting.id);
    if (out) out.textContent = shown;
    if (typeof slider.setAttribute === "function") slider.setAttribute("aria-valuetext", shown);
    const apply = $("set-apply-" + setting.id);
    if (apply) apply.disabled = saving || setting.locked || next === setting.value;
  });
  $("settings").addEventListener("click", (event) => {
    const target = event.target;
    const preset = target && target.closest ? target.closest("button[data-setting]") : null;
    if (preset) { saveSetting(preset.dataset.setting, Number(preset.dataset.value)); return; }
    const apply = target && target.closest ? target.closest("button[data-apply]") : null;
    if (!apply || !settingsAnswer) return;
    const setting = (settingsAnswer.settings || []).find((entry) => entry.id === apply.dataset.apply);
    if (!setting || setting.locked) return;
    if (setting.control === "slider") {
      if (!Object.prototype.hasOwnProperty.call(settingsDraft, setting.id)) return;
      const checked = checkSettingInput(setting, String(settingsDraft[setting.id]));
      if (checked.error) {
        settingsMessage = `<span class="bad">${esc(checked.error)}</span>`;
        renderSettings();
        return;
      }
      if (checked.value === setting.value) return;
      saveSetting(setting.id, checked.value);
      return;
    }
    const checked = checkSettingInput(setting, $("set-" + setting.id).value);
    if (checked.error) {
      settingsMessage = `<span class="bad">${esc(checked.error)}</span>`;
      renderSettings();
      return;
    }
    saveSetting(setting.id, checked.value);
  });
  for (const id of ["homenav", "mapnav"]) {
    $(id).addEventListener("click", (event) => {
      const target = event.target && event.target.closest ? event.target : null;
      if (!target) return;
      if (target.closest("button[data-debug]")) { askDebug(true); return; }
      const button = target.closest("button[data-view]");
      if (!button) return;
      // Drop the focus, or the map's menu would still be open on the way back.
      if (button.blur) button.blur();
      selectView(button.dataset.view);
    });
  }
  $("homebtn").addEventListener("click", () => selectView("home"));
  $("krefresh").addEventListener("click", () => pollKills(true).then(renderStatus));
  $("charbox").addEventListener("click", (event) => {
    if ($("charbox").classList.contains("loggedout")) { loadCharacter(true); return; }
    const pick = event.target && event.target.closest ? event.target.closest("button[data-char]") : null;
    if (pick) { chooseCharacter(Number(pick.dataset.char) || 0).catch(() => {}); return; }
    // Read who is logged in right now (a second account may have joined since the page loaded), then open.
    if (!$("charmenu").hidden) { $("charmenu").hidden = true; return; }
    loadCharacter(true).then(() => { if ($("charbox").classList.contains("many")) $("charmenu").hidden = false; }).catch(() => {});
  });
  // A click anywhere else, or Escape, closes the list.
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("click", (event) => {
      if (!$("charmenu").hidden && !(event.target && event.target.closest && event.target.closest("#charbox"))) $("charmenu").hidden = true;
    });
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") $("charmenu").hidden = true; });
  }
  $("homedebug").addEventListener("click", () => askDebug(true));
  $("statsbtn").addEventListener("click", () => {
    const open = !$("mapstats").classList.contains("open");
    $("mapstats").classList.toggle("open", open);
    $("statsbtn").setAttribute("aria-expanded", String(open));
  });
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", () => { if (view === "atlas") requestAtlasDraw(); });
  }
  $("debugbtn").addEventListener("click", () => askDebug(true));
  $("debugno").addEventListener("click", () => askDebug(false));
  $("debugyes").addEventListener("click", () => { switchToDebug(); });
  $("debugask").addEventListener("keydown", (event) => { if (event.key === "Escape") askDebug(false); });
  $("refresh").addEventListener("click", () => (view === "market" ? pollMarket(true) : pollView(true)));
  // b26 L5: one station's market; the Market's Station View tab hosts it (a station name in a book opens it).
  const station = mountStationView({ prefix: "p", formNode: $("stationform"), viewNode: $("stationview"),
    apiBase: "api/player/market/station", regionName: (regionID) => regionNameOf(n(regionID)), player: true });
  bindAtlas();
  // #558: the Market; its region box is the star map's regions, its jumps the star map's gates.
  let mapNeighbours = null;
  let tools = null;
  market = mountMarket({
    onService: (key) => {
      if (key === "station" && station) station.prefill(async () => (await readJson("api/player/location")).body?.station);
      tools = tools || mountTools({
        regions: () => (starmap ? (starmap.regions || []).filter((row) => row[4]).map((row) => ({ id: row[0], name: row[4] })) : []),
        locate: async () => {
          const { body } = await readJson("api/player/location");
          const here = body && Array.isArray(body.systems) ? body.systems[0] : null;
          return here && n(here.systemID) ? { id: n(here.systemID) } : null;
        },
      });
      tools.open(key);
    },
    neighbours: () => (starmap ? (mapNeighbours = mapNeighbours || neighboursFromMap(starmap)) : null),
    locate: async () => {
      const { body } = await readJson("api/player/location");
      const here = body && Array.isArray(body.systems) ? body.systems[0] : null;
      if (!here || !n(here.systemID)) return null;
      // The region comes from the star map (a system row is [id, x, y, security, regionID, ...]); 0 when it is not in it.
      const row = starmap ? (starmap.systems || []).find((entry) => n(entry && entry[0]) === n(here.systemID)) : null;
      return { id: here.systemID, name: here.systemName, regionID: row ? n(row[4]) : 0 };
    },
    regions: () => (starmap ? (starmap.regions || []).filter((row) => row[4])
      .map((row) => ({ id: n(row[0]), name: String(row[4]) })).sort((a, b) => a.name.localeCompare(b.name)) : []),
    station,
    changed: (answer) => { if (answer) noteRead(answer); if (view === "market") renderStatus(); },
  });
  loadStarmap();
  selectView("home");
  followHash();
  setInterval(() => { pollView(false); renderStatus(); }, 5_000);
}

if (typeof document !== "undefined" && !globalThis.__LU_PLAYER_NO_BOOT__) boot();
