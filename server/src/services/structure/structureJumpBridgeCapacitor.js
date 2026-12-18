"use strict";

/**
 * Ansiblex jump capacitor, as the 24.02 client defines it.
 *
 * What the client fixes (V24.02 packages\jumpbridge and
 * spacecomponents\client\ui\jumpbridge):
 *
 *   - A jump spends the pilot ship's attribute 6364 (baseJumpBridgeCapacitorCost,
 *     GJ) times a zone multiplier. The zone is the light-year distance between
 *     the pilot alliance's capital system and the destination system, cut at 5,
 *     10, 15 and 20 ly, and the five multipliers are the structureJumpBridge
 *     component's zone1Modifier..zone5Modifier (jumpbridge\common\
 *     zone_modifier_util.py). With no capital system the zone is the last one.
 *   - The structure's capacitor is its own dogma capacitor: capacity is
 *     attribute 482 and the recharge time attribute 55 (milliseconds) of the
 *     structure type. The client extrapolates the charge with the usual curve,
 *     (1 + (sqrt(C0 / Cmax) - 1) * e^(-t / tau))^2 * Cmax with tau = recharge / 5,
 *     from the charge the server reports (jumpBridgeContController.py
 *     JumpBridgeValuesAccess.current_charge_value).
 *   - GetJumpBridgeInfo is michelle.GetRemotePark().CallComponentFromClient(
 *     structureID, 'structureJumpBridge', 'GetJumpBridgeInfo'). It returns a
 *     JumpBridgeAuthorizedInfo(valid_ship_type, structure_capacitor) or None,
 *     and None is "No Access" in the panel.
 *   - The ship restriction is the component's restrictionTypeList: a ship whose
 *     type is in the list raises JumpBridgeRestrictedShip. A charge below the cost
 *     is JumpBridgeCapacitorLow with requiredCapacitor in GJ (client dialogs).
 *   - A newly anchored Ansiblex starts with no charge (the client's User Manual).
 *
 * What the client does not say, and stays a "needs a TQ check" item here:
 *   - the exact moment the charge starts at zero (creation of the structure is
 *     used); structures saved before this model exist start full;
 *   - whether the structure's dogma charge attribute and this charge are the
 *     same number (they are kept separate here);
 *   - the exact meaning of valid_ship_type and of the slim item's
 *     component_jumpBridge etag (here: the ship passes the restriction list; the
 *     etag changes with every spend or refund, which is when the panel must
 *     re-read the charge);
 *   - the exact refusal when the pilot is not in the alliance that holds
 *     sovereignty where the jump starts (the client only hides the button);
 *   - the number format of requiredCapacitor in JumpBridgeCapacitorLow.
 */

const path = require("path");

const { toFiniteNumber } = require("../../common/numbers");
const { buildObjectEx1, buildMarshalReal } = require(path.join(__dirname, "../_shared/serviceHelpers"));
const { TABLE, readStaticRows } = require(path.join(__dirname, "../_shared/referenceData"));
const { matchesTypeList } = require(path.join(__dirname, "../inventory/typeListAuthority"));
const { resolveItemByTypeID } = require(path.join(__dirname, "../inventory/itemTypeRegistry"));
const { getTypeAttributeValue } = require(path.join(__dirname, "../fitting/liveFittingState"));
const {
  advancePassiveRechargeRatio,
} = require(path.join(__dirname, "../../space/runtime/passiveDerivedState"));
const { getWallclockNowMs } = require(path.join(__dirname, "../../space/runtime/runtimeClock"));
const worldData = require(path.join(__dirname, "../../space/worldData"));
const database = require(path.join(__dirname, "../../gameStore"));

const JUMP_BRIDGE_COMPONENT_NAME = "structureJumpBridge";
const JUMP_BRIDGE_INFO_METHOD = "GetJumpBridgeInfo";
const JUMP_BRIDGE_AUTHORIZED_INFO_CLASS =
  "jumpbridge.common.jump_bridge_authorized_info.JumpBridgeAuthorizedInfo";
