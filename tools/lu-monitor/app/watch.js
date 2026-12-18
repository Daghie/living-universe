// ---- the watchlist ----
// Up to twelve entities pinned from the inspector's Watch button, kept in
// localStorage and shown as chips under the context bar. A chip says what its
// entity is doing now and turns red when it is in trouble: a system with a fight
// in it, a fleet engaged or losing a hull, a crew that has lost a ship since it
// was pinned, or anything named in a loss in the last fifteen minutes.
//
// The chips read what the page is already reading. A system's state is
// `/api/conflicts`, a fleet's `/api/fleets?all=1` and a crew's `/api/contracts`,
// each taken from the open workspace's own read of it when that landed this poll
// (core.js's recentRead) and fetched here only when it did not -- so the
// watchlist costs at most one request per route per poll, and none for a route
// no watched entity needs. The losses are the activity feed's, which is polling
// anyway. A pilot, corporation, base or hunt has no live route of its own, so
// its chip carries its name and the loss alert and nothing else.

import { POLL_MS, el, esc, noteRead, paint, recentRead } from "./core.js";
import { entLink } from "./links.js";
import { FLEET_STATES, normalizeFleet } from "./territoryMap.js";
import { feedEvents } from "./feed.js";
import { frozen } from "./shell.js";

export const WATCH_LIMIT = 12;
const WATCH_STORE = "luMonitor.watch";
// How long a loss keeps a chip red. Long enough to be seen after looking away,
// short enough that a chip that is red means something is happening.
export const LOSS_ALERT_MS = 15 * 60 * 1000;

const ROUTES = {
  system: "api/conflicts",
  fleet: "api/fleets?all=1",
  crew: "api/contracts",
};

// route -> the answer the chips last drew from, and whether it could be read.
const reads = new Map();

function storage() {
  try { return globalThis.localStorage || null; } catch (error) { return null; }
}

export function watchlist() {
  const store = storage();
  if (!store) return [];
  try {
    const list = JSON.parse(store.getItem(WATCH_STORE) || "[]");
    return Array.isArray(list)
      ? list.filter((entry) => entry && typeof entry.type === "string" && entry.id).slice(0, WATCH_LIMIT) : [];
  } catch (error) {
    return [];
  }
}

function writeWatchlist(list) {
  const store = storage();
  if (store) store.setItem(WATCH_STORE, JSON.stringify(list.slice(0, WATCH_LIMIT)));
}

export function isWatched(type, id) {
  return watchlist().some((entry) => entry.type === type && String(entry.id) === String(id));
}

// Answers what it did, or why it did nothing: a full list refuses rather than
// dropping the oldest pin behind the operator's back.
export function toggleWatch(type, id, name) {
  const list = watchlist();
  const index = list.findIndex((entry) => entry.type === type && String(entry.id) === String(id));
  if (index >= 0) {
    list.splice(index, 1);
    writeWatchlist(list);
    renderWatch();
    return "removed";
  }
  if (list.length >= WATCH_LIMIT) return "full";
  list.push({ type, id: String(id), name: name ? String(name) : "" });
  writeWatchlist(list);
  renderWatch();
  // A new pin should say something now, not five seconds from now.
  if (!frozen) pollWatch();
  return "added";
}

// The inspector's head draws this into its watch slot.
export function watchButtonMarkup(type, id) {
  const on = isWatched(type, id);
  const full = !on && watchlist().length >= WATCH_LIMIT;
  return '<button type="button" class="pin' + (on ? " on" : "") + '" data-watch-toggle="' + esc(type + ":" + id) + '"' +
    (full ? ' disabled title="The watchlist holds ' + WATCH_LIMIT + '. Remove one first."' : "") +
    ' aria-pressed="' + on + '">' + (on ? "&#9733; Watching" : "&#9734; Watch") + "</button>";
}

// ---- reading ----

export async function pollWatch() {
  const list = watchlist();
  const wanted = new Set(list.map((entry) => ROUTES[entry.type]).filter(Boolean));
  await Promise.all([...wanted].map(async (url) => {
    const already = recentRead(url, POLL_MS);
    if (already) { reads.set(url, { answer: already, ok: true }); return; }
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const answer = await response.json();
      const ok = answer && answer.online !== false && answer.available !== false;
      noteRead(url, answer);
      reads.set(url, ok ? { answer, ok } : { answer: (reads.get(url) || {}).answer || null, ok: false });
    } catch (error) {
      reads.set(url, { answer: (reads.get(url) || {}).answer || null, ok: false });
    }
  }));
  // A crew's baseline is its hull losses when it was pinned. One pinned before
  // its contract was ever read takes the first read as the baseline.
  const contracts = readOf("crew");
  if (contracts) {
    let changed = false;
    for (const entry of list) {
      if (entry.type !== "crew" || entry.baseline !== undefined) continue;
      const contract = (contracts.contracts || []).find((row) => String(row.contractID) === String(entry.id));
      if (!contract) continue;
      entry.baseline = Number(contract.crew && contract.crew.hullLosses) || 0;
      changed = true;
    }
    if (changed) writeWatchlist(list);
  }
  renderWatch();
}

