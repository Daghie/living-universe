"use strict";

// #364: diagnostic only. Entity-keyed memory dies with the physical hull; no world reads,
// saved fields, timers or per-tick scans. Called immediately before existing mode writes.
const WORKERS = new Set(["miner", "hauler", "salvage"]);
const WINDOW_MS = 20000, LOG_INTERVAL_MS = 600000;
const clean = value => String(value ?? "none").replace(/[\s,=]+/g, "_").slice(0, 100);

function senderOf(options, fallback) {
  const sender = options?.commandSource || options?.warpSender || options?.sender || fallback;
  return options?.reason ? `${sender}:${options.reason}` : sender;
}

function createModeFlipObserver({ log = line => require("../../utils/logger").info(line) } = {}) {
  const hulls = new WeakMap();
  function bind(hull, flight, scene = null) {
    if (!hull || typeof hull !== "object") return;
    if (!WORKERS.has(flight?.family)) { hulls.delete(hull); return; }
    const previous = hulls.get(hull);
    if (previous) {
      // A flight transfer changes the context, not the physical hull's history/budget.
      previous.flight = flight; previous.scene = scene;
      return;
    }
    hulls.set(hull, { flight, scene, changes: new Array(4), cursor: 0, count: 0, loggedAt: -Infinity });
  }
  // Evolve/reset helpers have no scene argument: the physical adoption binds its clock.
  function timeOf(hull) {
    const scene = hull && hulls.get(hull)?.scene;
    return scene?.getCurrentSimTimeMs?.();
  }
  function write(hull, mode, now, sender = "unknown") {
    if (!hull || hull.mode === mode) return false;
    const state = hulls.get(hull);
    if (!state || !hull.livingUniverseFlightID) return false;
    const at = now;
    if (!Number.isFinite(at)) return false;
    const { changes } = state;
    changes[state.cursor] = { mode, at, sender };
    state.cursor = (state.cursor + 1) % 4;
    state.count = Math.min(4, state.count + 1);
    // Third latest transition: >2 actual changes in a rolling 20 seconds.
    if (state.count < 3 || at - changes[(state.cursor + 1) % 4].at > WINDOW_MS ||
        at - state.loggedAt < LOG_INTERVAL_MS) return false;
    const recent = [];
    for (let i = 0; i < state.count; i++) {
      const change = changes[(state.cursor - state.count + i + 4) % 4];
      recent.push(change);
    }
    state.loggedAt = at;
    const flight = state.flight;
    const lease = Number(hull.flightTravelUntilMs) > at ? "travel"
      : Number(hull.flightEscapeUntilMs) > at ? "escape" : "none";
    const c1 = hull.c1Fight === true ? "fight"
      : hull.c1Leaving === true || hull.combatEscape === true ? "leave" : "none";
    try {
      log(`[LivingMinerFlip] ship=${Number(hull.itemID) || 0} flight=${clean(hull.livingUniverseFlightID)} ` +
        `phase=${clean(flight.phase)} journey=${clean(flight.missionJourney?.stage)} lease=${lease} c1=${c1} ` +
        `modes=${recent.map(change => `${clean(change.mode)}@${change.at}`).join(",")} ` +
        `senders=${recent.map(change => clean(change.sender)).join(",")}`);
    } catch (_) { /* diagnostics must not change movement */ }
    return true;
  }
  return { bind, write, timeOf };
}
const observer = createModeFlipObserver();
module.exports = { ...observer, createModeFlipObserver, senderOf };
