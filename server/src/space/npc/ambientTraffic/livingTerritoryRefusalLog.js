"use strict";

// b29 (FIND health warnings, 20 Nov): how the territory check's refusals are logged. Log only: the check,
// TERRITORY_REFUSAL_LIMIT and the go-home (b22 B3 #390) stay in livingTerritorialPopulation.js.
//   - refused(line, flight, atMs, reason): the per-flight line (once per refusal episode) is INFO, and counted.
//   - sentHome(flight, { checks, routeID, nowMs }): counted only, no line of its own.
//   - flush(atMs): once a minute at most, one summary of the minute: INFO, or a WARN when the minute sent at
//     least one flight home (with the count, the top reason and the flight ids, capped).
// The runtime calls flush on every scheduled flight entry; it is one comparison until a minute has passed.
// Memory: small count maps cleared at every summary, and a capped flightID -> reason map for flights refused
// but not yet sent home or cleared.
const SUMMARY_MS = 60 * 1000;
const TOP = 3;
const MAX_KEYS = 64;
const MAX_IDS = 8;
const MAX_REASONS = 512;

// The leading lower-case words of a route id: "living_faction_500004_60009550_60009499" -> "living_faction",
// "station_collection_station-collection:<uuid>_60000682_60002443" -> "station_collection".
function routeKind(routeID) {
  const text = String(routeID ?? "unknown");
  const words = [];
  for (const part of text.split("_")) { if (!/^[a-z]+$/.test(part)) break; words.push(part); }
  return words.length ? words.join("_") : text;
}

function createTerritoryRefusalLog(options = {}) {
  const log = options.log || require("../../../utils/logger");
  // World time from the simulation clock (livingSimClockSweep); tests pass their own.
  const nowMs = options.nowMs || require("./livingSimClock").simNow;
  const info = line => (typeof log.info === "function" ? log.info(line) : log.warn?.(line));
  const clock = atMs => (Number.isFinite(atMs) ? atMs : nowMs());
  let windowStartMs = -Infinity, refusals = 0, sentHome = 0;
  const kinds = new Map(), factions = new Map(), reasons = new Map(), homeReasons = new Map();
  const homeIDs = [];
  const reasonByFlight = new Map(); // flightID -> reason of its current refusal episode
  const bump = (map, key) => { if (map.has(key) || map.size < MAX_KEYS) map.set(key, (map.get(key) || 0) + 1); };
  const top = (map, n = TOP) => [...map].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, n).map(([key, count]) => `${key} ${count}`).join(", ");

  // Writes the summary of the minute that ended, if it had anything; returns true when it wrote one.
  function flush(atMs) {
    const now = clock(atMs);
    if (now - windowStartMs < SUMMARY_MS) return false;
    if (refusals === 0 && sentHome === 0) { windowStartMs = now; return false; }
    const minutes = Math.max(1, Math.round((now - windowStartMs) / 60000));
    const body = `[LivingUniverse] territory check: ${refusals} flight(s) refused, ${sentHome} sent home in the last ` +
      `${minutes} min (reasons: ${top(reasons) || "none"}; route kinds: ${top(kinds) || "none"}; ` +
      `factions: ${top(factions) || "none"})`;
    if (sentHome > 0) {
      const more = sentHome > homeIDs.length ? ` (+${sentHome - homeIDs.length} more)` : "";
      log.warn(`${body}; sent home: ${homeIDs.join(", ")}${more} (top reason ${top(homeReasons, 1) || "unknown"})`);
    } else info(body);
    windowStartMs = now; refusals = 0; sentHome = 0; homeIDs.length = 0;
    kinds.clear(); factions.clear(); reasons.clear(); homeReasons.clear();
    return true;
  }

  function refused(line, flight, atMs, reason) {
    flush(atMs);
    refusals += 1;
    const why = String(reason || "unknown");
    bump(kinds, routeKind(flight?.routeID));
    bump(factions, String(flight?.homeFactionID ?? "unknown"));
    bump(reasons, why);
    const id = String(flight?.flightID);
    reasonByFlight.delete(id);
    if (reasonByFlight.size >= MAX_REASONS) reasonByFlight.delete(reasonByFlight.keys().next().value);
    reasonByFlight.set(id, why);
    info(line);
  }

  function wentHome(flight, { nowMs: atMs } = {}) {
    flush(atMs);
    sentHome += 1;
    const id = String(flight?.flightID);
    if (homeIDs.length < MAX_IDS) homeIDs.push(id);
    bump(homeReasons, reasonByFlight.get(id) || "unknown");
    reasonByFlight.delete(id);
  }

  return { refused, sentHome: wentHome, flush, tracked: () => reasonByFlight.size };
}

module.exports = { createTerritoryRefusalLog, routeKind, SUMMARY_MS };
