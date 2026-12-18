"use strict";

// On-grid explorers (step 3, phase 6). While a player is in a system with a
// safe data or relic site in an explorer's range, the explorer flies in and
// hacks the site where the player can see it: its hull (a luFleetCore NPC hull
// with the member as pilot, like on-grid salvage) flies to a can, the fitted
// Data or Relic Analyzer cycles on it (the TargetScan beam, the can shows as
// being hacked), and when the cycle ends the board has been played and the
// result is committed in eve.js's own container state. A hacked can is looted
// into the member's real ship, which the corp hangar gets when the hull leaves
// grid.
//
// Why the hack is not eve.js's own: its hacking manager reads the analyzer as
// an item fitted to the character's real ship, and a luFleetCore hull's
// modules are virtual (spike 2026-11-10). So the board is played here with
// the same engine and solver as off grid (lib/explore/exploreSites), at the
// start of the cycle, and committed at its end. A watcher sees the hull fly
// in, the beam for one cycle, the can turning to hacked (or blowing up after
// two losses) and the hull emptying it, but no hacking window.
//
// Which sites: data and relic sites whose template has no encounters and no
// hazards (wiring decides; a ghost site's explosion or rats would kill a lone
// hull). The hull leaves when the site is done, when the real ship's cargo is
// full, or when the player leaves (then the unfinished cans stay for the
// off-grid explorers). A member runs one job at a time.

const LOOT_RANGE_METERS = 2_000; // eve.js lets a can be opened within 2500 m
const ANALYZER_RANGE_METERS = 2_000; // the hull hacks from where it loots
const FOLLOW_RANGE_METERS = 1_000;
const TICK_MS = 1_000;
// A can the hull cannot reach in this long is given up for this run.
const CAN_TIMEOUT_MS = 3 * 60 * 1000;
const SPAWN_STANDOFF_METERS = 10_000;
const RETRY_MS = 60 * 1000;
const DEFAULT_CYCLE_MS = 10_000;
const OPERATOR_KIND = "player_corp_op";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const { memberHullIdentity } = require("../memberHullPresentation");