// appConst.LIGHTYEAR in the client. eveuniverse.solar_systems.GetLightYearDistance
// divides by this exact value, so the zone shown to the pilot and the zone the
// server charges agree.
const CLIENT_LIGHTYEAR_METERS = 9460000000000000;
// zone_modifier_util.py ZONE_ONE..ZONE_FOUR; the fifth zone has no upper bound.
const ZONE_UPPER_BOUNDS_LY = Object.freeze([5, 10, 15, 20]);
const ZONE_COUNT = ZONE_UPPER_BOUNDS_LY.length + 1;
// idCheckers mapKnownSpaceSystemMin / Max: GetLightYearDistance only measures
// between known-space systems.
const KNOWN_SPACE_SYSTEM_MIN = 30000000;
const KNOWN_SPACE_SYSTEM_MAX = 30999999;
const MAX_RECEIPTS = 64;
const STRUCTURES_TABLE = "structures";
const EPSILON_GJ = 1e-6;

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = toInt(value, fallback);
  return numeric > 0 ? numeric : fallback;
}

function structureState() {
  return require(path.join(__dirname, "./structureState"));
}

// ---- component rules -------------------------------------------------------------------

/**
 * The structureJumpBridge component of a type, from the installed client
 * definition. Null when the type has none or the row is malformed, so an
 * unauthored type can never be treated as a jump bridge.
 */
function getJumpBridgeComponentAttributes(typeID) {
  const row = readStaticRows(TABLE.CLIENT_JUMP_BRIDGE_COMPONENTS)
    .find((candidate) => Number(candidate && candidate.typeID) === Number(typeID));
  if (!row || !Number.isSafeInteger(row.restrictionTypeList) || row.restrictionTypeList <= 0) {
    return null;
  }
  const zoneModifiers = [1, 2, 3, 4, 5].map((zone) => row[`zone${zone}Modifier`]);
  if (!zoneModifiers.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
    return null;
  }
  return {
    typeID: Number(row.typeID),
    restrictionTypeList: row.restrictionTypeList,
    zoneModifiers,
  };
}

/** True when the ship type is on the component's restriction list (it may not jump). */
function isShipTypeRestricted(shipTypeID, restrictionTypeList) {
  const typeID = toPositiveInt(shipTypeID, 0);
  if (!typeID) {
    // validation_rules.validate_ship_type: no type is not a valid ship.
    return true;
  }
  return matchesTypeList({ typeID }, restrictionTypeList);
}

// ---- zone and cost ---------------------------------------------------------------------

function isKnownSpaceSystem(solarSystemID) {
  const id = toInt(solarSystemID, 0);
  return id >= KNOWN_SPACE_SYSTEM_MIN && id <= KNOWN_SPACE_SYSTEM_MAX;
}

/** eveuniverse.solar_systems.GetLightYearDistance; null where the client raises AttributeError. */
function getClientLightYearDistance(fromSolarSystemID, toSolarSystemID) {
  if (!isKnownSpaceSystem(fromSolarSystemID) || !isKnownSpaceSystem(toSolarSystemID)) {
    return null;
  }
  const from = worldData.getSolarSystemByID(fromSolarSystemID);
  const to = worldData.getSolarSystemByID(toSolarSystemID);
  if (!from || !to || !from.position || !to.position) {
    return null;
  }
  const dx = toFiniteNumber(to.position.x, 0) - toFiniteNumber(from.position.x, 0);
  const dy = toFiniteNumber(to.position.y, 0) - toFiniteNumber(from.position.y, 0);
  const dz = toFiniteNumber(to.position.z, 0) - toFiniteNumber(from.position.z, 0);
  return Math.sqrt((dx * dx) + (dy * dy) + (dz * dz)) / CLIENT_LIGHTYEAR_METERS;
}

function getZoneIndexFromLightYears(lightYears) {
  for (let index = 0; index < ZONE_UPPER_BOUNDS_LY.length; index += 1) {
    if (lightYears <= ZONE_UPPER_BOUNDS_LY[index]) {
      return index;
    }
  }
  return ZONE_UPPER_BOUNDS_LY.length;
}

