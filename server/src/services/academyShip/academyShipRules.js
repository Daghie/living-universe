"use strict";

/**
 * AIR Academy ship rules shared by fitting, charge loading, skill requirements,
 * repackaging, ejection and the exit checks.
 *
 * The client (build 3693310, 24.02) defines every rule here in code the server
 * must also honour:
 *   - eve/common/script/sys/idCheckers.py: is_academy_type reads type list 992
 *     (academyships/common/const.py ACADEMY_TYPE_LIST_ID); is_academy_ship_type
 *     adds the ship category; is_academy_space is starter space or Abyssal space.
 *   - eve/common/script/dogma/baseDogmaStaticSvc.py CanFitModuleToShipTypeOrGroup:
 *     an academy module fits only an academy ship.
 *   - dogma/ammoloadingUtils.py can_load_charge_into_module: an academy charge
 *     loads only into an academy module.
 *   - dogma/required_skills.py get_modifier_skills: an academy type has no
 *     required skills (it is absent from requiredSkillsForTypes) but its modifier
 *     skills are its own requiredSkill1..6 attributes, whatever their level.
 *   - repackaging/__init__.py CanRepackageType and menucheckers/celestialCheckers.py
 *     OfferEjectFromShip: an academy item is not repackaged and an academy ship
 *     does not offer eject.
 *
 * The exit declines (travel, undock, warp, eject, drone) are client-defined only
 * as far as the reasons and the dialogs; where the server declines is "needs a
 * TQ check" and documented at each call site.
 *
 * Reads only the client type list and the type registry, so the fitting and
 * inventory code can require it without a cycle.
 */

const path = require("path");

const { matchesTypeList } = require(path.join(__dirname, "../inventory/typeListAuthority"));
const { resolveItemByTypeID } = require(path.join(__dirname, "../inventory/itemTypeRegistry"));

// academyships/common/const.py
const ACADEMY_TYPE_LIST_ID = 992;
const FEATURE_FLAG_KEY = "academy_ships_enabled";
const TUTORIAL_FEATURE_FLAG_KEY = "academy_ships_tutorial_enabled";
// dogma/const.py
const ATTRIBUTE_AIR_ACADEMY_ITEM = 6325;
const ATTRIBUTE_EQUIVALENT_STANDARD_ITEM = 6326;
// inventorycommon/const.py regionExordium; mapAbyssalSystemMin / Max.
const REGION_EXORDIUM = 10001004;
const ABYSSAL_SYSTEM_MIN = 32000000;
const ABYSSAL_SYSTEM_MAX = 32999999;
const SHIP_CATEGORY_ID = 6;
const DRONE_CATEGORY_ID = 18;

// eve_public.academy.ships.api.DeclinedReason
const DECLINED_REASON = Object.freeze({
  UNSPECIFIED: 0,
  TRAVEL: 1,
  UNDOCK: 2,
  WARP: 3,
  EJECT: 4,
  DRONE: 5,
});

// academyships/common/const.py ERROR_*
const BORROW_ERROR = Object.freeze({
  GRANT_FAILED: "grant_failed",
  NO_SHIP_TO_RETURN: "no_ship_to_return",
  REQUEST_REFUSED: "request_refused",
});

const academyTypeCache = new Map();

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function clearAcademyShipRuleCache() {
  academyTypeCache.clear();
}

// idCheckers.is_academy_type
function isAcademyType(typeID) {
  const numericTypeID = toInt(typeID, 0);
  if (numericTypeID <= 0) {
    return false;
  }
  let answer = academyTypeCache.get(numericTypeID);
  if (answer === undefined) {
    answer = matchesTypeList({ typeID: numericTypeID }, ACADEMY_TYPE_LIST_ID);
    academyTypeCache.set(numericTypeID, answer);
  }
  return answer;
}

// idCheckers.is_academy_ship_type
function isAcademyShipType(typeID) {
  if (!isAcademyType(typeID)) {
    return false;
  }
  const type = resolveItemByTypeID(toInt(typeID, 0));
  return toInt(type && type.categoryID, 0) === SHIP_CATEGORY_ID;
}

function isAcademyDroneType(typeID) {
  if (!isAcademyType(typeID)) {
    return false;
  }
  const type = resolveItemByTypeID(toInt(typeID, 0));
  return toInt(type && type.categoryID, 0) === DRONE_CATEGORY_ID;
}

// baseDogmaStaticSvc.CanFitModuleToShipTypeOrGroup, the academy line only.
function canFitModuleToShipType(moduleTypeID, shipTypeID) {
  return !(isAcademyType(moduleTypeID) && !isAcademyShipType(shipTypeID));
}

// ammoloadingUtils.can_load_charge_into_module
function canLoadChargeIntoModule(chargeTypeID, moduleTypeID) {
  return !isAcademyType(chargeTypeID) || isAcademyType(moduleTypeID);
}

// An academy type is absent from requiredSkillsForTypes: fitting, onlining and
// boarding ask nothing of the pilot (panelSkills.py shows "no skills required").
// Its requiredSkillN attributes are still there, at level 0, and they alone name
// the skills whose bonuses reach it (required_skills.get_modifier_skills): the
// dogma graph reads those attributes whatever their level, so nothing else is
// needed for that half.
function hasNoRequiredSkills(typeID) {
  return isAcademyType(typeID);
}

// repackaging.CanRepackageType, the academy line only.
function canRepackageType(typeID) {
  return !isAcademyType(typeID);
}

// celestialCheckers.OfferEjectFromShip: IsAcademyShip returns False.
function canEjectFromShipType(shipTypeID) {
  return !isAcademyShipType(shipTypeID);
}

// idCheckers.is_academy_space: starter space or Abyssal space. `regionID` is the
// system's region; the caller resolves it from the map.
function isAcademySpace(solarSystemID, regionID) {
  const systemID = toInt(solarSystemID, 0);
  if (systemID <= 0) {
    return false;
  }
  if (systemID >= ABYSSAL_SYSTEM_MIN && systemID <= ABYSSAL_SYSTEM_MAX) {
    return true;
  }
  return toInt(regionID, 0) === REGION_EXORDIUM;
}

module.exports = {
  ABYSSAL_SYSTEM_MAX,
  ABYSSAL_SYSTEM_MIN,
  ACADEMY_TYPE_LIST_ID,
  ATTRIBUTE_AIR_ACADEMY_ITEM,
  ATTRIBUTE_EQUIVALENT_STANDARD_ITEM,
  BORROW_ERROR,
  DECLINED_REASON,
  FEATURE_FLAG_KEY,
  REGION_EXORDIUM,
  TUTORIAL_FEATURE_FLAG_KEY,
  canEjectFromShipType,
  canFitModuleToShipType,
  canLoadChargeIntoModule,
  canRepackageType,
  clearAcademyShipRuleCache,
  hasNoRequiredSkills,
  isAcademyDroneType,
  isAcademyShipType,
  isAcademySpace,
  isAcademyType,
};
