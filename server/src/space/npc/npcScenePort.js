"use strict";
const path = require("path");
const { buildPlayerEgoScopeMetadata } = require(path.join(__dirname, "../destiny/identity/interactionScope"));
// LU #364: resolve the worker mode-flip module once, not per stop command (lazy: avoids a load-order cycle).
let luModeFlips = null;
function getLuModeFlips() {
  if (!luModeFlips) luModeFlips = require("../../_secondary/livingWorkerMovement/modeFlips");
  return luModeFlips;
}
function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}
function buildNpcPseudoSession(entity) {
  const pilotCharacterID = toPositiveInt(
    entity && (
      entity.pilotCharacterID ??
      entity.characterID
    ),
    0,
  );
  const explicitAbyssalInstanceID = toPositiveInt(
    entity && entity.evejsAbyssalInstanceID,
    toPositiveInt(entity && entity.abyssalRunID, 0),
  );
  const instanceID = toPositiveInt(
    explicitAbyssalInstanceID,
    toPositiveInt(
      entity && entity.dungeonSiteInstanceID,
      toPositiveInt(entity && entity.dungeonCurrentInstanceID, 0),
    ),
  );
  const roomIndex = toPositiveInt(
    entity && entity.evejsAbyssalRoomIndex,
    toPositiveInt(entity && entity.abyssalRoomIndex, 0),
  );
  const sceneKind = String(entity && entity.sceneKind || "").trim();
  const sceneKey = String(
    entity && entity.sceneKey ||
      (sceneKind === "abyssal" && instanceID > 0
        ? `abyssal-run:${instanceID}`
        : ""),
  ).trim();
  const resolvedSceneKind = sceneKind || (
    /^abyssal-run:\d+$/.test(sceneKey)
      ? "abyssal"
      : "solarSystem"
  );
  const isAbyssalScene = Boolean(
    resolvedSceneKind === "abyssal" || /^abyssal-run:\d+$/.test(sceneKey),
  );
  const abyssalInstanceID = isAbyssalScene
    ? toPositiveInt(explicitAbyssalInstanceID, instanceID)
    : 0;
  const systemID = toPositiveInt(entity && entity.systemID, 0);
  const sceneDescriptor = sceneKey
    ? {
        sceneKey,
        // A dungeon instance ID is generic scope metadata used by missions,
        // AIR, and other private sites too. Only exact Abyssal scene identity
        // may promote a pseudo-session into Abyssal routing.
        sceneKind: resolvedSceneKind,
        instanceID,
        locationID: toPositiveInt(entity && entity.locationID, systemID),
        solarSystemID: toPositiveInt(
          entity && entity.sourceSolarSystemID,
          systemID,
        ),
      }
    : null;
  // resolveEntityInteractionScope only reads the dungeon and Abyssal identity
  // aliases off the object itself and its `spaceState` — never out of
  // `_space.sceneDescriptor`. Without these fields the pseudo-session resolves
  // with no Abyssal ROOM scope, so canSessionSeeDungeonScopedEntity refuses
  // every lock inside an Abyssal room with TARGET_NOT_FOUND and the NPC orbits
  // its target without firing. Carrying the NPC's own scope makes the gate
  // compare its real room against the target's, exactly as it does for players.
  const scopeMetadata = buildPlayerEgoScopeMetadata(entity);
  return {
    ...scopeMetadata,
    characterID: pilotCharacterID,
    corporationID: toPositiveInt(entity && entity.corporationID, 0),
    allianceID: toPositiveInt(entity && entity.allianceID, 0),
    spaceSceneKey: sceneKey,
    spaceInstanceID: instanceID,
    ...(abyssalInstanceID > 0
      ? {
          abyssalRunID: abyssalInstanceID,
          evejsAbyssalInstanceID: abyssalInstanceID,
          evejsAbyssalPocketInstanceID: abyssalInstanceID,
        }
      : {}),
    ...(abyssalInstanceID > 0 && roomIndex > 0
      ? {
          abyssalRoomIndex: roomIndex,
          evejsAbyssalRoomIndex: roomIndex,
        }
      : {}),
    _space: {
      ...scopeMetadata,
      systemID,
      shipID: toPositiveInt(entity && entity.itemID, 0),
      sceneKey,
      sceneKind: sceneDescriptor && sceneDescriptor.sceneKind || sceneKind,
      instanceID,
      ...(abyssalInstanceID > 0 && roomIndex > 0
        ? {
            abyssalRoomIndex: roomIndex,
            evejsAbyssalRoomIndex: roomIndex,
          }
        : {}),
      sceneDescriptor,
    },
  };
}