/**
 * zone_modifier_util.GetCapacitorZoneModifierAndIdx. Returns null where the
 * client raises (a system it cannot measure), so the caller refuses the jump.
 */
function getCapacitorZoneModifierAndIdx(capitalSolarSystemID, destinationSolarSystemID, zoneMultipliers) {
  let zoneIndex = ZONE_COUNT - 1;
  let lightYears = null;
  if (toPositiveInt(capitalSolarSystemID, 0)) {
    lightYears = getClientLightYearDistance(destinationSolarSystemID, capitalSolarSystemID);
    if (lightYears === null) {
      return null;
    }
    zoneIndex = getZoneIndexFromLightYears(lightYears);
  }
  const multiplier = zoneMultipliers[zoneIndex];
  if (!Number.isFinite(multiplier)) {
    return null;
  }
  return { multiplier, zoneIndex, lightYears };
}

/** Attribute 6364 of the ship type, in GJ. A hull without it costs nothing (the dogma default is 0). */
function getShipBaseCapacitorCost(shipTypeID) {
  return Math.max(0, toFiniteNumber(getTypeAttributeValue(shipTypeID, "baseJumpBridgeCapacitorCost"), 0));
}

function getAllianceCapitalSystemID(allianceID) {
  const numericAllianceID = toPositiveInt(allianceID, 0);
  if (!numericAllianceID) {
    return null;
  }
  const info = require(path.join(__dirname, "../sovereignty/sovState")).getAllianceCapitalInfo(numericAllianceID);
  return toPositiveInt(info && info.currentCapitalSystem, 0) || null;
}

/**
 * The capacitor a jump costs: ship base cost times the destination's zone
 * multiplier. Null when the zone cannot be worked out.
 */
function calculateJumpCapacitorCost(options = {}) {
  const attributes = options.componentAttributes;
  if (!attributes) {
    return null;
  }
  const capitalSolarSystemID = options.capitalSolarSystemID !== undefined
    ? options.capitalSolarSystemID
    : getAllianceCapitalSystemID(options.allianceID);
  const zone = getCapacitorZoneModifierAndIdx(
    capitalSolarSystemID,
    options.destinationSolarSystemID,
    attributes.zoneModifiers,
  );
  if (!zone) {
    return null;
  }
  const baseCostGJ = getShipBaseCapacitorCost(options.shipTypeID);
  return {
    costGJ: baseCostGJ * zone.multiplier,
    baseCostGJ,
    multiplier: zone.multiplier,
    zoneIndex: zone.zoneIndex,
    lightYears: zone.lightYears,
    capitalSolarSystemID: toPositiveInt(capitalSolarSystemID, 0) || null,
  };
}

// ---- the structure's capacitor ---------------------------------------------------------

/** Capacity (GJ) and recharge time (ms) of the structure's type. */
function getCapacitorModel(structure) {
  const typeID = toPositiveInt(structure && structure.typeID, 0);
  const capacityGJ = Math.max(
    0,
    toFiniteNumber(structure && structure.capacitorCapacity, 0) ||
      toFiniteNumber(getTypeAttributeValue(typeID, "capacitorCapacity"), 0),
  );
  const rechargeMs = Math.max(0, toFiniteNumber(getTypeAttributeValue(typeID, "rechargeRate"), 0));
  return { capacityGJ, rechargeMs };
}

/**
 * Charge now. A structure with no saved state predates this model and counts as
 * full; one with a saved state recharges from it on the curve the client uses.
 */
function getCapacitorCharge(structure, nowMs = getWallclockNowMs()) {
  const { capacityGJ, rechargeMs } = getCapacitorModel(structure);
  const state = structureState().normalizeJumpBridgeCapacitorState(structure && structure.jumpBridgeCapacitor);
  if (!state) {
    return { chargeGJ: capacityGJ, capacityGJ, etag: 0, hasState: false, receipts: [] };
  }
  if (capacityGJ <= 0) {
    return { chargeGJ: 0, capacityGJ, etag: state.etag, hasState: true, receipts: state.receipts };
  }
  const startRatio = Math.min(1, state.chargeGJ / capacityGJ);
  const ratio = advancePassiveRechargeRatio(
    startRatio,
    Math.max(0, (toFiniteNumber(nowMs, state.atMs) - state.atMs) / 1000),
    rechargeMs / 1000,
  );
  return {
    chargeGJ: ratio * capacityGJ,
    capacityGJ,
    etag: state.etag,
    hasState: true,
    receipts: state.receipts,
  };
}

