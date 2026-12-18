"use strict";

const { persistShipEntity } = require("./entitySpacePersistence");
const { getWallclockNowMs } = require("./runtimeClock");
const { SCENE_KIND_SOLAR_SYSTEM } = require("./sceneIdentity");
const { clearPendingDock } = require("./stationDockingGeometry");
const { isEntityStructureTethered } = require("../structureTethering");
const { isShipInsideForceField } = require("./forceFieldContainment");
const { queueOrApplyMovementChange } = require("../destiny/commands/movementQueueing");
const { isZarzakhSolarSystemID } = require("../../services/chat/channelRules");
const {
  buildEmergencyWarpLogoffState,
  shipSuppressesEmergencyWarp,
} = require("../../services/_shared/emergencyWarpRuntime");

const ORDINARY_LOGOFF_LINGER_MS = 60_000;

function getCharacterID(session) {
  return Number(session?.characterID || session?.charid || 0);
}

function canRetainShip(scene, session, entity) {
  return Boolean(
    scene?.sceneKind === SCENE_KIND_SOLAR_SYSTEM &&
    getCharacterID(session) > 0 &&
    entity?.kind === "ship" &&
    entity.session === session &&
    scene.sessions.get(session.clientID) === session
  );
}

function scheduleEmergencyDeparture(scene, offline, entity, now) {
  const logoff = offline.ordinaryLogoff;
  logoff.emergencyDeparture = false;
  logoff.departureQueued = true;
  queueOrApplyMovementChange(scene, entity, "emergencyDeparture", now, () => {
    logoff.departureQueued = false;
    if (entity.session !== offline || entity.mode === "WARP" ||
        isEntityStructureTethered(entity) || isShipInsideForceField(scene, entity)) return;
    const departure = buildEmergencyWarpLogoffState(entity, {
      characterID: offline.characterID, shipID: entity.itemID, nowMs: now,
    });
    if (!departure) return;
    const result = scene.warpToPoint(offline, departure.position, {
      ignoreWarpCapacitorCost: true,
      ignoreCrimewatchCheck: true,
      preserveDungeonContext: true,
      warpJitter: null,
    });
    if (result?.success) {
      entity.emergencyWarpReturnState = departure.emergencyWarpReturnState;
      logoff.emergencyAlign = true;
      persistShipEntity(entity);
    }
  });
}

function scheduleEmergencyReturn(scene, session, entity, now) {
  if (entity.emergencyReturnQueued) return;
  entity.emergencyReturnQueued = true;
  queueOrApplyMovementChange(scene, entity, "emergencyReturn", now, () => {
    entity.emergencyReturnQueued = false;
    if (entity.session !== session || entity.mode === "WARP" ||
        !entity.emergencyWarpReturnState) return;
    const result = scene.warpDynamicEntityToPoint(entity, entity.emergencyWarpReturnState.position, {
      forceImmediateStart: true,
      ignoreWarpDisruptionField: true,
      preserveDungeonContext: true,
    });
    if (result?.success || result?.errorMsg === "WARP_DISTANCE_TOO_CLOSE") {
      entity.emergencyWarpReturnState = null;
      persistShipEntity(entity);
    }
  });
}