// The NPC boundary owns player-session translation. Runtime remains the authority
// for locks, module validation, damage and presentation. A fixture supplies a
// scene rather than a port: everything below is built over whatever scene it is
// handed, so a grid with no world in it drives the same adapter production does.
const ports = new WeakMap();
function readNpcEffects(entity) {
  return entity && entity.activeModuleEffects instanceof Map
    ? [...entity.activeModuleEffects.values()] : [];
}
const commands = ["addTarget", "clearTargets", "stop", "gotoPoint", "gotoDirection",
  "followBall", "orbit", "activateGenericModule", "deactivateGenericModule",
  "activatePropulsionModule", "deactivatePropulsionModule"];

const movementOptionIndexes = { gotoPoint: 1, gotoDirection: 1, followBall: 2, orbit: 2 };

function createNpcScenePort(scene, buildSession = buildNpcPseudoSession) {
  const port = {};
  for (const command of commands) {
    port[command] = (entity, ...args) => {
      // LU #364: carry sender through the queued movement command, never on the hull.
      const session = buildSession(entity);
      if (entity.livingUniverseFlightID) {
        if (command === "stop") session.luMovementSender = getLuModeFlips().senderOf(args[0], "combat.stop");
        const optionIndex = movementOptionIndexes[command];
        if (optionIndex !== undefined) args[optionIndex] = { commandSource: `combat.${command}`, ...args[optionIndex] };
      }
      return scene[command](session, ...args);
    };
  }
  port.effects = readNpcEffects;
  port.setSyntheticEffect = (entity, effect) => {
    if (!(entity.activeModuleEffects instanceof Map)) entity.activeModuleEffects = new Map();
    entity.activeModuleEffects.set(effect.moduleID, effect);
  };
  port.removeSyntheticEffect = (entity, moduleID) => entity.activeModuleEffects.delete(moduleID);
  port.movement = entity => ({
    pendingDock: Boolean(entity.pendingDock && typeof entity.pendingDock === "object"),
    warpIngress: Boolean(entity.sessionlessWarpIngress && typeof entity.sessionlessWarpIngress === "object"),
    mode: String(entity.mode || "").trim(),
    speedFraction: entity.speedFraction,
    velocity: entity.velocity,
    targetEntityID: entity.targetEntityID,
  });
  port.effect = (entity, moduleID) => entity && entity.activeModuleEffects instanceof Map
    ? entity.activeModuleEffects.get(toPositiveInt(moduleID)) || null : null;
  port.bankEffect = (entity, moduleIDs) => {
    if (!(entity && entity.activeModuleEffects instanceof Map)) return null;
    for (const moduleID of moduleIDs) {
      const effect = port.effect(entity, moduleID);
      if (effect) return effect;
    }
    for (const effect of entity.activeModuleEffects.values()) {
      if (effect && Array.isArray(effect.bankModuleIDs) &&
          effect.bankModuleIDs.some(id => moduleIDs.includes(toPositiveInt(id)))) return effect;
    }
    return null;
  };
  port.hasEffects = entity => Boolean(entity && entity.activeModuleEffects instanceof Map && entity.activeModuleEffects.size);
  port.validateLocks = (entity, now) => scene.validateEntityTargetLocks(entity, now);
  port.targets = entity => scene.getTargetsForEntity(entity);
  port.pendingLocks = entity => scene.getSortedPendingTargetLocks(entity);
  port.finalizeLock = (entity, target, options) => scene.finalizeTargetLock(entity, target, options);
  port.launchMissile = (entity, targetID, source, options) =>
    scene.launchMissile(entity, targetID, source, options);
  // Scene-scope reads. Every one of these was a combat module holding a raw
  // scene for the sake of one field, which is what made it need a world to test.
  port.entities = () => scene.dynamicEntities && typeof scene.dynamicEntities.values === "function"
    ? scene.dynamicEntities.values() : [];
  port.staticEntities = () => scene.staticEntitiesByID && typeof scene.staticEntitiesByID.values === "function"
    ? scene.staticEntitiesByID.values() : [];
  port.entity = entityID => scene.getEntityByID(entityID);
  port.simTime = () => typeof scene.getCurrentSimTimeMs === "function"
    ? scene.getCurrentSimTimeMs() : Date.now();
  port.sceneKey = () => String(scene.sceneKey || "");
  port.systemID = () => toPositiveInt(scene.systemID, 0);
  // `null` means this scene does not track sessions at all, which is not the
  // same answer as tracking none of them: dormancy declines to act on a scene it
  // cannot ask, and would dematerialize a hull out from under a pilot if the two
  // collapsed into one number.
  port.sessionCount = () => scene.sessions instanceof Map ? scene.sessions.size : null;
  // -1 for a scene that cannot measure it, matching what the rejection log has
  // always printed when it could not ask. The retail Destiny tick has one
  // distance (the ball's own at the tick), so there is no command-time variant.
  port.commandTimeDistance = (from, to) =>
    typeof scene.getEntitySurfaceDistance === "function"
      ? scene.getEntitySurfaceDistance(from, to) : -1;
  return port;
}

