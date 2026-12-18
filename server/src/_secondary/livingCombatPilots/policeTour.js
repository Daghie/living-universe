"use strict";

// C5 (design sec 6): the police patrol's peacetime tour, for patrols that are on the grid in a player's system.
//
// A physical police wing that has landed at a gate does not just wait out the 8 s dwell and jump: it holds, then walks a few
// of its area's gates and belts (warp to 0, hold, next) and ends at the gate it leaves by. A gate with >= 3 LU flights through
// it in the last 10 minutes is a busy gate: the hold is 12-35 s, as is a stop with a player on grid: a player spends about 30 s
// at a gate, so a long hold there only reads as a parked ship.
//
// The hold is the wing's gate dwell, and it looks like a player's: each hull that carries a cloak cloaks 5-8 s after a player
// is first seen on the grid at that stop, stands still, and uncloaks when the hold ends (before its next warp, the jump, or a
// fight; a help call or a combat pin ends the hold through release()). Hulls without a cloak keep moving (orbit the stop at 2.5-5 km, each hull re-targeted on its own
// 20-45 s timer), and a hull that is still when a player lands on the grid starts moving within 1-3 s. The hold is woken every
// WAKE_MS to do this.
//
//   dwell(flight, nowMs)      called when the flight's GATE_DWELL ran out. true = the tour used the tick (still holding, or the
//                             wing is now warping to its next stop); false = the tour is over / not for this flight: jump on.
//   engage(flight, nowMs)     a marked attacker met on grid: log hold->watch->engage and drop the tour (the fight owns the wing).
//   release(flight, reason)   the runtime ends the hold (a help call, a combat pin): uncloak, hand the hulls back, drop the tour.
//   noteArrival(system, gate, atMs)  a flight came through `gate` of a system a player is in (the caller only passes those).
//   drop(flightID)            the wing left the grid / the system / was cleaned up.
// Optional deps (idle motion; absent = the hold is a plain wait): idleMove(flight, stopID, nowMs, hullIndex),
//   canCloak(flight, hullIndex) -> bool,  cloak(flight, nowMs, hullIndex) -> bool (that hull cloaked, standing still),
//   uncloak(flight, hullIndex),  isMoving(flight, hullIndex) -> bool,  idleHold(flight, nowMs) (renew the flight's lease on the hulls, every wake),
//   idleEnd(flight) (give the hulls back to the engine).   holding(flightID): the wing is in a hold (the flight tick keeps the lease).
//
// Virtual patrols never reach this module (no tick of its own): it is entered only from the physical GATE_DWELL expiry.
// Everything is in memory, bounded, and never written on a saved flight or actor. Deps (all injected):
//   eligible(flight) -> bool,  stops(flight) -> [itemID] (belts + the area's gates, without the outgoing gate),
//   outgoing(flight) -> itemID,  playerOnGrid(flight, stopID) -> bool,  warp(flight, stopID, nowMs) -> bool,
//   unit(flightID, salt) -> 0..1 (deterministic),  log(fields).

const HOLD_MS = Object.freeze([30_000, 60_000]);
const BUSY_HOLD_MS = Object.freeze([12_000, 35_000]);   // a busy stop holds as long as a player does, so it never reads as parked
const PLAYER_HOLD_MS = Object.freeze([12_000, 35_000]);
const MOVE_MS = Object.freeze([20_000, 45_000]);          // per hull, between two idle orders
const FIRST_MOVE_MS = Object.freeze([500, 4_000]);        // per hull, from the start of a hold to its first idle order
const ARRIVAL_REACT_MS = Object.freeze([1_000, 3_000]);   // per hull, from a player landing on the grid to a still hull moving
const WAKE_MS = 2_000;
const CLOAK_AFTER_MS = Object.freeze([5_000, 8_000]);    // per wing, from the first sighting of a player on its grid at a stop
const BUSY_WINDOW_MS = 10 * 60_000;
const BUSY_FLIGHTS = 3;       // DEFAULT (design sec 6)
const MAX_STOPS = 3;          // belts/gates visited per system before the outgoing gate (worker default, listed in the report)
const MAX_TOURS = 512;
const MAX_ARRIVALS_PER_SYSTEM = 64;
const MAX_SYSTEMS = 256;

