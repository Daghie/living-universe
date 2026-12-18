"use strict";

/**
 * Where the server declines an academy ship pilot, and the notice that follows.
 *
 * Client-defined: the five reasons and what each shows (academyships/common/
 * const.py DIALOG_BY_DECLINED_REASON, client/exit_block.py: a travel decline
 * also opens conversation 4273 and publishes an ExitAttempted event), that an
 * academy ship is not offered eject, and that its gate jump check skips the
 * leave-starter-space dialog (stargate/client/jump_checks.py
 * check_leave_starter_space, bytecode-verified: it returns False before the
 * dialog, so the server is the one that stops the jump).
 *
 * Needs a TQ check: the exact server conditions. They are taken from the client
 * pieces above and from idCheckers.is_academy_space (starter space or Abyssal
 * space): travel is declined when a gate leads out of academy space, undock when
 * the station is outside it, warp when the pilot is outside it, eject when the
 * pilot is in space, and a drone launch when the drone is an academy drone and
 * the ship is not an academy ship. What TQ does after the notice (answer, error
 * or silence) is not in the client; the callers keep each action's existing
 * refusal shape. Travel takes the notice-only path, as the client uses the
 * notice to open Aura's conversation.
 */

const path = require("path");

const {
  DECLINED_REASON,
  canEjectFromShipType,
  isAcademyDroneType,
  isAcademyShipType,
  isAcademySpace,
} = require("./academyShipRules");
const { publishDeclinedNotice } = require("./academyShipNotices");

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function getSessionCharacterID(session) {
  return toInt(session && (session.characterID || session.charid), 0);
}

function getActiveShipTypeID(session) {
  const characterID = getSessionCharacterID(session);
  if (characterID <= 0) {
    return 0;
  }
  const ship = require(path.join(__dirname, "../character/characterState"))
    .getActiveShipRecord(characterID);
  return toInt(ship && ship.typeID, 0);
}

function isSessionInAcademyShip(session) {
  return isAcademyShipType(getActiveShipTypeID(session));
}

// Where the pilot is: the space scene when in space, else the docked system.
function getSessionSolarSystemID(session) {
  return toInt(
    (session && session._space && session._space.systemID) ||
      (session && (session.solarsystemid2 || session.solarsystemid || session.solarSystemID)),
    0,
  );
}

function isSolarSystemAcademySpace(solarSystemID) {
  const systemID = toInt(solarSystemID, 0);
  if (systemID <= 0) {
    return false;
  }
  const system = require(path.join(__dirname, "../../space/worldData"))
    .getSolarSystemByID(systemID);
  return isAcademySpace(systemID, system && system.regionID);
}

function decline(session, reason, options) {
  publishDeclinedNotice(getSessionCharacterID(session), reason, options);
  return true;
}

/** A gate jump from an academy ship to a system outside academy space. */
function declineStargateTravel(session, destinationSolarSystemID, options = {}) {
  if (!isSessionInAcademyShip(session) || isSolarSystemAcademySpace(destinationSolarSystemID)) {
    return false;
  }
  return decline(session, DECLINED_REASON.TRAVEL, options);
}

/** Undocking an academy ship from a station or structure outside academy space. */
function declineUndock(session, options = {}) {
  if (!isSessionInAcademyShip(session) || isSolarSystemAcademySpace(getSessionSolarSystemID(session))) {
    return false;
  }
  return decline(session, DECLINED_REASON.UNDOCK, options);
}

/** A warp from an academy ship that is in a system outside academy space. */
function declineWarp(session, options = {}) {
  if (!isSessionInAcademyShip(session) || isSolarSystemAcademySpace(getSessionSolarSystemID(session))) {
    return false;
  }
  return decline(session, DECLINED_REASON.WARP, options);
}

/** Ejecting from an academy ship in space (celestialCheckers.OfferEjectFromShip). */
function declineEject(session, options = {}) {
  if (canEjectFromShipType(getActiveShipTypeID(session))) {
    return false;
  }
  return decline(session, DECLINED_REASON.EJECT, options);
}

/** Launching an academy drone from a ship that is not an academy ship. */
function declineDroneLaunch(session, droneTypeID, options = {}) {
  if (!isAcademyDroneType(droneTypeID) || isSessionInAcademyShip(session)) {
    return false;
  }
  return decline(session, DECLINED_REASON.DRONE, options);
}

module.exports = {
  declineDroneLaunch,
  declineEject,
  declineStargateTravel,
  declineUndock,
  declineWarp,
  isSessionInAcademyShip,
};
