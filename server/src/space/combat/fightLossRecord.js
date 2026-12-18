"use strict";

// What died, and to whom.
//
// Before this existed, an NPC hull killed in combat left no trace at any log
// level. `destroyShipEntityWithWreck` branches out to
// `npc/nativeNpcWreckService.js` for anything carrying `nativeNpc === true`, and
// that path never logs, so the `[ShipDestruction] Destroyed ship=` line an NPC
// kill looks like it should produce is unreachable for NPCs. A 65 v 65 could run
// eight minutes, shed 86 hulls off the grid, and leave a log that could not say
// whether one ship had been killed.
//
// That matters beyond curiosity: both wayfinder specs are gated on a human
// watching one live fight and judging whether logi repped the focused ship and
// whether the FC was the last hull standing. Neither question is answerable live
// in a 130-ship brawl, and neither was answerable afterwards from the record.
//
// Two lines, both at info:
//
//   `[FightLoss] kill ...`  — one per hull, naming victim, killer and both sides.
//   `[FightLoss] fight ...` — one per fight, once the shooting stops, tallying
//                             who lost how many and to whom.
//
// The ledger is pure and holds no requires beyond the logger: it is handed
// already-resolved combatant descriptions rather than reaching into the scene or
// the NPC registry itself, so the unit lane can drive it without constructing a
// world. `createFightLossLedger()` is the testable shape; the module-level
// singleton underneath it is what `space/runtime.js` calls.

const path = require("path");

const log = require(path.join(__dirname, "../../utils/logger"));

// A fight is over when nothing has died in it for this long. Thirty seconds is
// long enough that a battle line reloading between volleys does not close the
// record and open a second one, and short enough that the summary lands while
// the operator is still looking at the fight.
const DEFAULT_QUIET_MS = 30_000;

// How often the singleton looks for fights that have gone quiet. The timer only
// exists while at least one fight is open, and is unref'd, so it never holds the
// process up -- same discipline as `ensurePendingDeathTestTimer` in
// `space/shipDestruction.js`.
const SWEEP_INTERVAL_MS = 5_000;

// A side nobody can name. Kept distinct from a missing killer so the summary can
// say "lost 4 to nobody we could identify" rather than quietly dropping them.
const UNKNOWN_SIDE = "unknown";

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toText(value, fallback = "") {
  const text = String(value === undefined || value === null ? "" : value).trim();
  return text || fallback;
}

