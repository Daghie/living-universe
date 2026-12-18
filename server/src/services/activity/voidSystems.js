"use strict";

// The void systems (V-001 to V-200), handed out to whatever needs a private solar system.
//
// A holder reserves a whole system, named by { owner, key }: the owner is the feature
// ("air-tutorial"), the key that feature's own id for this use (a character, a fleet). This table
// is the only record of who holds what, so no feature has to know about any other. The system
// itself is an ordinary solar-system scene; what goes into it is up to the holder, which also
// closes its own sites before releasing.

const { createTableRepository } = require("../../gameStore/tableRepository");
const { fileTimeToMs, getWallclockNowMs } = require("../../space/runtime/runtimeClock");
const world = require("../../space/worldData");
const log = require("../../utils/logger");
const character = require("../character/characterState");
const dungeon = require("../dungeon/dungeonRuntime");
const items = require("../inventory/itemStore");
const { isVoidSystemID } = require("./voidReplayAdmission");

const TABLE = "voidSystemLeases";
const repo = createTableRepository("service:activity", { strict: true });
// How long all listed pilots may be gone before their void system can be taken back (AIR and the rest).
const DEFAULT_RECLAIM_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

// What a feature does when its system is taken back: end its use of it, get its pilots out and
// release it, returning true (false leaves the hold for next time). A feature not listed here gets
// reclaimByDefault. The context says why: { characterDeleted: true } when its only pilot is being
// deleted, who will not come back to finish anything.
const RECLAIMERS = Object.freeze({
  "air-tutorial": (lease) => require("../npe/airEncounterRuntime").restartAfterAbsence(lease),
  "void-replay": (lease, context) => require("./voidReplayRuntime").reclaimSystem(lease, context),
});

function leases() {
  if (repo.ensureTable(TABLE) !== true) throw new Error("VOID_SYSTEM_STORE_UNAVAILABLE");
  const result = repo.read(TABLE, "/");
  if (!result?.success) throw new Error(result?.errorMsg || "VOID_SYSTEM_STORE_UNAVAILABLE");
  return result.data || {};
}

function save(mutation) {
  if (mutation?.success !== true || repo.flushTableSync(TABLE)?.success !== true) {
    throw new Error(mutation?.errorMsg || "VOID_SYSTEM_STORE_UNAVAILABLE");
  }
}

function checked(result) {
  if (!result?.success) throw new Error(result?.errorMsg || "VOID_SYSTEM_OPERATION_FAILED");
  return result;
}

function holds(lease, owner, key) {
  return lease.owner === owner && lease.key === String(key);
}

// Something may be left in a system nobody holds: a GM's test, a wreck still decaying.
function isVacant(systemID) {
  return items.listSystemSpaceItems(systemID).length === 0 &&
    dungeon.listActiveInstancesBySystem(systemID, { full: true }).every((instance) => instance.instanceScope !== "private");
}

function find(owner, key) {
  return Object.values(leases()).find((lease) => holds(lease, owner, key)) || null;
}

function firstFree(current) {
  for (const system of world.getSolarSystems()) {
    const systemID = system.solarSystemID;
    if (isVoidSystemID(systemID) && !current[systemID] && isVacant(systemID)) return systemID;
  }
  return null;
}

// The system the next claim would get, without reserving it.
function peekFree() {
  return firstFree(leases());
}

// How long this pilot has been gone. loggingIn names the pilot selecting a character right now,
// whose own new session must not count as presence. The logoff date is written only at a clean
// disconnect, so a session a crash ended leaves the one before it behind; the time the pilot was
// last seen at selection (seenAtMs) bounds that.
function absenceMs(lease, characterID, nowMs, loggingIn) {
  if (characterID !== loggingIn) {
    const session = require("../chat/sessionRegistry").findSessionByCharacterID(characterID);
    if (session && !session.socket?.destroyed) return 0;
  }
  const logoffDate = character.peekCharacterRecord(characterID)?.logoffDate;
  return nowMs - Math.max(logoffDate ? fileTimeToMs(logoffDate) : -Infinity, lease.seenAtMs?.[characterID] ?? -Infinity);
}

// How long the hold has gone unused: since the last of its pilots left. Never longer than the hold
// has existed, because a logoff date from before the claim says nothing about it; a server crash
// leaves exactly such a date behind, and it also bounds a hold that lists nobody.
function unusedMs(lease, nowMs, loggingIn = null) {
  return Math.min(nowMs - lease.claimedAtMs, ...lease.characterIDs.map((characterID) => absenceMs(lease, characterID, nowMs, loggingIn)));
}

