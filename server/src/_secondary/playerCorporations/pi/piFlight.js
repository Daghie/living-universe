"use strict";

// The PI ship in space (PI phase 6). While a player is in a planet's system the
// two-day pickup (lib/pi/piPickups) is flown for real: the pilot's PI ship
// spawns at the planet's customs office as a transient native NPC flown by the
// member (the way on-grid salvage hulls spawn, lib/salvage/onGridSalvage),
// waits the load time, warps out and is removed. It can be shot: a hull killed
// in space books its loss and wreck claim as op hulls do (lib/salvage/hullLoss).
//
// About half of the goods are put in the ship's cargo once it has loaded
// (load): eve.js drops an NPC's whole cargo into its wreck, so the wreck holds
// about half the goods. The real goods are the pickup's; the cargo here is
// only what a wreck would give.
//
// createPiFlight is the logic over injected pieces (tested with fakes);
// buildPiFlight binds it to eve.js and luFleetCore.

const { wreckOf } = require("../salvage/memberWrecks");
const { memberHullIdentity } = require("../memberHullPresentation");

const OPERATOR_KIND = "player_corp_op";
const ROW_SOURCE_KEY = "playerCorpPiHulls";
const PROFILE_PREFIX = "player_corp_pi_";
// Spawn this far off the customs office's surface (else the planet's).
const OFFICE_STANDOFF_METERS = 5_000;
const PLANET_STANDOFF_METERS = 50_000;
// The warp-out point: this far out from the ship, away from the sun.
const WARP_OUT_METERS = 1e9;
const CARGO_FLAG = 5;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function vec(position) {
  return { x: Number(position && position.x) || 0, y: Number(position && position.y) || 0, z: Number(position && position.z) || 0 };
}

