"use strict";

// b34 corp hauling in view, slice 3: the engine side of playerCorpHaulPresence.
// Anchors come from static gates and stations; the hull is the member's real
// hull TYPE as an unarmed hauler profile (one per type, no modules); spawn and
// orders go through LU's npc service, as the on-grid salvage hull does
// (salvage/onGridWiring). Cargo is never spawned: it stays the virtual result.
// Null without the npc catalog registry (then trips stay virtual as before).

const { memberHullIdentity } = require("./memberHullPresentation");

const OPERATOR_KIND = "player_corp_haul";
const PROFILE_PREFIX = "player_corp_haul_";
const ROW_SOURCE_KEY = "playerCorpHaulHulls";
// The hull machinery is shared with combat in view (playerCorpCombatWiring),
// which passes its own kind: another operator kind, profile prefix and row source.
const HAUL_KIND = Object.freeze({
  operatorKind: OPERATOR_KIND,
  profilePrefix: PROFILE_PREFIX,
  rowSourceKey: ROW_SOURCE_KEY,
  anchorName: "Corp hauler",
  namePrefix: "Corporation Member",
  role: "hauler",
  description: "A player corporation member's hauler, drawn on its trip while a player is in the system.",
  logTag: "HaulPresence",
});
// Hulls appear this far off a gate, as a jump-in does.
const GATE_STANDOFF_METERS = 12_000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function pointOf(position, dx = 0) {
  if (!position) return null;
  return { x: (Number(position.x) || 0) + dx, y: Number(position.y) || 0, z: Number(position.z) || 0 };
}

