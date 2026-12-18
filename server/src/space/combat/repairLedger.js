"use strict";

// How much remote repair actually landed, and on whom.
//
// `assistanceModuleRuntime.executeAssistanceModuleCycle` already computes the
// applied amount and returns it as `data.appliedAmount`. Nothing ever read it.
// That is why two full log readings of a 130-hull duel could not answer "did a
// rep land": the assistance lane profiled at 0.9-3.3 ms/tick all fight, and a
// lane sweeping candidates and finding none looks exactly like a lane holding
// the battle line up from outside. (The `remoteRepair` profiler section is a
// different subsystem entirely -- RemoteRepShow -- and reads near zero whatever
// the logi do, which is what sent the first reading down the wrong path.)
//
// So this is a tally, not a log. Writing a line per cycle would be one line per
// repairer per few seconds -- hundreds a minute in a fleet fight, for a question
// that only ever wanted a number. The fleet telemetry in
// `_secondary/allianceAi/fleetTelemetry.js` drains it once per fleet per line,
// and the entry for a hull nobody asks about ages out on its own.
//
// Nothing here throws: it is on the module cycle path, and a repair that landed
// must never be undone by the bookkeeping that noticed it.

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toAmount(value) {
  const numeric = Number(value) || 0;
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

// An entry nobody has drained for this long is from a fight that is over, or
// from a repairer no fleet telemetry watches -- a player, a drone, a hauler
// being topped up at a station. Dropped on the next write rather than by a
// timer, so this module installs nothing and holds no process open.
const DEFAULT_STALE_MS = 60_000;

// A ceiling on the map, in case something reps forever with nobody draining.
// Reached only by pruning hardest-first, which is exactly the stale sweep.
const DEFAULT_MAX_SOURCES = 4_000;

/**
 * A repair tally.
 *
 * Keyed by the repairing hull, because that is what bounds the map: a fleet has
 * ten logi, not ten thousand. Each entry holds what that hull has put out since
 * the last drain.
 */
function createRepairLedger({
  staleMs = DEFAULT_STALE_MS,
  maxSources = DEFAULT_MAX_SOURCES,
} = {}) {
  const normalizedStaleMs = Math.max(0, toInt(staleMs, DEFAULT_STALE_MS));
  const normalizedMaxSources = Math.max(1, toInt(maxSources, DEFAULT_MAX_SOURCES));
  // sourceEntityID -> { amount, cycles, lastTargetEntityID, lastAtMs }
  const bySource = new Map();

  function pruneStale(nowMs) {
    for (const [sourceEntityID, entry] of [...bySource.entries()]) {
      if (nowMs - entry.lastAtMs >= normalizedStaleMs) {
        bySource.delete(sourceEntityID);
      }
    }
    // Still over the ceiling after the sweep: drop the oldest until it fits.
    // Insertion order is close enough to age order for a backstop that should
    // never fire.
    if (bySource.size > normalizedMaxSources) {
      const excess = bySource.size - normalizedMaxSources;
      let dropped = 0;
      for (const sourceEntityID of bySource.keys()) {
        if (dropped >= excess) break;
        bySource.delete(sourceEntityID);
        dropped += 1;
      }
    }
  }

  /**
   * Record one repair cycle landing. A zero amount is still a cycle -- a
   * repairer running on a target already at full reads as work being done and
   * nothing being healed, which is a distinction worth keeping.
   */
  function noteRepair({
    sourceEntityID,
    targetEntityID,
    amount = 0,
    nowMs = 0,
  } = {}) {
    const source = toInt(sourceEntityID, 0);
    if (source <= 0) {
      return false;
    }
    const at = Math.max(0, toInt(nowMs, 0));
    let entry = bySource.get(source);
    if (!entry) {
      // Only ever on a hull's first cycle, so the sweep runs about as often as
      // a fight gains a repairer rather than once per cycle.
      if (bySource.size >= normalizedMaxSources) {
        pruneStale(at);
      }
      entry = { amount: 0, cycles: 0, lastTargetEntityID: 0, lastAtMs: at };
      bySource.set(source, entry);
    }
    entry.amount += toAmount(amount);
    entry.cycles += 1;
    entry.lastTargetEntityID = toInt(targetEntityID, 0) || entry.lastTargetEntityID;
    entry.lastAtMs = at;
    return true;
  }

  /**
   * What the given hulls have repaired since the last drain, and reset them.
   *
   * Draining is what makes the fleet line read "since the last line" rather
   * than "since the fight started" -- a running total climbs whatever the logi
   * are doing now, which is the one thing the line has to be able to say.
   */
  function drain(entityIDs = [], nowMs = 0) {
    const at = Math.max(0, toInt(nowMs, 0));
    let amount = 0;
    let cycles = 0;
    let reppers = 0;
    const targetEntityIDs = [];
    for (const rawID of (Array.isArray(entityIDs) ? entityIDs : [])) {
      const sourceEntityID = toInt(rawID, 0);
      const entry = sourceEntityID > 0 ? bySource.get(sourceEntityID) : null;
      if (!entry || entry.cycles <= 0) {
        continue;
      }
      amount += entry.amount;
      cycles += entry.cycles;
      reppers += 1;
      if (entry.lastTargetEntityID > 0 && !targetEntityIDs.includes(entry.lastTargetEntityID)) {
        targetEntityIDs.push(entry.lastTargetEntityID);
      }
      bySource.delete(sourceEntityID);
    }
    if (normalizedStaleMs > 0 && at > 0) {
      pruneStale(at);
    }
    return { amount, cycles, reppers, targetEntityIDs };
  }

  function sourceCount() {
    return bySource.size;
  }

  function reset() {
    bySource.clear();
  }

  return { noteRepair, drain, sourceCount, reset };
}

// ---------------------------------------------------------------------------
// The singleton the space runtime writes to and the fleet telemetry reads
// ---------------------------------------------------------------------------

const ledger = createRepairLedger();

/**
 * Best effort by contract: called from the module cycle, where a throw would
 * cost a repair that has already been applied.
 */
function noteRepair(entry) {
  try {
    return ledger.noteRepair(entry);
  } catch (_error) {
    return false;
  }
}

function drainRepairs(entityIDs, nowMs) {
  try {
    return ledger.drain(entityIDs, nowMs);
  } catch (_error) {
    return { amount: 0, cycles: 0, reppers: 0, targetEntityIDs: [] };
  }
}

module.exports = {
  DEFAULT_STALE_MS,
  DEFAULT_MAX_SOURCES,
  createRepairLedger,
  noteRepair,
  drainRepairs,
};

module.exports._testing = { ledger };
