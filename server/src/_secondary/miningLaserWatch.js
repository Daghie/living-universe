"use strict";

// Owner finding F2 (bundle 18, 3 Nov 2026): LU barges at belts showed no mining laser, and the
// log had nothing to say why: no line exists for a laser start or for a refused activation.
// One rate-limited line per materialized Living Universe miner that sits at its belt for more
// than a minute with no laser running, naming why:
//
//   [MiningLaser] fleet=<id> flight=<id> system=<id> miner=<entityID> noLaserFor=<s>s state=<fleet state> reason=<reason>
//   [MiningLaser] suppressed=<K>
//
// reason: hold_full | no_rock | approaching | lock_pending | refused:<errorMsg> | state:<x>.
// The fleet think (miningNpcOperations.tickMiningFleet) notes each miner's reason as it decides;
// observe() runs after that think and reads only the scene's own entities.
//
// Clocks: the minute at the belt and the per-miner repeat are on-grid scene time (`now`, what the
// player sees); the line budget is real time, so a world warp cannot open it.
//
// Retention: one WeakMap entry per fleet record, holding one small row per miner of that fleet;
// a retired fleet record takes its rows with it. Miners that leave the fleet are dropped on the
// next observe.
function createMiningLaserWatch({
  log,
  thresholdMs = 60_000,
  repeatMs = 600_000,
  linesPerMinute = 30,
  wallNow = () => Date.now(),
} = {}) {
  const byFleet = new WeakMap();
  let budgetMinute = -1, budgetUsed = 0, suppressed = 0;

  function entryFor(fleetRecord) {
    let entry = byFleet.get(fleetRecord);
    if (!entry) {
      entry = { thinkAtMs: -1, fleet: null, notes: new Map(), miners: new Map() };
      byFleet.set(fleetRecord, entry);
    }
    return entry;
  }

  // Called once per fleet think; returns the notes the think fills in.
  function beginThink(fleetRecord, now) {
    const entry = entryFor(fleetRecord);
    entry.thinkAtMs = now;
    entry.fleet = null;
    entry.notes.clear();
    return entry;
  }

  function hasMiningLaser(entity) {
    if (!(entity.activeModuleEffects instanceof Map)) return false;
    for (const effect of entity.activeModuleEffects.values()) {
      if (effect && effect.miningEffect === true) return true;
    }
    return false;
  }

  function spend() {
    const minute = Math.floor(wallNow() / 60_000);
    if (minute !== budgetMinute) {
      if (suppressed > 0) log.info(`[MiningLaser] suppressed=${suppressed}`);
      budgetMinute = minute;
      budgetUsed = 0;
      suppressed = 0;
    }
    if (budgetUsed >= linesPerMinute) {
      suppressed += 1;
      return false;
    }
    budgetUsed += 1;
    return true;
  }

  function observe(scene, fleetRecord, now) {
    const entry = byFleet.get(fleetRecord);
    // Only right after a think: between thinks nothing new was decided.
    if (!entry || entry.thinkAtMs !== now) return;
    const minerIDs = Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : [];
    if (entry.miners.size > minerIDs.length) {
      const current = new Set(minerIDs.map(Number));
      for (const id of entry.miners.keys()) if (!current.has(id)) entry.miners.delete(id);
    }
    for (const rawID of minerIDs) {
      const minerID = Number(rawID);
      const entity = scene && scene.getEntityByID(minerID);
      // Not on grid, or not at the belt: in warp, warping out or docking.
      // A warp order waits in the scene's movement queue for the next Destiny tick (EveJS 261028.1; pendingWarp before).
      if (!entity || entity.mode === "WARP" || entity.pendingDock ||
          (typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity))) {
        entry.miners.delete(minerID);
        continue;
      }
      if (hasMiningLaser(entity)) {
        entry.miners.delete(minerID);
        continue;
      }
      let row = entry.miners.get(minerID);
      if (!row) {
        row = { sinceMs: now, loggedAtMs: -Infinity };
        entry.miners.set(minerID, row);
      }
      const idleMs = now - row.sinceMs;
      if (idleMs <= thresholdMs || now - row.loggedAtMs < repeatMs) continue;
      if (!spend()) continue;
      row.loggedAtMs = now;
      const state = String(fleetRecord.state || "unknown");
      const reason = entry.notes.get(minerID) || entry.fleet ||
        `state:${state === "mining" ? "no_order" : state}`;
      log.info(
        `[MiningLaser] fleet=${fleetRecord.fleetID} flight=${fleetRecord.operatorID || ""} ` +
        `system=${fleetRecord.systemID || (scene && scene.systemID) || 0} miner=${minerID} ` +
        `noLaserFor=${Math.round(idleMs / 1000)}s state=${state} reason=${String(reason).replace(/\s+/g, "_")}`,
      );
    }
  }

  return { beginThink, observe };
}

module.exports = { createMiningLaserWatch };