function distance(left, right) {
  if (!left || !right) return Infinity;
  const dx = (Number(left.x) || 0) - (Number(right.x) || 0);
  const dy = (Number(left.y) || 0) - (Number(right.y) || 0);
  const dz = (Number(left.z) || 0) - (Number(right.z) || 0);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function surfaceDistance(left, right) {
  return Math.max(0, distance(left && left.position, right && right.position) -
    (Number(left && left.radius) || 0) - (Number(right && right.radius) || 0));
}

// A site template is safe for a lone hull when it has no encounters and no
// hazards. Spike 2026-11-10 (hackingMgr research): ghost sites explode, data
// sites can spawn rats on load, on a failed hack, on a hacked can or when a
// wave is cleared, and a few have toxic clouds or timers. A template eve.js
// gives no hints for counts as safe (nothing known to spawn).
function isSafeTemplate(template) {
  if (!template) return false;
  const hints = template.populationHints || {};
  if (Array.isArray(hints.encounters) && hints.encounters.length > 0) return false;
  if (Array.isArray(hints.hazards) && hints.hazards.length > 0) return false;
  return true;
}

// deps:
//   getScene(systemID) -> scene | null (never loads one)
//   listCorporationIDs() -> [corporationID]
//   candidates(corporationID, busyCharacterIDs:Set) -> [crew], idle explorers whose
//     fit has an analyzer they are trained for, where crew =
//     { characterID, name, corporationID, allianceID, shipItemID, shipTypeID,
//       profileID, skillMap: Map, analyzer: { coherence, strength, slots, accessBonusPercent } }
//   systemsFor(crew) -> [systemID] (the explorer's range)
//   sitesIn(systemID) -> [{ instanceID, siteKey, name, systemID, position }], safe hackable sites
//   work: lib/explore/exploreSites (listCans, openCans, prepare, solveCan, settleCan, markHacking,
//     markSecure, completeSite)
//   npc: { spawnNpcBatchInSystem, issueManualOrder, wakeNpcController, setControllerAnchor,
//     destroyNpcControllerByEntityID }
//   modules: { analyzer(hull) -> moduleItem | null,
//     activate(scene, hull, moduleItem, targetID) -> { success, durationMs?, errorMsg? } }
//   cargo: { free(crew) -> m3 | null, snapshot(shipItemID) -> Map itemID -> quantity,
//     list(shipItemID) -> [{ itemID, quantity }], typeVolume(typeID) }
//   loot: { items(canItemID) -> [{ itemID, typeID, quantity }],
//     take({ crew, canItemID, item, key }) -> { success, errorMsg } }
//   bank({ corporationID, itemID, quantity, systemID }) -> { success, errorMsg }
//   ledger (optional): { list(), save(entry), remove(entry) }, entry =
//     { corporationID, characterID, name, shipItemID, startCargo: [[itemID, quantity]] }
//   now, setRepeating, clearRepeating, systemName, log
function createOnGridExplore(deps = {}) {
  const required = ["getScene", "listCorporationIDs", "candidates", "systemsFor", "sitesIn", "work", "npc", "modules", "cargo", "loot", "bank"];
  for (const name of required) {
    if (!deps[name]) throw new TypeError(`createOnGridExplore requires ${name}`);
  }
  const { getScene, candidates, systemsFor, sitesIn, work, npc, modules, cargo, loot, bank } = deps;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  // The corp's alliance as it is when the hull spawns.
  const freshAlliance = (crew) => (typeof deps.getCorporationRecord === "function"
    ? toPositiveInt((deps.getCorporationRecord(crew.corporationID) || {}).allianceID, 0)
    : toPositiveInt(crew.allianceID, 0));
  const setRepeating = deps.setRepeating || ((fn, ms) => {
    const handle = setInterval(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.onGridExplore", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearRepeating = deps.clearRepeating || ((handle) => clearInterval(handle));
  const log = deps.log || null;
  const ledger = deps.ledger || null;
  // A hull killed on grid books a loss (lib/salvage/hullLoss); optional.
  const hullLost = typeof deps.hullLost === "function" ? deps.hullLost : null;

  // instanceID -> run
  const runs = new Map();
  // instanceID -> ms before which a failed start is not retried
  const retryAt = new Map();
  let ticker = null;
  let recovered = false;

  const observed = (scene) => Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  const busyCharacters = () => new Set([...runs.values()].map((run) => run.crew.characterID));

  function isFlying(characterID) {
    const id = toPositiveInt(characterID, 0);
    for (const run of runs.values()) if (run.crew.characterID === id) return run;
    return null;
  }

  // ---- starting a run ----

  function startRun(crew, site, scene, nowMs) {
    const instanceID = site.instanceID;
    const spot = site.position || {};
    const position = { x: (Number(spot.x) || 0) + SPAWN_STANDOFF_METERS, y: Number(spot.y) || 0, z: Number(spot.z) || 0 };
    const result = npc.spawnNpcBatchInSystem(toPositiveInt(site.systemID, 0), {
      profileID: crew.profileID,
      amount: 1,
      position,
      spawnStateOverrides: [{ position }],
      anchorName: String(site.name || "Exploration site"),
      transient: true,
      runtimeKind: "nativeCombat",
      // eve.js removes a transient NPC whose operator kind it does not know
      // within a second; this one is kept (spike 2026-11-10).
      operatorKind: OPERATOR_KIND,
      operatorID: `explore:${instanceID}`,
      preferredTargetID: 0,
      // Owned by the member, not the NPC profile corp: the client paints an
      // NPC-owned ship as an NPC, never as a corp mate (memberHullPresentation).
      ...memberHullIdentity({
        characterID: crew.characterID,
        corporationID: crew.corporationID,
        allianceID: freshAlliance(crew),
      }),
      slimNameOverride: crew.name,
    });
    const entityID = toPositiveInt(result && result.success && result.data && (result.data.spawnedEntityIDs || [])[0], 0);
    const hull = entityID ? scene.getEntityByID(entityID) : null;
    if (!hull) {
      retryAt.set(instanceID, nowMs + RETRY_MS);
      // Spawned but not in this scene: removed, so a retry does not leave
      // another hull behind.
      if (entityID) {
        try { npc.destroyNpcControllerByEntityID(entityID, { destructionReason: "player_corp_explore_done" }); } catch (error) { /* nothing to remove */ }
      }
      if (log) log.warn(`[OnGridExplore] ${crew.name} could not fly to ${site.name || instanceID}: ${(result && result.errorMsg) || (entityID ? "HULL_NOT_IN_SCENE" : "SPAWN_FAILED")}`);
      return null;
    }
    const run = {
      instanceID,
      site,
      corporationID: toPositiveInt(crew.corporationID, 0),
      systemID: toPositiveInt(site.systemID, 0),
      crew,
      entityID,
      startCargo: cargo.snapshot(crew.shipItemID),
      canID: 0,
      canSinceMs: nowMs,
      // Cans the hull gave up on this run (unreachable or not settled).
      skipped: new Set(),
      attempt: null, // { canID, endsAtMs, outcome }
      hacked: 0,
      lost: 0,
      looted: 0,
      lastCanID: 0,
      leaving: null,
    };
    bindPilot(run, hull);
    runs.set(instanceID, run);
    saveLedger(run);
    if (log) log.info(`[OnGridExplore] ${crew.name} explores ${site.name || "a site"} in ${systemName(run.systemID)} on grid`);
    ensureTicking();
    return run;
  }

  // The member flies the hull: eve.js's pilot field (skills, loot rights), the
  // corp it acts for and the member's own skills. eve.js resets
  // pilotCharacterID when it presents a native NPC again, so each tick puts
  // it back.
  function bindPilot(run, hull) {
    const { crew } = run;
    hull.npcPilotCharacterID = crew.characterID;
    hull.pilotCharacterID = crew.characterID;
    // The owner a re-presented native hull loses (nativeNpcService restores
    // the spawn's record, and a fresh spec carries no override identity).
    hull.ownerID = crew.characterID;
    hull.lootRightsActingFor = { characterID: crew.characterID, corporationID: crew.corporationID };
    if (crew.skillMap instanceof Map && hull.skillMap !== crew.skillMap) hull.skillMap = crew.skillMap;
    hull.itemName = crew.name;
    hull.slimName = crew.name;
  }

  function order(run, targetID) {
    npc.setControllerAnchor(run.entityID, 0);
    const posted = npc.issueManualOrder(run.entityID, {
      type: "follow",
      targetID,
      followRangeMeters: FOLLOW_RANGE_METERS,
      keepLock: false,
      allowWeapons: false,
    });
    if (posted && posted.success === false && log) log.warn(`[OnGridExplore] follow refused on ${run.entityID}: ${posted.errorMsg}`);
    npc.wakeNpcController(run.entityID, 0);
  }

  // ---- one tick of a run ----

  // Loots every stack of a hacked can into the real ship, while it fits.
  // Returns "done", "full" (the cargo cannot take the next stack) or "failed".
  function lootCan(run, can) {
    for (const item of loot.items(can.itemID) || []) {
      const volume = (Number(cargo.typeVolume(item.typeID)) || 0) * Math.max(1, toPositiveInt(item.quantity, 1));
      const free = cargo.free(run.crew);
      if (free === null || free + 1e-6 < volume) return "full";
      const taken = loot.take({
        crew: run.crew,
        canItemID: can.itemID,
        item,
        key: `dc-ongrid-explore:${run.instanceID}:${can.itemID}:${item.itemID}`,
      });
      if (!taken || taken.success !== true) {
        if (log) log.warn(`[OnGridExplore] loot of can ${can.itemID} item ${item.itemID} failed: ${(taken && taken.errorMsg) || "unknown"}`);
        return "failed";
      }
      run.looted += 1;
    }
    return "done";
  }

  // Cycle over: commits the outcome that was played at its start.
  function settle(run, scene, nowMs) {
    const { attempt } = run;
    run.attempt = null;
    const can = work.listCans(scene, run.instanceID).find((entry) => entry.itemID === attempt.canID);
    if (!can) return; // gone (the site rotated or the can was removed)
    const settled = work.settleCan(scene, can.entity, attempt.outcome, run.crew.characterID);
    if (!settled || !settled.success) {
      if (log) log.warn(`[OnGridExplore] can ${attempt.canID} not settled: ${(settled && settled.errorMsg) || "unknown"}`);
      run.skipped.add(attempt.canID);
      try { work.markSecure(scene, can.entity); } catch (error) { /* the can is skipped anyway */ }
      return;
    }
    if (attempt.outcome === "won") run.hacked += 1;
    else {
      run.lost += 1;
      if (settled.destroyed) run.canID = 0;
    }
    run.canSinceMs = nowMs;
  }

  function startCycle(run, scene, hull, can, nowMs) {
    const moduleItem = modules.analyzer(hull);
    // The seed follows the can's own failures (0 then 1, as off grid), so a
    // can that lost in an earlier run gets a new board, not the lost one again.
    const attempt = Math.max(0, Math.trunc(Number(can.entity && can.entity.dungeonSiteContentFailureCount) || 0));
    const outcome = work.solveCan({ can, analyzer: run.crew.analyzer, instanceID: run.instanceID, attempt });
    let cycleMs = DEFAULT_CYCLE_MS;
    if (moduleItem) {
      // The analyzer's own cycle: the beam to the can. Without it (the hull
      // refused the module) the hack still takes a cycle, just without a beam.
      let activated = null;
      try {
        activated = modules.activate(scene, hull, moduleItem, can.itemID);
      } catch (error) {
        activated = { success: false, errorMsg: error.message };
      }
      if (activated && activated.success) cycleMs = toPositiveInt(activated.durationMs, DEFAULT_CYCLE_MS);
      else if (log) log.warn(`[OnGridExplore] analyzer on can ${can.itemID}: ${(activated && activated.errorMsg) || "refused"}`);
    }
    work.markHacking(scene, can.entity);
    run.attempt = { canID: can.itemID, endsAtMs: nowMs + cycleMs, outcome };
    run.lastCanID = can.itemID;
  }

  function tickRun(run, scene, nowMs) {
    const hull = scene.getEntityByID(run.entityID);
    if (!hull) return endRun(run, scene, "lost", nowMs);
    bindPilot(run, hull);
    if (!observed(scene)) return endRun(run, scene, "player left", nowMs);
    if (run.attempt) {
      if (nowMs < run.attempt.endsAtMs) return null;
      settle(run, scene, nowMs);
    }
    const all = work.openCans(scene, run.instanceID);
    const open = all.filter((can) => !run.skipped.has(can.itemID));
    if (open.length === 0) return endRun(run, scene, all.length === 0 ? "site done" : "cans left", nowMs);
    let can = run.canID ? open.find((entry) => entry.itemID === run.canID) : null;
    if (!can) {
      can = open.slice().sort((a, b) => surfaceDistance(hull, a.entity) - surfaceDistance(hull, b.entity))[0];
      run.canID = can.itemID;
      run.lastCanID = can.itemID;
      run.canSinceMs = nowMs;
      order(run, can.itemID);
    }
    const near = surfaceDistance(hull, can.entity);
    if (near > (can.hacked ? LOOT_RANGE_METERS : ANALYZER_RANGE_METERS)) {
      if (nowMs - run.canSinceMs > CAN_TIMEOUT_MS) {
        if (log) log.warn(`[OnGridExplore] ${run.crew.name} gave up on can ${can.itemID} at ${run.site.name || run.instanceID}`);
        run.skipped.add(can.itemID);
        run.canID = 0;
      }
      return null;
    }
    if (can.hacked) {
      const looted = lootCan(run, can);
      if (looted === "full") return endRun(run, scene, "cargo full", nowMs);
      if (looted !== "done") run.skipped.add(can.itemID);
      run.canID = 0;
      return null;
    }
    if (!can.canAttempt) {
      run.skipped.add(can.itemID);
      run.canID = 0;
      return null;
    }
    startCycle(run, scene, hull, can, nowMs);
    return null;
  }

  // ---- leaving grid ----

  // What the run put into the real ship, banked to the corp hangar.
  // systemID: where the run was; the haul goes to the corp office closest to it.
  function bankCargo({ corporationID, shipItemID, startCargo, name, systemID }) {
    let banked = 0;
    let failed = 0;
    for (const item of cargo.list(shipItemID) || []) {
      const before = toPositiveInt(startCargo.get(toPositiveInt(item.itemID, 0)), 0);
      const added = toPositiveInt(item.quantity, 0) - before;
      if (added <= 0) continue;
      const moved = bank({ corporationID, itemID: item.itemID, quantity: added, systemID });
      if (moved && moved.success) banked += 1;
      else {
        failed += 1;
        if (log) log.warn(`[OnGridExplore] item ${item.itemID} of ${name}'s ship not banked: ${(moved && moved.errorMsg) || "unknown"}`);
      }
    }
    return { banked, failed };
  }

  // ---- surviving a restart ----

  function ledgerEntry(run) {
    return {
      corporationID: run.corporationID,
      characterID: run.crew.characterID,
      name: run.crew.name,
      shipItemID: run.crew.shipItemID,
      startCargo: [...run.startCargo],
      systemID: run.systemID,
    };
  }

  function saveLedger(run) {
    if (!ledger) return;
    try {
      ledger.save(ledgerEntry(run));
    } catch (error) {
      if (log) log.warn(`[OnGridExplore] ${run.crew.name}'s run not saved: ${error.message}`);
    }
  }

  function dropLedger(entry) {
    if (!ledger) return;
    try {
      ledger.remove(entry);
    } catch (error) {
      if (log) log.warn(`[OnGridExplore] ${entry.name}'s saved run not removed: ${error.message}`);
    }
  }

  // Runs saved before a restart never reached endRun: what they had put into
  // the real ship is banked now, against the cargo they started with. (A can
  // left BEING_HACKED by the restart is eve.js's to reset.)
  function recover() {
    if (recovered || !ledger) return;
    recovered = true;
    let entries = [];
    try {
      entries = ledger.list() || [];
    } catch (error) {
      if (log) log.warn(`[OnGridExplore] saved runs unreadable: ${error.message}`);
      return;
    }
    for (const entry of entries) {
      if (!entry || isFlying(entry.characterID)) continue;
      const startCargo = new Map((entry.startCargo || []).map(([itemID, quantity]) => [toPositiveInt(itemID, 0), toPositiveInt(quantity, 0)]));
      const { banked, failed } = bankCargo({ corporationID: entry.corporationID, shipItemID: entry.shipItemID, startCargo, name: entry.name, systemID: entry.systemID });
      if (failed === 0) dropLedger(entry);
      if (log) log.info(`[OnGridExplore] ${entry.name}'s run cut short by a restart: banked ${banked} stack(s)${failed ? `, ${failed} not banked (kept for next start)` : ""}`);
    }
  }

  // The hull was killed: after the haul is banked (the real ship goes with
  // the loss), the member's loss and its wreck claim are booked.
  function bookLoss(run, scene, nowMs) {
    if (!hullLost) return;
    try {
      hullLost({
        scene,
        entityID: run.entityID,
        shipItemID: run.crew.shipItemID,
        characterID: run.crew.characterID,
        corporationID: run.corporationID,
        systemID: run.systemID,
        key: `ongrid-explore:${run.instanceID}:${run.crew.characterID}:${nowMs}`,
        label: "explorer hull",
      });
    } catch (error) {
      if (log) log.warn(`[OnGridExplore] loss of ${run.crew.name} not booked: ${error.message}`);
    }
  }

  function endRun(run, scene, why, nowMs) {
    runs.delete(run.instanceID);
    const hull = scene ? scene.getEntityByID(run.entityID) : null;
    if (scene && run.attempt) {
      // A cycle cut short: the can goes back to secure, nothing was played.
      try {
        const can = work.listCans(scene, run.instanceID).find((entry) => entry.itemID === run.attempt.canID);
        if (can) work.markSecure(scene, can.entity);
      } catch (error) {
        if (log) log.warn(`[OnGridExplore] can ${run.attempt.canID} not reset: ${error.message}`);
      }
      run.attempt = null;
    }
    if (hull) {
      try {
        npc.destroyNpcControllerByEntityID(run.entityID, { destructionReason: "player_corp_explore_done" });
      } catch (error) {
        if (log) log.warn(`[OnGridExplore] hull ${run.entityID} not removed: ${error.message}`);
      }
    }
    const { banked, failed } = bankCargo({ corporationID: run.corporationID, shipItemID: run.crew.shipItemID, startCargo: run.startCargo, name: run.crew.name, systemID: run.systemID });
    if (failed === 0) dropLedger(ledgerEntry(run));
    let completed = false;
    if (scene && run.lastCanID && why === "site done") completed = work.completeSite(scene, run.instanceID, run.lastCanID);
    if (why === "lost") bookLoss(run, scene, nowMs);
    if (why === "cargo full" || why === "lost" || why === "cans left" || why === "error") retryAt.set(run.instanceID, nowMs + RETRY_MS);
    if (log) {
      log.info(`[OnGridExplore] ${run.crew.name} left ${run.site.name || "a site"} in ${systemName(run.systemID)} (${why}${completed ? ", site cleared" : ""}): ` +
        `${run.hacked} hacked, ${run.lost} lost, looted ${run.looted} stack(s), banked ${banked} stack(s)`);
    }
    return { ended: why, banked, completed };
  }

  // ---- polling ----

  function poll() {
    recover();
    const nowMs = now();
    for (const [instanceID, at] of retryAt) if (at <= nowMs) retryAt.delete(instanceID);
    for (const corporationID of deps.listCorporationIDs() || []) {
      let crews;
      try {
        crews = candidates(corporationID, busyCharacters()) || [];
      } catch (error) {
        if (log) log.warn(`[OnGridExplore] explorers of ${corporationID} unreadable: ${error.message}`);
        continue;
      }
      for (const crew of crews) {
        if (!isFlying(crew.characterID)) findAndStart(crew, nowMs);
      }
    }
  }

  // The nearest watched system in the explorer's range with a site to work.
  function findAndStart(crew, nowMs) {
    for (const systemID of systemsFor(crew) || []) {
      const scene = getScene(toPositiveInt(systemID, 0));
      if (!observed(scene)) continue;
      for (const site of sitesIn(systemID) || []) {
        if (!site.instanceID || runs.has(site.instanceID)) continue;
        if ((retryAt.get(site.instanceID) || 0) > nowMs) continue;
        try {
          const prepared = work.prepare(scene, site.instanceID);
          if (!prepared.success) {
            retryAt.set(site.instanceID, nowMs + RETRY_MS);
            continue;
          }
          if (work.openCans(scene, site.instanceID).length === 0) continue;
          if (startRun(crew, { ...site, systemID }, scene, nowMs)) return "started";
        } catch (error) {
          retryAt.set(site.instanceID, nowMs + RETRY_MS);
          if (log) log.warn(`[OnGridExplore] site ${site.instanceID} not started: ${error.message}`);
          return "error";
        }
      }
    }
    return "none";
  }

  function tick() {
    const nowMs = now();
    for (const run of [...runs.values()]) {
      const scene = getScene(run.systemID);
      try {
        if (!scene) endRun(run, null, "system unloaded", nowMs);
        else tickRun(run, scene, nowMs);
      } catch (error) {
        if (log) log.warn(`[OnGridExplore] ${run.crew.name} at ${run.instanceID}: ${error.message}`);
        // A run that throws would throw again every tick: the hull leaves
        // (unless endRun itself threw, which has already dropped the run).
        if (runs.get(run.instanceID) === run) {
          try {
            endRun(run, scene, "error", nowMs);
          } catch (endError) {
            if (log) log.warn(`[OnGridExplore] ${run.crew.name} not ended cleanly: ${endError.message}`);
          }
        }
      }
    }
    if (runs.size === 0) stopTicking();
  }

  function ensureTicking() {
    if (!ticker) ticker = setRepeating(tick, TICK_MS);
  }

  function stopTicking() {
    if (ticker) clearRepeating(ticker);
    ticker = null;
  }

  function describe() {
    return [...runs.values()].map((run) => ({
      instanceID: run.instanceID,
      systemID: run.systemID,
      characterID: run.crew.characterID,
      entityID: run.entityID,
      canID: run.canID,
      hacked: run.hacked,
      lost: run.lost,
      looted: run.looted,
    }));
  }

  function stop() {
    const nowMs = now();
    for (const run of [...runs.values()]) endRun(run, getScene(run.systemID), "stopped", nowMs);
    stopTicking();
  }

  return { poll, tick, isFlying, describe, stop };
}

module.exports = {
  createOnGridExplore,
  isSafeTemplate,
  LOOT_RANGE_METERS,
  ANALYZER_RANGE_METERS,
  CAN_TIMEOUT_MS,
};
