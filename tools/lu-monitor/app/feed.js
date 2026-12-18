// ---- the activity feed ----
// A strip along the bottom of every workspace: what just happened in the
// cluster, newest first, each subject a link into the inspector.
//
// It reads `/api/events`, which merges records the runtime already stamps with
// a time -- losses, hunt ledger steps, engagements starting and ending, crew contract
// times and the alliance war's defence operations. Flight state changes are not
// in it: at five thousand pilots they would be most of every screenful.
//
// One store, three readers. The strip draws it; the Atlas's time bar plots it
// and replays heat from it; the watchlist turns a chip red when a watched
// entity lost a hull in it. So the store is read on every poll whether or not
// the strip is collapsed -- collapsing hides rows, it does not stop the chips
// hearing about a loss.
//
// The first read asks for the ring's whole depth, so the time bar has the
// activity window to plot; every read after that asks only for what is newer
// than the last cursor. When the server stops, the rows already here stay, with
// their age stated, rather than blanking: a feed that empties on a restart hides
// exactly the losses that caused it.

import { POLL_MS, duration, el, esc, paint } from "./core.js";
import { entLink } from "./links.js";
import { MS_NAME, mapIndexOf, mapSystemAt } from "./map.js";
import { frozen } from "./shell.js";
import { isWatched, watchlistChanged } from "./watch.js";

// How many events the page keeps. The loss ring alone is 500 deep, and the
// time bar wants the whole activity window.
export const FEED_KEEP = 600;
const FIRST_LIMIT = 500;
const NEXT_LIMIT = 200;
const OPEN_STORE = "luMonitor.feed.open";

export const FEED_KINDS = {
  loss: "Loss",
  hunt: "Hunt",
  engagement: "Fight",
  crew: "Crew",
  war: "War",
};

// The chips over the strip. Each names the event kinds it shows.
const FILTERS = [
  ["all", "All", null],
  ["combat", "Combat", ["loss", "engagement", "war"]],
  ["hunts", "Hunts", ["hunt"]],
  ["crews", "My crews", ["crew"]],
];

let events = [];            // newest first, deduplicated by key
let cursor = 0;
let readAtMs = 0;           // when the last good read landed
let problem = "";           // why the latest read could not be drawn
let sources = null;         // the last answer's per-kind availability
let filter = "all";
let watchedOnly = false;
let open = readOpen();

function storage() {
  try { return globalThis.localStorage || null; } catch (error) { return null; }
}

function readOpen() {
  const store = storage();
  return !store || store.getItem(OPEN_STORE) !== "0";
}

export function feedEvents() {
  return events;
}

// When the last good read landed, so a reader can say how old the store is.
export function feedReadAtMs() {
  return readAtMs;
}

function merge(incoming) {
  if (!incoming.length) return;
  const seen = new Set(events.map((event) => event.key));
  const fresh = incoming.filter((event) => event && event.key && !seen.has(event.key));
  if (!fresh.length) return;
  events = fresh.concat(events).sort((a, b) => b.atMs - a.atMs).slice(0, FEED_KEEP);
}

