"use strict";

// C97 (owner 28 Dec 2026): the way a corp's haulers fly, and the CEO's choice of it.
//
//   safer    (default, also for a corp that never chose) between two high-sec systems the high-sec way whenever there is
//            one, however long. Else (an end in low-sec, a high-sec island, Incursions on every high-sec way): null-sec
//            only when there is no other way, and low-sec left out as long as that costs at most EXTRA_JUMPS_PER_LOW_SEC
//            extra jumps for each system. Around the systems the corp was just attacked in (the danger map's reds,
//            30 min) as long as that costs no extra low-sec or null-sec.
//   shorter  the fewest jumps, around those same reds when a way around exists.
//
// ONE answer for every reader, so none can differ from another: the route book and the journey of a flown trip
// (playerCorpFlightHaul hands both the same list), the journey's own later plans (journeyWay), the trip clock used when
// no ship flew (tripPlan) and the hauls in view (drawnWay). An Incursion system is never on a way while another one
// exists; the journey keeps its own rule on top (livingMissionJourney pathTo: wait, never through).
// Only the kinds below are steered: miners, ops, role windows and house moves keep the plain gate path.
//
// The search is its own because it weighs null-sec, low-sec and jumps; marketTopology's avoidSystems takes a fixed list and
// answers "no way" as soon as a low-sec end lies more than one jump deep. The plain shortest path stays marketTopology's.
// Bounded: one answer per choice + ends + danger state is kept (WAY_CACHE_MAX), so many haulers on one road search once.
//
// Saved: /haulRoutes/<corpID> = { style }, one small group like /combatMissions. Nothing else, no trip field.

const { createBoundedLruMap } = require("../boundedLruMap");
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("./jobs/couriers");

const STYLES = Object.freeze(["safer", "shorter"]);
const DEFAULT_STYLE = "safer";
const HAUL_KINDS = new Set(["courier", "center_haul_out", "center_haul_in", "corp_haul"]);
const WAY_CACHE_MAX = 2000;
const DRAWN_CACHE_MAX = 500;
// Safer without a high-sec way: a longer way is taken only while it costs at most this many extra jumps for each low-sec
// system it leaves out. Measured on the real map (C97, 28 Dec 2026): 96 % of the low-sec that no limit at all would leave
// out, for two thirds of its extra jumps (2,000 trips with one end in low-sec).
const EXTRA_JUMPS_PER_LOW_SEC = 10;
// What one more system on the way costs. A draw goes to the way with fewer low-sec systems (the + 1); one null-sec system
// costs more than any way without it.
const JUMP_COST = 1000;
const LOW_SEC_COST = EXTRA_JUMPS_PER_LOW_SEC * JUMP_COST + 1;
const NULL_SEC_COST = 1_000_000_000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// The way whose jumps and systems cost the least: JUMP_COST a jump plus riskOf (0 or more) each system between the ends,
// through systems `enter` allows (the target is always allowed). -> the systems from `from` to `to`, or null.
function leastCostlyWay({ from, to, neighbors, enter, riskOf }) {
  const previous = new Map();
  const open = new Map([[0, [[from, 0]]]]);   // cost so far -> [[system, came from]]
  while (open.size) {
    const cost = Math.min(...open.keys());
    for (const [systemID, cameFrom] of open.get(cost)) {
      if (previous.has(systemID)) continue;
      previous.set(systemID, cameFrom);
      if (systemID === to) {
        const systems = [];
        for (let at = to; at; at = previous.get(at)) systems.push(at);
        return systems.reverse();
      }
      for (const next of neighbors(systemID) || []) {
        if (previous.has(next) || (next !== to && !enter(next))) continue;
        const nextCost = cost + JUMP_COST + (next !== to ? riskOf(next) : 0);
        if (!open.has(nextCost)) open.set(nextCost, []);
        open.get(nextCost).push([next, systemID]);
      }
    }
    open.delete(cost);
  }
  return null;
}

