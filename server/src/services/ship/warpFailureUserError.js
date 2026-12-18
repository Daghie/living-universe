"use strict";

// The user error a refused warp answers the client with, by the reason the
// space runtime refused it. Every warp command that can be refused raises it.

const path = require("path");

const {
  throwWrappedUserError,
} = require(path.join(__dirname, "../../common/machoErrors"));

const CRIMEWATCH_WARP_BLOCKED_MESSAGE = "Warp is disabled while the criminal timer is active.";
const SHIP_IMMOBILE_WARP_BLOCKED_MESSAGE =
  "Your ship cannot warp while an active module is preventing movement.";
const USER_ERROR_FORMAT_TYPE_ID = 4; // UE_TYPEID

function throwWarpFailureUserError(errorMsg = "", details) {
  switch (String(errorMsg || "").trim()) {
    case "CRIMINAL_TIMER_ACTIVE":
      throwWrappedUserError("CustomInfo", {
        info: CRIMEWATCH_WARP_BLOCKED_MESSAGE,
      });
      break;
    case "WARP_DISRUPTED_BY_BUBBLE": {
      const range = details?.rangeMeters;
      if (!Number.isFinite(range) || range <= 0) {
        throwWrappedUserError("CustomNotify", {
          notify: "You are inside a warp disruption field. Move outside the field before warping.",
        });
      }
      const typeID = details.sourceTypeID || details.typeID;
      // A ship's own field generator has its own client message (258023): "Get {range} meters
      // from {[character]pilot.nameWithPossessive} {[item]ship.name} to warp."
      const pilotID = details.pilotCharacterID;
      if (details.source === "warpDisruptFieldGenerator" && Number.isSafeInteger(pilotID) && pilotID > 0 &&
          Number.isSafeInteger(details.sourceTypeID) && details.sourceTypeID > 0) {
        throwWrappedUserError("WarpScrambledByWarpDisruptionFieldGenerator", {
          range: Math.ceil(range),
          pilot: pilotID,
          ship: details.sourceTypeID,
        });
      }
      throwWrappedUserError("WarpDisrupted", {
        range: Math.ceil(range),
        object: Number.isSafeInteger(typeID) && typeID > 0
          ? [USER_ERROR_FORMAT_TYPE_ID, typeID]
          : "the center of the disruption field",
      });
      break;
    }
    case "WARP_DISTANCE_TOO_CLOSE":
      // The client has no dialog for a destination inside minimum warp
      // distance (WarpTooShort blames an outside effect), and a message key
      // it does not know shows ErrMessageNotFound. Say what happened.
      throwWrappedUserError("CustomNotify", {
        notify: "You are already close enough. Approach instead of warping.",
      });
      break;
    case "WARP_SCRAMBLED":
      throwWrappedUserError("CustomNotify", {
        notify: "You cannot warp because you are warp scrambled.",
      });
      break;
    case "TARGET_NOT_FOUND":
      // The client's own message for a warp destination that is not there:
      // WarpDestinationGone ("Problems with locking onto warp destination. It
      // might have vanished."). It takes no arguments.
      throwWrappedUserError("WarpDestinationGone");
      break;
    case "WARP_BLOCKED_BY_CLOAK":
      throwWrappedUserError("CustomNotify", {
        notify: "You cannot warp while cloaked. Deactivate your cloaking device first.",
      });
      break;
    case "SHIP_IMMOBILE":
      throwWrappedUserError("CustomNotify", {
        notify: SHIP_IMMOBILE_WARP_BLOCKED_MESSAGE,
      });
      break;
    case "WARP_CAPACITOR_TOO_LOW":
      // A ship whose charge cannot carry it the minimum warp distance. Retail
      // has no dialog for this (its only warp-capacitor message is the
      // partial warp's WarpingWithAvailablePower), so say what happened.
      throwWrappedUserError("CustomNotify", {
        notify: "Your capacitor does not hold enough charge to warp.",
      });
      break;
    case "DUNGEON_INSTANCE_NOT_AUTHORIZED":
      throwWrappedUserError("CustomNotify", {
        notify: "You have not scanned that site down, so you cannot warp to it yet.",
      });
      break;
    case "DunCannotWarpWithinComplex":
      throwWrappedUserError("CustomNotify", {
        notify: "You cannot warp within the same deadspace complex. Warp to a location outside the complex first.",
      });
      break;
    case "":
      break;
    default:
      // Every reason spaceRuntime can refuse a warp for used to fall through
      // here, which meant the ship simply did not move and the client was
      // told nothing at all -- the reason went to the server log and nowhere
      // else. A generic message is worse than a specific one and far better
      // than silence.
      throwWrappedUserError("CustomNotify", {
        notify: "You cannot warp there right now.",
      });
      break;
  }
}

module.exports = {
  throwWarpFailureUserError,
};
