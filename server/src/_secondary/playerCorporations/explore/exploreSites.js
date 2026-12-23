"use strict";

// Off-grid hacking of one data/relic site by a corp explorer (step 3, phase
// 5). No player is in the system, so nothing flies: the board is played with
// the pure hackingBoardEngine and lib/explore/hackSolver, and the result is
// settled the way eve.js's hackingMgrService does after the engine says won or
// lost (spike 2026-11-10, ran on gridcheck):
// - win: hackingContainerState.commitOutcome, retryPendingSuccessEffects,
//   setTransientState(HACKED), broadcast;
// - loss: commitOutcome "lost"; two losses destroy the can;
// - loot: the can's items go to the corp hangar (deliveryItemCustody,
//   because the can's owner 1 only moves by INV_BROKER_OWNER_TRANSFER);
// - the site completes (and rotates, same siteID, new instance) only when
//   every can is hacked and empty or destroyed:
//   maybeCompleteMaterializedDataRelicSiteForContainerID.
// All eve.js access is injected; wiring builds it from runtimeAccess.

const { randomUUID } = require("node:crypto");
const { solve: defaultSolve } = require("./hackSolver");
const { pace: sharedPace } = require("../pace");

const HACKING_ANALYZERS = Object.freeze(["data", "relic"]);
const MAX_ATTEMPTS_PER_CAN = 2; // the second failure destroys a can
const toPositiveInt = (value, fallback = 0) => {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
};
const errorText = (error) => (error && (error.errorMsg || error.code || error.message)) || String(error);

// The can's tier as the server sees it for an analyzer with access bonus
// accessBonusPercent (moduleOperation.js:1431): base - bonus/5, floored by the
// engine.
function effectiveDifficulty(base, accessBonusPercent = 0) {
  return Math.max(0, (Number(base) || 0) - (Number(accessBonusPercent) || 0) / 5);
}

// The can's base tier the way eve.js's analyzer reads it
// (moduleOperation.js _resolveAnalyzerDifficulty): the first authored field,
// else the type's tierDifficulty (1919); a number is truncated and clamped to
// 0..5, a word maps to its tier, anything else is 1. The site service stores
// the tier as lowercased text, so it is not always a number.
const ATTR_TIER_DIFFICULTY = 1919;
const DIFFICULTY_WORDS = Object.freeze({
  trivial: 1, very_easy: 1, "very easy": 1, low: 1,
  easy: 2,
  medium: 3, moderate: 3, normal: 3,
  hard: 4, difficult: 4, high: 4,
  very_hard: 5, "very hard": 5, hardest: 5, severe: 5, extreme: 5, critical: 5,
});
function canDifficulty(entity, typeAttributes = () => ({})) {
  const authored = [entity && entity.dungeonSiteContentHackingDifficulty, entity && entity.hackingDifficulty, entity && entity.difficulty]
    .find((value) => value !== null && value !== undefined && value !== "");
  const raw = authored !== undefined ? authored : (typeAttributes(Number(entity && entity.typeID)) || {})[ATTR_TIER_DIFFICULTY];
  const numeric = raw === null || raw === undefined || raw === "" ? Number.NaN : Number(raw);
  if (Number.isFinite(numeric) && numeric >= 0) return Math.max(0, Math.min(5, Math.trunc(numeric)));
  return DIFFICULTY_WORDS[String(raw || "").trim().toLowerCase()] || 1;
}