// deps:
//   getScene(systemID) -> scene | null (never loads one)
//   npc: { spawnNpcBatchInSystem(systemID, options), destroyNpcControllerByEntityID(entityID, options) }
//   warpToPoint(entityID, point) -> { success, errorMsg }
//   profileFor(hullTypeID) -> profileID | null
//   addCargo(entityID, [{ typeID, quantity }]) -> { success, errorMsg }
//   hullLost(loss) -> { booked, reason } (lib/salvage/hullLoss)
//   planetMeta(planetID) -> { position, radius, itemName } | null
//   getCorporationRecord(corporationID), memberName(characterID), log
function createPiFlight(deps = {}) {
  for (const name of ["getScene", "npc", "warpToPoint", "profileFor", "hullLost", "planetMeta"]) {
    if (!deps[name]) throw new TypeError(`createPiFlight requires ${name}`);
  }
  const { getScene, npc, warpToPoint, profileFor, hullLost, planetMeta } = deps;
  const addCargo = typeof deps.addCargo === "function" ? deps.addCargo : () => ({ success: false, errorMsg: "PI_FLIGHT_NO_CARGO" });
  const getCorporationRecord = typeof deps.getCorporationRecord === "function" ? deps.getCorporationRecord : () => null;
  const memberName = typeof deps.memberName === "function" ? deps.memberName : (id) => `Member ${id}`;
  const log = deps.log || null;
  // entityID -> { characterID, corporationID, name }: who flies each ship this boot.
  const pilots = new Map();

  // The member flies the hull: eve.js's pilot fields (kills, loot rights) and its
  // name. eve.js resets pilotCharacterID when it presents a native NPC again, so
  // status() puts them back on each look (as on-grid salvage does).
  function bindPilot(hull, characterID, corporationID, name) {
    hull.npcPilotCharacterID = characterID;
    hull.pilotCharacterID = characterID;
    // The owner a re-presented native hull loses.
    hull.ownerID = characterID;
    hull.lootRightsActingFor = { characterID, corporationID };
    hull.itemName = name;
    hull.slimName = name;
  }

  // At the customs office when the scene has it, else off the planet's surface.
  function spawnPoint(scene, planetID, officeID) {
    const office = officeID && typeof scene.getEntityByID === "function" ? scene.getEntityByID(officeID) : null;
    if (office && office.position) {
      const at = vec(office.position);
      return { x: at.x + (Number(office.radius) || 0) + OFFICE_STANDOFF_METERS, y: at.y, z: at.z };
    }
    const meta = planetMeta(planetID);
    if (!meta || !meta.position) return null;
    const at = vec(meta.position);
    return { x: at.x + (Number(meta.radius) || 0) + PLANET_STANDOFF_METERS, y: at.y, z: at.z };
  }

  // request: { corporationID, characterID, hullTypeID, solarSystemID, planetID, officeID }
  // -> { success, entityID } | { success: false, errorMsg }
  function spawn(request = {}) {
    const systemID = toPositiveInt(request.solarSystemID, 0);
    const characterID = toPositiveInt(request.characterID, 0);
    const corporationID = toPositiveInt(request.corporationID, 0);
    const scene = systemID ? getScene(systemID) : null;
    if (!scene) return { success: false, errorMsg: "PI_FLIGHT_NO_SCENE" };
    const position = spawnPoint(scene, request.planetID, toPositiveInt(request.officeID, 0));
    if (!position) return { success: false, errorMsg: "PI_FLIGHT_NO_PLANET" };
    const profileID = profileFor(toPositiveInt(request.hullTypeID, 0));
    if (!profileID) return { success: false, errorMsg: "PI_FLIGHT_NO_PROFILE" };
    const name = String(memberName(characterID) || `Member ${characterID}`);
    const corporation = getCorporationRecord(corporationID) || {};
    const meta = planetMeta(request.planetID);
    const result = npc.spawnNpcBatchInSystem(systemID, {
      profileID,
      amount: 1,
      position,
      spawnStateOverrides: [{ position }],
      anchorName: String((meta && meta.itemName) || "Customs Office"),
      transient: true,
      runtimeKind: "nativeCombat",
      operatorKind: OPERATOR_KIND,
      operatorID: `pi:${corporationID}:${characterID}`,
      preferredTargetID: 0,
      // Owned by the member, not the NPC profile corp (memberHullPresentation).
      ...memberHullIdentity({ characterID, corporationID, allianceID: corporation.allianceID }),
      slimNameOverride: name,
    });
    const entityID = toPositiveInt(result && result.success && result.data && (result.data.spawnedEntityIDs || [])[0], 0);
    const hull = entityID ? scene.getEntityByID(entityID) : null;
    if (!hull) {
      // Spawned but not in this scene: removed, so a retry never leaves a second ship.
      if (entityID) {
        try {
          npc.destroyNpcControllerByEntityID(entityID, { destructionReason: "player_corp_pi_done" });
        } catch (_) {
          // nothing to remove
        }
      }
      return { success: false, errorMsg: (result && result.errorMsg) || "PI_FLIGHT_SPAWN_FAILED" };
    }
    bindPilot(hull, characterID, corporationID, name);
    pilots.set(entityID, { characterID, corporationID, name });
    if (log && typeof log.info === "function") log.info(`[PiFlight] ${name}'s PI ship is on grid at ${(meta && meta.itemName) || request.planetID}`);
    return { success: true, entityID };
  }

  // Cargo the ship's wreck would hold: { solarSystemID, entityID, cargo: [{ typeID, quantity }] }.
  // The ship flies all the same when it is refused; its wreck would only hold less.
  function load({ solarSystemID, entityID, cargo } = {}) {
    const scene = getScene(toPositiveInt(solarSystemID, 0));
    if (!scene || !scene.getEntityByID(toPositiveInt(entityID, 0))) return { success: false, errorMsg: "PI_FLIGHT_NO_HULL" };
    const lines = (cargo || []).filter((line) => toPositiveInt(line && line.typeID, 0) && toPositiveInt(line.quantity, 0));
    if (!lines.length) return { success: true };
    return addCargo(toPositiveInt(entityID, 0), lines) || { success: false, errorMsg: "PI_FLIGHT_CARGO_REFUSED" };
  }

  // "alive" | "lost" (killed: a wreck it launched is in space) | "gone" (removed otherwise, or no scene).
  function status({ solarSystemID, entityID } = {}) {
    const scene = getScene(toPositiveInt(solarSystemID, 0));
    if (!scene) return "gone";
    const hull = scene.getEntityByID(toPositiveInt(entityID, 0));
    if (hull) {
      const pilot = pilots.get(toPositiveInt(entityID, 0));
      if (pilot) bindPilot(hull, pilot.characterID, pilot.corporationID, pilot.name);
      return "alive";
    }
    return wreckOf(scene, entityID) ? "lost" : "gone";
  }

  function warpOut({ solarSystemID, entityID } = {}) {
    const scene = getScene(toPositiveInt(solarSystemID, 0));
    const hull = scene ? scene.getEntityByID(toPositiveInt(entityID, 0)) : null;
    if (!hull) return { success: false, errorMsg: "PI_FLIGHT_NO_HULL" };
    const at = vec(hull.position);
    const length = Math.sqrt(at.x * at.x + at.y * at.y + at.z * at.z);
    const dir = length > 0 ? { x: at.x / length, y: at.y / length, z: at.z / length } : { x: 1, y: 0, z: 0 };
    return warpToPoint(entityID, { x: at.x + dir.x * WARP_OUT_METERS, y: at.y + dir.y * WARP_OUT_METERS, z: at.z + dir.z * WARP_OUT_METERS })
      || { success: true };
  }

  // Removed without a wreck. A ship already gone (NPC_NOT_FOUND) counts as removed.
  function despawn({ entityID } = {}) {
    const id = toPositiveInt(entityID, 0);
    const result = npc.destroyNpcControllerByEntityID(id, { destructionReason: "player_corp_pi_done" });
    if (result && (result.success === true || result.errorMsg === "NPC_NOT_FOUND")) {
      pilots.delete(id);
      return { success: true };
    }
    return result || { success: false, errorMsg: "PI_FLIGHT_DESPAWN_REFUSED" };
  }

  // The ship was seen killed (status "lost"), so the loss is booked even when its
  // wreck is gone by now (a restart between seeing it and booking it).
  function bookLoss({ solarSystemID, entityID, characterID, corporationID, hullItemID, key } = {}) {
    pilots.delete(toPositiveInt(entityID, 0));
    return hullLost({
      scene: getScene(toPositiveInt(solarSystemID, 0)),
      entityID,
      shipItemID: hullItemID || null,
      characterID,
      corporationID,
      systemID: solarSystemID,
      key,
      label: "PI ship",
      wreckSeen: true,
    });
  }

  return Object.freeze({ spawn, load, status, warpOut, despawn, bookLoss });
}

