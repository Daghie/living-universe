"use strict";

// Per-member history for the LU Corp window's member tabs (build plan step 13):
// what each member did per UTC day, and a short event list. Recording starts
// when this ships; nothing is back-filled.
//
// Table playerCorpMemberStats, one row per member at /<corpID>/<characterID>:
//   { since, days: { "YYYY-MM-DD": bucket }, older: bucket, events: [event] }
//   bucket: { earned, windows, oreUnits: { typeID: units }, jobs: { runs: { typeID: runs }, value, wage },
//             science: { research, copies, inventions, successes }, hauls: { trips, m3 },
//             combat: { kills, bounties }, explore: { sites, lootItems },
//             pi: { pickups, units, tax, runs: { typeID: units } } }  (only the parts that happened)
//   event: { t, kind, text, isk? }; kinds joined, left, career, step, ship_taken, ship_lost, srp,
//          training_started, training_done, work (work events also carry work, count, from, place?)
// Days older than KEEP_DAYS fold into `older`; the newest MAX_EVENTS events are kept.
// A work event merges into the newest event when that is a work event of the
// same kind begun under ROLLUP_MS ago ("6 mining windows" with the count and
// ISK added); any other event closes it. Writes are batched: a changed member
// is saved with its corp at most once per SAVE_EVERY_MS.

const STATS_TABLE = "playerCorpMemberStats";
const DAY_MS = 86_400_000;
const KEEP_DAYS = 90;
const MAX_EVENTS = 200;
const ROLLUP_MS = 60 * 60_000;
const SAVE_EVERY_MS = 30_000;
const EVENT_KINDS = Object.freeze(["joined", "left", "career", "step", "ship_taken", "ship_lost", "srp",
  "training_started", "training_done", "work"]);
// How a work event's count is named.
const WORK_NOUNS = Object.freeze({ mining: "mining window", buyback: "ore sale", job: "job", science: "science job",
  haul: "haul", combat: "combat window", explore: "site", pi: "PI pickup" });

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A plain-data copy (the rows are JSON).
const copyOf = (value) => JSON.parse(JSON.stringify(value));

