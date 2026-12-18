"use strict";

// On-grid salvage (step 3, phase 4b). While a player is in the system of a
// To Salvage site, the site is salvaged where the player can see it: a
// logistics member with a salvage ship flies in and works the corp's wrecks
// there with eve.js's own mechanics, one wreck at a time:
//   lock (a follow order that keeps its lock) -> tractor beam while the wreck
//   is out of reach -> loot every stack into the member's real ship ->
//   Salvager modules on the wreck, salvage drones on the next wrecks.
//
// The hull in space stands in for the member's real salvage ship (decided
// 2026-11-10): what it loots and salvages goes into that ship's cargo hold,
// within that ship's capacity (luFleetCore memberSalvage does that for the
// Salvager modules and the drones), and is banked to the corp hangar's
// division 1 when the hull leaves grid. Gear rule (2026-11-09):
// whatever the member's saved fit has, and the member has the items and
// skills for, it uses; nothing here is per fit.
//
// The hull leaves grid when the site is done or only wrecks it gave up on
// are left (both delete the bookmark; given-up wrecks are not
// tried again), when the real ship's cargo is full, or when the player
// leaves (in those two the bookmark stays in To Salvage and off-grid
// salvage finishes it). A
// member runs one job at a time: one flying here does no other work.

// Wrecks this close (surface to surface) can be looted; eve.js's loot range.
const LOOT_RANGE_METERS = 2_500;
const FOLLOW_RANGE_METERS = 1_000;
const TICK_MS = 1_000;
// A wreck the hull cannot lock or reach in this long is given up.
const WRECK_TIMEOUT_MS = 5 * 60 * 1000;
// Drones bring their last salvage home before the hull leaves, for at most this long.
const DRONE_RECALL_MS = 30 * 1000;
const SPAWN_STANDOFF_METERS = 10_000;
const RETRY_MS = 60 * 1000;
// Ticks in a row a wreck's salvagers may refuse before it is left.
const MAX_REFUSALS = 10;
const OPERATOR_KIND = "player_corp_op";

const { memberHullIdentity } = require("../memberHullPresentation");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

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