// The eve.js and luFleetCore side. Null when a piece is missing: then a pickup
// waits while a player is in the planet's system, as in phase 4.
// deps: { engine, core, optionalGame, npc (lib/vendor/lu/modApi npcService),
//   npcRuntime (eve.js space/npc/npcRuntime), getScene, hullLost, eveJs (lib/pi/piEveJs),
//   getCorporationRecord, memberName, typeName, log }
function buildPiFlight(deps = {}) {
  const { engine, core, optionalGame, npc, npcRuntime, eveJs, typeName, log } = deps;
  if (!core || !core.npcCatalogRegistry || typeof core.npcCatalogRegistry.registerRuntimeNpcRowSource !== "function") {
    if (log) log.info("PI pickups on grid OFF (no NPC catalog)");
    return null;
  }
  const nativeStore = optionalGame("nativeNpcStore");
  if (!npc || typeof npc.spawnNpcBatchInSystem !== "function" || !npcRuntime || typeof npcRuntime.warpToPoint !== "function" ||
      !nativeStore || typeof nativeStore.allocateCargoID !== "function" || typeof nativeStore.upsertNativeCargo !== "function" ||
      typeof deps.hullLost !== "function" || !eveJs) {
    if (log) log.info("PI pickups on grid OFF (an engine piece is missing)");
    return null;
  }
  const registry = core.npcCatalogRegistry;
  const rows = new Map(); // profileID -> { profile, loadout }

  // One profile per PI hull type: the hull only, no modules (it hauls, it does not fight).
  function profileFor(hullTypeID) {
    const typeID = toPositiveInt(hullTypeID, 0);
    if (!typeID) return null;
    const profileID = `${PROFILE_PREFIX}${typeID}`;
    if (rows.has(profileID)) return profileID;
    const hullName = (typeName && typeName(typeID)) || `Type ${typeID}`;
    const loadoutID = `${profileID}_loadout`;
    rows.set(profileID, {
      profile: {
        profileID,
        name: `Corporation Member ${hullName}`,
        description: "A player corporation member's PI ship, picking up at a customs office.",
        aliases: [],
        entityType: "npc",
        shipTypeID: typeID,
        presentationTypeID: typeID,
        presentationName: hullName,
        corporationID: 1000129,
        allianceID: 0,
        factionID: 500014,
        behaviorProfileID: "npc_passive_idle",
        loadoutID,
        lootTableID: "parity_diamond_entities_pending_loot",
        shipNameTemplate: hullName,
        securityStatus: 0,
        bounty: 0,
        bountyAuthored: true,
        spawnDistanceMeters: 10_000,
        preferredTargetMode: "invoker",
        hostileResponseThreshold: -5,
        friendlyResponseThreshold: 5,
      },
      loadout: { loadoutID, name: profileID, modules: [], charges: [], droneBay: [], defenseFlights: [] },
    });
    const all = [...rows.values()];
    const published = registry.registerRuntimeNpcRowSource({
      key: ROW_SOURCE_KEY,
      getRows: (tableName) => (tableName === "npcProfiles"
        ? all.map((row) => row.profile)
        : tableName === "npcLoadouts" ? all.map((row) => row.loadout) : []),
    });
    if (published && published.success === false) {
      if (log) log.warn(`[PiFlight] PI hull rows not registered: ${published.errorMsg}`);
      rows.delete(profileID);
      return null;
    }
    return profileID;
  }

  // Native cargo rows on the transient hull, shaped as eve.js's own
  // (nativeNpcService's authored cargo): its wreck takes them on death.
  function addCargo(entityID, lines) {
    const entity = typeof nativeStore.getNativeEntity === "function" ? nativeStore.getNativeEntity(entityID) : null;
    const ownerID = toPositiveInt(entity && entity.ownerID, 0);
    for (const line of lines) {
      const type = engine.itemTypeRegistry.resolveItemByTypeID(line.typeID);
      if (!type) return { success: false, errorMsg: `TYPE_NOT_FOUND ${line.typeID}` };
      const id = nativeStore.allocateCargoID({ transient: true });
      if (!id || !id.success || !id.data) return id || { success: false, errorMsg: "CARGO_ID_FAILED" };
      const written = nativeStore.upsertNativeCargo({
        cargoID: id.data,
        entityID,
        ownerID,
        moduleID: 0,
        typeID: toPositiveInt(type.typeID, line.typeID),
        groupID: toPositiveInt(type.groupID, 0),
        categoryID: toPositiveInt(type.categoryID, 0),
        itemName: String(type.name || ""),
        quantity: line.quantity,
        singleton: false,
        flagID: CARGO_FLAG,
        moduleState: null,
        transient: true,
      }, { transient: true });
      if (!written || written.success !== true) return written || { success: false, errorMsg: "CARGO_WRITE_FAILED" };
    }
    return { success: true };
  }

  return createPiFlight({
    getScene: deps.getScene,
    npc,
    warpToPoint: (entityID, point) => npcRuntime.warpToPoint(entityID, point, {
      forceImmediateStart: false,
      broadcastWarpStartToVisibleSessions: true,
      scheduleWake: false,
    }),
    profileFor,
    addCargo,
    hullLost: deps.hullLost,
    planetMeta: (planetID) => eveJs.planetMeta(planetID),
    getCorporationRecord: deps.getCorporationRecord,
    memberName: deps.memberName,
    log,
  });
}

module.exports = { createPiFlight, buildPiFlight, WARP_OUT_METERS };
