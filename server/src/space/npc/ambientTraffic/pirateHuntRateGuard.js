"use strict";

// Rate guard for natural pirate hunt starts (CPL + LU Mining decision, 1 Nov 2026). Scouts that now sit where
// miners are will find prey far more often, and every hunt that kills something turns a system red for 30 minutes,
// so the number of STARTS is capped: per pirate faction per rolling sim-hour, and per system after any start there.
// The existing caps (32 concurrent hunts, 120 s per-leader cooldown, 5 minutes per hunt) stay as they are.
// Memory only: a restart forgets the window, which is acceptable. The owner tunes these three numbers.
const HUNT_RATE = Object.freeze({
  startsPerFactionPerWindow: 3,
  windowMs: 60 * 60 * 1000,
  systemCooldownMs: 30 * 60 * 1000,
});

function createHuntRateGuard(limits = HUNT_RATE) {
  const factionStarts = new Map(); // faction -> start times inside the window
  const systemStarts = new Map();  // system -> time of the last start there
  const told = new Map();          // refusal key -> the time the line already printed stays valid until

  // null when a start is allowed, else { scope, key, untilMs } naming what refused it and when it clears.
  function check(faction, systemID, now) {
    const recent = (factionStarts.get(faction) || []).filter(at => now - at < limits.windowMs);
    if (recent.length) factionStarts.set(faction, recent); else factionStarts.delete(faction);
    if (recent.length >= limits.startsPerFactionPerWindow) {
      return { scope: "faction", key: `faction:${faction}`, untilMs: recent[0] + limits.windowMs };
    }
    const last = systemStarts.get(systemID);
    if (last !== undefined && now - last < limits.systemCooldownMs) {
      return { scope: "system", key: `system:${systemID}`, untilMs: last + limits.systemCooldownMs };
    }
    return null;
  }

  function record(faction, systemID, now) {
    const recent = (factionStarts.get(faction) || []).filter(at => now - at < limits.windowMs);
    recent.push(now);
    factionStarts.set(faction, recent);
    systemStarts.set(systemID, now);
    for (const [id, at] of systemStarts) if (now - at >= limits.systemCooldownMs) systemStarts.delete(id);
  }

  // One line per refusal window, not per tick.
  function shouldTell(refusal, now) {
    if ((told.get(refusal.key) || 0) > now) return false;
    told.set(refusal.key, refusal.untilMs);
    for (const [key, until] of told) if (until <= now) told.delete(key);
    return true;
  }

  function reset() { factionStarts.clear(); systemStarts.clear(); told.clear(); }
  return { check, record, shouldTell, reset };
}

module.exports = { HUNT_RATE, createHuntRateGuard };
