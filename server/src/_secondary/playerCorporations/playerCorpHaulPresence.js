"use strict";

// b34 corp hauling in view, slice 2: a corp member on a courier / center haul /
// work trip is drawn as a real hull while a player is in the system the trip is
// passing through, at the place its virtual clock says (playerCorpHaulTrips).
//
// Nothing here is the trip: cargo, pay, arrival and the member row stay the
// virtual result and are never written. The hull is a picture of the clock, so
// a restart, a leave or a return only redraws it: one hull per member, time
// counted once (the trip's own saved clock is the only clock). A hull destroyed
// on grid (a wreck where it flew, as op hulls) is not drawn again in that slice
// and is reported to the trip's owner through onHullLost: the trip's own settle
// then ends it as lost (73c). Removed without a wreck: nothing is reported.
//
// Shape follows playerCorpIdlePresence / playerCorpOpSquads: a poll that costs
// a Map lookup per trip while nobody watches, the physical budget, a retry wait.

const { visitAt } = require("./playerCorpHaulTrips");
const { wreckOf } = require("./salvage/memberWrecks");

const POLL_MS = 5 * 1000;
const LEAVE_LEAD_MS = 8 * 1000;
const MIN_SHOW_MS = 5 * 1000;
const RETRY_MS = 10 * 1000;
const MAX_HULLS = 25;
const OPERATOR_KIND = "player_corp_haul";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function lerp(from, to, fraction) {
  const at = (key) => (Number(from[key]) || 0) + ((Number(to[key]) || 0) - (Number(from[key]) || 0)) * fraction;
  return { x: at("x"), y: at("y"), z: at("z") };
}