function isExpired(lease, nowMs, loggingIn = null) {
  return unusedMs(lease, nowMs, loggingIn) >= lease.reclaimAfterMs;
}

function homeStationOf(characterID) {
  return character.resolveHomeStationInfo(character.peekCharacterRecord(characterID)).homeStationID;
}

// Removes one of the holder's sites from the system and ends it.
function closeSite(instance, lifecycle, reason) {
  const scene = require("../../space/runtime").scenes.get(instance.solarSystemID);
  const sites = require("../dungeon/dungeonUniverseSiteService");
  const cleanup = { instance, instanceID: instance.instanceID, siteID: instance.metadata.siteID };
  if (scene) {
    sites.removeSceneSiteContent(scene, cleanup.siteID, cleanup);
    scene.removeStaticEntity(cleanup.siteID);
  } else {
    sites.removeStoredDungeonSiteContent(instance.solarSystemID, cleanup);
  }
  checked(require("../../gameStore").flushTableSync("items"));
  return dungeon.setLifecycleState(instance.instanceID, lifecycle, { lifecycleReason: reason, durable: true });
}

// For a feature with nothing of its own to do: its pilots are docked at home with their ships and
// cargo, and the rest of what is in the system goes.
function reclaimByDefault(lease) {
  for (const characterID of lease.characterIDs) {
    if (Number(character.getActiveShipRecord(characterID)?.locationID) === lease.systemID) checked(leave(characterID, homeStationOf(characterID)));
  }
  const scene = require("../../space/runtime").scenes.get(lease.systemID);
  for (const item of items.listSystemSpaceItems(lease.systemID)) {
    if (!lease.characterIDs.includes(item.ownerID) || !items.findShipItemById(item.itemID)) continue;
    scene?.removeDynamicEntity(item.itemID, { allowSessionOwned: true, broadcast: true });
    checked(items.dockShipToStation(item.itemID, homeStationOf(item.ownerID)));
  }
  for (const instance of dungeon.listActiveInstancesBySystem(lease.systemID, { full: true })) {
    if (instance.instanceScope === "private") closeSite(instance, "failed", "void-system-reclaimed");
  }
  checked(release(lease.systemID, lease));
  return true;
}

// Takes a system back; true when it is free. A failure must not cost the caller its turn, and the
// holder is simply tried again next time.
function reclaimLease(lease, context = {}) {
  try {
    return (RECLAIMERS[lease.owner] || reclaimByDefault)(lease, context) === true && !holderOf(lease.systemID);
  } catch (error) {
    log.warn(`[VoidSystems] Reclaim of ${lease.systemID} from ${lease.owner}:${lease.key} failed: ${error.message}`);
    return false;
  }
}

// With every system held, the holder gone the longest gives theirs up.
function reclaimOne() {
  const nowMs = getWallclockNowMs();
  return Object.values(leases()).filter((lease) => isExpired(lease, nowMs))
    .sort((a, b) => unusedMs(b, nowMs) - unusedMs(a, nowMs)).some((lease) => reclaimLease(lease));
}

function saveLease(systemID, { owner, key, characterIDs, reclaimAfterMs, claimedAtMs }) {
  const lease = { systemID, owner, key: String(key), characterIDs: characterIDs.map(Number), reclaimAfterMs, claimedAtMs };
  save(repo.write(TABLE, `/${systemID}`, lease));
  return lease;
}

// Reserves a free system, or returns the one this holder already has, so a crash between the
// claim and the feature saving it cannot cost a second system. Null when none can be had.
// reclaimAfterMs: how long all its pilots may be gone before the system can be taken back. No hold
// lasts forever.
function claim({ owner, key, characterIDs = [], reclaimAfterMs = DEFAULT_RECLAIM_AFTER_MS }) {
  if (!owner || key === undefined || key === null) throw new Error("VOID_SYSTEM_HOLDER_REQUIRED");
  if (!(reclaimAfterMs > 0) || !Number.isFinite(reclaimAfterMs)) throw new Error("VOID_SYSTEM_LIMIT_REQUIRED");
  let current = leases();
  const held = Object.values(current).find((lease) => holds(lease, owner, key));
  if (held) return held;
  let systemID = firstFree(current);
  if (!systemID && reclaimOne()) {
    current = leases();
    systemID = firstFree(current);
  }
  if (!systemID) return null;
  return saveLease(systemID, { owner, key, characterIDs, reclaimAfterMs, claimedAtMs: getWallclockNowMs() });
}