export async function pollFeed() {
  const query = cursor
    ? "since=" + cursor + "&limit=" + NEXT_LIMIT
    : "limit=" + FIRST_LIMIT;
  try {
    const response = await fetch("api/events?" + query, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    if (answer.online === false) {
      problem = "The bridge is down: " + (answer.error || "the server is not running") + ".";
    } else if (answer.available === false) {
      problem = answer.reason || "The server has no activity to report.";
      sources = answer.sources || sources;
    } else {
      problem = "";
      sources = answer.sources || null;
      merge(answer.events || []);
      cursor = Math.max(cursor, Number(answer.cursor) || 0);
      readAtMs = Date.now();
    }
  } catch (error) {
    problem = "Cannot reach the panel server: " + error.message + ".";
  }
  renderFeed();
  watchlistChanged();
}

// ---- drawing ----

export function refName(ref) {
  if (ref.name) return ref.name;
  if (ref.type === "system") {
    const star = mapSystemAt(mapIndexOf(ref.id));
    if (star && star[MS_NAME]) return star[MS_NAME];
  }
  return String(ref.id);
}

// An event's sentence with each `{n}` as a link to its subject. The server
// writes the sentence and names the refs; the page only turns tokens into links,
// so a subject is never re-derived from display text.
export function eventMarkup(event) {
  const refs = event.refs || [];
  return esc(event.text || "").replace(/\{(\d+)\}/g, (token, index) => {
    const ref = refs[Number(index)];
    if (!ref) return token;
    return ref.id === null || ref.id === undefined || ref.id === ""
      ? esc(refName(ref)) : entLink(ref.type, ref.id, refName(ref));
  });
}

function timeOf(atMs) {
  const date = new Date(atMs);
  const pad = (n) => String(n).padStart(2, "0");
  return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

const watchedEvent = (event) => (event.refs || []).some((ref) => ref.id && isWatched(ref.type, ref.id));

function shown() {
  const kinds = (FILTERS.find(([key]) => key === filter) || FILTERS[0])[2];
  return events.filter((event) => (!kinds || kinds.includes(event.kind)) && (!watchedOnly || watchedEvent(event)));
}

function statusLine() {
  if (problem) {
    return '<span class="srcpill down">down</span> ' + esc(problem) +
      (readAtMs ? " Showing the last events, read " + esc(duration(Date.now() - readAtMs)) + " ago." : "");
  }
  if (!readAtMs) return '<span class="srcpill">reading…</span>';
  const missing = Object.entries(sources || {}).filter(([, source]) => source && source.available === false)
    .map(([kind, source]) => (FEEDS_WORD[kind] || kind) + ": " + (source.reason || "not running"));
  return '<span class="srcpill live">live</span> read ' + esc(duration(Date.now() - readAtMs)) + " ago" +
    (missing.length ? ' <span class="muted">&middot; ' + esc(missing.join(" · ")) + "</span>" : "");
}

const FEEDS_WORD = { loss: "losses", hunt: "hunts", engagement: "fights", crew: "crews", war: "alliance war" };

export function renderFeed() {
  const node = el("feed");
  if (!node) return;
  node.classList.toggle("closed", !open);
  document.body.classList.toggle("feed-open", open);
  const chips = FILTERS.map(([key, label]) => '<button type="button" data-feedfilter="' + key + '"' +
    (key === filter ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">" + esc(label) + "</button>")
    .join("") + '<button type="button" data-feedwatched="1"' +
    (watchedOnly ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + ">Watched only</button>";
  paint(el("feedhead"),
    "<b>Activity</b>" + '<div class="fchips">' + chips + "</div>" +
    '<span class="fstat" id="feedstat">' + statusLine() + "</span>" +
    '<button type="button" class="frz" data-feedtoggle="1">' + (open ? "Hide" : "Show") + "</button>");
  if (!open) { paint(el("feedlist"), ""); return; }
  const rows = shown();
  paint(el("feedlist"), rows.length
    ? rows.slice(0, 200).map((event) => '<div class="fev"><span class="tm" title="' +
      esc(new Date(event.atMs).toISOString()) + '">' + esc(timeOf(event.atMs)) + '</span><span class="kd ' +
      esc(event.kind) + '">' + esc(FEED_KINDS[event.kind] || event.kind) + "</span><span class=\"tx\">" +
      eventMarkup(event) + "</span></div>").join("")
    : '<div class="empty">' + esc(readAtMs
      ? (watchedOnly ? "Nothing has happened to anything you are watching." : "Nothing in this filter yet.")
      : problem ? "No events read yet." : "Reading the feed…") + "</div>");
}

// The age in the status line ticks with the clock, without repainting the rows.
function tickStatus() {
  const node = el("feedstat");
  if (node && node.innerHTML !== undefined) node.innerHTML = statusLine();
}

el("feed").addEventListener("click", (event) => {
  const target = event.target;
  if (!target || typeof target.closest !== "function") return;
  const chip = target.closest("[data-feedfilter]");
  if (chip) { filter = chip.dataset.feedfilter; renderFeed(); return; }
  if (target.closest("[data-feedwatched]")) { watchedOnly = !watchedOnly; renderFeed(); return; }
  if (target.closest("[data-feedtoggle]")) {
    open = !open;
    const store = storage();
    if (store) store.setItem(OPEN_STORE, open ? "1" : "0");
    renderFeed();
  }
});

export function bootFeed() {
  renderFeed();
  pollFeed();
  setInterval(() => { if (!frozen) pollFeed(); }, POLL_MS);
  setInterval(tickStatus, 1000);
}