// deps: getCorporationRecord(id), repo, table (the planning table), topology() -> { getShortestPath,
// getNeighborSystemIDs }, isHighSec(systemID), isNullSec(systemID) (the game's rounded rule), dangerMap() (livingDangerMap shared),
// dangerIDsOf(corporationID) -> the danger map ids of the corp (playerCorpDanger dangerFactionIDsOf), now, log.
function createHaulRoutes(deps = {}) {
  const { getCorporationRecord, topology, isHighSec, isNullSec, dangerMap } = deps;
  for (const [name, value] of Object.entries({ getCorporationRecord, topology, isHighSec, isNullSec, dangerMap })) {
    if (typeof value !== "function") throw new TypeError(`createHaulRoutes requires ${name}`);
  }
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const dangerIDsOf = typeof deps.dangerIDsOf === "function" ? deps.dangerIDsOf : () => [];
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const styles = new Map();
  const cache = createBoundedLruMap(WAY_CACHE_MAX);
  const drawn = createBoundedLruMap(DRAWN_CACHE_MAX);
  const counters = { asked: 0, searches: 0 };

  // ---- the setting ----

  function load(corpID) {
    if (styles.has(corpID)) return { style: styles.get(corpID), readable: true };
    let style = DEFAULT_STYLE;
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/haulRoutes/${corpID}`);
        if (result && result.success && result.data && STYLES.includes(result.data.style)) style = result.data.style;
      } catch (error) {
        if (log) log.warn(`[haulRoutes] setting unreadable corp=${corpID}: ${error.message}`);
        return { style, readable: false };
      }
    }
    styles.set(corpID, style);
    return { style, readable: true };
  }

  const of = (corporationID) => ({ style: load(toPositiveInt(corporationID, 0)).style });

  // CEO only. request: { corporationID, characterID, style }. Trips under way keep their way; the next one uses it.
  function set(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const style = String(request.style || "").toLowerCase();
    if (!STYLES.includes(style)) return { success: false, errorMsg: "PLAYER_CORP_HAUL_ROUTES_INVALID" };
    if (repo) {
      try {
        const written = repo.write(table, `/haulRoutes/${corpID}`, { style, updatedAtMs: now() });
        if (written && written.success === false) return { success: false, errorMsg: "PLAYER_CORP_HAUL_ROUTES_NOT_SAVED" };
      } catch (_) {
        return { success: false, errorMsg: "PLAYER_CORP_HAUL_ROUTES_NOT_SAVED" };
      }
    }
    styles.set(corpID, style);
    return { success: true, data: { style } };
  }

  // ---- the way ----

  // What the corp's haulers go around now: { key, red(systemID), blocked(systemID) }. The key changes with it.
  function dangerOf(corpID) {
    const map = dangerMap();
    const reds = new Set();
    for (const id of corpID ? dangerIDsOf(corpID) || [] : []) for (const systemID of map.redSystemIDs(id)) reds.add(systemID);
    const blockedVersion = map.dependencyFor(0, []).blockedVersion;
    return {
      key: `${blockedVersion}|${[...reds].sort((a, b) => a - b).join(",")}`,
      red: (systemID) => reds.has(systemID),
      blocked: (systemID) => map.isBlocked(systemID),
    };
  }

  function computeWay(style, from, to, danger) {
    const world = topology();
    const neighbors = (systemID) => world.getNeighborSystemIDs(systemID);
    const lowSec = (systemID) => !isHighSec(systemID);
    const clear = (systemID) => !danger.red(systemID) && !danger.blocked(systemID);
    const open = (systemID) => !danger.blocked(systemID);
    const risk = (systemID) => (isNullSec(systemID) ? NULL_SEC_COST : lowSec(systemID) ? LOW_SEC_COST : 0);
    const riskOn = (systems) => systems.slice(1, -1).reduce((sum, systemID) => sum + risk(systemID), 0);
    const search = (enter, riskOf) => {
      counters.searches += 1;
      return leastCostlyWay({ from, to, neighbors, enter, riskOf });
    };
    if (style === "safer") {
      // Both ends in high-sec: the high-sec way, however long; the limit is not asked.
      const highOnly = (enter) => (systemID) => enter(systemID) && !lowSec(systemID);
      const high = lowSec(from) || lowSec(to) ? null : search(highOnly(clear), risk) || search(highOnly(open), risk);
      if (high) return high;
      // Else the least null-sec there is, then low-sec against jumps by the limit.
      const around = search(clear, risk);
      if (around && riskOn(around) === 0) return around;
      const through = search(open, risk);
      // Going around a red must not cost low-sec or null-sec: high-sec comes first.
      const best = !around || (through && riskOn(through) < riskOn(around)) ? through : around;
      if (best) return best;
    }
    const plain = world.getShortestPath(from, to) || [];
    const inside = plain.slice(1, -1);
    if (inside.every(clear)) return plain;
    const free = () => 0;
    return search(clear, free) || (inside.every(open) ? null : search(open, free)) || plain;
  }

  function wayOf(style, corpID, from, to) {
    if (!from || !to) return [];
    if (from === to) return [from];
    counters.asked += 1;
    const danger = dangerOf(corpID);
    const key = `${style}|${from}|${to}|${danger.key}`;
    let way = cache.get(key);
    if (!way) {
      way = computeWay(style, from, to, danger).map((id) => toPositiveInt(id, 0));
      cache.set(key, way);
    }
    return [...way];
  }

  // The corp's way from A to B by its own setting; [] when there is none.
  function way(corporationID, fromSystemID, toSystemID) {
    const corpID = toPositiveInt(corporationID, 0);
    return wayOf(of(corpID).style, corpID, toPositiveInt(fromSystemID, 0), toPositiveInt(toSystemID, 0));
  }

  // The ways a trip may take, the corp's own first, then each one with fewer jumps (for a trip that has a deadline). A
  // shorter one through an Incursion is none: the journey would leave it for a way of its own, unlike the route book's.
  function ways(corporationID, fromSystemID, toSystemID) {
    const corpID = toPositiveInt(corporationID, 0);
    const from = toPositiveInt(fromSystemID, 0);
    const to = toPositiveInt(toSystemID, 0);
    const list = [way(corpID, from, to)];
    const map = dangerMap();
    for (const next of [wayOf("shorter", corpID, from, to), from && to ? topology().getShortestPath(from, to) || [] : []]) {
      if (next.length && next.length < list[list.length - 1].length && !next.slice(1, -1).some((id) => map.isBlocked(id))) list.push([...next]);
    }
    return list.filter((entry) => entry.length > 0);
  }

  // The journey engine's question (getJourneyPath). A trip being ordered now is answered with the very list its route
  // book got (flight.tripWay, set by playerCorpFlightHaul for that moment only); a hauler already on the road that has
  // to plan again (an Incursion ahead, the way back) with the corp's way from where it is. null = not a haul.
  function journeyWay(source, target, flight, kind) {
    const planned = flight && flight.tripWay;
    if (Array.isArray(planned) && planned[0] === Number(source) && planned[planned.length - 1] === Number(target)) return [...planned];
    if (!HAUL_KINDS.has(String(kind || ""))) return null;
    const found = way(flight && flight.corpID, source, target);
    return found.length ? found : null;
  }

  // The trip clock's question (couriers, centerHauls, piPickups): the jumps of the corp's way, detoured when that is not
  // the plain shortest one. null = the plain count stands.
  function tripPlan(corporationID, fromSystemID, toSystemID) {
    const systemIDs = way(corporationID, fromSystemID, toSystemID);
    if (systemIDs.length < 2) return null;
    const plain = topology().getShortestPath(Number(fromSystemID), Number(toSystemID)) || [];
    if (plain.length === systemIDs.length) return null;
    return { jumps: systemIDs.length - 1, detoured: true, systemIDs };
  }

  // The hauls in view: the way of a trip that has only its clock (no flight). The one whose length is the clock's (a trip
  // from before the setting, or one a deadline sent the short way), kept for the whole trip.
  function drawnWay(trip = {}) {
    const key = `${trip.key}|${trip.fromSystemID}|${trip.toSystemID}|${trip.startedAtMs}`;
    let found = drawn.get(key);
    if (!found) {
      const list = ways(trip.corporationID, trip.fromSystemID, trip.toSystemID);
      list.push(topology().getShortestPath(Number(trip.fromSystemID), Number(trip.toSystemID)) || []);
      const lengthMs = Number(trip.arriveAtMs) - Number(trip.startedAtMs);
      found = list.find((entry) => TRIP_BASE_MS + TRIP_PER_JUMP_MS * (entry.length - 1) === lengthMs) || list[0] || [];
      drawn.set(key, found);
    }
    return [...found];
  }

  return Object.freeze({ drawnWay, journeyWay, of, set, stats: () => ({ ...counters, kept: cache.size }), tripPlan, way, ways });
}

module.exports = { DEFAULT_STYLE, HAUL_KINDS, STYLES, WAY_CACHE_MAX, createHaulRoutes, leastCostlyWay };