// deps: listTrips() -> [{ key, kind, corporationID, characterID, hullID,
//   hullTypeID, fromSystemID, toSystemID, startedAtMs, arriveAtMs, name? }],
//   routeOf(fromSystemID, toSystemID, trip) -> [systemID...],
//   getScene(systemID) -> { sessions: Map } | null (never loads one),
//   anchorsFor(systemID, visit) -> { from: {x,y,z}, to: {x,y,z} } | null,
//   hulls: { spawn(request) -> entityID|0, goto(entityID, point), warpOff(entityID),
//     remove(systemID, entityID), exists(systemID, entityID) },
//   enabled(), now(), maxHulls, physicalBudget { reserve, release }?, setRepeating?, clearRepeating?, log?
function createHaulPresence(deps = {}) {
  for (const name of ["listTrips", "routeOf", "getScene", "anchorsFor", "hulls"]) {
    if (!deps[name]) throw new TypeError(`createHaulPresence requires ${name}`);
  }
  const { listTrips, routeOf, getScene, anchorsFor, hulls } = deps;
  const enabledFn = typeof deps.enabled === "function" ? deps.enabled : () => true;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const maxHulls = Math.max(1, toPositiveInt(deps.maxHulls, MAX_HULLS));
  const budget = deps.physicalBudget || null;
  const setRepeating = deps.setRepeating || ((fn, ms) => {
    const handle = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpHaulPresence", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearRepeating = deps.clearRepeating || ((handle) => clearInterval(handle));
  const log = deps.log || null;
  // (characterID) -> whether another presence (combat in view, idle mining) draws the member now: one hull per member.
  const drawnElsewhere = typeof deps.drawnElsewhere === "function" ? deps.drawnElsewhere : () => false;
  // (characterID, systemID) -> sheltering from danger in THAT system right
  // now (playerCorpDanger): its hull is not drawn again there until the hold
  // lifts, and its disappearance is a hold, not a lost visit. In any other
  // system the member is a normal picture (a corp pilot hides only where it
  // fled from, like a faction flight).
  const held = typeof deps.held === "function" ? deps.held : () => false;
  // (systemID): the danger watch (playerCorpDanger.pollSystem) for the systems
  // this presence draws, run in this same 5 s poll (no timer of its own).
  const dangerPoll = typeof deps.dangerPoll === "function" ? deps.dangerPoll : null;
  // ({ trip, systemID, entityID, scene, wreck }) -> void: the drawn hull was
  // destroyed on grid (73c). The trip's own settle books the one loss under the
  // trip key; this poll only reports it, once per hull, and never throws.
  const onHullLost = typeof deps.onHullLost === "function" ? deps.onHullLost : null;
  // Item 87 (owner Q6): when corp flights are the truth, a hauler's hull is
  // the flight itself (materialized by the journey engine, one owner), so this
  // clock-drawn picture retires: no hull is spawned from the trip record.
  const flightsActive = typeof deps.flightsActive === "function" ? deps.flightsActive : () => false;

  // characterID -> { entityID, systemID, visitKey, reservationID, leaving, trip }
  const live = new Map();
  // visitKey -> true: hulls lost on grid (not drawn again in that slice).
  const lostVisits = new Set();
  // visitKey -> next try (ms) after a refused spawn.
  const retryAt = new Map();
  let handle = null;
  let reservationSerial = 0;

  // The one report of a lost hull: a wreck of that entity was seen (op rule).
  function reportLost(entry) {
    let scene = null;
    try { scene = getScene(entry.systemID); } catch (_) { scene = null; }
    const wreck = wreckOf(scene, entry.entityID);
    if (!wreck) return;
    try {
      onHullLost({ trip: entry.trip,
        characterID: toPositiveInt(entry.trip && entry.trip.characterID, 0),
        corporationID: toPositiveInt(entry.trip && entry.trip.corporationID, 0),
        systemID: entry.systemID, entityID: entry.entityID, scene, wreck });
    } catch (error) {
      if (log) log.warn(`[HaulPresence] lost hull ${entry.entityID} not reported: ${error.message}`);
    }
  }

  function observed(systemID) {
    const scene = getScene(systemID);
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  function drop(characterID) {
    const entry = live.get(characterID);
    if (!entry) return;
    live.delete(characterID);
    try {
      hulls.remove(entry.systemID, entry.entityID);
    } catch (error) {
      if (log) log.warn(`[HaulPresence] remove ${entry.entityID} failed: ${error.message}`);
    }
    if (budget && entry.reservationID && typeof budget.release === "function") {
      try { budget.release(entry.reservationID); } catch (_) { /* the budget expires its own */ }
    }
  }

  function spawn(trip, visit, nowMs) {
    const visitKey = `${trip.key}:${visit.index}`;
    if (lostVisits.has(visitKey)) return;
    if ((retryAt.get(visitKey) || 0) > nowMs) return;
    if (live.size >= maxHulls) return;
    if (drawnElsewhere(toPositiveInt(trip.characterID, 0))) return;
    const anchors = anchorsFor(visit.systemID, visit);
    if (!anchors || !anchors.from || !anchors.to) return;
    const characterID = toPositiveInt(trip.characterID, 0);
    let reservationID = null;
    if (budget) {
      reservationID = `${OPERATOR_KIND}:${trip.key}:${(reservationSerial += 1)}`;
      const reserved = budget.reserve({
        reservationID, ownerKind: OPERATOR_KIND, ownerID: trip.key, systemID: visit.systemID, shipCount: 1, nowMs,
      });
      if (!reserved || reserved.success !== true) {
        retryAt.set(visitKey, nowMs + RETRY_MS);
        return;
      }
    }
    const position = lerp(anchors.from, anchors.to, visit.fraction);
    const entityID = toPositiveInt(hulls.spawn({
      systemID: visit.systemID,
      scene: getScene(visit.systemID),
      characterID,
      corporationID: toPositiveInt(trip.corporationID, 0),
      hullID: trip.hullID || null,
      hullTypeID: toPositiveInt(trip.hullTypeID, 0),
      name: trip.name || String(characterID),
      key: trip.key,
      position,
      toPosition: anchors.to,
      visit,
    }), 0);
    if (!entityID) {
      retryAt.set(visitKey, nowMs + RETRY_MS);
      if (budget && reservationID && typeof budget.release === "function") budget.release(reservationID);
      return;
    }
    retryAt.delete(visitKey);
    live.set(characterID, { entityID, systemID: visit.systemID, visitKey, reservationID, leaving: false, trip });
    try {
      hulls.goto(entityID, anchors.to);
    } catch (error) {
      if (log) log.warn(`[HaulPresence] goto ${entityID} failed: ${error.message}`);
    }
  }

  // The hull leaves because danger warned it (playerCorpDanger): warp it off
  // and stop tracking it. That is a shelter, not a lost visit, so it is drawn
  // again if the trip still passes an observed system after the hold lifts.
  function shelter(characterID) {
    const id = toPositiveInt(characterID, 0);
    const entry = live.get(id);
    if (!entry) return false;
    live.delete(id);
    try { hulls.warpOff(entry.entityID); } catch (error) { if (log) log.warn(`[HaulPresence] warpOff ${entry.entityID} failed: ${error.message}`); }
    if (budget && entry.reservationID && typeof budget.release === "function") {
      try { budget.release(entry.reservationID); } catch (_) { /* the budget expires its own */ }
    }
    return true;
  }

  function poll() {
    const nowMs = now();
    if (!enabledFn() || flightsActive()) {
      for (const characterID of [...live.keys()]) drop(characterID);
      return;
    }
    const wanted = new Map(); // characterID -> { trip, visit }
    for (const trip of listTrips() || []) {
      const characterID = toPositiveInt(trip && trip.characterID, 0);
      if (!characterID || wanted.has(characterID) || !toPositiveInt(trip.hullTypeID, 0)) continue;
      const route = routeOf(trip.fromSystemID, trip.toSystemID, trip);
      if (!Array.isArray(route) || route.length === 0) continue;
      const visit = visitAt({ startedAtMs: trip.startedAtMs, arriveAtMs: trip.arriveAtMs, route }, nowMs);
      if (!visit) continue;
      wanted.set(characterID, { trip, visit });
    }
    // The danger watch of every system this presence draws: a shot or a lock
    // asks the hull to leave here, before the hull loops below.
    if (dangerPoll) {
      const watching = new Set();
      for (const entry of live.values()) watching.add(entry.systemID);
      for (const { visit } of wanted.values()) watching.add(visit.systemID);
      for (const systemID of watching) { try { dangerPoll(systemID); } catch (_) { /* the poll's own checks */ } }
    }
    // Hulls of trips that are over, moved on, or whose system nobody watches.
    for (const [characterID, entry] of [...live]) {
      const want = wanted.get(characterID);
      const visitKey = want ? `${want.trip.key}:${want.visit.index}` : null;
      if (held(characterID, entry.systemID)) {
        shelter(characterID);
        continue;
      }
      if (!want || visitKey !== entry.visitKey || !observed(entry.systemID)) {
        // A hull destroyed right at a visit boundary (or as its trip ends) is
        // still a kill: the wreck is checked before the drop. reportLost only
        // reports when a wreck of that entity exists, so a normal hand-over
        // (the hull still in space) reports nothing.
        if (onHullLost) reportLost(entry);
        drop(characterID);
        continue;
      }
      let present = true;
      try { present = hulls.exists(entry.systemID, entry.entityID); } catch (_) { present = false; }
      // The member flies the hull across a re-presentation too.
      if (present && typeof hulls.keepPilot === "function") hulls.keepPilot(entry.systemID, entry.entityID, characterID);
      if (!present) {
        // Destroyed (or gone) on grid: not drawn again in this slice.
        lostVisits.add(entry.visitKey);
        live.delete(characterID);
        if (budget && entry.reservationID && typeof budget.release === "function") budget.release(entry.reservationID);
        // A wreck where it flew means it was killed, not removed: report it so
        // the trip's own settle ends as lost (73c). Without a wreck, nothing.
        if (onHullLost) reportLost(entry);
        continue;
      }
      if (!entry.leaving && nowMs >= want.visit.segEndMs - LEAVE_LEAD_MS) {
        entry.leaving = true;
        try { hulls.warpOff(entry.entityID); } catch (error) { if (log) log.warn(`[HaulPresence] warpOff ${entry.entityID} failed: ${error.message}`); }
      }
    }
    for (const [characterID, { trip, visit }] of wanted) {
      if (live.has(characterID) || held(characterID, visit.systemID) || !observed(visit.systemID)) continue;
      if (visit.segEndMs - nowMs < MIN_SHOW_MS) continue;
      spawn(trip, visit, nowMs);
    }
    // Bounded memory: visits whose trip is gone are forgotten.
    if (lostVisits.size > 500) lostVisits.clear();
    if (retryAt.size > 500) retryAt.clear();
  }

  function start() {
    if (handle) return;
    handle = setRepeating(poll, POLL_MS);
  }

  function stop() {
    if (handle) clearRepeating(handle);
    handle = null;
    for (const characterID of [...live.keys()]) drop(characterID);
  }

  return Object.freeze({
    isLive: (characterID) => live.has(toPositiveInt(characterID, 0)),
    liveCount: () => live.size,
    shelter,
    poll,
    start,
    stop,
  });
}

module.exports = { LEAVE_LEAD_MS, MAX_HULLS, MIN_SHOW_MS, OPERATOR_KIND, POLL_MS, RETRY_MS, createHaulPresence };
