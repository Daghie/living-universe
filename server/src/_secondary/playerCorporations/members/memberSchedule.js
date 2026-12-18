"use strict";

// Member schedules: when each LU Corp member is "online".
//
// Members keep player-like hours instead of working 24/7. Every member
// belongs to a pool (hardcore, normal, slacker) that sets how long it plays,
// how often it takes a day off and whether it takes breaks. Everything here
// is a pure function of (characterID, UTC date) and the settings, hashed the
// same way the simulation hashes (FNV-1a, then a finaliser so near-identical
// ids do not give near-identical days). Nothing is stored and there are no
// timers, so a restart recomputes exactly the same day. Callers ask
// stateAt() for "now" and schedule their next wake on nextChange().
//
// Times are server UTC milliseconds throughout; the time-zone clusters are
// expressed as UTC prime-time hours for that reason.

const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;
const DAY = 24 * HOUR;

const POOLS = Object.freeze(["hardcore", "normal", "slacker"]);

// Each member's own average daily play time is picked inside its pool's range.
const PLAY_HOURS = Object.freeze({
  hardcore: Object.freeze({ min: 9, max: 14 }),
  normal: Object.freeze({ min: 5, max: 10 }),
  slacker: Object.freeze({ min: 2, max: 6 }),
});
const DAY_VARIATION = 0.25; // a day runs +/-25% around the member's average
const MAX_PLAY_HOURS = 18;
const MIN_PLAY_HOURS = 0.5;

// Days off per day, averaged over a week; weekdays are likelier than weekends.
const DAY_OFF_RATE = Object.freeze({ hardcore: 1 / 30, normal: 1 / 7, slacker: 2 / 7 });
const WEEKDAY_OFF_FACTOR = 1.15;
const WEEKEND_OFF_FACTOR = 0.6;

// Most members play longer at weekends (a few play less).
const WEEKEND_LONGER_SHARE = 0.85;

const TWO_SESSION_CHANCE = 0.3;
const FIRST_SESSION_SHARE = 0.3;
const SESSION_GAP_HOURS = Object.freeze({ min: 2, max: 4 });
const LOGON_JITTER_MS = 45 * MINUTE;

// Breaks come on top of play time. Slackers take none.
const BREAKS = Object.freeze({
  hardcore: Object.freeze({ everyMin: 2 * HOUR, everyMax: 4 * HOUR, lengthMin: 15 * MINUTE, lengthMax: 15 * MINUTE }),
  normal: Object.freeze({ everyMin: 50 * MINUTE, everyMax: 70 * MINUTE, lengthMin: 10 * MINUTE, lengthMax: 20 * MINUTE }),
  slacker: null,
});

// Time-zone clusters: the UTC hour of each one's evening prime time and its
// weight. The weights plus FLAT_WEIGHT are shares of one whole; the flat
// share logs on at any hour.
const CLUSTERS = Object.freeze([
  Object.freeze({ id: "eu", primeHourUtc: 19, weight: 0.4 }),
  Object.freeze({ id: "us", primeHourUtc: 1, weight: 0.3 }),
  Object.freeze({ id: "asia", primeHourUtc: 11, weight: 0.1 }),
]);
const FLAT_WEIGHT = 0.2;
const CLUSTER_SPREAD_HOURS = 1.5; // +/- around the cluster's prime time

// Pools drift: once a month (a 30-day block) a member may move one step.
// The chances are tuned so the mix stays near its settings over time.
const DRIFT_MONTH_DAYS = 30;
const DRIFT_EPOCH_MONTH = Math.floor(Date.UTC(2024, 0, 1) / DAY / DRIFT_MONTH_DAYS);
const DRIFT_CHANCES = Object.freeze({
  normal: Object.freeze({ hardcore: 0.1, slacker: 0.1 }),
  hardcore: Object.freeze({ normal: 0.35 }),
  slacker: Object.freeze({ normal: 0.45 }),
});

const DEFAULT_SETTINGS = Object.freeze({
  memberSchedules: true,
  scheduleMixHardcore: 20,
  scheduleMixNormal: 65,
  scheduleMixSlacker: 15,
  scheduleSpread: "clusters",
});

const CACHE_MAX = 20000;
const NEAR_DAYS = 1; // stateAt looks a day either side first
const SEARCH_DAYS = 14; // then widens to this when nothing is found
// A session starts at most a day in and can run past two days (18 h of play,
// breaks, a second session after a gap), so a time can still be inside one
// that started two days earlier.
const LOOKBACK_DAYS = 2;