function createPoliceTour(d) {
  const tours = new Map();       // flightID -> { systemID, queue, current, holdUntilMs, final, state }
  const arrivals = new Map();    // systemID -> [{ gateID, atMs }]
  const counters = { dwell: 0, warps: 0, moves: 0, cloaks: 0 };

  const span = (range, flight, salt) => range[0] + Math.round(d.unit(flight.flightID, salt) * (range[1] - range[0]));

  function pilotLog(flight, from, to, reason, systemID) {
    try {
      d.log({ flightID: flight.flightID, entityID: flight.leadEntityID || flight.entityIDs?.[0] || 0,
        systemID: systemID || flight.currentSystemID, from, to, reason, observed: true });
    } catch (_) { /* logging only */ }
  }

  function noteArrival(systemID, gateID, atMs) {
    if (!(Number(gateID) > 0)) return;
    let list = arrivals.get(systemID);
    if (!list) {
      if (arrivals.size >= MAX_SYSTEMS) arrivals.delete(arrivals.keys().next().value);
      arrivals.set(systemID, list = []);
    }
    list.push({ gateID: Number(gateID), atMs });
    while (list.length && (atMs - list[0].atMs > BUSY_WINDOW_MS || list.length > MAX_ARRIVALS_PER_SYSTEM)) list.shift();
  }

  function recentThrough(systemID, gateID, nowMs) {
    const list = arrivals.get(systemID);
    if (!list) return 0;
    return list.reduce((n, a) => n + (a.gateID === Number(gateID) && nowMs - a.atMs <= BUSY_WINDOW_MS ? 1 : 0), 0);
  }

  const isTrafficBusy = (flight, stopID, nowMs) => recentThrough(flight.currentSystemID, stopID, nowMs) >= BUSY_FLIGHTS;
  const isBusy = (flight, stopID, nowMs) => Boolean(d.playerOnGrid(flight, stopID)) || isTrafficBusy(flight, stopID, nowMs);

  const hullCount = flight => Math.max(1, Array.isArray(flight.entityIDs) ? flight.entityIDs.length : 1);
  function endIdle(flight) {
    const tour = tours.get(flight.flightID);
    if (tour && tour.cloaked && tour.cloaked.size) {
      if (typeof d.uncloak === "function") {
        for (const i of tour.cloaked) { try { d.uncloak(flight, i); } catch (_) { /* the hull's own cloak state owns the rest */ } }
      }
      tour.cloaked = new Set();
    }
    if (typeof d.idleEnd !== "function") return;
    try { d.idleEnd(flight); } catch (_) { /* the hulls go back to the engine on their own lease */ }
  }
  // Each hull gets its own first order, so a wing never moves in lockstep.
  function scheduleMoves(tour, flight, nowMs) {
    tour.moves = Array.from({ length: hullCount(flight) }, (_, i) => nowMs + span(FIRST_MOVE_MS, flight, `first:${tour.current}:${i}`));
    tour.seq = 0;
    tour.seenAtMs = null; tour.cloakAtMs = null; tour.cloaked = new Set();
  }
  // The next wake: the end of the hold, the next hull's order, or WAKE_MS (to notice a player landing), whichever is first.
  function wakeAt(tour, nowMs) {
    let at = Math.min(tour.holdUntilMs, nowMs + WAKE_MS);
    for (const m of tour.moves || []) if (m > nowMs && m < at) at = m;
    return at;
  }
  // The cloak clock: a player first seen on the grid at this stop starts it; 5-8 s later every hull that carries a cloak cloaks
  // and stands still for the rest of the hold. Asked once per stop; the hulls without a cloak keep orbiting.
  function cloakClock(flight, tour, nowMs) {
    if (tour.cloakAtMs === Infinity) return;
    if (typeof d.cloak !== "function" || typeof d.canCloak !== "function") return;
    if (!d.playerOnGrid(flight, tour.current)) return;
    if (tour.seenAtMs == null) { tour.seenAtMs = nowMs; tour.cloakAtMs = span(CLOAK_AFTER_MS, flight, `cloak:${tour.current}`); }
    if (nowMs - tour.seenAtMs < tour.cloakAtMs) return;
    tour.cloakAtMs = Infinity;    // one attempt per stop, whatever the answer
    if (!tour.cloaked) tour.cloaked = new Set();
    for (let i = 0; i < hullCount(flight); i++) {
      let done = false;
      try { done = d.canCloak(flight, i) === true && d.cloak(flight, nowMs, i) === true; } catch (_) { done = false; }
      if (!done) continue;
      tour.cloaked.add(i); counters.cloaks += 1;
    }
    if (tour.cloaked.size) pilotLog(flight, tour.state, "cloak", `watched:${tour.cloaked.size}`);
  }
  function serviceHold(flight, tour, nowMs) {
    if (typeof d.idleMove !== "function" || !tour.moves) return;
    if (typeof d.idleHold === "function") { try { d.idleHold(flight, nowMs); } catch (_) { /* lease only */ } }
    const here = Boolean(d.playerOnGrid(flight, tour.current));
    const arrived = here && !tour.playerHere;
    tour.playerHere = here;
    for (let i = 0; i < tour.moves.length; i++) {
      if (tour.cloaked && tour.cloaked.has(i)) continue;    // a cloaked hull stands still
      if (arrived && tour.moves[i] > nowMs + ARRIVAL_REACT_MS[1] && !(typeof d.isMoving === "function" && d.isMoving(flight, i))) {
        tour.moves[i] = nowMs + span(ARRIVAL_REACT_MS, flight, `react:${tour.current}:${i}:${tour.seq}`);
      }
      if (tour.moves[i] > nowMs) continue;
      try { d.idleMove(flight, tour.current, nowMs, i); counters.moves += 1; } catch (_) { /* motion only: the hold still ends on time */ }
      tour.seq += 1;
      tour.moves[i] = nowMs + span(MOVE_MS, flight, `move:${tour.current}:${i}:${tour.seq}`);
    }
  }

  function begin(flight) {
    const outgoing = d.outgoing(flight);
    const candidates = (d.stops(flight) || []).filter(id => id !== outgoing);
    // A deterministic shuffle (the same wing in the same system picks the same walk), cut to MAX_STOPS.
    const picked = candidates.map(id => ({ id, k: d.unit(flight.flightID, `stop:${id}`) }))
      .sort((a, b) => a.k - b.k || a.id - b.id).slice(0, MAX_STOPS).map(x => x.id);
    if (outgoing) picked.push(outgoing);
    if (tours.size >= MAX_TOURS) tours.delete(tours.keys().next().value);
    const tour = { systemID: flight.currentSystemID, queue: picked, current: outgoing || 0, holdUntilMs: null, final: !picked.length,
      state: "tour" };
    tours.set(flight.flightID, tour);
    return tour;
  }

  function dwell(flight, nowMs) {
    if (!flight || !d.eligible(flight)) { if (flight) endIdle(flight); tours.delete(flight && flight.flightID); return false; }
    counters.dwell += 1;
    let tour = tours.get(flight.flightID);
    if (tour && tour.systemID !== flight.currentSystemID) tour = null;
    if (!tour) tour = begin(flight);
    if (tour.holdUntilMs === null) {
      if (tour.final) { endIdle(flight); tours.delete(flight.flightID); return false; }
      const traffic = isTrafficBusy(flight, tour.current, nowMs);
      const watched = !traffic && Boolean(d.playerOnGrid(flight, tour.current));
      tour.holdUntilMs = nowMs + (traffic ? span(BUSY_HOLD_MS, flight, `busy:${tour.current}`)
        : watched ? span(PLAYER_HOLD_MS, flight, `player:${tour.current}`) : span(HOLD_MS, flight, `hold:${tour.current}`));
      pilotLog(flight, tour.state, "hold", traffic ? "busy" : watched ? "player" : "next");
      tour.state = "hold";
      tour.playerHere = watched || (traffic && Boolean(d.playerOnGrid(flight, tour.current)));
      scheduleMoves(tour, flight, nowMs);
      cloakClock(flight, tour, nowMs);
      if (typeof d.idleHold === "function") { try { d.idleHold(flight, nowMs); } catch (_) { /* lease only */ } }
      flight.nextTransitionAtMs = wakeAt(tour, nowMs);
      return true;
    }
    if (nowMs < tour.holdUntilMs) {
      cloakClock(flight, tour, nowMs);
      serviceHold(flight, tour, nowMs);
      flight.nextTransitionAtMs = wakeAt(tour, nowMs);
      return true;
    }
    endIdle(flight);
    // C19 (SPEC-journey-leave-holds-fire AMENDMENT 2): never the anchor the wing already holds at (a warp there is refused
    // WARP_DISTANCE_TOO_CLOSE); when that was the last stop the tour is simply over.
    // A stop whose warp cannot even be planned is skipped; the tour ends only when the queue is empty.
    let next;
    for (;;) {
      next = tour.queue.shift();
      if (next === undefined) break;
      if (Number(next) === Number(tour.current)) continue;
      if (d.warp(flight, next, nowMs)) break;
      next = undefined;
    }
    if (next === undefined) { tours.delete(flight.flightID); return false; }
    counters.warps += 1;
    tour.current = next;
    tour.holdUntilMs = null;
    tour.final = tour.queue.length === 0;
    pilotLog(flight, tour.state, "tour", "next");
    tour.state = "tour";
    return true;
  }

  function engage(flight) {
    const tour = tours.get(flight.flightID);
    endIdle(flight);
    pilotLog(flight, tour ? tour.state : "tour", "watch", "marked");
    pilotLog(flight, "watch", "engage", "marked");
    tours.delete(flight.flightID);
  }

  // The runtime ends a hold the tour did not end itself (a help call, a combat pin): no tour cloak outlives the hold.
  function release(flight, reason) {
    endIdle(flight);
    tours.delete(flight.flightID);
    pilotLog(flight, "hold", "release", reason);
  }

  return {
    dwell, engage, noteArrival, release,
    drop(flightID) { return tours.delete(flightID); },
    holding: flightID => { const t = tours.get(flightID); return Boolean(t && t.state === "hold" && t.moves); },
    dropSystem: systemID => arrivals.delete(systemID),
    reset() { tours.clear(); arrivals.clear(); },
    _testing: { tourSize: () => tours.size, arrivalSystems: () => arrivals.size, counters, isBusy, tourOf: id => tours.get(id) || null },
  };
}

module.exports = { createPoliceTour, HOLD_MS, BUSY_HOLD_MS, PLAYER_HOLD_MS, MOVE_MS, WAKE_MS, CLOAK_AFTER_MS, BUSY_WINDOW_MS, BUSY_FLIGHTS, MAX_STOPS };
