"use strict";

/**
 * The `academy_ship` remote service (academyships/client/repository.py,
 * client/insider.py). Four calls:
 *
 *   get_academy_ship_state()         -> AcademyShipState(current_ship_id,
 *                                       current_ship_type_id, current_fitting_id,
 *                                       location_id)
 *   borrow_academy_ship(fitting_id)  -> truthy when accepted, falsy when refused;
 *                                       the result follows as OnAcademyShipBorrowed
 *                                       or OnAcademyShipBorrowFailed
 *   return_academy_ship()            -> the result follows as OnAcademyShipReturned
 *                                       or OnAcademyShipBorrowFailed("no_ship_to_return")
 *   qa_remove_academy_ships(), qa_set_force_incomplete_fitting(bool),
 *   qa_set_force_no_starter_stations(bool)  -> QA staff only
 *
 * Every call is refused while the academyShipsEnabled setting is off, as the
 * client's flag keeps the feature hidden until it is served.
 */

const path = require("path");

const BaseService = require(path.join(__dirname, "../baseService"));
const log = require(path.join(__dirname, "../../utils/logger"));
const { hasStaffAccountRole } = require(path.join(__dirname, "../account/accountRoleProfiles"));
const { buildWrappedObjectPayload } = require(path.join(__dirname, "../../common/machoErrors"));
const runtime = require("./academyShipRuntime");

const STATE_CLASS_NAME = "academyships.common.types.AcademyShipState";

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

// A plain class on the client's marshal whitelist travels as a reduce object: the
// class and the arguments its constructor takes, in order (AcademyShipState(
// current_ship_id, current_ship_type_id, current_fitting_id, location_id)). The
// client's unmarshaller calls the class with them, as it does for an exception
// (machoErrors.buildWrappedObjectPayload). Checked against the client's own
// unmarshaller with the client oracle.
function buildStateObject(state) {
  return buildWrappedObjectPayload(STATE_CLASS_NAME, [
    state.current_ship_id,
    state.current_ship_type_id,
    state.current_fitting_id,
    state.location_id,
  ]);
}

function getSessionCharacterID(session) {
  return toInt(session && (session.characterID || session.charid), 0);
}

function readBooleanArgument(args) {
  const value = args && args.length > 0 ? args[0] : false;
  return value === true || value === 1 || (value && value.type === "bool" && value.value === true);
}

class AcademyShipService extends BaseService {
  constructor() {
    super("academy_ship");
  }

  Handle_get_academy_ship_state(args, session) {
    const characterID = getSessionCharacterID(session);
    if (characterID <= 0 || !runtime.isFeatureEnabled()) {
      return null;
    }
    // A forced lookup failure raises, which the client reads as a failed fetch.
    return buildStateObject(runtime.getAcademyShipState(characterID));
  }

  Handle_borrow_academy_ship(args, session) {
    const fittingID = toInt(args && args[0], 0);
    log.info(`[AcademyShip] borrow_academy_ship(fitting=${fittingID}) char=${getSessionCharacterID(session)}`);
    const result = runtime.borrowAcademyShip(session, fittingID);
    if (!result.accepted) {
      log.info(`[AcademyShip] borrow refused: ${result.reason}`);
      return false;
    }
    if (result.ok) {
      runtime.notify(session, "OnAcademyShipBorrowed", [result.shipID, result.shipTypeID]);
    } else {
      log.warn(`[AcademyShip] borrow failed: ${result.errorKey} (${result.reason || ""})`);
      runtime.notify(session, "OnAcademyShipBorrowFailed", [result.errorKey]);
    }
    return true;
  }

  Handle_return_academy_ship(args, session) {
    log.info(`[AcademyShip] return_academy_ship() char=${getSessionCharacterID(session)}`);
    const result = runtime.returnAcademyShip(session);
    if (!result.accepted) {
      log.info(`[AcademyShip] return refused: ${result.reason}`);
      return false;
    }
    if (result.ok) {
      runtime.notify(session, "OnAcademyShipReturned", []);
    } else {
      runtime.notify(session, "OnAcademyShipBorrowFailed", [result.errorKey]);
    }
    return true;
  }

  Handle_qa_remove_academy_ships(args, session) {
    if (!hasStaffAccountRole(session)) {
      return null;
    }
    runtime.removeBorrowedShipsForQa(session);
    runtime.notify(session, "OnAcademyShipReturned", []);
    return null;
  }

  Handle_qa_set_force_incomplete_fitting(args, session) {
    if (hasStaffAccountRole(session)) {
      runtime.setQaOverride(getSessionCharacterID(session), "forceIncompleteFitting", readBooleanArgument(args));
    }
    return null;
  }

  Handle_qa_set_force_no_starter_stations(args, session) {
    if (hasStaffAccountRole(session)) {
      runtime.setQaOverride(getSessionCharacterID(session), "forceNoStarterStations", readBooleanArgument(args));
    }
    return null;
  }
}

AcademyShipService._testing = { buildStateObject, STATE_CLASS_NAME };

module.exports = AcademyShipService;