// "7m12s", "48s", "0s". Read by a human off a log line, so no zero-padding and no
// hours: a fight that runs past an hour is a different problem than this one.
function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.round(toInt(milliseconds, 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m${seconds}s` : `${seconds}s`;
}

// One combatant as the record wants it. `side` is what the tally groups by, so a
// caller that cannot resolve one must say so rather than send an empty string --
// otherwise two unrelated hulls end up on the same side.
function normalizeCombatant(combatant) {
  if (!combatant) {
    return null;
  }
  const id = toInt(combatant.id, 0);
  if (id <= 0) {
    return null;
  }
  return {
    id,
    name: toText(combatant.name, "unknown"),
    side: toText(combatant.side, UNKNOWN_SIDE),
  };
}

function createSideTally(side) {
  return {
    side,
    lost: 0,
    killed: 0,
    // side -> how many of this side's hulls that side killed.
    lostTo: new Map(),
  };
}

function describeLostTo(lostTo) {
  const entries = [...lostTo.entries()].sort((left, right) => (
    right[1] - left[1] || String(left[0]).localeCompare(String(right[0]))
  ));
  return entries.map(([side, count]) => `${side} ${count}`).join(", ");
}

// Worst hit first, ties by name so two runs of the same fight read the same.
function byLossesDescending(left, right) {
  return right.lost - left.lost || String(left.side).localeCompare(String(right.side));
}

function describeSides(sides) {
  return sides
    .map((tally) => `${tally.side} lost ${tally.lost} (to ${describeLostTo(tally.lostTo)})`)
    .join(" | ");
}

// Two unrelated wars on one grid used to add up to one `losses=` total.
//
// A fight is keyed by scene, so everything dying in `solar-system:30000197`
// lands in one record. The 2026-08-27 15:00 duel is why that reads wrong: 56
// kills, and 7 of them `uemon_directorate` Megathrons dying to
// `kaalakiota_compact` Rokhs -- hulls on neither side of the duel the operator
// staged. The per-side breakdown was right and the headline number was not the
// duel's, so "what did this fight cost" needed the reader to subtract the rest
// by eye.
//
// Re-keying the ledger by "who is shooting whom" would fix it at the root and
// cost the flat map: groups would have to merge the first time a hull from one
// shot a hull from the other. This is the cheaper half and needs no new state at
// all -- who shot whom is already recorded, once per victim, in every side's
// `lostTo`. Read those as edges, take the connected components, and the summary
// can say `engagements=2` and give each its own total without the ledger ever
// modelling an engagement.
//
// Two rules earn their keep:
//
//   `UNKNOWN_SIDE` is never an edge. A side that lost hulls to nobody
//   identifiable has no evidence tying it to anything, and letting `unknown`
//   bridge would merge every separate war on the grid through the one kill
//   that lost its killer.
//
//   Sides that killed without losing anything are still nodes, even though
//   they never appear in the breakdown. Two fleets both shooting a third that
//   has lost nothing yet are one engagement, and dropping the pure killer as a
//   node would split them into two.
function resolveEngagements(allSides, displaySides) {
  const parent = new Map([...allSides].map((tally) => [tally.side, tally.side]));

  function find(side) {
    let root = side;
    while (parent.get(root) !== root) {
      root = parent.get(root);
    }
    // Path compression, so a long chain of merges stays cheap to re-walk.
    let cursor = side;
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor);
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  }

  for (const tally of allSides) {
    for (const killerSide of tally.lostTo.keys()) {
      if (killerSide === UNKNOWN_SIDE || !parent.has(killerSide)) {
        continue;
      }
      const victimRoot = find(tally.side);
      const killerRoot = find(killerSide);
      if (victimRoot !== killerRoot) {
        parent.set(victimRoot, killerRoot);
      }
    }
  }

  const byRoot = new Map();
  for (const tally of displaySides) {
    const root = find(tally.side);
    if (!byRoot.has(root)) {
      byRoot.set(root, []);
    }
    byRoot.get(root).push(tally);
  }

  // Biggest engagement first: on a grid carrying a staged duel and a background
  // skirmish, the duel is the thing somebody pressed a button for.
  return [...byRoot.values()]
    .map((sides) => ({
      sides: [...sides].sort(byLossesDescending),
      lost: sides.reduce((total, tally) => total + tally.lost, 0),
    }))
    .sort((left, right) => (
      right.lost - left.lost ||
      String(left.sides[0].side).localeCompare(String(right.sides[0].side))
    ));
}

/**
 * A fight-loss ledger.
 *
 * `quietMs` is how long a fight may go without a loss before `flushQuiet` will
 * close it and return its summary. `now` is injectable so a test does not have
 * to wait out a real quiet period.
 */
function createFightLossLedger({ quietMs = DEFAULT_QUIET_MS } = {}) {
  const normalizedQuietMs = Math.max(0, toInt(quietMs, DEFAULT_QUIET_MS));
  // sceneKey -> fight record
  const fights = new Map();

  function ensureFight(sceneKey, nowMs) {
    let fight = fights.get(sceneKey);
    if (!fight) {
      fight = {
        sceneKey,
        startedAtMs: nowMs,
        lastLossAtMs: nowMs,
        losses: 0,
        unattributed: 0,
        sides: new Map(),
      };
      fights.set(sceneKey, fight);
    }
    return fight;
  }

  function ensureSide(fight, side) {
    let tally = fight.sides.get(side);
    if (!tally) {
      tally = createSideTally(side);
      fight.sides.set(side, tally);
    }
    return tally;
  }

  /**
   * Record one hull dying in combat, and return the line describing it.
   *
   * Returns null when the loss cannot be placed -- no scene key, or no victim
   * with a positive entity ID. A caller that gets null logs nothing rather than
   * logging a line with holes in it.
   */
  function noteLoss({
    sceneKey,
    nowMs,
    victim,
    attacker = null,
    lethalDamage = 0,
  } = {}) {
    const normalizedSceneKey = toText(sceneKey);
    const normalizedVictim = normalizeCombatant(victim);
    if (!normalizedSceneKey || !normalizedVictim) {
      return null;
    }
    const normalizedNowMs = Math.max(0, toInt(nowMs, 0));
    const normalizedAttacker = normalizeCombatant(attacker);

    const fight = ensureFight(normalizedSceneKey, normalizedNowMs);
    fight.lastLossAtMs = Math.max(fight.lastLossAtMs, normalizedNowMs);
    fight.losses += 1;

    const victimTally = ensureSide(fight, normalizedVictim.side);
    victimTally.lost += 1;
    const killerSide = normalizedAttacker ? normalizedAttacker.side : UNKNOWN_SIDE;
    victimTally.lostTo.set(killerSide, (victimTally.lostTo.get(killerSide) || 0) + 1);
    if (normalizedAttacker) {
      ensureSide(fight, normalizedAttacker.side).killed += 1;
    } else {
      fight.unattributed += 1;
    }

    return `[FightLoss] kill scene=${normalizedSceneKey} ` +
      `victim=${normalizedVictim.id} type="${normalizedVictim.name}" ` +
      `side=${normalizedVictim.side} ` +
      `killer=${normalizedAttacker ? normalizedAttacker.id : "none"} ` +
      `killerType="${normalizedAttacker ? normalizedAttacker.name : "unknown"}" ` +
      `killerSide=${killerSide} ` +
      `lethalDamage=${Math.round(Number(lethalDamage) || 0)} ` +
      `fightLosses=${fight.losses}`;
  }

  // What one open or just-closed fight adds up to. Exposed on its own so a chat
  // command or a test can ask without closing the record.
  //
  // `closedBy` says why this summary exists: `quiet` is the normal case, the
  // fight having gone thirty seconds without a loss; `shutdown` means the server
  // stopped with the fight still live, so the tally is what had happened so far
  // rather than a finished battle; `open` is a peek at a fight still running.
  function describeFight(sceneKey, { nowMs = 0, closedBy = "open" } = {}) {
    const fight = fights.get(toText(sceneKey));
    if (!fight) {
      return null;
    }
    const endedAtMs = Math.max(fight.lastLossAtMs, toInt(nowMs, 0));
    const allSides = [...fight.sides.values()];
    const sides = allSides.filter((tally) => tally.lost > 0).sort(byLossesDescending);
    const engagements = resolveEngagements(allSides, sides);

    // One engagement is the ordinary case and reads exactly as it always has --
    // adding a per-engagement total to a fight that only has one would be noise
    // repeating `losses=`. Past one, each group leads with its own total, and
    // `||` separates groups where `|` separates sides within a group.
    let breakdown = "no side could be named";
    if (engagements.length === 1) {
      breakdown = describeSides(engagements[0].sides);
    } else if (engagements.length > 1) {
      breakdown = engagements
        .map((engagement) => `(${engagement.lost} lost) ${describeSides(engagement.sides)}`)
        .join(" || ");
    }

    return `[FightLoss] fight scene=${fight.sceneKey} ` +
      `ran=${formatDuration(endedAtMs - fight.startedAtMs)} ` +
      `losses=${fight.losses} unattributed=${fight.unattributed} ` +
      `engagements=${engagements.length} ` +
      `closedBy=${toText(closedBy, "open")} ` +
      `${breakdown}`;
  }

  /**
   * Close every fight that has had no loss for `quietMs` and return their
   * summary lines, newest fight last. Closing is what makes the summary land
   * once per fight rather than once per sweep.
   */
  function flushQuiet(nowMs) {
    const normalizedNowMs = Math.max(0, toInt(nowMs, 0));
    const lines = [];
    for (const [sceneKey, fight] of [...fights.entries()]) {
      if (normalizedNowMs - fight.lastLossAtMs < normalizedQuietMs) {
        continue;
      }
      const line = describeFight(sceneKey, {
        nowMs: fight.lastLossAtMs,
        closedBy: "quiet",
      });
      fights.delete(sceneKey);
      if (line) {
        lines.push(line);
      }
    }
    return lines;
  }

  /**
   * Close every open fight whatever its quiet time, and return their summary
   * lines. This is the shutdown path: a fight still being fought when the server
   * stops never goes quiet, so `flushQuiet` would never close it and the run
   * would end with kill lines and no summary at all.
   *
   * Duration runs to `nowMs` rather than to the last loss, because the fight was
   * still live -- the shooting did not stop, the server did.
   */
  function closeAll(nowMs, { closedBy = "shutdown" } = {}) {
    const normalizedNowMs = Math.max(0, toInt(nowMs, 0));
    const lines = [];
    for (const sceneKey of [...fights.keys()]) {
      const line = describeFight(sceneKey, { nowMs: normalizedNowMs, closedBy });
      fights.delete(sceneKey);
      if (line) {
        lines.push(line);
      }
    }
    return lines;
  }

  function openFightCount() {
    return fights.size;
  }

  function reset() {
    fights.clear();
  }

  return {
    noteLoss,
    describeFight,
    flushQuiet,
    closeAll,
    openFightCount,
    reset,
  };
}

// ---------------------------------------------------------------------------
// The singleton the space runtime talks to
// ---------------------------------------------------------------------------

const ledger = createFightLossLedger();
let sweepTimer = null;

// The 2026-08-27 15:07 duel is why the shutdown flush exists: 56 kill lines, all
// of them naming both sides, and SIGINT twelve seconds after the last one. The
// fight never went quiet, so the sweep never closed it, and the run that finally
// proved the record works produced no `[FightLoss] fight` summary to read it off.
//
// The listeners are armed with the sweep timer and removed with it, so this
// module installs nothing until a hull has actually died. A handler that turns
// out to be the last one standing re-raises its signal, so arming this can never
// be what stops Ctrl+C from killing a process that had no handler of its own.
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"];
const shutdownHandlers = new Map();

function flushOpenFights(reason) {
  for (const line of ledger.closeAll(Date.now(), { closedBy: reason })) {
    log.info(line);
  }
}

function removeShutdownHandlers() {
  for (const [signal, handler] of shutdownHandlers) {
    process.removeListener(signal, handler);
  }
  shutdownHandlers.clear();
}

function ensureShutdownHandlers() {
  if (shutdownHandlers.size > 0) {
    return;
  }
  for (const signal of SHUTDOWN_SIGNALS) {
    const handler = () => {
      flushOpenFights("shutdown");
      stopSweepTimer();
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal);
      }
    };
    try {
      process.on(signal, handler);
      shutdownHandlers.set(signal, handler);
    } catch (error) {
      log.warn(`[FightLoss] Could not watch ${signal} for a final summary: ${error.message}`);
    }
  }
}

function stopSweepTimer() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  removeShutdownHandlers();
}

function sweepOnce() {
  for (const line of ledger.flushQuiet(Date.now())) {
    log.info(line);
  }
  if (ledger.openFightCount() === 0) {
    stopSweepTimer();
  }
}

function ensureSweepTimer() {
  ensureShutdownHandlers();
  if (sweepTimer) {
    return;
  }
  // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
  sweepTimer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("fightLoss.sweep", sweepOnce), SWEEP_INTERVAL_MS);
  if (typeof sweepTimer.unref === "function") {
    sweepTimer.unref();
  }
}

/**
 * Log one combat loss and arm the summary sweep.
 *
 * Best effort by contract: a throw here would abort a destruction that has
 * already happened, so the record is never allowed to be the thing that breaks a
 * kill.
 */
function recordCombatLoss(loss) {
  try {
    const line = ledger.noteLoss({ ...loss, nowMs: Date.now() });
    if (!line) {
      return false;
    }
    log.info(line);
    ensureSweepTimer();
    return true;
  } catch (error) {
    log.warn(`[FightLoss] Loss record failed: ${error.message}`);
    return false;
  }
}

module.exports = {
  DEFAULT_QUIET_MS,
  SWEEP_INTERVAL_MS,
  UNKNOWN_SIDE,
  createFightLossLedger,
  formatDuration,
  recordCombatLoss,
};

module.exports._testing = {
  ledger,
  sweepOnce,
  stopSweepTimer,
  flushOpenFights,
  ensureSweepTimer,
  shutdownHandlers,
};