function flushStructures() {
  const result = database.flushTableSync(STRUCTURES_TABLE);
  return Boolean(result && result.success);
}

/**
 * Take the charge a jump costs. One operation spends once: a replay of the same
 * operationID is a success that changes nothing, so a restart between the spend
 * and the settlement's next step cannot charge twice.
 */
function spendJumpBridgeCapacitor(structureID, operationID, costGJ) {
  const key = String(operationID || "").trim();
  const cost = Math.max(0, toFiniteNumber(costGJ, 0));
  if (!key || !(cost > 0)) {
    return { success: false, errorMsg: "JUMP_BRIDGE_CAPACITOR_SPEND_INVALID" };
  }
  const nowMs = getWallclockNowMs();
  let outcome = null;
  const result = structureState().updateStructureRecord(structureID, (record) => {
    const current = getCapacitorCharge(record, nowMs);
    const existing = current.receipts.find((receipt) => receipt.operationID === key);
    if (existing) {
      outcome = Math.abs(existing.costGJ - cost) > EPSILON_GJ
        ? { error: "IDEMPOTENCY_KEY_REUSED" }
        : { duplicate: true };
      return record;
    }
    if (current.chargeGJ + EPSILON_GJ < cost) {
      outcome = { error: "CAPACITOR_LOW", availableGJ: current.chargeGJ };
      return record;
    }
    outcome = { spent: true };
    return {
      ...record,
      jumpBridgeCapacitor: {
        chargeGJ: Math.max(0, current.chargeGJ - cost),
        atMs: nowMs,
        etag: current.etag + 1,
        receipts: [...current.receipts, { operationID: key, costGJ: cost, state: "spent" }].slice(-MAX_RECEIPTS),
      },
    };
  });
  if (!result || result.success !== true) {
    return result || { success: false, errorMsg: "STRUCTURE_NOT_FOUND" };
  }
  if (outcome.error) {
    return { success: false, errorMsg: outcome.error, availableGJ: outcome.availableGJ };
  }
  return flushStructures()
    ? { success: true, duplicate: Boolean(outcome.duplicate) }
    : { success: false, ambiguous: true, errorMsg: "JUMP_BRIDGE_CAPACITOR_FLUSH_FAILED" };
}

/**
 * Give back a spend that never became a jump. A refund of an operation with no
 * spend, or already refunded, changes nothing.
 */
function refundJumpBridgeCapacitor(structureID, operationID) {
  const key = String(operationID || "").trim();
  if (!key) {
    return { success: false, errorMsg: "JUMP_BRIDGE_CAPACITOR_REFUND_INVALID" };
  }
  const nowMs = getWallclockNowMs();
  let refunded = false;
  const result = structureState().updateStructureRecord(structureID, (record) => {
    const current = getCapacitorCharge(record, nowMs);
    const index = current.receipts.findIndex((receipt) => receipt.operationID === key);
    if (index < 0 || current.receipts[index].state !== "spent") {
      return record;
    }
    refunded = true;
    const receipts = current.receipts.map((receipt) => ({ ...receipt }));
    receipts[index].state = "refunded";
    return {
      ...record,
      jumpBridgeCapacitor: {
        chargeGJ: Math.min(current.capacityGJ, current.chargeGJ + receipts[index].costGJ),
        atMs: nowMs,
        etag: current.etag + 1,
        receipts,
      },
    };
  });
  if (!result || result.success !== true) {
    // A structure that is gone has no capacitor left to give back to.
    return result && result.errorMsg === "STRUCTURE_NOT_FOUND"
      ? { success: true, refunded: false }
      : result || { success: false, errorMsg: "STRUCTURE_NOT_FOUND" };
  }
  return refunded && !flushStructures()
    ? { success: false, ambiguous: true, errorMsg: "JUMP_BRIDGE_CAPACITOR_FLUSH_FAILED" }
    : { success: true, refunded };
}

