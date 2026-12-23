"use strict";

// The numbers and the pure rules of a help call (design sec 3, owner Idea 5 + escalation Q1-Q3, 29 Oct 2026).
// Nothing here touches the engine: waves, class steps, the hunt radius and the call key are plain functions so the
// manager (callManager.js) and its tests share one definition.

const MINUTE = 60_000;

const PLAN = Object.freeze({
  wave1AfterMs: 2 * MINUTE,        // extra wave 2 min after the first shot ...
  waveEveryMs: 5 * MINUTE,         // ... then every 5 min
  waveWings: 4,                    // up to 4 wings per wave
  maxWings: 12,                    // live wings on one call
  perFactionCalls: 5,              // live calls per faction (one call covers the attackers of one area)
  worldCalls: 24,                  // live calls in the world
  huntJumps: 5,                    // hunt radius and "escaped" distance
  dockedEndMs: 30 * MINUTE,        // he stays docked this long -> the call ends
  markMs: 15 * MINUTE,             // after an escape he stays marked for the faction
  quietEndMs: 15 * MINUTE,         // no shot, sighting or near wing this long = quiet: may be ended to make room at a cap
  undockProtectionMs: 30_000,      // wings wait for his undock protection to end
  sightingRing: 4,
  maxVictims: 16,
  maxMembers: 16,
  maxMarks: 256,
  endedLingerMs: 30 * MINUTE,      // an ended call is dropped when its wings are home, or at the latest after this
  refusedLogMs: 60_000,            // one 'refused' line per faction+attacker per minute
  undockCampWings: 2,              // wings that hold the undock while he is docked
  attackThrottleMs: 60_000,
  reportRowMs: 15 * MINUTE,        // the victim's evidence row lives this long (pirateProtection maxAssignmentMs)
});

// frigate(0) < destroyer(1) < cruiser(2) < battlecruiser(3) < battleship(4) < capital(5), livingHullClass. A wave steps up the
// ladder frigate -> cruiser -> battlecruiser -> battleship; a destroyer-sized attacker steps to cruiser.
const LADDER = Object.freeze([0, 2, 3, 4]);

// The class a wave asks for. Wave 0 keeps today's rule (>= the attacker's class, a T2/faction hull one step up) and is not
// handled here; wave k >= 1 is k ladder steps above the attacker's effective class, capped at the top of the ladder.
function waveRank(attackerEffective, waveIndex) {
  let level = Number.isFinite(Number(attackerEffective)) ? Math.max(0, Math.trunc(Number(attackerEffective))) : 0;
  for (let i = 0; i < waveIndex; i++) {
    const next = LADDER.find(rank => rank > level);
    if (next === undefined) return LADDER[LADDER.length - 1];
    level = next;
  }
  return Math.min(level, LADDER[LADDER.length - 1]);
}

// When wave k is due, counted from the first shot: 0 at once, 1 at +2 min, k >= 2 at +2 min + (k - 1) x 5 min.
function waveDueAt(openedAtMs, waveIndex) {
  if (waveIndex <= 0) return openedAtMs;
  return openedAtMs + PLAN.wave1AfterMs + (waveIndex - 1) * PLAN.waveEveryMs;
}

// One attacker of a call = (faction, this key). The attacker is the player's FLEET when he is in one (a four-man gang attacking the
// same faction is one call, LU Fights review), else his character, or the attacking LU flight for an LU raider.
function attackerKey({ fleetID = 0, characterID = 0, flightID = "" } = {}) {
  if (Number(fleetID) > 0) return `fleet${Math.trunc(Number(fleetID))}`;
  if (Number(characterID) > 0) return `c${Math.trunc(Number(characterID))}`;
  if (flightID) return `f${String(flightID)}`;
  return "";
}
const callKey = (factionID, key) => `${Math.trunc(Number(factionID) || 0)}|${key}`;

// The systems within `maxJumps` gates of `start` (start = 0), breadth first, over the systems `allowed` lets in. One walk per
// call, cached on it. The start itself is always in.
function hunt(start, neighbors, maxJumps, allowed = () => true) {
  const dist = new Map([[start, 0]]);
  let frontier = [start];
  for (let depth = 1; depth <= maxJumps && frontier.length; depth++) {
    const next = [];
    for (const systemID of frontier) {
      for (const other of neighbors(systemID) || []) {
        if (dist.has(other) || !allowed(other)) continue;
        dist.set(other, depth);
        next.push(other);
      }
    }
    frontier = next;
  }
  return dist;
}

module.exports = { PLAN, LADDER, waveRank, waveDueAt, attackerKey, callKey, hunt };