function dayOf(ms) {
  return new Date(Math.floor(Number(ms) / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

// Adds every number of `more` into `into` (nested objects add field by field).
function addInto(into, more) {
  for (const [key, value] of Object.entries(more || {})) {
    if (value && typeof value === "object") {
      into[key] = addInto(into[key] && typeof into[key] === "object" ? into[key] : {}, value);
    } else if (Number.isFinite(Number(value)) && value !== null && value !== "") {
      into[key] = Math.round(((Number(into[key]) || 0) + Number(value)) * 100) / 100;
    }
  }
  return into;
}

function workText(work, count, place) {
  const noun = WORK_NOUNS[work] || work;
  return `${count} ${noun}${count === 1 ? "" : "s"}${place ? ` · ${place}` : ""}`;
}

function createMemberStats({ repo, table = STATS_TABLE, now = Date.now, log = null, setTimer = null,
  saveEveryMs = SAVE_EVERY_MS } = {}) {
  if (!repo) throw new TypeError("createMemberStats requires a repo");
  const rows = new Map(); // "corp/char" -> row
  const dirty = new Map(); // corpID -> Set(characterID)
  const lastSave = new Map(); // corpID -> ms
  const timers = new Map(); // corpID -> token of the scheduled save
  let timerSeq = 0;
  const schedule = setTimer || ((fn, ms) => {
    const handle = setTimeout(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.memberStats", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });

  // The member's row, cached. A read that throws gives null and caches nothing, so a later save cannot
  // overwrite stored history. With create: false a member with no stored row gets an empty view that is not cached.
  function load(corpID, characterID, { create = true } = {}) {
    const key = `${corpID}/${characterID}`;
    if (rows.has(key)) return rows.get(key);
    let stored = null;
    try {
      const result = repo.read(table, `/${corpID}/${characterID}`);
      if (result && result.success && result.data && typeof result.data === "object") stored = result.data;
    } catch (error) {
      if (log) log.warn(`[memberStats] read ${key}: ${error.message}`);
      return null;
    }
    if (!stored && !create) return { since: null, days: {}, older: {}, events: [] };
    // A copy: read() hands out the store's cached row, and a change made in
    // it would make the next save look unchanged to the store (never written).
    stored = stored ? copyOf(stored) : null;
    const row = {
      since: Number(stored && stored.since) || now(),
      days: stored && stored.days && typeof stored.days === "object" ? stored.days : {},
      older: stored && stored.older && typeof stored.older === "object" ? stored.older : {},
      events: stored && Array.isArray(stored.events) ? stored.events : [],
    };
    rows.set(key, row);
    return row;
  }

  function save(corpID) {
    timers.delete(corpID);
    const members = dirty.get(corpID);
    dirty.delete(corpID);
    lastSave.set(corpID, now());
    for (const characterID of members || []) {
      try {
        // A fresh copy each save, so the store never holds the row this module keeps changing.
        const written = repo.write(table, `/${corpID}/${characterID}`, copyOf(rows.get(`${corpID}/${characterID}`)));
        if (written && written.success === false && log) log.warn(`[memberStats] save ${corpID}/${characterID} refused`);
      } catch (error) {
        if (log) log.warn(`[memberStats] save ${corpID}/${characterID}: ${error.message}`);
      }
    }
  }

  function touch(corpID, characterID) {
    if (!dirty.has(corpID)) dirty.set(corpID, new Set());
    dirty.get(corpID).add(characterID);
    if (timers.has(corpID)) return;
    const wait = Math.max(0, (lastSave.get(corpID) || 0) + saveEveryMs - now());
    timerSeq += 1;
    const token = timerSeq;
    timers.set(corpID, token);
    // A save made in the meantime (flushAll) clears the token, so this callback then does nothing.
    schedule(() => { if (timers.get(corpID) === token) save(corpID); }, wait);
  }

  // Days past KEEP_DAYS go into `older`.
  function fold(row, nowMs) {
    const keep = dayOf(nowMs - (KEEP_DAYS - 1) * DAY_MS);
    for (const day of Object.keys(row.days)) {
      if (day < keep) {
        addInto(row.older, row.days[day]);
        delete row.days[day];
      }
    }
  }

  function push(row, event) {
    row.events.push(event);
    if (row.events.length > MAX_EVENTS) row.events.splice(0, row.events.length - MAX_EVENTS);
  }

  function ids(corporationID, characterID) {
    const corpID = toPositiveInt(corporationID, 0);
    const charID = toPositiveInt(characterID, 0);
    return corpID && charID ? [corpID, charID] : null;
  }

  // One piece of work: day figures and a work event that rolls up.
  // work: { work: mining|buyback|job|science|haul|combat|explore|pi, day: bucket part, isk?, place?, count? }
  // quiet: the day figures only, no event (a window whose work is recorded where it happens).
  function addWork(corporationID, characterID, { work, day = {}, isk = 0, place = null, count = 1, quiet = false } = {}) {
    const key = ids(corporationID, characterID);
    if (!key || !work) return false;
    const nowMs = now();
    const row = load(...key);
    if (!row) return false;
    const name = dayOf(nowMs);
    row.days[name] = addInto(row.days[name] || {}, day);
    fold(row, nowMs);
    if (quiet) {
      touch(...key);
      return true;
    }
    const last = row.events[row.events.length - 1];
    const amount = Math.round((Number(isk) || 0) * 100) / 100;
    const n = toPositiveInt(count, 1);
    if (last && last.kind === "work" && last.work === work && nowMs - Number(last.from || last.t) < ROLLUP_MS) {
      last.count += n;
      last.isk = Math.round(((Number(last.isk) || 0) + amount) * 100) / 100;
      last.t = nowMs;
      if (place && last.place && !String(last.place).split(", ").includes(place)) last.place = `${last.place}, ${place}`;
      else if (place && !last.place) last.place = place;
      last.text = workText(work, last.count, last.place);
    } else {
      push(row, { t: nowMs, from: nowMs, kind: "work", work, count: n, isk: amount, ...(place ? { place } : {}),
        text: workText(work, n, place) });
    }
    touch(...key);
    return true;
  }

  // Anything else that happened: { kind, text, isk? }.
  function addEvent(corporationID, characterID, { kind, text, isk } = {}) {
    const key = ids(corporationID, characterID);
    if (!key || !EVENT_KINDS.includes(kind) || kind === "work") return false;
    const row = load(...key);
    if (!row) return false;
    const hasIsk = (typeof isk === "number" || (typeof isk === "string" && isk.trim() !== "")) && Number.isFinite(Number(isk));
    push(row, { t: now(), kind, text: String(text || kind), ...(hasIsk ? { isk: Math.round(Number(isk) * 100) / 100 } : {}) });
    touch(...key);
    return true;
  }

  // What the window reads: day buckets in range (7, 30 or "all"), their sum, and a page of events, newest first.
  function describe(corporationID, characterID, { range = 7, offset = 0, limit = 30, kinds = null } = {}) {
    const key = ids(corporationID, characterID);
    if (!key) return null;
    const nowMs = now();
    const row = load(key[0], key[1], { create: false });
    if (!row) return null;
    fold(row, nowMs);
    const span = range === "all" ? null : Math.max(1, Math.min(KEEP_DAYS, toPositiveInt(range, 7)));
    const days = [];
    if (span) {
      for (let index = span - 1; index >= 0; index -= 1) {
        const day = dayOf(nowMs - index * DAY_MS);
        days.push({ day, ...(row.days[day] || {}) });
      }
    } else {
      for (const day of Object.keys(row.days).sort()) days.push({ day, ...row.days[day] });
    }
    const totals = {};
    for (const bucket of days) {
      const { day: _day, ...rest } = bucket;
      addInto(totals, rest);
    }
    if (!span) addInto(totals, row.older);
    const wanted = Array.isArray(kinds) && kinds.length ? row.events.filter((event) => kinds.includes(event.kind)) : row.events;
    const ordered = [...wanted].reverse();
    const size = Math.max(1, Math.min(MAX_EVENTS, toPositiveInt(limit, 30)));
    const start = Math.max(0, Math.min(toPositiveInt(offset, 0), ordered.length));
    return {
      since: row.since,
      range: span || "all",
      days,
      totals,
      events: ordered.slice(start, start + size).map(({ t, kind, text, isk }) => ({ t, kind, text, ...(isk !== undefined ? { isk } : {}) })),
      eventCount: ordered.length,
      offset: start,
    };
  }

  // Saves every pending change now (shutdown, tests).
  function flushAll() {
    for (const corpID of [...dirty.keys()]) save(corpID);
  }

  return Object.freeze({ addEvent, addWork, describe, flushAll });
}

let active = null;
function setActiveMemberStats(value) { active = value || null; }
function getActiveMemberStats() { return active; }

module.exports = {
  DAY_MS, EVENT_KINDS, KEEP_DAYS, MAX_EVENTS, ROLLUP_MS, SAVE_EVERY_MS, STATS_TABLE,
  createMemberStats, dayOf, getActiveMemberStats, setActiveMemberStats,
};