// ---- who may use it --------------------------------------------------------------------

/**
 * jumpBridgeContController.has_correct_alliance_membership: the pilot is in the
 * alliance that holds sovereignty in the system the jump starts in.
 */
function isPilotInSovereigntyAlliance(session, solarSystemID) {
  const allianceID = toPositiveInt(session && (session.allianceID || session.allianceid), 0);
  if (!allianceID) {
    return false;
  }
  const claim = require(path.join(__dirname, "../sovereignty/sovState")).getSystemSovClaim(solarSystemID);
  return Boolean(claim) && toPositiveInt(claim.allianceID, 0) === allianceID;
}

// ---- GetJumpBridgeInfo -----------------------------------------------------------------

function buildJumpBridgeAuthorizedInfo(validShipType, structureCapacitorGJ) {
  // The client's constructor stamps sim_timestamp itself when it rebuilds the
  // object from these two arguments. The charge is sent as a float: the client
  // divides it by the type's float capacity and feeds it to math.sqrt.
  return buildObjectEx1(JUMP_BRIDGE_AUTHORIZED_INFO_CLASS, [
    Boolean(validShipType),
    buildMarshalReal(structureCapacitorGJ, 0),
  ]);
}

/**
 * The reply to CallComponentFromClient(structureID, 'structureJumpBridge',
 * 'GetJumpBridgeInfo'). None (null) is the panel's "No Access".
 */
function getJumpBridgeInfoForSession(session, structureID, options = {}) {
  const structure = structureState().getStructureByID(toPositiveInt(structureID, 0), { refresh: false });
  if (
    !structure || structure.destroyedAt ||
    !getJumpBridgeComponentAttributes(structure.typeID) ||
    getSessionSolarSystemID(session) !== toPositiveInt(structure.solarSystemID, 0) ||
    !isPilotInSovereigntyAlliance(session, structure.solarSystemID)
  ) {
    return null;
  }
  const attributes = getJumpBridgeComponentAttributes(structure.typeID);
  const shipTypeID = toPositiveInt(
    options.shipTypeID !== undefined ? options.shipTypeID : getPilotShipTypeID(session),
    0,
  );
  const { chargeGJ } = getCapacitorCharge(structure, options.nowMs);
  return buildJumpBridgeAuthorizedInfo(
    shipTypeID > 0 && !isShipTypeRestricted(shipTypeID, attributes.restrictionTypeList),
    chargeGJ,
  );
}

function getSessionSolarSystemID(session) {
  return toPositiveInt(
    session && ((session._space && session._space.systemID) || session.solarsystemid2 || session.solarsystemid),
    0,
  );
}

function getPilotShipTypeID(session) {
  const ship = require(path.join(__dirname, "../character/characterState"))
    .getActiveShipRecord(toPositiveInt(session && session.characterID, 0));
  return toPositiveInt(ship && ship.typeID, 0);
}

function getShipTypeName(shipTypeID) {
  const record = resolveItemByTypeID(toPositiveInt(shipTypeID, 0));
  return String(record && record.name || shipTypeID);
}

module.exports = {
  CLIENT_LIGHTYEAR_METERS,
  JUMP_BRIDGE_AUTHORIZED_INFO_CLASS,
  JUMP_BRIDGE_COMPONENT_NAME,
  JUMP_BRIDGE_INFO_METHOD,
  ZONE_COUNT,
  ZONE_UPPER_BOUNDS_LY,
  buildJumpBridgeAuthorizedInfo,
  calculateJumpCapacitorCost,
  getCapacitorCharge,
  getCapacitorModel,
  getCapacitorZoneModifierAndIdx,
  getClientLightYearDistance,
  getJumpBridgeComponentAttributes,
  getJumpBridgeInfoForSession,
  getShipBaseCapacitorCost,
  getSessionSolarSystemID,
  getShipTypeName,
  isPilotInSovereigntyAlliance,
  isShipTypeRestricted,
  refundJumpBridgeCapacitor,
  spendJumpBridgeCapacitor,
};
