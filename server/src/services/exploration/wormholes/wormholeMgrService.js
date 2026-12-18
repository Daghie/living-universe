"use strict";

const {
  cloneVector,
} = require("../../../common/vector");

const {
  toFiniteNumber,
  toInt,
} = require("../../../common/numbers");
const { throwWrappedUserError } = require("../../../common/machoErrors");

const path = require("path");

const BaseService = require(path.join(__dirname, "../../baseService"));
const {
  buildShipResourceState,
} = require(path.join(__dirname, "../../fitting/liveFittingState"));
const {
  getActiveShipRecord,
} = require(path.join(__dirname, "../../character/characterState"));
const {
  buildDict,
  buildFiletimeLong,
} = require(path.join(__dirname, "../../_shared/serviceHelpers"));
const {
  buildBoundResult,
  jumpSessionToSolarSystem,
} = require(path.join(__dirname, "../../../space/transitions"));
const spaceRuntime = require(path.join(__dirname, "../../../space/runtime"));
const {
  canEntitiesInteractLocally,
} = require(path.join(
  __dirname,
  "../../../space/destiny/identity/interactionScope",
));
const wormholeRuntime = require("./wormholeRuntime");

const FILETIME_EPOCH_OFFSET = 116444736000000000n;
const FILETIME_TICKS_PER_MS = 10000n;
const WORMHOLE_ENTER_DISTANCE_METERS = 5000;
const WORMHOLE_JUMP_HANDOFF_DELAY_MS = 1500;

function subtractVectors(left, right) {
  return {
    x: left.x - right.x,
    y: left.y - right.y,
    z: left.z - right.z,
  };
}

function magnitude(vector) {
  return Math.sqrt((vector.x ** 2) + (vector.y ** 2) + (vector.z ** 2));
}

function notifyWormholeJumpCancel(session) {
  if (!session || typeof session.sendNotification !== "function") {
    return;
  }
  session.sendNotification("OnWormholeJumpCancel", "clientID", []);
}

function buildWormholeJumpRefusalMessage(session, reason, details = {}) {
  let message;
  switch (reason) {
    case "NOT_IN_SPACE":
      message = "You must be in space to enter a wormhole.";
      break;
    case "JUMP_PENDING":
      message = "A wormhole jump is already in progress. Please wait.";
      break;
    case "SHIP_NOT_FOUND":
      message = "Your active ship could not be found. Try boarding your ship again.";
      break;
    case "NOT_ACCESSIBLE":
      message = "The wormhole is not accessible from your current location.";
      break;
    case "OUT_OF_RANGE":
      message = `You are too far from the wormhole. Move to within ${WORMHOLE_ENTER_DISTANCE_METERS.toLocaleString("en-US")} m to jump.`;
      break;
    case "SHIP_TOO_MASSIVE":
      message = "Your ship is too massive to pass through this wormhole.";
      break;
    case "WORMHOLE_POLARIZED": {
      const nowMs = Date.now();
      const polarization = wormholeRuntime.getPolarization(details.endpointID, session.characterID, nowMs);
      const remainingSeconds = Math.max(0, Math.ceil((toFiniteNumber(polarization && polarization.endAtMs, 0) - nowMs) / 1000));
      message = remainingSeconds > 0
        ? `Your ship is polarized. You can use this wormhole again in ${remainingSeconds} second${remainingSeconds === 1 ? "" : "s"}.`
        : "Your ship is polarized. Wait for the polarization timer to expire before using this wormhole again.";
      break;
    }
    case "DESTINATION_UNAVAILABLE":
      message = "The wormhole's destination is unavailable. Please try again.";
      break;
    case "ARRIVAL_UPDATE_FAILED":
      message = "You passed through the wormhole, but an error occurred on arrival. Please reconnect.";
      break;
    case "WORMHOLE_NOT_FOUND":
    case "WORMHOLE_NOT_DISCOVERED":
      message = "This wormhole is no longer available.";
      break;
    case "WORMHOLE_COLLAPSED":
      message = "This wormhole has collapsed and can no longer be used.";
      break;
    default:
      message = "The wormhole jump could not be completed. Please try again.";
      break;
  }
  return message;
}

function throwWormholeJumpRefused(session, reason, details = {}) {
  // A synchronous RPC error lets PerformSessionChange roll back its safety
  // timer. A successful null response would leave a refused jump on cooldown.
  throwWrappedUserError("CustomNotify", {
    notify: buildWormholeJumpRefusalMessage(session, reason, details),
  });
}