function retainShip(scene, session, entity) {
  const crimewatch = require("../../services/security/crimewatchState");
  const characterID = getCharacterID(session);
  const now = getWallclockNowMs();
  const timers = crimewatch.getCharacterCrimewatchState(characterID, now);
  const clientID = "ordinary-offline:" + characterID + ":" + entity.itemID;
  // This session is a scene owner for modules and death. It has no retail
  // transport, bound objects or globally registered character presence.
  const offline = {
    clientID,
    clientid: clientID,
    characterID,
    charid: characterID,
    characterName: session.characterName,
    userid: session.userid,
    corporationID: session.corporationID,
    corpid: session.corpid,
    allianceID: session.allianceID,
    warFactionID: session.warFactionID,
    shipID: entity.itemID,
    shipid: entity.itemID,
    solarsystemid: scene.systemID,
    solarsystemid2: scene.systemID,
    _space: {
      sceneKey: scene.sceneKey,
      sceneKind: scene.sceneKind,
      systemID: scene.systemID,
      instanceID: scene.instanceID,
      shipID: entity.itemID,
      initialStateSent: true,
      initialBallparkVisualsSent: true,
      initialBallparkClockSynced: true,
      clockOffsetMs: 0,
      timeDilation: scene.getTimeDilation(),
      simTimeMs: scene.getCurrentSimTimeMs(),
      simFileTime: scene.getCurrentFileTime(),
    },
    ordinaryLogoff: {
      shipID: entity.itemID,
      emergencyDeparture: entity.mode !== "WARP" && !entity.emergencyWarpReturnState &&
        !isZarzakhSolarSystemID(scene.systemID) && !isEntityStructureTethered(entity) &&
        !isShipInsideForceField(scene, entity) && !shipSuppressesEmergencyWarp(characterID),
      pveAtDisconnect: (timers?.npcTimerExpiresAtMs ?? 0) > now,
      pvpAtDisconnect: (timers?.pvpTimerExpiresAtMs ?? 0) > now,
      deadlineMs: null,
    },
    socket: { destroyed: false },
    sendNotification() { return true; },
    sendServiceNotification() { return true; },
    sendSessionChange() { return true; },
  };
  if (entity.pendingDock) clearPendingDock(entity);
  entity.session = offline;
  scene.sessions.set(clientID, offline);
  scene.deactivateAllActiveModules(offline, {
    reason: "logoff",
    deferUntilCycle: true,
  });
  persistShipEntity(entity);
  return offline;
}

function isRetainedShipOwner(scene, entity, arrivingSession) {
  const offline = entity?.session;
  return Boolean(
    offline?.ordinaryLogoff &&
    offline._space?.shipID === entity.itemID &&
    scene.sessions.get(offline.clientID) === offline &&
    getCharacterID(offline) === getCharacterID(arrivingSession) &&
    getCharacterID(arrivingSession) > 0
  );
}

function retireOwner(scene, offline) {
  scene.forgetGridBubbleObserver(offline);
  scene.dropDestinyObserver(offline);
  scene.sessions.delete(offline.clientID);
  offline.socket.destroyed = true;
  offline._space = null;
}

function processScene(scene, now) {
  for (const session of scene.sessions.values()) {
    const logoff = session.ordinaryLogoff;
    const entity = scene.getEntityByID(session._space?.shipID);
    if (!logoff) {
      if (entity?.session === session && entity.emergencyWarpReturnState && entity.mode !== "WARP") {
        scheduleEmergencyReturn(scene, session, entity, now);
      }
      continue;
    }
    if (entity?.session !== session) {
      retireOwner(scene, session);
      continue;
    }

    if (entity.itemID === logoff.shipID) {
      if (logoff.emergencyAlign) {
        if (entity.mode !== "WARP") {
          entity.emergencyWarpReturnState = null;
          logoff.emergencyAlign = false;
          persistShipEntity(entity);
        } else if (entity.effectStamp >= 0) {
          logoff.emergencyAlign = false;
        }
      }
      if (entity.mode === "WARP" || entity.activeModuleEffects.size > 0) continue;
      if (logoff.emergencyDeparture) scheduleEmergencyDeparture(scene, session, entity, now);
      if (logoff.departureQueued || entity.mode === "WARP") continue;
      const crimewatch = require("../../services/security/crimewatchState");
      const timers = crimewatch.getCharacterCrimewatchState(session.characterID, now);
      // PvE contributes only at departure. Incoming PvP can continue to
      // extend the deadline throughout the offline hull's lifetime.
      logoff.deadlineMs ??= now + (
        logoff.pvpAtDisconnect || (timers?.pvpTimerExpiresAtMs ?? 0) > now
          ? crimewatch.PVP_TIMER_DURATION_MS
          : logoff.pveAtDisconnect
            ? crimewatch.NPC_TIMER_DURATION_MS
            : ORDINARY_LOGOFF_LINGER_MS
      );
      if (now < Math.max(logoff.deadlineMs, timers?.pvpTimerExpiresAtMs ?? 0)) continue;
    }

    // If the hull died, the normal death owner already made and persisted its
    // replacement pod. Remove that offline presence after death settles.
    const persistence = persistShipEntity(entity);
    if (!persistence.success) continue;
    require("../runtime").detachSession(session, {
      persistSpaceState: false,
      lifecycleReason: "ordinary-logoff-complete",
    });
    session.socket.destroyed = true;
  }
}

module.exports = { canRetainShip, retainShip, isRetainedShipOwner, retireOwner, processScene };
