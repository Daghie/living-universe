"use strict";

// Real presence for Living Universe flights (BASE B1, owner Idea 1, 29 Oct 2026): every pilot in
// the same solar system as a player is physical at its true position; pilots elsewhere stay
// virtual. This file is the policy half -- who goes first, how long a refused or failed flight
// waits before the next attempt, what the log says -- and holds no scene or hull. The movement
// half is livingUniverseRuntime (materializeAtProgress) and livingVirtualPosition (where a
// virtual flight is).
//
// Everything here is runtime memory. Nothing is written to a flight row: the saved rows are
// rewritten whenever they change, and a per-pass timestamp would change every one of them every
// pass.

const JUMP_IN_CLOAK_MS = 3_000;
// Spawning is the one expensive thing an observed pass does. Flights that are exempt from the
// per-tick COUNT cap (involved, just jumped in, the player-entered sweep) are still held to a
// per-tick TIME budget, so twelve guard wings jumping in at once spread over a few ticks inside
// the jump cloak instead of landing in one stall. At least one flight is always let through a tick.
const SPAWN_BUDGET_MS = 8;
// A flight that could not be placed, or whose plan failed, tries again no sooner than this.
const RETRY_MS = 3_000;
// How long a flight that is past its deadline may be held back for want of room before it is
// allowed to carry on unseen. A refused flight is never skipped while a player is looking.
const HOLD_MAX_MS = 90_000;
const RECENT_JUMP_MS = 120_000;
const JUMPED_IN_MS = 30_000;
const SWEEP_WINDOW_MS = 10_000;
const SWEEP_PRIORITY_COUNT = 24;
const REFUSAL_LOG_INTERVAL_MS = 30_000;
const MAX_TRACKED = 4_000;

// Lower is first.
const CLASS = Object.freeze({ INVOLVED: 0, JUMP_IN: 1, NEAR: 2, REST: 3 });

const REFUSAL = Object.freeze({
  BATCH: "BATCH", SYSTEM_LIMIT: "SYSTEM_LIMIT", GLOBAL_LIMIT: "GLOBAL_LIMIT", SUPPLY: "SUPPLY",
  SAFE_RETURN: "SAFE_RETURN",
});
const TRANSIENT_REFUSALS = new Set([REFUSAL.BATCH, REFUSAL.SYSTEM_LIMIT, REFUSAL.GLOBAL_LIMIT, REFUSAL.SUPPLY]);

// A tiny synchronous emitter: listeners are called in order, a throwing listener is logged and
// skipped, and `on` hands back its own unsubscribe.
function createEmitter(log = null) {
  const listeners = new Map();
  return {
    on(name, fn) {
      if (typeof fn !== "function") throw new TypeError("listener must be a function");
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
      return () => {
        const current = listeners.get(name) || [];
        const index = current.indexOf(fn);
        if (index >= 0) current.splice(index, 1);
      };
    },
    emit(name, payload) {
      for (const fn of (listeners.get(name) || []).slice()) {
        try {
          fn(payload);
        } catch (error) {
          if (log && typeof log.warn === "function") log.warn(`[LivingPresence] ${name} listener failed: ${error.message}`);
        }
      }
    },
    listenerCount: (name) => (listeners.get(name) || []).length,
  };
}