function getNpcCombatPort(scene, profile = "combat") {
  let scenePorts = ports.get(scene);
  if (!scenePorts) {
    scenePorts = { named: new Map(), custom: new WeakMap() };
    ports.set(scene, scenePorts);
  }
  // Mining supplies a hooks object each tick. Weak keys keep those temporary
  // objects out of the scene's lifetime, and calling the method retains `this`.
  const custom = typeof profile === "function" || (profile && typeof profile === "object");
  const cache = custom ? scenePorts.custom : scenePorts.named;
  let port = cache.get(profile);
  if (!port) {
    const buildSession = typeof profile === "function" ? profile
      : custom ? entity => profile.buildNpcPseudoSession(entity) : sessionProfiles[profile];
    if (!buildSession) throw new Error("Unknown NPC session profile: " + profile);
    port = createNpcScenePort(scene, buildSession);
    cache.set(profile, port);
  }
  return port;
}

function capitalSession(entity) {
  const pilotCharacterID = toPositiveInt(
    entity && (
      entity.pilotCharacterID ??
      entity.characterID
    ),
    0,
  );
  return {
    characterID: pilotCharacterID,
    corporationID: toPositiveInt(entity && entity.corporationID, 0),
    allianceID: toPositiveInt(entity && entity.allianceID, 0),
    _space: {
      systemID: toPositiveInt(entity && entity.systemID, 0),
      shipID: toPositiveInt(entity && entity.itemID, 0),
    },
  };
}

function testNpcSession(entity) {
  return {
    characterID: 0,
    corporationID: toPositiveInt(entity && entity.corporationID, 0),
    allianceID: toPositiveInt(entity && entity.allianceID, 0),
    _space: {
      systemID: toPositiveInt(entity && entity.systemID, 0),
      shipID: toPositiveInt(entity && entity.itemID, 0),
    },
  };
}

function miningSession(entity) {
  return {
    characterID: toInt(entity && (entity.pilotCharacterID ?? entity.characterID), 0),
    corporationID: toInt(entity && entity.corporationID, 0),
    allianceID: toInt(entity && entity.allianceID, 0),
    _space: {
      systemID: toInt(entity && entity.systemID, 0),
      shipID: toInt(entity && entity.itemID, 0),
    },
  };
}

function miningOperationsSession(entity, hooks = null) {
  if (hooks && typeof hooks.buildNpcPseudoSession === "function") {
    return hooks.buildNpcPseudoSession(entity);
  }
  return {
    characterID: toInt(
      entity && (
        entity.npcPilotCharacterID ??
        entity.pilotCharacterID ??
        entity.characterID
      ),
      0,
    ),
    corporationID: toInt(entity && entity.corporationID, 0),
    allianceID: toInt(entity && entity.allianceID, 0),
    _space: {
      systemID: toInt(entity && entity.systemID, 0),
      shipID: toInt(entity && entity.itemID, 0),
    },
  };
}

function remoteRepairSession(entity) {
  return {
    characterID: toInt(
      entity && (
        entity.pilotCharacterID ??
        entity.characterID
      ),
      0,
    ),
    corporationID: toInt(entity && entity.corporationID, 0),
    allianceID: toInt(entity && entity.allianceID, 0),
    _space: {
      systemID: toInt(entity && entity.systemID, 0),
      shipID: toInt(entity && entity.itemID, 0),
    },
  };
}

function titanSession(entity) {
  return {
    characterID: 0,
    charID: 0,
    corporationID: toPositiveInt(entity && entity.corporationID, 0),
    allianceID: toPositiveInt(entity && entity.allianceID, 0),
    warFactionID: toPositiveInt(entity && entity.warFactionID, 0),
    solarsystemid: toPositiveInt(entity && entity.systemID, 0),
    solarsystemid2: toPositiveInt(entity && entity.systemID, 0),
    _space: {
      systemID: toPositiveInt(entity && entity.systemID, 0),
      shipID: toPositiveInt(entity && entity.itemID, 0),
    },
    shipItem: entity,
    sendNotification() {
      return false;
    },
  };
}

function superweaponSession(entity) {
  return {
    characterID: toInt(
      entity && (
        entity.pilotCharacterID ??
        entity.characterID
      ),
      0,
    ),
    corporationID: toInt(entity && entity.corporationID, 0),
    allianceID: toInt(entity && entity.allianceID, 0),
    _space: {
      systemID: toInt(entity && entity.systemID, 0),
      shipID: toInt(entity && entity.itemID, 0),
    },
  };
}

function toInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}
const sessionProfiles = {
  combat: buildNpcPseudoSession,
  capital: capitalSession,
  testNpc: testNpcSession,
  mining: miningSession,
  miningOperations: miningOperationsSession,
  remoteRepair: remoteRepairSession,
  titan: titanSession,
  superweapon: superweaponSession,
};
module.exports = {
  getNpcCombatPort, createNpcScenePort, buildNpcPseudoSession, readNpcEffects,
  capitalSession, testNpcSession, miningSession, miningOperationsSession,
  remoteRepairSession, titanSession, superweaponSession,
};