function hash32(text) {
  let hash = 2166136261;
  for (const char of String(text)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

// A uniform number in [0, 1) for a labelled draw.
function unit(...parts) {
  let h = hash32(`sched:${parts.join(":")}`);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function between(low, high, u) {
  return low + (high - low) * u;
}

// The time arguments come from callers' clocks; a NaN or infinite one would
// poison the cache keys or spin the drift walk, so refuse it up front.
function toMs(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms)) throw new TypeError(`member schedule: not a time: ${value}`);
  return ms;
}

function dayIndexOf(ms) {
  return Math.floor(ms / DAY);
}

function isWeekend(dayIndex) {
  // 1970-01-01 was a Thursday; 0 is Sunday.
  const weekday = (((dayIndex + 4) % 7) + 7) % 7;
  return weekday === 0 || weekday === 6;
}

function mergeRanges(ranges) {
  ranges.sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.startMs <= last.endMs) last.endMs = Math.max(last.endMs, range.endMs);
    else merged.push({ ...range });
  }
  return merged;
}

function createMemberSchedule(options = {}) {
  const given = options.settings || {};
  const clock = typeof options.now === "function" ? options.now : Date.now;
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS)) if (given[key] !== undefined) settings[key] = given[key];
  const enabled = settings.memberSchedules !== false;
  const flatSpread = settings.scheduleSpread === "flat";

  const mix = [settings.scheduleMixHardcore, settings.scheduleMixNormal, settings.scheduleMixSlacker]
    .map((value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0));
  if (mix.every((value) => value === 0)) mix[1] = 1;
  const mixTotal = mix.reduce((sum, value) => sum + value, 0);
  const mixShare = mix.map((value) => value / mixTotal);

  const planCache = new Map();
  const memberCache = new Map();

  function pickCluster(id) {
    if (flatSpread) return null;
    let u = unit(id, "cluster");
    for (const cluster of CLUSTERS) {
      if (u < cluster.weight) return cluster;
      u -= cluster.weight;
    }
    return null; // the flat share
  }

  // Everything about a member that does not change day to day.
  function member(characterID) {
    const id = String(characterID);
    let known = memberCache.get(id);
    if (known) return known;
    if (memberCache.size >= CACHE_MAX) memberCache.clear();
    const u = unit(id, "pool");
    const base = u < mixShare[0] ? "hardcore" : u < mixShare[0] + mixShare[1] ? "normal" : "slacker";
    const weekendBy = unit(id, "weekendBy");
    known = {
      id,
      base,
      states: [],
      weekendFactor: unit(id, "weekend") < WEEKEND_LONGER_SHARE ? between(1.1, 1.4, weekendBy) : between(0.9, 1, weekendBy),
      avgU: (unit(id, "avg", 1) + unit(id, "avg", 2)) / 2,
      cluster: pickCluster(id),
      line: null,
    };
    memberCache.set(id, known);
    return known;
  }

  function driftStep(known, monthIndex, from) {
    let u = unit(known.id, "drift", monthIndex);
    for (const [target, chance] of Object.entries(DRIFT_CHANCES[from])) {
      if (u < chance) return target;
      u -= chance;
    }
    return from;
  }

  // The pool after month `monthIndex`'s move; walks forward from the base pool
  // at DRIFT_EPOCH_MONTH, kept per member so each month is hashed once.
  function poolAfterMonth(known, monthIndex) {
    if (monthIndex < DRIFT_EPOCH_MONTH) return known.base;
    const slot = monthIndex - DRIFT_EPOCH_MONTH;
    while (known.states.length <= slot) {
      const index = known.states.length;
      const before = index === 0 ? known.base : known.states[index - 1];
      known.states.push(driftStep(known, DRIFT_EPOCH_MONTH + index, before));
    }
    return known.states[slot];
  }

  function poolOfDay(known, dayIndex) {
    const monthIndex = Math.floor(dayIndex / DRIFT_MONTH_DAYS);
    const moveDay = Math.floor(unit(known.id, "driftDay", monthIndex) * DRIFT_MONTH_DAYS);
    if (dayIndex - monthIndex * DRIFT_MONTH_DAYS >= moveDay) return poolAfterMonth(known, monthIndex);
    return poolAfterMonth(known, monthIndex - 1);
  }

  function averageHours(known, pool) {
    const range = PLAY_HOURS[pool];
    return between(range.min, range.max, known.avgU);
  }

  // Where this member's first session of the day starts, as a UTC offset into the day.
  function logonOffset(known, dayIndex, pool) {
    const jitter = (unit(known.id, "logonJitter", dayIndex) * 2 - 1) * LOGON_JITTER_MS;
    let centre;
    if (!known.cluster) centre = unit(known.id, "flatAnchor") * DAY;
    else {
      const spread = (unit(known.id, "clusterJitter") * 2 - 1) * CLUSTER_SPREAD_HOURS * HOUR;
      // Centre the evening on prime time: a long player logs on earlier.
      centre = known.cluster.primeHourUtc * HOUR + spread - (averageHours(known, pool) * HOUR) / 2;
    }
    return (((centre + jitter) % DAY) + DAY) % DAY;
  }

  // One session that plays `playMs`; breaks are added on top of it, so the
  // session runs longer than the play time.
  function buildSession(known, pool, dayIndex, salt, startMs, playMs) {
    const rule = BREAKS[pool];
    const breaks = [];
    if (!rule) return { session: { startMs, endMs: startMs + playMs }, breaks };
    let t = startMs;
    let left = playMs;
    for (let k = 0; ; k += 1) {
      const every = between(rule.everyMin, rule.everyMax, unit(known.id, "brkEvery", dayIndex, salt, k));
      if (left <= every) {
        t += left;
        break;
      }
      t += every;
      left -= every;
      const length = Math.round(between(rule.lengthMin, rule.lengthMax, unit(known.id, "brkLen", dayIndex, salt, k)) / MINUTE) * MINUTE;
      breaks.push({ startMs: t, endMs: t + length });
      t += length;
    }
    return { session: { startMs, endMs: t }, breaks };
  }

  function buildPlan(known, dayIndex) {
    const dayStart = dayIndex * DAY;
    const pool = poolOfDay(known, dayIndex);
    if (!enabled) return { pool, dayOff: false, sessions: [{ startMs: dayStart, endMs: dayStart + DAY }], breaks: [] };
    const offChance = DAY_OFF_RATE[pool] * (isWeekend(dayIndex) ? WEEKEND_OFF_FACTOR : WEEKDAY_OFF_FACTOR);
    if (unit(known.id, "off", dayIndex) < offChance) return { pool, dayOff: true, sessions: [], breaks: [] };

    let hours = averageHours(known, pool) * (1 + (unit(known.id, "variation", dayIndex) * 2 - 1) * DAY_VARIATION);
    if (isWeekend(dayIndex)) hours *= known.weekendFactor;
    hours = Math.min(MAX_PLAY_HOURS, Math.max(MIN_PLAY_HOURS, hours));
    const start = dayStart + logonOffset(known, dayIndex, pool);

    const sessions = [];
    const breaks = [];
    const add = (salt, startMs, playHours) => {
      const built = buildSession(known, pool, dayIndex, salt, startMs, Math.round(playHours * HOUR));
      sessions.push(built.session);
      breaks.push(...built.breaks);
      return built.session.endMs;
    };
    if (hours >= 2 && unit(known.id, "two", dayIndex) < TWO_SESSION_CHANCE) {
      const firstEnd = add(0, start, hours * FIRST_SESSION_SHARE);
      const gap = between(SESSION_GAP_HOURS.min, SESSION_GAP_HOURS.max, unit(known.id, "gap", dayIndex)) * HOUR;
      add(1, firstEnd + gap, hours * (1 - FIRST_SESSION_SHARE));
    } else add(0, start, hours);
    return { pool, dayOff: false, sessions, breaks };
  }

  // The (shared, not to be changed) plan of a UTC day. Sessions that start in
  // the day may run past its end.
  function planOf(characterID, dayIndex) {
    const key = `${characterID}:${dayIndex}`;
    let plan = planCache.get(key);
    if (!plan) {
      if (planCache.size >= CACHE_MAX) {
        // Drop the oldest quarter rather than everything, so a sweep over many
        // members does not throw away the days it is about to ask for again.
        let drop = CACHE_MAX / 4;
        for (const oldest of planCache.keys()) {
          if (drop-- <= 0) break;
          planCache.delete(oldest);
        }
      }
      plan = buildPlan(member(characterID), dayIndex);
      planCache.set(key, plan);
    }
    return plan;
  }

  // The plan of the UTC day containing dayStartMs, as a copy the caller may keep.
  function dayPlan(characterID, dayStartMs) {
    const plan = planOf(characterID, dayIndexOf(toMs(dayStartMs)));
    return {
      pool: plan.pool,
      dayOff: plan.dayOff,
      sessions: plan.sessions.map((entry) => ({ ...entry })),
      breaks: plan.breaks.map((entry) => ({ ...entry })),
    };
  }

  function poolOf(characterID, atMs = clock()) {
    return poolOfDay(member(characterID), dayIndexOf(toMs(atMs)));
  }

  // Sessions and breaks of the days from LOOKBACK_DAYS before `day` through
  // `day + ahead`, in order, with overlapping or touching sessions merged so
  // every transition is real. One more day is read at the far end so a session
  // running into it is merged and ends where it really does. Kept per member
  // for the last (day, ahead) asked, since callers sweep many members at one
  // time and ask each again soon.
  function timeline(characterID, day, ahead) {
    const known = member(characterID);
    const held = known.line;
    if (held && held.day === day && held.ahead === ahead) return held;
    const sessions = [];
    const breaks = [];
    for (let d = day - LOOKBACK_DAYS; d <= day + ahead + 1; d += 1) {
      const plan = planOf(characterID, d);
      for (const entry of plan.sessions) sessions.push({ ...entry });
      for (const entry of plan.breaks) breaks.push({ ...entry });
    }
    const line = { day, ahead, sessions: mergeRanges(sessions), breaks: mergeRanges(breaks) };
    known.line = line;
    return line;
  }

  function stateAt(characterID, atMs = clock()) {
    const at = toMs(atMs);
    const pool = poolOf(characterID, at);
    if (!enabled) return { online: true, onBreak: false, pool, sessionEndsAtMs: null, nextLogonAtMs: null };
    const day = dayIndexOf(at);
    let line = timeline(characterID, day, NEAR_DAYS);
    const current = line.sessions.find((session) => session.startMs <= at && at < session.endMs);
    if (current) {
      const onBreak = line.breaks.some((entry) => entry.startMs <= at && at < entry.endMs);
      return { online: true, onBreak, pool, sessionEndsAtMs: current.endMs, nextLogonAtMs: null };
    }
    let next = line.sessions.find((session) => session.startMs > at);
    if (!next) {
      line = timeline(characterID, day, SEARCH_DAYS);
      next = line.sessions.find((session) => session.startMs > at);
    }
    return { online: false, onBreak: false, pool, sessionEndsAtMs: null, nextLogonAtMs: next ? next.startMs : null };
  }

  // The next moment after atMs that the member goes online, offline, onto a
  // break or off one; null when schedules are off or nothing changes soon.
  function nextChange(characterID, atMs = clock()) {
    if (!enabled) return null;
    const at = toMs(atMs);
    const day = dayIndexOf(at);
    for (const ahead of [NEAR_DAYS, SEARCH_DAYS]) {
      const line = timeline(characterID, day, ahead);
      let best = null;
      for (const entry of [...line.sessions, ...line.breaks]) {
        for (const time of [entry.startMs, entry.endMs]) if (time > at && (best === null || time < best)) best = time;
      }
      if (best !== null) return best;
    }
    return null;
  }

  return { enabled: () => enabled, poolOf, dayPlan, stateAt, nextChange, settings: () => ({ ...settings }) };
}

// Whether a member may take new work at atMs: no schedule (or schedules off)
// means always; otherwise it must be online and not on a break. Work it
// already has is not asked about (it finishes). Never throws: a schedule that
// fails says yes.
function canTakeWork(schedule, characterID, atMs) {
  if (!schedule || typeof schedule.stateAt !== "function") return true;
  try {
    if (typeof schedule.enabled === "function" && schedule.enabled() === false) return true;
    const state = schedule.stateAt(characterID, atMs);
    return !state || (state.online !== false && state.onBreak !== true);
  } catch (_) {
    return true;
  }
}

module.exports = {
  createMemberSchedule,
  canTakeWork,
  POOLS,
  PLAY_HOURS,
  DAY_VARIATION,
  DAY_OFF_RATE,
  BREAKS,
  CLUSTERS,
  FLAT_WEIGHT,
  DRIFT_MONTH_DAYS,
  DRIFT_CHANCES,
  DEFAULT_SETTINGS,
  HOUR,
  MINUTE,
  DAY,
};
