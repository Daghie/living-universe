"use strict";

// What the LU Corp window is told about a member's online hours (member schedules S-6).
//
//   listEntry(schedule, characterID, atMs, shown)   one member of the Members list
//     -> null when schedules are off, else { state: "online"|"break"|"offline", late }
//   detailEntry(schedule, characterID, atMs, shown) one member's page
//     -> null when schedules are off, else { state, late, pool, poolRange, dayOff, dayStartMs,
//        sessions, breaks, sessionEndsAtMs, nextLogonAtMs, usual }
//
// `shown` is whether the member shows online right now (lib/members/memberPresence), which
// stays true past the session end while it is busy; late means shown online though the
// schedule says it is off. Times are UTC milliseconds. Never throws: a failing schedule
// reads as no schedule.

const { PLAY_HOURS } = require("./memberSchedule");

const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;
const DAY = 24 * HOUR;
const USUAL_DAYS = 14;

function active(schedule) {
  return Boolean(schedule && typeof schedule.stateAt === "function" &&
    (typeof schedule.enabled !== "function" || schedule.enabled() !== false));
}

function stateWord(state, shown) {
  if (state.online) return { state: state.onBreak ? "break" : "online", late: false };
  if (shown !== false) return { state: "online", late: true };
  return { state: "offline", late: false };
}

function listEntry(schedule, characterID, atMs, shown) {
  if (!active(schedule)) return null;
  try {
    return stateWord(schedule.stateAt(characterID, atMs), shown);
  } catch (_) {
    return null;
  }
}

// The usual first logon and day length, from the last USUAL_DAYS days' plans
// (circular mean of the logon minute so a night owl around midnight stays sane).
function usualHours(schedule, characterID, dayStartMs) {
  let sin = 0;
  let cos = 0;
  let spans = 0;
  let played = 0;
  let days = 0;
  for (let back = 1; back <= USUAL_DAYS; back += 1) {
    const plan = schedule.dayPlan(characterID, dayStartMs - back * DAY);
    if (plan.dayOff || plan.sessions.length === 0) continue;
    const first = plan.sessions[0];
    const last = plan.sessions[plan.sessions.length - 1];
    const angle = ((((first.startMs % DAY) + DAY) % DAY) / DAY) * 2 * Math.PI;
    sin += Math.sin(angle);
    cos += Math.cos(angle);
    spans += last.endMs - first.startMs;
    for (const session of plan.sessions) played += session.endMs - session.startMs;
    days += 1;
  }
  if (days === 0) return null;
  const meanAngle = Math.atan2(sin, cos);
  const startMin = Math.round(((meanAngle / (2 * Math.PI) + 1) % 1) * 24 * 60) % (24 * 60);
  return {
    startMin,
    spanMin: Math.round(spans / days / MINUTE),
    hoursPerDay: Math.round((played / days / HOUR) * 10) / 10,
    daysOff: USUAL_DAYS - days,
    days: USUAL_DAYS,
  };
}

function detailEntry(schedule, characterID, atMs, shown) {
  if (!active(schedule)) return null;
  try {
    const state = schedule.stateAt(characterID, atMs);
    const dayStartMs = Math.floor(atMs / DAY) * DAY;
    const plan = schedule.dayPlan(characterID, dayStartMs);
    const range = PLAY_HOURS[plan.pool] || null;
    // A session that began late yesterday and runs past midnight belongs to today's list too.
    const before = schedule.dayPlan(characterID, dayStartMs - DAY);
    const carried = before.sessions.filter((entry) => entry.endMs > dayStartMs).map((entry) => ({ ...entry, carried: true }));
    const carriedBreaks = before.breaks.filter((entry) => entry.endMs > dayStartMs).map((entry) => ({ ...entry, carried: true }));
    return {
      ...stateWord(state, shown),
      pool: plan.pool,
      poolRange: range ? { minHours: range.min, maxHours: range.max } : null,
      dayOff: plan.dayOff && carried.length === 0,
      dayStartMs,
      sessions: carried.concat(plan.sessions),
      breaks: carriedBreaks.concat(plan.breaks),
      sessionEndsAtMs: state.sessionEndsAtMs,
      nextLogonAtMs: state.nextLogonAtMs,
      usual: usualHours(schedule, characterID, dayStartMs),
    };
  } catch (_) {
    return null;
  }
}

module.exports = { listEntry, detailEntry };
