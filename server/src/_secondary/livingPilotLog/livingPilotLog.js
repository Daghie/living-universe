"use strict";

// One info line per Living Universe pilot state change, so a Gridcheck or test
// report can grep why a pilot did what it did:
//
//   [LivingPilot] flight=<id> ship=<entityID|0> system=<id> state=<from>-><to> reason=<text>
//   [LivingPilot] flight=<id> suppressed=<K>
//
// An optional `extra` {key: value} adds " key=value" after reason (max 4 keys, short sanitized values).
//
// Cost gate (5,000 pilots would otherwise write ~45 MB/h): a call writes only
// when the caller passes observed:true (a player is in that system) or
// involved:true (help call, hunt, chase, locked or shot by a player). Every
// other call is dropped before anything is built, unless the debug switch
// LU_PILOT_LOG_ALL=1 is set (default off).
//
// Past the gate: identical consecutive states (same `to`) per flight+ship are
// dropped, and a flight writes at most MAX_LINES_PER_WINDOW lines per minute;
// the rest is reported once as the suppressed line when the minute rolls over
// or on flushSuppressed. At most MAX_TRACKED_FLIGHTS flights are remembered
// (oldest dropped); call forgetFlight(flightID) when a flight retires.
// Docs: docs/LU-DEVELOPMENT.md, "Pilot decision log".

const WINDOW_MS = 60_000;
const MAX_LINES_PER_WINDOW = 6;
const MAX_TRACKED_FLIGHTS = 10_000;
const MAX_EXTRA_KEYS = 4;
const MAX_EXTRA_VALUE = 24;

module.exports = {
  MAX_LINES_PER_WINDOW,
  MAX_TRACKED_FLIGHTS,
  WINDOW_MS,
  createPilotLog,
  logPilotState,
  forgetFlight,
  flushSuppressed,
  resetForTests,
};

const path = require("path");
const log = require(path.join(__dirname, "../../utils/logger"));

function clean(value, fallback) {
  const text = String(value === undefined || value === null || value === "" ? fallback : value);
  return /\s/.test(text) ? text.replace(/\s+/g, "_") : text;
}

// Optional { key: value } rendered as " key=value": at most MAX_EXTRA_KEYS keys, keys [a-z0-9_] only,
// values cut to MAX_EXTRA_VALUE characters, so a caller cannot grow a line.
function renderExtra(extra) {
  if (!extra || typeof extra !== "object") return "";
  let out = "";
  let count = 0;
  for (const key of Object.keys(extra)) {
    if (count >= MAX_EXTRA_KEYS) break;
    const safeKey = String(key).toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 16);
    if (!safeKey) continue;
    out += ` ${safeKey}=${clean(extra[key], "none").replace(/=/g, ":").slice(0, MAX_EXTRA_VALUE)}`;
    count += 1;
  }
  return out;
}

// observed:true / involved:true, or scope: "observed" | "involved" | "help".
function inScope(fields) {
  return fields.observed === true || fields.involved === true ||
    fields.scope === "observed" || fields.scope === "involved" || fields.scope === "help";
}

function createPilotLog({ info, now = Date.now, debugAll } = {}) {
  const write = typeof info === "function" ? info : (line) => log.info(line);
  const allOn = typeof debugAll === "function"
    ? debugAll
    : () => process.env.LU_PILOT_LOG_ALL === "1";
  // flight -> { startMs, lines, suppressed, ships: Map<ship, lastTo> }
  const flights = new Map();

  function logState(fields) {
    if (!fields || (!inScope(fields) && !allOn())) {
      return false;
    }
    const { flightID, entityID, systemID, from, to, reason, extra } = fields;
    const flight = clean(flightID, "none");
    const ship = Math.trunc(Number(entityID)) || 0;
    const stateTo = clean(to, "unknown");
    let entry = flights.get(flight);
    if (entry && entry.ships.get(ship) === stateTo) {
      return false;
    }
    const nowMs = Number(now());
    if (!entry) {
      if (flights.size >= MAX_TRACKED_FLIGHTS) {
        flights.delete(flights.keys().next().value);
      }
      entry = { startMs: nowMs, lines: 0, suppressed: 0, ships: new Map() };
      flights.set(flight, entry);
    } else if (nowMs - entry.startMs >= WINDOW_MS) {
      if (entry.suppressed > 0) {
        write(`[LivingPilot] flight=${flight} suppressed=${entry.suppressed}`);
      }
      entry.startMs = nowMs;
      entry.lines = 0;
      entry.suppressed = 0;
    }
    if (entry.lines >= MAX_LINES_PER_WINDOW) {
      entry.suppressed += 1;
      return false;
    }
    entry.lines += 1;
    entry.ships.set(ship, stateTo);
    write(
      `[LivingPilot] flight=${flight} ship=${ship} system=${Math.trunc(Number(systemID)) || 0}` +
      ` state=${clean(from, "unknown")}->${stateTo} reason=${clean(reason, "none")}` +
      renderExtra(extra),
    );
    return true;
  }

  // A retiring flight reports its pending suppressed count first, then leaves the map (B5a PL-05).
  function forget(flightID) {
    const flight = clean(flightID, "none");
    const entry = flights.get(flight);
    if (entry && entry.suppressed > 0) write(`[LivingPilot] flight=${flight} suppressed=${entry.suppressed}`);
    flights.delete(flight);
  }

  function flush() {
    for (const [flight, entry] of flights) {
      if (entry.suppressed > 0) {
        write(`[LivingPilot] flight=${flight} suppressed=${entry.suppressed}`);
        entry.suppressed = 0;
      }
    }
  }

  return { logState, forget, flush, reset: () => flights.clear(), size: () => flights.size };
}

const shared = createPilotLog();

function logPilotState(fields) {
  return shared.logState(fields);
}

function forgetFlight(flightID) {
  shared.forget(flightID);
}

function flushSuppressed() {
  shared.flush();
}

function resetForTests() {
  shared.reset();
}