// deps:
//   getScene(systemID) -> scene | null (never loads one)
//   listCorporationIDs() -> [corporationID]
//   bookmarks: { listToSalvage(corporationID), markDone({ corporationID, bookmarkIDs }) }
//   siteWrecks(bookmark, corporationID) -> [{ wreckID, ... }] (offGridSalvage.wrecksAt)
//   pickMember(corporationID, busyCharacterIDs:Set) -> crew | null, where crew =
//     { characterID, name, corporationID, allianceID, shipItemID, shipTypeID,
//       profileID, skillMap: Map, drones: [{ typeID, quantity }] }
//   npc: { spawnNpcBatchInSystem, issueManualOrder, clearManualOrder,
//     wakeNpcController, setControllerAnchor, destroyNpcControllerByEntityID }
//   modules: { fitted(entity) -> [{ itemID, typeID, kind: "tractor"|"salvager" }],
//     activate(scene, entity, moduleItem, targetID) -> { success, errorMsg },
//     isActive(entity, moduleID) -> boolean, deactivate(scene, entity, moduleID) }
//   drones: { launch(scene, hull, { typeID, count, target, bayEntries, onDroneLost }) -> { success, droneEntityIDs },
//     assign(scene, drone, hull, wreck) -> { success }, carrying(drone) -> boolean,
//     cleanup(scene, hull) (the flight is gone; its drones too) }
//   cargo: { free(crew, hull) -> m3 | null, snapshot(shipItemID) -> Map itemID -> quantity,
//     list(shipItemID) -> [{ itemID, quantity }], typeVolume(typeID) }
//   loot: { items(wreckID) -> [{ wreckItemID, typeID, quantity }],
//     take({ crew, wreckID, wreckItemID, key }) -> { success, errorMsg } }
//   bank({ corporationID, itemID, quantity, systemID }) -> { success, errorMsg }
//   loseDrone(crew, typeID) (a salvage drone died: the real ship's bay loses it)
//   isLocked(scene, hull, targetID), canSalvage(wreckEntity, crew) -> boolean
//   ledger (optional): { list() -> [entry], save(entry), remove(entry) }, where
//     entry = { corporationID, characterID, name, shipItemID, startCargo: [[itemID, quantity]] }.
//     Each run is saved while it flies, so loot already in the real ship is
//     still banked after a restart (see recover()).
//   now, setRepeating, clearRepeating, systemName, log
function createOnGridSalvage(deps = {}) {
  const required = ["getScene", "listCorporationIDs", "bookmarks", "siteWrecks", "pickMember", "npc", "modules", "drones", "cargo", "loot", "bank"];
  for (const name of required) {
    if (!deps[name]) throw new TypeError(`createOnGridSalvage requires ${name}`);
  }
  const { getScene, bookmarks, siteWrecks, pickMember, npc, modules, drones, cargo, loot, bank } = deps;
  const isLocked = typeof deps.isLocked === "function"
    ? deps.isLocked
    : (scene, hull, targetID) => typeof scene.getTargetsForEntity === "function" && scene.getTargetsForEntity(hull).includes(targetID);
  const canSalvage = typeof deps.canSalvage === "function" ? deps.canSalvage : () => true;
  const loseDrone = typeof deps.loseDrone === "function" ? deps.loseDrone : () => {};
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  // The corp's alliance as it is when the hull spawns.
  const freshAlliance = (crew) => (typeof deps.getCorporationRecord === "function"
    ? toPositiveInt((deps.getCorporationRecord(crew.corporationID) || {}).allianceID, 0)
    : toPositiveInt(crew.allianceID, 0));
  const setRepeating = deps.setRepeating || ((fn, ms) => {
    const handle = setInterval(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.onGridSalvage", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearRepeating = deps.clearRepeating || ((handle) => clearInterval(handle));
  const log = deps.log || null;
  const ledger = deps.ledger || null;
  // A hull killed on grid books a loss (lib/salvage/hullLoss); optional.
  const hullLost = typeof deps.hullLost === "function" ? deps.hullLost : null;

  // bookmarkID -> run (see startRun)
  const runs = new Map();
  // bookmarkID -> ms before which a failed start is not retried
  const retryAt = new Map();
  let ticker = null;
  let recovered = false;

  // Locks on wrecks the hull is done with are dropped: a member with low
  // Target Management can hold only two, which would keep it from locking
  // the next wreck.
  function unlockOthers(scene, hull, keepID) {
    if (typeof scene.getTargetsForEntity !== "function" || typeof scene.removeLockedTarget !== "function") return;
    for (const targetID of scene.getTargetsForEntity(hull) || []) {
      if (toPositiveInt(targetID, 0) === toPositiveInt(keepID, 0)) continue;
      try {
        scene.removeLockedTarget(hull, targetID, { notifySelf: false, notifyTarget: false, reason: null });
      } catch (error) {
        if (log) log.debug?.(`[OnGridSalvage] lock ${targetID} of ${hull.itemID} not dropped: ${error.message}`);
      }
    }
  }

  function observed(scene) {
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  function busyCharacters() {
    return new Set([...runs.values()].map((run) => run.crew.characterID));
  }

  function isFlying(characterID) {
    const id = toPositiveInt(characterID, 0);
    for (const run of runs.values()) if (run.crew.characterID === id) return run;
    return null;
  }

  // ---- starting a run ----

  function startRun(corporationID, bookmark, scene, nowMs) {
    const bookmarkID = toPositiveInt(bookmark.bookmarkID, 0);
    const wrecks = siteWrecks(bookmark, corporationID) || [];
    if (wrecks.length === 0) return null; // off grid clears an empty site
    const crew = pickMember(corporationID, busyCharacters());
    if (!crew) return null;
    const spot = { x: Number(bookmark.x) || 0, y: Number(bookmark.y) || 0, z: Number(bookmark.z) || 0 };
    const position = { x: spot.x + SPAWN_STANDOFF_METERS, y: spot.y, z: spot.z };
    const result = npc.spawnNpcBatchInSystem(toPositiveInt(bookmark.locationID, 0), {
      profileID: crew.profileID,
      amount: 1,
      position,
      spawnStateOverrides: [{ position }],
      anchorName: String(bookmark.memo || "Salvage site"),
      transient: true,
      runtimeKind: "nativeCombat",
      operatorKind: OPERATOR_KIND,
      operatorID: `salvage:${bookmarkID}`,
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
      retryAt.set(bookmarkID, nowMs + RETRY_MS);
      if (log) log.warn(`[OnGridSalvage] ${crew.name} could not fly to ${bookmark.memo || bookmarkID}: ${(result && result.errorMsg) || "SPAWN_FAILED"}`);
      return null;
    }
    const run = {
      bookmarkID,
      bookmark,
      corporationID: toPositiveInt(corporationID, 0),
      systemID: toPositiveInt(bookmark.locationID, 0),
      crew,
      entityID,
      startCargo: cargo.snapshot(crew.shipItemID),
      wreckID: 0,
      wreckSinceMs: nowMs,
      // Wrecks the hull has left (to its drones, or given up); they stay
      // part of the site until they are gone from space.
      done: new Set(),
      // Wrecks looted that nothing here can salvage: finished, as off grid.
      finished: new Set(),
      // wreckID -> createdAtMs: eve.js restarts transient wreck IDs after a
      // reboot, so loot keys carry the creation time too (as off grid).
      wreckBorn: new Map(),
      refusals: 0,
      droneIDs: [],
      launchedDroneTypes: new Set(),
      dronesLaunched: false,
      droneRetryAtMs: 0,
      leaving: null, // { why, untilMs }
      looted: 0,
    };
    bindPilot(run, hull);
    runs.set(bookmarkID, run);
    saveLedger(run);
    if (log) log.info(`[OnGridSalvage] ${crew.name} salvages ${bookmark.memo || "a site"} in ${systemName(run.systemID)} on grid (${wrecks.length} wreck(s))`);
    ensureTicking();
    return run;
  }

  // The member flies the hull: eve.js's pilot field (loot rights, kills,
  // skills), the corp it acts for, the real ship salvage goes to, and the
  // member's own skills. eve.js resets pilotCharacterID when it presents a
  // native NPC again, so each tick puts it back.
  function bindPilot(run, hull) {
    const { crew } = run;
    hull.npcPilotCharacterID = crew.characterID;
    hull.pilotCharacterID = crew.characterID;
    // The owner a re-presented native hull loses.
    hull.ownerID = crew.characterID;
    hull.lootRightsActingFor = { characterID: crew.characterID, corporationID: crew.corporationID };
    hull.salvageRewardLocationID = crew.shipItemID;
    if (crew.skillMap instanceof Map && hull.skillMap !== crew.skillMap) hull.skillMap = crew.skillMap;
    hull.itemName = crew.name;
    hull.slimName = crew.name;
  }

  // ---- one tick of a run ----

  // The site's wrecks still in space, as scene entities.
  function liveWrecks(scene, run) {
    const out = [];
    const seen = new Set();
    for (const record of siteWrecks(run.bookmark, run.corporationID) || []) {
      const wreckID = toPositiveInt(record && record.wreckID, 0);
      if (!wreckID || seen.has(wreckID)) continue;
      seen.add(wreckID);
      run.wreckBorn.set(wreckID, Math.trunc(Number(record.createdAtMs) || 0));
      const entity = scene.getEntityByID(wreckID);
      if (entity) out.push(entity);
    }
    return out;
  }

  // The hull is done with a wreck: finished (looted, nothing can salvage it)
  // or left to its drones or given up.
  function dropWreck(run, wreckID, nowMs, finished = false) {
    (finished ? run.finished : run.done).add(wreckID);
    run.wreckID = 0;
    run.wreckSinceMs = nowMs;
    run.refusals = 0;
  }

  // A drone still salvaging a wreck in space, or bringing salvage home.
  function dronesBusy(scene, run) {
    return run.droneIDs.some((droneID) => {
      const drone = scene.getEntityByID(droneID);
      if (!drone) return false;
      const target = drone.droneSalvage && toPositiveInt(drone.droneSalvage.targetID, 0);
      return Boolean(target && scene.getEntityByID(target)) || drones.carrying(drone);
    });
  }

  function order(run, targetID) {
    npc.setControllerAnchor(run.entityID, 0);
    const posted = npc.issueManualOrder(run.entityID, {
      type: "follow",
      targetID,
      followRangeMeters: FOLLOW_RANGE_METERS,
      keepLock: true,
      allowWeapons: false,
    });
    if (posted && posted.success === false && log) log.warn(`[OnGridSalvage] follow refused on ${run.entityID}: ${posted.errorMsg}`);
    npc.wakeNpcController(run.entityID, 0);
  }

  // Loots every stack of the wreck into the real ship, while it fits.
  // Returns "done", or "full" when the cargo cannot take the next stack.
  function lootWreck(run, hull, wreck) {
    for (const item of loot.items(wreck.itemID) || []) {
      const volume = (Number(cargo.typeVolume(item.typeID)) || 0) * Math.max(1, toPositiveInt(item.quantity, 1));
      const free = cargo.free(run.crew, hull);
      if (free === null || free + 1e-6 < volume) return "full";
      const taken = loot.take({
        crew: run.crew,
        wreckID: wreck.itemID,
        wreckItemID: item.wreckItemID,
        key: `dc-ongrid-loot:${wreck.itemID}:${run.wreckBorn.get(wreck.itemID) || 0}:${item.wreckItemID}`,
      });
      if (!taken || taken.success !== true) {
        if (log) log.warn(`[OnGridSalvage] loot of wreck ${wreck.itemID} item ${item.wreckItemID} failed: ${(taken && taken.errorMsg) || "unknown"}`);
        return "failed";
      }
      run.looted += 1;
    }
    return "done";
  }

  // fitted: modules.fitted(hull), read once per tick.
  function stopModules(scene, hull, fitted, kind = null) {
    for (const item of fitted) {
      if (kind && item.kind !== kind) continue;
      if (modules.isActive(hull, item.itemID)) modules.deactivate(scene, hull, item.itemID);
    }
  }

  function runModules(scene, hull, fitted, kind, targetID) {
    let activeOn = 0;
    for (const item of fitted) {
      if (item.kind !== kind) continue;
      if (modules.isActive(hull, item.itemID)) {
        activeOn += 1;
        continue;
      }
      const activated = modules.activate(scene, hull, item, targetID);
      if (activated && activated.success) activeOn += 1;
      else if (log && activated && activated.errorMsg) log.debug?.(`[OnGridSalvage] ${kind} ${item.itemID} on ${targetID}: ${activated.errorMsg}`);
    }
    return activeOn;
  }

  // Drones only get wrecks with nothing left in them: eve.js turns a wreck
  // salvaged with loot inside into a cargo container in space.
  function droneWrecks(run, wrecks) {
    return wrecks.filter((wreck) => (loot.items(wreck.itemID) || []).length === 0 && canSalvage(wreck, run.crew));
  }

  // Launches what the real ship's bay holds, once per drone type, once a
  // wreck is ready for them; a launch that fails is tried again after
  // RETRY_MS. True when drones went out now.
  function launchDrones(scene, run, hull, wrecks, nowMs) {
    if (run.dronesLaunched || nowMs < run.droneRetryAtMs) return false;
    wrecks = droneWrecks(run, wrecks);
    let pending = 0;
    let failed = false;
    let launchedNow = false;
    for (const bay of run.crew.drones || []) {
      if (run.launchedDroneTypes.has(bay.typeID)) continue;
      const target = wrecks.find((wreck) => wreck.itemID !== run.wreckID) || wrecks[0];
      if (!target) {
        pending += 1;
        continue;
      }
      const launched = drones.launch(scene, hull, {
        typeID: bay.typeID,
        count: bay.quantity,
        target,
        bayEntries: run.crew.drones,
        onDroneLost: () => loseDrone(run.crew, bay.typeID),
      });
      if (launched && launched.success) {
        run.launchedDroneTypes.add(bay.typeID);
        run.droneIDs.push(...(launched.droneEntityIDs || []));
        launchedNow = true;
      } else {
        pending += 1;
        failed = true;
        if (log) log.warn(`[OnGridSalvage] ${run.crew.name}'s salvage drones did not launch: ${(launched && launched.errorMsg) || "unknown"}`);
      }
    }
    if (pending === 0) run.dronesLaunched = true;
    else if (failed) run.droneRetryAtMs = nowMs + RETRY_MS; // no target yet: next tick
    return launchedNow;
  }

  // Salvage drones: each idle one takes a wreck the hull is not on, else the
  // hull's own; wrecks the hull left to them included.
  function tickDrones(scene, run, hull, wrecks, nowMs) {
    if (launchDrones(scene, run, hull, wrecks, nowMs)) return;
    wrecks = droneWrecks(run, wrecks);
    const taken = new Set();
    for (const droneID of run.droneIDs) {
      const drone = scene.getEntityByID(droneID);
      if (!drone) continue;
      const salvaging = drone.droneSalvage && toPositiveInt(drone.droneSalvage.targetID, 0);
      if (salvaging && scene.getEntityByID(salvaging)) {
        taken.add(salvaging);
        continue;
      }
      if (drones.carrying(drone)) continue; // bringing salvage home
      const target = wrecks.find((wreck) => !taken.has(wreck.itemID) && wreck.itemID !== run.wreckID && canSalvage(wreck, run.crew)) ||
        wrecks.find((wreck) => !taken.has(wreck.itemID) && canSalvage(wreck, run.crew));
      if (!target) continue;
      const assigned = drones.assign(scene, drone, hull, target);
      if (assigned && assigned.success) taken.add(target.itemID);
    }
  }

  function tickRun(run, scene, nowMs) {
    const hull = scene.getEntityByID(run.entityID);
    if (!hull) return endRun(run, scene, "lost", nowMs);
    bindPilot(run, hull);
    if (run.leaving) return tickLeaving(run, scene, hull, nowMs);
    if (!observed(scene)) return leave(run, scene, hull, "player left", nowMs);
    // The site is done once every wreck there is gone or finished. Wrecks
    // the hull left stay for its drones; once they are idle too, the hull
    // gives the rest up and the site is done all the same ("wrecks left").
    const open = liveWrecks(scene, run).filter((entry) => !run.finished.has(entry.itemID));
    if (open.length === 0) return leave(run, scene, hull, "site done", nowMs);
    const wrecks = open.filter((entry) => !run.done.has(entry.itemID));
    if (wrecks.length === 0) {
      tickDrones(scene, run, hull, open, nowMs);
      // Drones still at work: wait for them, as long as for one wreck.
      if (dronesBusy(scene, run) && nowMs - run.wreckSinceMs <= WRECK_TIMEOUT_MS) return null;
      return leave(run, scene, hull, "wrecks left", nowMs);
    }
    const fitted = modules.fitted(hull) || [];
    let wreck = run.wreckID ? wrecks.find((entry) => entry.itemID === run.wreckID) : null;
    if (!wreck) {
      wreck = wrecks.slice().sort((a, b) => surfaceDistance(hull, a) - surfaceDistance(hull, b))[0];
      run.wreckID = wreck.itemID;
      run.wreckSinceMs = nowMs;
      stopModules(scene, hull, fitted);
      unlockOthers(scene, hull, wreck.itemID);
      order(run, wreck.itemID);
    }
    if (nowMs - run.wreckSinceMs > WRECK_TIMEOUT_MS) {
      if (log) log.warn(`[OnGridSalvage] ${run.crew.name} gave up on wreck ${wreck.itemID} at ${run.bookmark.memo || run.bookmarkID}`);
      dropWreck(run, wreck.itemID, nowMs);
      return null;
    }
    tickDrones(scene, run, hull, open, nowMs);
    if (!isLocked(scene, hull, wreck.itemID)) return null;
    if (surfaceDistance(hull, wreck) > LOOT_RANGE_METERS) {
      runModules(scene, hull, fitted, "tractor", wreck.itemID);
      return null;
    }
    stopModules(scene, hull, fitted, "tractor");
    const looted = lootWreck(run, hull, wreck);
    if (looted === "full") return leave(run, scene, hull, "cargo full", nowMs);
    if (looted !== "done") {
      // A stack eve.js will not move: the wreck is given up.
      dropWreck(run, wreck.itemID, nowMs);
      return null;
    }
    if (!canSalvage(wreck, run.crew)) {
      dropWreck(run, wreck.itemID, nowMs, true);
      return null;
    }
    if (runModules(scene, hull, fitted, "salvager", wreck.itemID) > 0) {
      // Salvaging: the wreck timeout covers locking and reaching it only.
      run.wreckSinceMs = nowMs;
      run.refusals = 0;
      return null;
    }
    // No salvager of its own: the drones work this wreck and the hull moves
    // on. Salvagers that keep refusing (or stopping, e.g. no room for the
    // salvage) give the wreck up.
    const free = cargo.free(run.crew, hull);
    if (free !== null && free <= 0) return leave(run, scene, hull, "cargo full", nowMs);
    run.refusals += 1;
    if (fitted.every((item) => item.kind !== "salvager") || run.refusals >= MAX_REFUSALS) {
      dropWreck(run, wreck.itemID, nowMs);
    }
    return null;
  }

  // ---- leaving grid ----

  function leave(run, scene, hull, why, nowMs) {
    run.leaving = { why, untilMs: nowMs + DRONE_RECALL_MS };
    stopModules(scene, hull, modules.fitted(hull) || []);
    // Drones keep working the wreck they are on and bring that salvage home;
    // tickLeaving waits for them.
    return tickLeaving(run, scene, hull, nowMs);
  }

  function tickLeaving(run, scene, hull, nowMs) {
    const carrying = run.droneIDs.some((droneID) => {
      const drone = scene.getEntityByID(droneID);
      return drone && drones.carrying(drone);
    });
    if (carrying && nowMs < run.leaving.untilMs) return null;
    return endRun(run, scene, run.leaving.why, nowMs);
  }

  // What the run put into the real ship, banked to division 1.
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
        if (log) log.warn(`[OnGridSalvage] item ${item.itemID} of ${name}'s ship not banked: ${(moved && moved.errorMsg) || "unknown"}`);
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
      if (log) log.warn(`[OnGridSalvage] ${run.crew.name}'s run not saved: ${error.message}`);
    }
  }

  function dropLedger(entry) {
    if (!ledger) return;
    try {
      ledger.remove(entry);
    } catch (error) {
      if (log) log.warn(`[OnGridSalvage] ${entry.name}'s saved run not removed: ${error.message}`);
    }
  }

  // Runs saved before a restart never reached endRun: what they had put into
  // the real ship is banked now, against the cargo they started with.
  function recover() {
    if (recovered || !ledger) return;
    recovered = true;
    let entries = [];
    try {
      entries = ledger.list() || [];
    } catch (error) {
      if (log) log.warn(`[OnGridSalvage] saved runs unreadable: ${error.message}`);
      return;
    }
    for (const entry of entries) {
      if (!entry || isFlying(entry.characterID)) continue;
      const startCargo = new Map((entry.startCargo || []).map(([itemID, quantity]) => [toPositiveInt(itemID, 0), toPositiveInt(quantity, 0)]));
      const { banked, failed } = bankCargo({ corporationID: entry.corporationID, shipItemID: entry.shipItemID, startCargo, name: entry.name, systemID: entry.systemID });
      if (failed === 0) dropLedger(entry);
      if (log) log.info(`[OnGridSalvage] ${entry.name}'s run cut short by a restart: banked ${banked} stack(s)${failed ? `, ${failed} not banked (kept for next start)` : ""}`);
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
        key: `ongrid-salvage:${run.bookmarkID}:${run.crew.characterID}:${nowMs}`,
        label: "salvage hull",
      });
    } catch (error) {
      if (log) log.warn(`[OnGridSalvage] loss of ${run.crew.name} not booked: ${error.message}`);
    }
  }

  function endRun(run, scene, why, nowMs) {
    runs.delete(run.bookmarkID);
    const hull = scene ? scene.getEntityByID(run.entityID) : null;
    if (hull) {
      try {
        stopModules(scene, hull, modules.fitted(hull) || []);
        if (run.droneIDs.length > 0) drones.cleanup(scene, hull);
      } catch (error) {
        if (log) log.warn(`[OnGridSalvage] ${run.crew.name}'s modules or drones not stopped: ${error.message}`);
      }
      try {
        npc.destroyNpcControllerByEntityID(run.entityID, { destructionReason: "player_corp_salvage_done" });
      } catch (error) {
        if (log) log.warn(`[OnGridSalvage] hull ${run.entityID} not removed: ${error.message}`);
      }
    }
    const { banked, failed } = bankCargo({ corporationID: run.corporationID, shipItemID: run.crew.shipItemID, startCargo: run.startCargo, name: run.crew.name, systemID: run.systemID });
    if (failed === 0) dropLedger(ledgerEntry(run));
    if (why === "site done" || why === "wrecks left") {
      // Given-up wrecks are not tried again (user, 2026-11-10): the site
      // bookmark is deleted once the hull is finished with it.
      if (why === "wrecks left" && log) log.info(`[OnGridSalvage] ${run.crew.name} gave up on ${liveWrecks(scene, run).length} wreck(s) at ${run.bookmark.memo || run.bookmarkID}`);
      const moved = bookmarks.markDone({ corporationID: run.corporationID, bookmarkIDs: [run.bookmarkID] });
      if (moved && moved.success === false && log) log.warn(`[OnGridSalvage] bookmark ${run.bookmarkID} not deleted: ${moved.errorMsg}`);
    }
    if (why === "lost") bookLoss(run, scene, nowMs);
    if (why === "cargo full" || why === "lost") retryAt.set(run.bookmarkID, nowMs + RETRY_MS);
    if (log) log.info(`[OnGridSalvage] ${run.crew.name} left ${run.bookmark.memo || "a site"} in ${systemName(run.systemID)} (${why}): looted ${run.looted} stack(s), banked ${banked} stack(s)`);
    return { ended: why, banked };
  }

  // ---- polling ----

  function poll() {
    recover();
    const nowMs = now();
    for (const corporationID of deps.listCorporationIDs() || []) {
      let queue;
      try {
        queue = bookmarks.listToSalvage(corporationID) || [];
      } catch (error) {
        if (log) log.warn(`[OnGridSalvage] To Salvage of ${corporationID} unreadable: ${error.message}`);
        continue;
      }
      for (const bookmark of queue) {
        const bookmarkID = toPositiveInt(bookmark && bookmark.bookmarkID, 0);
        if (!bookmarkID || runs.has(bookmarkID)) continue;
        if ((retryAt.get(bookmarkID) || 0) > nowMs) continue;
        const scene = getScene(toPositiveInt(bookmark.locationID, 0));
        if (!observed(scene)) continue;
        try {
          startRun(corporationID, bookmark, scene, nowMs);
        } catch (error) {
          retryAt.set(bookmarkID, nowMs + RETRY_MS);
          if (log) log.warn(`[OnGridSalvage] bookmark ${bookmarkID} not started: ${error.message}`);
        }
      }
    }
  }

  function tick() {
    const nowMs = now();
    for (const run of [...runs.values()]) {
      const scene = getScene(run.systemID);
      try {
        if (!scene) endRun(run, null, "system unloaded", nowMs);
        else tickRun(run, scene, nowMs);
      } catch (error) {
        if (log) log.warn(`[OnGridSalvage] ${run.crew.name} at ${run.bookmarkID}: ${error.message}`);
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
      bookmarkID: run.bookmarkID,
      systemID: run.systemID,
      characterID: run.crew.characterID,
      entityID: run.entityID,
      wreckID: run.wreckID,
      looted: run.looted,
      leaving: run.leaving ? run.leaving.why : null,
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
  createOnGridSalvage,
  LOOT_RANGE_METERS,
  WRECK_TIMEOUT_MS,
  DRONE_RECALL_MS,
};