// deps: { engine (hackingBoardEngine), cst (hackingContainerState),
//   hms (hackingMgrService), siteService (dungeonUniverseSiteService),
//   itemStore (listContainerItems), ensureScene(systemID) -> scene,
//   getScene(systemID) -> scene|null, depositLoot({corporationID, division,
//   item, idempotencyKey, nearSystemID}) -> {success}, materialize?, now?, createSeed?, log?,
//   pace?() (pace.js) }
function createExploreSites(deps = {}) {
  for (const name of ["engine", "cst", "hms", "siteService", "itemStore", "ensureScene", "depositLoot"]) {
    if (!deps[name]) throw new TypeError(`createExploreSites requires ${name}`);
  }
  const { engine, cst, hms, siteService, itemStore, ensureScene, depositLoot } = deps;
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const log = deps.log || null;
  const solve = typeof deps.solve === "function" ? deps.solve : defaultSolve;
  const createSeed = typeof deps.createSeed === "function" ? deps.createSeed : () => Math.floor(Math.random() * 0x7fffffff);
  const typeAttributes = typeof deps.typeAttributes === "function" ? deps.typeAttributes : () => ({});
  // Yields the thread when the slice ran long (pace.js); tests inject one.
  const pace = typeof deps.pace === "function" ? deps.pace : sharedPace;

  function listCans(scene, instanceID) {
    const all = [...scene.dynamicEntities.values(), ...scene.staticEntitiesByID.values()];
    return all
      .filter((entity) => entity.dungeonSiteInstanceID === instanceID && entity.dungeonMaterializedContainer === true)
      .map((entity) => ({
        entity,
        itemID: entity.itemID,
        analyzer: entity.dungeonSiteContentAnalyzer,
        hackable: cst.isHackable(entity),
        canAttempt: cst.canAttempt(entity),
        difficulty: canDifficulty(entity, typeAttributes),
        state: cst.getState(entity),
        destroyed: cst.isDestroyed(entity),
      }));
  }

  function commitWin(scene, entity, characterID) {
    const committed = cst.commitOutcome(entity, { outcomeID: randomUUID(), outcome: "won", characterID, moduleItemID: 0, nowMs: now() });
    if (!committed.success) return committed;
    hms.retryPendingSuccessEffects(scene, entity);
    cst.setTransientState(entity, cst.HACKED, { nowMs: now() });
    if (typeof scene.broadcastSlimItemChanges === "function") scene.broadcastSlimItemChanges([entity]);
    return committed;
  }

  function commitLoss(scene, entity, characterID) {
    const nowMs = now();
    const committed = cst.commitOutcome(entity, { outcomeID: randomUUID(), outcome: "lost", characterID, nowMs });
    if (!committed.success) return committed;
    entity.dungeonSiteContentFailureCount = committed.failureCount;
    cst.setTransientState(entity, committed.state, { nowMs });
    if (typeof scene.broadcastSlimItemChanges === "function") scene.broadcastSlimItemChanges([entity]);
    hms.retryPendingFailureEffects(scene, entity, { nowMs });
    if (committed.destroyed === true) {
      const removed = siteService.destroyMaterializedContentEntity(scene, entity, { broadcast: true, nowMs });
      return { ...committed, removed: !removed || removed.success !== false };
    }
    return committed;
  }

  // Plays one attempt on a can with the pure board engine and the solver:
  // "won" or "lost". Nothing is settled yet (settleCan does that), so the
  // on-grid explorer can play it while the analyzer cycles.
  function solveCan({ can, analyzer, instanceID, attempt = 0 }) {
    const board = engine.create({
      difficulty: effectiveDifficulty(can.difficulty, analyzer.accessBonusPercent),
      seed: createSeed(`${instanceID}:${can.itemID}:${attempt}`),
      coherence: analyzer.coherence,
      strength: analyzer.strength,
      slots: analyzer.slots,
    });
    return solve(engine, board).outcome;
  }

  // Settles a played attempt in eve.js's own state: { success, destroyed? }.
  function settleCan(scene, entity, outcome, characterID) {
    return outcome === "won" ? commitWin(scene, entity, characterID) : commitLoss(scene, entity, characterID);
  }

  // The can shows as being hacked while an analyzer cycles on it (on grid),
  // and goes back to secure when the cycle is cut short.
  function markHacking(scene, entity) {
    cst.setTransientState(entity, cst.BEING_HACKED !== undefined ? cst.BEING_HACKED : 1, { nowMs: now() });
    if (typeof scene.broadcastSlimItemChanges === "function") scene.broadcastSlimItemChanges([entity]);
  }

  function markSecure(scene, entity) {
    cst.setTransientState(entity, cst.SECURE !== undefined ? cst.SECURE : 0, { nowMs: now() });
    if (typeof scene.broadcastSlimItemChanges === "function") scene.broadcastSlimItemChanges([entity]);
  }

  // Materializes a site's contents without rats (the caller only works sites
  // that have none). { success, errorMsg? }.
  function prepare(scene, instanceID) {
    const materialized = siteService.ensureSiteContentsMaterialized(scene, { instanceID }, { spawnEncounters: false, broadcast: true });
    return materialized && materialized.success === true
      ? { success: true }
      : { success: false, errorMsg: (materialized && materialized.errorMsg) || "EXPLORE_NOT_MATERIALIZED" };
  }

  // The site's completion check (once every can is hacked and empty or
  // destroyed eve.js closes it and rotates it). True when it completed.
  function completeSite(scene, instanceID, canItemID) {
    try {
      // instanceID rides along: a can destroyed by its second loss is gone
      // from the scene, and eve.js could not find the site from its itemID.
      const completion = siteService.maybeCompleteMaterializedDataRelicSiteForContainerID(scene, canItemID, { instanceID, broadcast: true, nowMs: now() });
      return Boolean(completion && completion.completed);
    } catch (error) {
      if (log) log.warn(`[ExploreSites] completion check failed: ${errorText(error)}`);
      return false;
    }
  }

  // Loot every item of a hacked can into the corp hangar, keyed per item so a
  // retry after an interruption is the same transfer. The hangar is the one of
  // the corp office closest to the site's system (nearSystemID).
  function lootCan({ corporationID, instanceID, can, systemID }) {
    const moved = [];
    for (const item of itemStore.listContainerItems(null, can.itemID) || []) {
      const done = depositLoot({
        corporationID,
        division: 1,
        item,
        nearSystemID: systemID,
        idempotencyKey: `dc-explore:${instanceID}:${can.itemID}:${item.itemID}`,
      });
      if (!done || done.success !== true) return { success: false, errorMsg: (done && done.errorMsg) || "EXPLORE_LOOT_NOT_MOVED", moved };
      moved.push({ typeID: toPositiveInt(item.typeID, 0), quantity: toPositiveInt(item.quantity, 1) });
    }
    return { success: true, moved };
  }

  // One explorer works one site. analyzer: { coherence, strength, slots,
  // accessBonusPercent } as the fitted analyzer gives them. Resolves
  // { success, data: { cans: [{ itemID, outcome, attempts }], loot, completed } },
  // with interrupted: true when the work stopped partway (below): the cans
  // listed are only those worked so far, so the site is not done.
  //
  // Each attempt (one board played and settled, and the can looted once
  // hacked) runs in one go; between attempts the thread may be yielded (pace:
  // a board takes tens of milliseconds and a site several boards, plus eve.js
  // settling each). After a yield the site is read again: a player who came
  // into the system stops the work (the cans left wait, as a site with a
  // player in it always does; a scene eve.js unloaded or replaced stops it
  // too), and each can's state is eve.js's as it is now.
  // keepWorking?() -> false stops the work at the next yield too (the
  // simulation stopped, or the member left the corp meanwhile).
  async function hackSite({ corporationID, characterID, systemID, instanceID, analyzer, hacksBoth = true, keepWorking = null } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const charID = toPositiveInt(characterID, 0);
    const sysID = toPositiveInt(systemID, 0);
    if (!corpID || !charID || !sysID || !instanceID || !analyzer) return { success: false, errorMsg: "EXPLORE_SITE_INVALID" };
    if (playerIn(sysID)) return { success: false, errorMsg: "EXPLORE_PLAYER_IN_SYSTEM" };
    const scene = ensureScene(sysID);
    if (!scene) return { success: false, errorMsg: "EXPLORE_NO_SCENE" };
    // The first materialization of a data/relic site writes its layout
    // durably; a save fence timeout (or any throw) there fails THIS site
    // only, so the run moves on to the next one. The durable merge stays
    // queued and the site is tried again on a later run.
    let materialized;
    try {
      materialized = siteService.ensureSiteContentsMaterialized(scene, { instanceID }, { spawnEncounters: false, broadcast: true });
    } catch (error) {
      const reason = String((error && error.message) || error || "EXPLORE_MATERIALIZE_THROW");
      // LU 102: a save that only ran out of time stays queued and commits later (dungeonRuntimeState): pending, not failed.
      const pending = error?.persistenceResult?.rollback?.reason === "timedOut";
      return { success: false, errorMsg: `EXPLORE_MATERIALIZE_FAILED: ${reason}`, reason, ...(pending ? { pending } : {}) };
    }
    if (!materialized || materialized.success !== true) return { success: false, errorMsg: (materialized && materialized.errorMsg) || "EXPLORE_NOT_MATERIALIZED" };
    const summary = { cans: [], loot: [], completed: false };
    // After a yield: whether the site may still be worked here.
    const stillHere = () => !playerIn(sysID) && sceneOf(sysID, scene) === scene &&
      (typeof keepWorking !== "function" || keepWorking() !== false);
    // Stopped partway: never a finished site (exploreWork keeps its bookmark).
    const interrupted = () => ({ success: true, interrupted: true, data: summary });
    let lastCan = null;
    for (const listed of listCans(scene, instanceID)) {
      if (!HACKING_ANALYZERS.includes(listed.analyzer) || !listed.hackable) continue;
      const yielded = await pace();
      if (yielded && !stillHere()) return interrupted();
      // After a yield, the can as eve.js has it now.
      const can = yielded ? canOf(scene, instanceID, listed.itemID) : listed;
      if (!can) continue;
      lastCan = can;
      const record = { itemID: can.itemID, outcome: "skipped", attempts: 0 };
      summary.cans.push(record);
      if (can.state === cst.HACKED || can.destroyed) {
        record.outcome = can.destroyed ? "destroyed" : "hacked";
      } else {
        for (let attempt = 0; attempt < MAX_ATTEMPTS_PER_CAN && cst.canAttempt(can.entity); attempt += 1) {
          if (attempt > 0 && await pace()) {
            if (!stillHere()) return interrupted();
            if (!canOf(scene, instanceID, can.itemID)) break; // gone meanwhile
          }
          record.attempts += 1;
          const outcome = solveCan({ can, analyzer, instanceID, attempt });
          const settled = settleCan(scene, can.entity, outcome, charID);
          if (!settled.success) {
            if (log) log.warn(`[ExploreSites] can ${can.itemID} not settled: ${settled.errorMsg}`);
            record.outcome = "error";
            break;
          }
          record.outcome = outcome === "won" ? "hacked" : (settled.destroyed ? "destroyed" : "failed");
          if (outcome === "won" || settled.destroyed) break;
        }
      }
      if (record.outcome === "hacked") {
        const looted = lootCan({ corporationID: corpID, instanceID, can, systemID: sysID });
        summary.loot.push(...looted.moved);
        if (!looted.success) return { success: false, errorMsg: looted.errorMsg, data: summary };
      }
    }
    if (lastCan) {
      if (await pace() && !stillHere()) return interrupted();
      summary.completed = completeSite(scene, instanceID, lastCan.itemID);
    }
    return { success: true, data: summary };
  }

  // Whether a player is in the system (its scene has a session): sites there
  // wait for the player to leave.
  function playerIn(systemID) {
    const existing = typeof deps.getScene === "function" ? deps.getScene(systemID) : null;
    return Boolean(existing && existing.sessions instanceof Map && existing.sessions.size > 0);
  }

  // The system's scene as eve.js has it now (null: none loaded); the one the
  // work began in when eve.js cannot say (no getScene).
  function sceneOf(systemID, fallback) {
    return typeof deps.getScene === "function" ? deps.getScene(systemID) || null : fallback;
  }

  function canOf(scene, instanceID, itemID) {
    return listCans(scene, instanceID).find((entry) => entry.itemID === itemID) || null;
  }

  // Cans of a site that still need an explorer: hackable and not yet hacked,
  // or hacked and not yet emptied. A destroyed can needs nobody. Each entry
  // is listCans' plus hacked (state) and hasItems.
  function openCans(scene, instanceID) {
    return listCans(scene, instanceID)
      .filter((can) => HACKING_ANALYZERS.includes(can.analyzer) && can.hackable && !can.destroyed)
      .map((can) => ({ ...can, hacked: can.state === cst.HACKED, hasItems: (itemStore.listContainerItems(null, can.itemID) || []).length > 0 }))
      .filter((can) => !can.hacked || can.hasItems);
  }

  const unfinishedCans = (scene, instanceID) => openCans(scene, instanceID).length;

  return Object.freeze({ hackSite, listCans, openCans, unfinishedCans, effectiveDifficulty, solveCan, settleCan, markHacking, markSecure, prepare, completeSite });
}

module.exports = { createExploreSites, canDifficulty, effectiveDifficulty, HACKING_ANALYZERS, MAX_ATTEMPTS_PER_CAN };