function buildHaulHulls({ engine, core, npc, getScene, getCorporationRecord = null, typeName = (id) => `Type ${id}`, log = null, kind = HAUL_KIND } = {}) {
  const registry = core && core.npcCatalogRegistry;
  if (!registry || typeof registry.registerRuntimeNpcRowSource !== "function" || !engine || !engine.worldData || !npc) return null;
  const worldData = engine.worldData;

  const rows = new Map(); // profileID -> { profile, loadout }
  const allianceReadWarned = new Set(); // corporationIDs already reported
  function publishRows() {
    const all = [...rows.values()];
    return registry.registerRuntimeNpcRowSource({
      key: kind.rowSourceKey,
      getRows: (tableName) => (tableName === "npcProfiles"
        ? all.map((row) => row.profile)
        : tableName === "npcLoadouts" ? all.map((row) => row.loadout) : []),
    });
  }

  function profileFor(hullTypeID) {
    const profileID = `${kind.profilePrefix}${hullTypeID}`;
    if (rows.has(profileID)) return profileID;
    const loadoutID = `${profileID}_loadout`;
    const hullName = typeName(hullTypeID) || `Type ${hullTypeID}`;
    rows.set(profileID, {
      profile: {
        profileID,
        name: `${kind.namePrefix} ${hullName}`,
        description: kind.description,
        aliases: [],
        entityType: "npc",
        shipTypeID: hullTypeID,
        presentationTypeID: hullTypeID,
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
      loadout: {
        loadoutID,
        name: profileID,
        modules: [],
        charges: [],
        droneBay: [],
        defenseFlights: [],
        governance: {
          enabled: true,
          doctrineID: profileID,
          doctrineRevision: 1,
          role: kind.role,
          equipmentBand: "standard",
          validationProfile: "player_corp_member_v1",
          strictFitValidation: true,
          procurementPolicy: "player_corp_member",
          recoverabilityPolicyID: "player_corp_member_v1",
          fittedModuleDropChance: 0,
          cargoSurvivalChance: 0,
          pilotSkills: [],
        },
      },
    });
    const published = publishRows();
    if (published && published.success === false && log) log.warn(`[${kind.logTag}] hull rows not registered: ${published.errorMsg}`);
    return profileID;
  }

  const gateToward = (systemID, targetSystemID) => (worldData.getStargatesForSystem(systemID) || [])
    .find((gate) => toPositiveInt(gate.destinationSolarSystemID, 0) === toPositiveInt(targetSystemID, 0)) || null;
  const stationIn = (systemID) => (worldData.getStationsForSystem(systemID) || [])[0] || null;

  // Where the slice starts and ends. The member's own station is not on the trip
  // record yet: the system's first station stands in for it (v1).
  function anchorsFor(systemID, visit) {
    const gateIn = visit.previousSystemID ? gateToward(systemID, visit.previousSystemID) : null;
    const gateOut = visit.nextSystemID ? gateToward(systemID, visit.nextSystemID) : null;
    const station = stationIn(systemID);
    let from = null;
    let to = null;
    if (visit.role === "origin") {
      from = station && pointOf(station.position);
      to = gateOut && pointOf(gateOut.position, -GATE_STANDOFF_METERS);
    } else if (visit.role === "via") {
      from = gateIn && pointOf(gateIn.position, GATE_STANDOFF_METERS);
      to = gateOut && pointOf(gateOut.position, -GATE_STANDOFF_METERS);
    } else if (visit.role === "dest") {
      from = gateIn && pointOf(gateIn.position, GATE_STANDOFF_METERS);
      to = station && pointOf(station.position);
    } else if (station) {
      from = pointOf(station.position);
      to = pointOf(station.position, GATE_STANDOFF_METERS);
    }
    return from && to ? { from, to } : null;
  }

  // The member flies the drawn hull: the display identity (the slim's charID
  // and the name the client looks up) and the owner a re-presented native hull
  // loses. pilotCharacterID stays unset here, as #706's haul path defines; the
  // presence poll re-applies the rest, as the op hull paths do.
  function bindPilotIdentity(entity, characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!entity || id <= 0) return;
    if (entity.npcPilotCharacterID !== id) entity.npcPilotCharacterID = id;
    if (entity.ownerID !== id) entity.ownerID = id;
  }

  const hulls = {
    spawn(request) {
      const hullTypeID = toPositiveInt(request.hullTypeID, 0);
      if (!hullTypeID || !request.scene) return 0;
      const corporationID = toPositiveInt(request.corporationID, 0);
      const characterID = toPositiveInt(request.characterID, 0);
      // The corp's alliance as it is now: a hull drawn after an alliance change carries the new one.
      let allianceID = 0;
      try {
        allianceID = toPositiveInt(((typeof getCorporationRecord === "function" && getCorporationRecord(corporationID)) || {}).allianceID, 0);
      } catch (error) {
        allianceID = 0;
        if (log && typeof log.warn === "function" && !allianceReadWarned.has(corporationID)) {
          allianceReadWarned.add(corporationID);
          log.warn(`[${kind.logTag}] ${request.name}: alliance of corp ${corporationID} not read, drawn without one: ${error.message}`);
        }
      }
      const result = npc.spawnNpcBatchInSystem(request.systemID, {
        profileID: profileFor(hullTypeID),
        amount: 1,
        position: request.position,
        spawnStateOverrides: [{ position: request.position }],
        anchorName: kind.anchorName,
        transient: true,
        runtimeKind: "nativeCombat",
        operatorKind: kind.operatorKind,
        operatorID: String(request.key),
        preferredTargetID: 0,
        // Owned by the member, not the NPC profile corp (memberHullPresentation).
        ...memberHullIdentity({ characterID, corporationID, allianceID }),
        slimNameOverride: request.name,
      });
      const entityID = toPositiveInt(result && result.success && result.data && (result.data.spawnedEntityIDs || [])[0], 0);
      if (!entityID && log) log.warn(`[${kind.logTag}] ${request.name} not drawn: ${(result && result.errorMsg) || "SPAWN_FAILED"}`);
      const hull = entityID ? request.scene.getEntityByID(entityID) : null;
      if (!hull) return 0;
      // The member flies it: the client shows the member's name (npcPilotCharacterID) and
      // the corp acts for its wreck. entity.characterID and pilotCharacterID stay 0.
      if (characterID) {
        hull.npcPilotCharacterID = characterID;
        hull.lootRightsActingFor = { characterID, corporationID };
      }
      bindPilotIdentity(hull, characterID);
      return entityID;
    },
    goto: (entityID, point) => npc.issueManualOrder(entityID, { type: "goto", gotoPoint: point }),
    warpOff: (entityID) => npc.issueManualOrder(entityID, { type: "warpOff" }),
    remove: (systemID, entityID) => npc.destroyNpcControllerByEntityID(entityID),
    exists: (systemID, entityID) => {
      const scene = getScene(systemID);
      return Boolean(scene && scene.getEntityByID(entityID));
    },
    // A live hull whose identity eve.js dropped on re-presentation.
    keepPilot: (systemID, entityID, characterID) => {
      const scene = getScene(systemID);
      bindPilotIdentity(scene && scene.getEntityByID(entityID), characterID);
    },
  };

  return { hulls, anchorsFor };
}

module.exports = { GATE_STANDOFF_METERS, HAUL_KIND, OPERATOR_KIND, buildHaulHulls };