function readOf(type) {
  const read = reads.get(ROUTES[type]);
  return read && read.answer;
}

function recentLosses(type, id) {
  const since = Date.now() - LOSS_ALERT_MS;
  return feedEvents().filter((event) => event.kind === "loss" && event.atMs >= since &&
    (event.refs || []).some((ref) => ref.type === type && String(ref.id) === String(id))).length;
}

// What a chip says and whether it is an alert. `tone` is the dot's colour.
export function chipState(entry) {
  const losses = recentLosses(entry.type, entry.id);
  const lossText = losses ? losses + " loss" + (losses === 1 ? "" : "es") : "";
  if (entry.type === "system") {
    const answer = readOf("system");
    if (!answer) return { text: lossText || "reading…", alert: losses > 0, tone: losses ? "bad" : "idle" };
    const fights = (answer.encounters || []).filter((row) => String(row.systemID) === String(entry.id));
    const ships = fights.reduce((sum, row) => sum + (Number(row.shipCount) || 0), 0);
    const text = fights.length
      ? "fight, " + ships + " ships" + (lossText ? ", " + lossText : "")
      : lossText || "quiet";
    return { text, alert: fights.length > 0 || losses > 0, tone: fights.length || losses ? "bad" : "good" };
  }
  if (entry.type === "fleet") {
    const answer = readOf("fleet");
    const raw = answer && (answer.fleets || []).find((row) => String(row.flightID) === String(entry.id));
    if (!answer) return { text: lossText || "reading…", alert: losses > 0, tone: losses ? "bad" : "idle" };
    if (!raw) return { text: lossText || "not out", alert: losses > 0, tone: losses ? "bad" : "idle" };
    const fleet = normalizeFleet(raw, null);
    // The same rule the Atlas draws by: a fight scheduled but not begun threatens a
    // fleet, and only one under way engages it.
    const engaged = fleet.state === "engaged";
    const state = (FLEET_STATES[fleet.state] || ["", fleet.state])[1];
    return {
      text: [state, fleet.pilotCount + " ship" + (fleet.pilotCount === 1 ? "" : "s"), lossText].filter(Boolean).join(" · "),
      alert: engaged || fleet.state === "threatened" || losses > 0,
      tone: engaged || losses ? "bad" : "warn",
    };
  }
  if (entry.type === "crew") {
    const answer = readOf("crew");
    const contract = answer && (answer.contracts || []).find((row) => String(row.contractID) === String(entry.id));
    if (!answer) return { text: "reading…", alert: false, tone: "idle" };
    if (!contract) return { text: "not among your contracts", alert: false, tone: "idle" };
    const lost = Number(contract.crew && contract.crew.hullLosses) || 0;
    const newLosses = entry.baseline === undefined ? 0 : Math.max(0, lost - entry.baseline);
    return {
      text: [contract.stateLabel, contract.orderLabel].filter(Boolean).join(" · ") +
        (newLosses ? " · lost " + newLosses + " hull" + (newLosses === 1 ? "" : "s") : ""),
      alert: newLosses > 0,
      tone: newLosses ? "bad" : contract.isActive ? "good" : "idle",
    };
  }
  return { text: lossText, alert: losses > 0, tone: losses ? "bad" : "idle" };
}

// ---- drawing ----

export function renderWatch() {
  const node = el("watchbar");
  if (!node) return;
  const list = watchlist();
  node.hidden = !list.length;
  if (!list.length) { paint(node, ""); return; }
  paint(node, '<span class="k">Watching</span>' + list.map((entry) => {
    const state = chipState(entry);
    const label = entry.name || entry.type + " " + entry.id;
    return '<span class="wchip' + (state.alert ? " alert" : "") + '">' +
      '<i class="dot ' + esc(state.tone) + '"></i>' +
      entLink(entry.type, entry.id, label) +
      (state.text ? '<span class="ws">' + esc(state.text) + "</span>" : "") +
      '<button type="button" class="x" data-watch-remove="' + esc(entry.type + ":" + entry.id) +
      '" title="Stop watching">&times;</button></span>';
  }).join(""));
}

// The feed calls this after every read, so a loss turns its chip red without
// waiting for the watchlist's own poll.
export function watchlistChanged() {
  renderWatch();
}

el("watchbar").addEventListener("click", (event) => {
  const target = event.target;
  const remove = target && typeof target.closest === "function" ? target.closest("[data-watch-remove]") : null;
  if (!remove) return;
  const [type, ...rest] = String(remove.dataset.watchRemove).split(":");
  toggleWatch(type, rest.join(":"));
});

export function bootWatch() {
  renderWatch();
  if (watchlist().length) pollWatch();
}