// An existing activity can prove it already owns this exact system. The old
// instance and ship make the system occupied, so it cannot go through claim().
function adoptExisting(systemID, claim) {
  if (!isVoidSystemID(systemID)) throw new Error("VOID_SYSTEM_INVALID");
  const current = leases();
  const { owner, key } = claim;
  const existing = current[systemID];
  if (existing && holds(existing, owner, key)) return existing;
  if (existing || Object.values(current).some((lease) => holds(lease, owner, key))) {
    throw new Error("VOID_SYSTEM_LEASE_CONFLICT");
  }
  return saveLease(systemID, claim);
}

function holderOf(systemID) {
  return leases()[Number(systemID)] || null;
}

// Lets one more pilot into a held system (a group sharing it).
function admit(systemID, { owner, key }, characterID) {
  const lease = holderOf(systemID);
  if (!lease || !holds(lease, owner, key)) throw new Error("VOID_SYSTEM_NOT_HELD");
  if (lease.characterIDs.includes(Number(characterID))) return lease;
  const updated = { ...lease, characterIDs: [...lease.characterIDs, Number(characterID)] };
  save(repo.write(TABLE, `/${lease.systemID}`, updated));
  return updated;
}

function isAdmitted(systemID, characterID) {
  return Boolean(holderOf(systemID)?.characterIDs.includes(Number(characterID)));
}

// A system nobody holds stays open, as any solar system is; a held one is its holder's.
function mayEnter(systemID, characterID) {
  return !isVoidSystemID(Number(systemID)) || !holderOf(systemID) || isAdmitted(systemID, characterID);
}

function pilotShips(systemID) {
  return items.listSystemSpaceItems(systemID).filter((item) => {
    const owner = character.peekCharacterRecord(item.ownerID);
    return owner && character.getActiveShipRecord(item.ownerID)?.itemID === item.itemID;
  });
}

// Empties the system, so the next holder finds nothing of this one's.
function sweep(systemID) {
  const scene = require("../../space/runtime").scenes.get(systemID) || null;
  const wrecks = require("../../space/npc/nativeNpcWreckService"), natives = require("../../space/npc/nativeNpcStore");
  // Native NPCs are kept in their own rows (entity, modules, cargo, brain), not as items, and are
  // there whether or not the scene is loaded. They go first, so a wreck their removal leaves goes too.
  for (const { entityID } of natives.listNativeEntitiesForSystem(systemID)) {
    if (scene?.getEntityByID(entityID)) {
      checked(require("../../space/npc/nativeNpcService").dematerializeNativeController({ entityID, systemID }, { persistState: false, broadcast: true }));
    }
    checked(natives.removeNativeEntityCascade(entityID));
  }
  checked(require("../../gameStore").flushTablesSync(["npcEntities", "npcRuntimeControllers", "npcModules", "npcCargo"]));
  const itemIDs = new Set((scene?.getDynamicEntities() || []).map((entity) => entity.itemID));
  for (const item of items.listSystemSpaceItems(systemID)) itemIDs.add(item.itemID);
  for (const wreck of natives.listNativeWrecks()) if (Number(wreck.systemID) === systemID) itemIDs.add(wreck.wreckID);
  for (const itemID of itemIDs) {
    if (natives.getNativeWreck(itemID)) {
      checked(wrecks.destroyNativeWreck(itemID, { broadcast: true }));
    } else if (items.findItemById(itemID)) {
      scene?.removeDynamicEntity(itemID, { allowSessionOwned: true, broadcast: true });
      checked(items.removeInventoryItem(itemID, { removeContents: true }));
    }
  }
  // On disk before the hold's removal is, so a crash cannot bring a wreck back into a free system.
  checked(require("../../gameStore").flushTablesSync(["npcWrecks", "npcWreckItems", "items"]));
  // What is left has no record of its own, such as an NPC that was never stored. A ship with a
  // session is never removed here.
  for (const entity of scene?.getDynamicEntities() || []) {
    if (entity.session) continue;
    require("../../space/npc/npcRegistry").unregisterController(entity.itemID);
    scene.removeDynamicEntity(entity.itemID, { broadcast: true });
  }
}