function notifyWormholeJumpRefused(session, reason, details = {}) {
  if (!session || typeof session.sendNotification !== "function") {
    return;
  }
  if (reason === "WORMHOLE_COLLAPSED") {
    // The asynchronous cancel listener displays its localized collapse message.
    notifyWormholeJumpCancel(session);
    return;
  }
  session.sendNotification("OnRemoteMessage", "clientID", [
    "CustomNotify",
    buildDict([["notify", buildWormholeJumpRefusalMessage(session, reason, details)]]),
  ]);
}

function scheduleWormholeJumpHandoff(callback, setTimeoutFn = setTimeout) {
  const timer = setTimeoutFn(callback, WORMHOLE_JUMP_HANDOFF_DELAY_MS);
  if (timer && typeof timer.unref === "function") {
    timer.unref();
  }
  return timer;
}

function completeWormholeJump({
  session,
  sourceScene,
  sourceEndpointID,
  shipMass,
  prepareResult,
}) {
  if (!session || !prepareResult || !prepareResult.data) {
    return;
  }

  const pendingJump = session._wormholeJumpPending;
  if (
    !pendingJump ||
    Number(pendingJump.endpointID || 0) !== Number(sourceEndpointID || 0)
  ) {
    return;
  }
  const reservationPairID = toInt(pendingJump.pairID, 0);
  const reservationToken = String(pendingJump.reservationToken || "");
  session._wormholeJumpPending = null;
  let transferred = false;

  try {
    const destinationSystemID = toInt(
      prepareResult.data.destinationSystemID,
      0,
    );
    if (destinationSystemID <= 0) {
      notifyWormholeJumpRefused(session, "DESTINATION_UNAVAILABLE");
      return;
    }

    const jumpResult = jumpSessionToSolarSystem(session, destinationSystemID, {
    // Wormhole transit grants the same post-jump cloak as a stargate jump.
    // completeStargateJump hardcodes this on its own attachSession; the shared
    // solar-jump path takes it from options and defaults to false, so a
    // wormhole jump arrived uncloaked until this was passed explicitly.
    stargateJumpCloak: true,
    spawnStateOverride: wormholeRuntime.buildJumpSpawnState(
      prepareResult.data.pair,
      prepareResult.data.role,
      {
        shipMass,
        nowMs: Date.now(),
        characterID: session.characterID,
      },
    ),
    });
    if (!jumpResult || jumpResult.success !== true) {
      notifyWormholeJumpRefused(session, jumpResult && jumpResult.errorMsg);
      return;
    }
    transferred = true;

    // System-wide effects (Stop for the source system, Start for this one)
    // went out from the space attach inside jumpSessionToSolarSystem, the
    // same path every other route into space uses.

    const commitNowMs = Date.now();
    wormholeRuntime.commitJump(
      sourceEndpointID,
      session.characterID,
      shipMass,
      commitNowMs,
    );

    if (sourceScene) {
      wormholeRuntime.syncSceneEntities(sourceScene, commitNowMs);
    }

    const destinationScene = spaceRuntime.getSceneForSession(session);
    if (destinationScene) {
      wormholeRuntime.syncSceneEntities(destinationScene, commitNowMs);
      const arrivalShipEntity = destinationScene.getShipEntityForSession(session);
      const destinationEndpointID = toInt(
        prepareResult.data.destinationEndpointID,
        0,
      );
      const destinationWormholeEntity = destinationScene.getEntityByID(destinationEndpointID);
      if (arrivalShipEntity && destinationWormholeEntity) {
        destinationScene.broadcastSpecialFx(
          destinationWormholeEntity.itemID,
          "effects.WormholeActivity",
          {
            excludedSession: session,
          },
          arrivalShipEntity,
        );
      }
    }
  } catch (error) {
    notifyWormholeJumpRefused(session, transferred ? "ARRIVAL_UPDATE_FAILED" : "HANDOFF_FAILED");
    throw error;
  } finally {
    if (reservationPairID > 0 && reservationToken) {
      wormholeRuntime.releasePreparedJump(reservationPairID, reservationToken);
    }
  }

  try {
    const familyEstatePrologueRuntime = require(path.join(
      __dirname,
      "../../estate/familyEstatePrologueRuntime",
    ));
    familyEstatePrologueRuntime.handleWormholeJump(
      session,
      prepareResult.data,
      { nowMs: commitNowMs },
    );
  } catch (error) {
    log.warn(
      `[WormholeMgr] Family estate prologue jump hook failed: ${error.message}`,
    );
  }
}

class WormholeMgrService extends BaseService {
  constructor() {
    super("wormholeMgr");
  }