function createPresencePolicy(deps = {}) {
  const log = deps.log || null;
  const jumpedFromObserved = new Map();
  const jumpedIn = new Map();
  const holds = new Map();
  const retryAt = new Map();
  const refusalLogged = new Map();
  const quietUntil = new Map();
  const gateArrivals = new Map();
  const sweeps = new Map();
  const events = createEmitter(log);
  const stats = { refusalsLogged: 0, refusals: 0, holdsExpired: 0, sorted: 0, sortedCandidates: 0 };

  // Drop the oldest entries once a map outgrows its bound; Map iterates in insertion order.
  function bound(map) {
    if (map.size <= MAX_TRACKED) return;
    let excess = map.size - MAX_TRACKED;
    for (const key of map.keys()) {
      map.delete(key);
      excess -= 1;
      if (excess <= 0) break;
    }
  }

  function note(map, flightID, nowMs) {
    map.set(String(flightID), nowMs);
    bound(map);
  }

  function recent(map, flightID, nowMs, windowMs) {
    const at = map.get(String(flightID));
    if (at === undefined) return false;
    if (nowMs - at > windowMs) {
      map.delete(String(flightID));
      return false;
    }
    return true;
  }

  // A flight that left a player's grid by gate. Where it arrives is where the player will look.
  const noteJumpedFromObserved = (flightID, nowMs) => note(jumpedFromObserved, flightID, nowMs);
  const noteJumpedIn = (flightID, nowMs) => note(jumpedIn, flightID, nowMs);

  // Cheap, field-level class: no scene reads. NEAR and REST are told apart by distance, which the
  // caller only computes when there are more candidates than room.
  function classOf(flight, nowMs) {
    if (!flight) return CLASS.REST;
    if (flight.flee || flight.fleeShelter || flight.huntMark ||
        recent(jumpedFromObserved, flight.flightID, nowMs, RECENT_JUMP_MS)) {
      return CLASS.INVOLVED;
    }
    if (recent(jumpedIn, flight.flightID, nowMs, JUMPED_IN_MS)) return CLASS.JUMP_IN;
    return CLASS.NEAR;
  }

  // Ordered candidate flights: involved, just jumped in, nearest to a player, the rest. `entries`
  // are { id, cls, distanceOf() }. Sorts a copy, and only what it is given -- the caller hands
  // over the candidate list, never every observed flight.
  function order(entries) {
    stats.sorted += 1;
    stats.sortedCandidates += entries.length;
    const keyed = entries.map((entry, index) => ({
      entry, index,
      distance: entry.cls >= CLASS.NEAR && typeof entry.distanceOf === "function"
        ? Number(entry.distanceOf()) || 0
        : 0,
    }));
    keyed.sort((left, right) => left.entry.cls - right.entry.cls ||
      left.distance - right.distance || left.index - right.index);
    return keyed.map((row) => row.entry);
  }

  // The player-entered sweep: for a short window every flight of that system may take a
  // count-exempt (but time-budgeted) materialization.
  function requestSweep(systemID, nowMs) {
    sweeps.set(Number(systemID), nowMs + SWEEP_WINDOW_MS);
    bound(sweeps);
  }
  function isSweeping(systemID, nowMs) {
    const until = sweeps.get(Number(systemID));
    if (until === undefined) return false;
    if (nowMs >= until) {
      sweeps.delete(Number(systemID));
      return false;
    }
    return true;
  }

  // Retry backoff. `due` is true when the flight may try again; recording an attempt moves the
  // next one RETRY_MS out. A flight with no entry is due.
  function due(flightID, nowMs) {
    const at = retryAt.get(String(flightID));
    return at === undefined || nowMs >= at;
  }
  function attempted(flightID, nowMs, delayMs = RETRY_MS) {
    retryAt.set(String(flightID), nowMs + delayMs);
    bound(retryAt);
  }
  function settled(flightID) {
    retryAt.delete(String(flightID));
    holds.delete(String(flightID));
  }

  // A flight past its deadline that could not be placed. Returns { holding, sinceMs }: holding is
  // false once the hold has lasted HOLD_MAX_MS, and the caller may then let it go on unseen.
  function hold(flightID, nowMs) {
    const key = String(flightID);
    let state = holds.get(key);
    if (!state) {
      state = { sinceMs: nowMs };
      holds.set(key, state);
      bound(holds);
    }
    const holding = nowMs - state.sinceMs < HOLD_MAX_MS;
    if (!holding) stats.holdsExpired += 1;
    return { holding, sinceMs: state.sinceMs };
  }

  // One [LivingMaterialize] refused line per flight and reason per interval, so a full system
  // that refuses fifty flights a second does not write fifty lines a second.
  function refused(flight, systemID, reason, nowMs) {
    stats.refusals += 1;
    const key = `${flight && flight.flightID}|${reason}`;
    const last = refusalLogged.get(key);
    if (last !== undefined && nowMs - last < REFUSAL_LOG_INTERVAL_MS) return false;
    refusalLogged.set(key, nowMs);
    bound(refusalLogged);
    stats.refusalsLogged += 1;
    if (log && typeof log.info === "function") {
      log.info(`[LivingMaterialize] refused flight=${flight && flight.flightID} system=${systemID} reason=${reason}`);
    }
    return true;
  }

  // True when `key` has not spoken in the last `intervalMs`: the rate limit for every presence log.
  function quiet(key, nowMs, intervalMs = REFUSAL_LOG_INTERVAL_MS) {
    const last = quietUntil.get(key);
    if (last !== undefined && nowMs - last < intervalMs) return false;
    quietUntil.set(key, nowMs);
    bound(quietUntil);
    return true;
  }

  // The jump-in a flight is in the middle of: { gateID, fromSystemID, arrivedAtMs, cloakUntilMs }.
  // A side map, never a field of the flight row: setting or clearing it dirties nothing.
  function setGateArrival(flightID, record) {
    gateArrivals.set(String(flightID), record);
    bound(gateArrivals);
  }
  const getGateArrival = (flightID) => gateArrivals.get(String(flightID));
  const clearGateArrival = (flightID) => gateArrivals.delete(String(flightID));

  function forget(flightID) {
    const key = String(flightID);
    gateArrivals.delete(key);
    jumpedFromObserved.delete(key);
    jumpedIn.delete(key);
    holds.delete(key);
    retryAt.delete(key);
  }

  return { classOf, order, noteJumpedFromObserved, noteJumpedIn, requestSweep, isSweeping, due, attempted,
    settled, hold, refused, quiet, forget, stats, events, setGateArrival, getGateArrival, clearGateArrival,
    sizes: () => ({ jumpedFromObserved: jumpedFromObserved.size, jumpedIn: jumpedIn.size, holds: holds.size,
      retryAt: retryAt.size, refusalLogged: refusalLogged.size, sweeps: sweeps.size, gateArrivals: gateArrivals.size }) };
}

module.exports = {
  createPresencePolicy, CLASS, REFUSAL, TRANSIENT_REFUSALS,
  JUMP_IN_CLOAK_MS, SPAWN_BUDGET_MS, RETRY_MS, HOLD_MAX_MS, SWEEP_WINDOW_MS, SWEEP_PRIORITY_COUNT,
};