// Clears what is left in the system and frees it. Every pilot must be out first, because the
// system's contents are destroyed and a pilot's ship must never be among them. A private site the
// holder did not close is closed here, so the system is free in every sense once the hold is gone.
function release(systemID, { owner, key }) {
  const lease = holderOf(systemID);
  if (!lease) return { success: true, released: false };
  if (!holds(lease, owner, key)) return { success: false, errorMsg: "VOID_SYSTEM_NOT_HELD" };
  if (pilotShips(lease.systemID).length > 0) return { success: false, errorMsg: "VOID_SYSTEM_OCCUPIED" };
  for (const instance of dungeon.listActiveInstancesBySystem(lease.systemID, { full: true })) {
    if (instance.instanceScope === "private") closeSite(instance, "failed", "void-system-released");
  }
  sweep(lease.systemID);
  save(repo.remove(TABLE, `/${lease.systemID}`));
  return { success: true, released: true };
}

// A pilot in flight: moves them into a system they are admitted to.
function enter(session, systemID, { position, direction }) {
  if (!isAdmitted(systemID, session.characterID)) return { success: false, errorMsg: "VOID_SYSTEM_NOT_ADMITTED" };
  return require("../../space/transitions").jumpSessionToSolarSystem(session, Number(systemID), {
    spawnStateOverride: { position, direction, anchorType: "void-system", anchorID: Number(systemID) },
    countsTowardJumpGoal: false,
  });
}

// Takes a pilot out to a station, logged in or not. `session` is the live session, or null. Does
// nothing when their active ship is not in a void system.
function leave(characterID, stationID, session = null) {
  const ship = character.getActiveShipRecord(characterID);
  if (!isVoidSystemID(Number(ship?.locationID))) return { success: true, moved: false };
  if (session) {
    checked(require("../../space/transitions").jumpSessionToStation(session, stationID));
    return { success: true, moved: true };
  }
  const scene = require("../../space/runtime").scenes.get(Number(ship.locationID));
  if (scene?.getEntityByID(ship.itemID)) scene.removeDynamicEntity(ship.itemID, { allowSessionOwned: true, broadcast: true });
  checked(items.dockShipToStation(ship.itemID, stationID));
  const station = world.getStationByID(stationID), system = world.getSolarSystemByID(station.solarSystemID);
  checked(character.updateCharacterRecord(characterID, (record) => ({
    ...record, stationID, structureID: null, solarSystemID: system.solarSystemID,
    constellationID: system.constellationID, regionID: system.regionID, worldSpaceID: 0,
  }), { expectedLocationTransitionReason: "void-system-exit" }));
  checked(require("../../gameStore").flushTablesSync(["items", "characters"]));
  return { success: true, moved: true };
}

// A deleted character: a hold only they were on is taken back now, a shared one goes on without them.
function forgetCharacter(characterID) {
  const id = Number(characterID);
  for (const lease of Object.values(leases()).filter((entry) => entry.characterIDs.includes(id))) {
    if (lease.characterIDs.length > 1) {
      const seenAtMs = Object.fromEntries(Object.entries(lease.seenAtMs || {}).filter(([key]) => Number(key) !== id));
      save(repo.write(TABLE, `/${lease.systemID}`, { ...lease, characterIDs: lease.characterIDs.filter((entry) => entry !== id), seenAtMs }));
    } else if (!reclaimLease(lease, { characterDeleted: true })) {
      throw new Error("VOID_SYSTEM_RECLAIM_FAILED");
    }
  }
}

// Before a character is selected. A pilot back after their hold has run out gets what its feature
// does on a reclaim, whether or not anyone needed the system, and wherever a crash left their ship.
// The holds they keep note that they were seen now. A pilot in a void system that no hold admits
// them to has no way out, so they go to their home station.
function reconcileBeforeSelection(characterID) {
  const id = Number(characterID), nowMs = getWallclockNowMs();
  for (const lease of Object.values(leases())) {
    if (lease.characterIDs.includes(id) && isExpired(lease, nowMs, id)) reclaimLease(lease);
  }
  for (const lease of Object.values(leases())) {
    if (lease.characterIDs.includes(id)) save(repo.write(TABLE, `/${lease.systemID}/seenAtMs`, { ...lease.seenAtMs, [id]: nowMs }));
  }
  const systemID = Number(character.getActiveShipRecord(id)?.locationID);
  if (!isVoidSystemID(systemID) || isAdmitted(systemID, id)) return false;
  return leave(id, homeStationOf(id)).moved;
}

module.exports = { DEFAULT_RECLAIM_AFTER_MS, admit, adoptExisting, claim, closeSite, enter, find, forgetCharacter, holderOf, isAdmitted, leave, mayEnter, peekFree, reconcileBeforeSelection, release };