  Handle_GetWormholePolarization(args, session) {
    const endpointID = toInt(args && args[0], 0);
    if (!session || !session.characterID || endpointID <= 0) {
      return null;
    }
    const polarization = wormholeRuntime.getPolarization(
      endpointID,
      session.characterID,
      Date.now(),
    );
    if (!polarization) {
      return null;
    }
    const endFileTime =
      BigInt(toInt(polarization.endAtMs, 0)) * FILETIME_TICKS_PER_MS +
      FILETIME_EPOCH_OFFSET;
    return [
      buildFiletimeLong(endFileTime),
      Math.max(0, toInt(polarization.durationSeconds, 0)),
    ];
  }

  Handle_WormholeJump(args, session) {
    const endpointID = toInt(args && args[0], 0);
    if (!session || !session.characterID || endpointID <= 0) {
      return null;
    }
    if (!session._space) {
      throwWormholeJumpRefused(session, "NOT_IN_SPACE");
      return null;
    }
    if (session._wormholeJumpPending) {
      throwWormholeJumpRefused(session, "JUMP_PENDING");
      return null;
    }

    const scene = spaceRuntime.getSceneForSession(session);
    if (!scene) {
      throwWormholeJumpRefused(session, "SCENE_UNAVAILABLE");
      return null;
    }

    const sourceEntity = scene.getEntityByID(endpointID);
    const shipEntity = scene.getShipEntityForSession(session);
    if (!sourceEntity || sourceEntity.kind !== "wormhole") {
      throwWormholeJumpRefused(session, "WORMHOLE_NOT_FOUND");
      return null;
    }
    if (!shipEntity) {
      throwWormholeJumpRefused(session, "SHIP_NOT_FOUND");
      return null;
    }
    if (!canEntitiesInteractLocally(shipEntity, sourceEntity)) {
      throwWormholeJumpRefused(session, "NOT_ACCESSIBLE");
      return null;
    }

    const surfaceDistance = Math.max(
      0,
      magnitude(subtractVectors(
        cloneVector(shipEntity.position),
        cloneVector(sourceEntity.position),
      )) - Math.max(0, toFiniteNumber(sourceEntity.radius, 0)),
    );
    if (surfaceDistance > WORMHOLE_ENTER_DISTANCE_METERS) {
      throwWormholeJumpRefused(session, "OUT_OF_RANGE");
      return null;
    }

    const activeShip = getActiveShipRecord(session.characterID);
    if (!activeShip) {
      throwWormholeJumpRefused(session, "SHIP_NOT_FOUND");
      return null;
    }
    const resourceState = buildShipResourceState(session.characterID, activeShip);
    const shipMass = Math.max(0, toInt(resourceState && resourceState.mass, 0));
    const prepareResult = wormholeRuntime.prepareJump(
      endpointID,
      session.characterID,
      shipMass,
      Date.now(),
    );
    if (!prepareResult.success) {
      throwWormholeJumpRefused(session, prepareResult.errorMsg, { endpointID });
      return null;
    }

    const destinationSystemID = toInt(
      prepareResult.data && prepareResult.data.destinationSystemID,
      0,
    );
    if (destinationSystemID <= 0) {
      throwWormholeJumpRefused(session, "DESTINATION_UNAVAILABLE");
      return null;
    }
    const pairID = toInt(prepareResult.data && prepareResult.data.pairID, 0);
    const reservationToken = wormholeRuntime.reservePreparedJump(pairID, {
      nowMs: Date.now(),
      expiresAtMs: Date.now() + WORMHOLE_JUMP_HANDOFF_DELAY_MS + 3500,
    });
    if (!reservationToken) {
      throwWormholeJumpRefused(session, "RESERVATION_FAILED");
      return null;
    }

    scene.broadcastSpecialFx(
      shipEntity.itemID,
      "effects.JumpOutWormhole",
      {
        targetID: sourceEntity.itemID,
        start: true,
        active: false,
        otherTypeID: toInt(prepareResult.data.destinationClassID, 0),
        graphicInfo: [destinationSystemID],
        resultSession: session,
      },
      shipEntity,
    );
    scene.broadcastSpecialFx(
      sourceEntity.itemID,
      "effects.WormholeActivity",
      {
        excludedSession: session,
      },
      shipEntity,
    );
    session._wormholeJumpPending = {
      endpointID,
      destinationSystemID,
      pairID,
      queuedAtMs: Date.now(),
      reservationToken,
    };
    scheduleWormholeJumpHandoff(() => {
      completeWormholeJump({
        session,
        sourceScene: scene,
        sourceEndpointID: endpointID,
        shipMass,
        prepareResult,
      });
    });

    return buildBoundResult(session);
  }
}

module.exports = WormholeMgrService;
module.exports._testing = {
  WORMHOLE_JUMP_HANDOFF_DELAY_MS,
  scheduleWormholeJumpHandoff,
  completeWormholeJump,
};
