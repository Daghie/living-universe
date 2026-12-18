"use strict";

/**
 * The rules of Upwell Cargo Deposit: which ship holds may be emptied, which
 * types a structure without a hangar accepts, and where each deposit lands.
 *
 * Sources (client build 3724492):
 * - Holds: `const.cargoHoldsValidForDeliveryService`, checked by
 *   `eve/client/script/ui/structure/dropbox/dropboxController.py`.
 * - Types: the same controller accepts anything for a dockable structure and
 *   only `structures.types.GetAllowedFuelTypeIDs` otherwise.
 * - Destination: see DEPOSIT_DESTINATION_RULES. The client matches the
 *   returned IDs against its own rows, so a deposit moves the whole item and
 *   keeps its ID.
 */

const path = require("path");

const {
  toInt,
  toPositiveInt,
} = require("../../common/numbers");
const {
  ITEM_FLAGS,
} = require(path.join(__dirname, "../inventory/itemStore"));
const { resolveItemByTypeID } = require(path.join(
  __dirname,
  "../inventory/itemTypeRegistry",
));

const TYPE_LIQUID_OZONE = 16273;
const TYPE_COLONY_REAGENT_LAVA = 81143;
const TYPE_UPWELL_AUTO_MOON_MINER = 81826;
const GROUP_FUEL_BLOCK = 1136;

const CARGO_HOLDS_VALID_FOR_DELIVERY_SERVICE = Object.freeze(new Set([
  ITEM_FLAGS.CARGO_HOLD,
  ITEM_FLAGS.SHIP_HANGAR,
  ITEM_FLAGS.SPECIALIZED_FUEL_BAY,
  ITEM_FLAGS.GENERAL_MINING_HOLD,
  ITEM_FLAGS.SPECIALIZED_MINERAL_HOLD,
  ITEM_FLAGS.SPECIALIZED_SALVAGE_HOLD,
  ITEM_FLAGS.SPECIALIZED_SHIP_HOLD,
  ITEM_FLAGS.SPECIALIZED_SMALL_SHIP_HOLD,
  ITEM_FLAGS.SPECIALIZED_MEDIUM_SHIP_HOLD,
  ITEM_FLAGS.SPECIALIZED_LARGE_SHIP_HOLD,
  ITEM_FLAGS.SPECIALIZED_INDUSTRIAL_SHIP_HOLD,
  ITEM_FLAGS.SPECIALIZED_AMMO_HOLD,
  ITEM_FLAGS.SPECIALIZED_COMMAND_CENTER_HOLD,
  ITEM_FLAGS.SPECIALIZED_PLANETARY_COMMODITIES_HOLD,
  ITEM_FLAGS.SPECIALIZED_ASTEROID_HOLD,
  ITEM_FLAGS.SPECIALIZED_GAS_HOLD,
  ITEM_FLAGS.SPECIALIZED_ICE_HOLD,
  ITEM_FLAGS.QUAFE_BAY,
  ITEM_FLAGS.FLEET_HANGAR,
  ITEM_FLAGS.CORPSE_BAY,
  ITEM_FLAGS.BOOSTER_BAY,
  ITEM_FLAGS.SUBSYSTEM_BAY,
  ITEM_FLAGS.MOBILE_DEPOT_HOLD,
  ITEM_FLAGS.COLONY_RESOURCES_HOLD,
  ITEM_FLAGS.EXPEDITION_HOLD,
]));

// One row per kind of structure. `owner` names whose item the deposit becomes.
// A dockable structure takes the deposit into the pilot's own Item Hangar:
// the client's deposit window reads "Drop items here to deposit to your Item
// Hangar" (UI/HangarTransfer/DropHereToTransfer) and confirms with
// ItemsTransferredtoHangar. Anything else feeds the FLEX fuel bay
// (ItemsTransferredtoFuelBay).
const DEPOSIT_DESTINATION_RULES = Object.freeze({
  dockable: Object.freeze({
    owner: "depositor",
    flagID: ITEM_FLAGS.HANGAR,
  }),
  nonDockable: Object.freeze({
    owner: "structureOwner",
    flagID: ITEM_FLAGS.STRUCTURE_FUEL_BAY,
  }),
});

function isDockableStructure(structure) {
  return Boolean(structure && structure.dockable === true);
}

function getDepositDestinationRule(structure) {
  return isDockableStructure(structure)
    ? DEPOSIT_DESTINATION_RULES.dockable
    : DEPOSIT_DESTINATION_RULES.nonDockable;
}

function resolveCargoDepositDestination(structure, characterID) {
  const rule = getDepositDestinationRule(structure);
  const ownerID = rule.owner === "depositor"
    ? characterID
    : toPositiveInt(structure.ownerCorpID || structure.ownerID, characterID);
  return {
    ownerID,
    locationID: structure.structureID,
    flagID: rule.flagID,
  };
}

function isFuelBlockType(typeID) {
  const typeRecord = resolveItemByTypeID(typeID);
  return toPositiveInt(typeRecord && typeRecord.groupID, 0) === GROUP_FUEL_BLOCK;
}

function isAllowedFlexFuelType(typeID, structureTypeID) {
  const normalizedTypeID = toPositiveInt(typeID, 0);
  if (!normalizedTypeID) {
    return false;
  }
  if (isFuelBlockType(normalizedTypeID)) {
    return true;
  }
  if (toPositiveInt(structureTypeID, 0) === TYPE_UPWELL_AUTO_MOON_MINER) {
    return normalizedTypeID === TYPE_COLONY_REAGENT_LAVA;
  }
  return normalizedTypeID === TYPE_LIQUID_OZONE;
}

function isDepositableHold(flagID) {
  return CARGO_HOLDS_VALID_FOR_DELIVERY_SERVICE.has(toInt(flagID, 0));
}

function isDepositableType(typeID, structure) {
  return isDockableStructure(structure) ||
    isAllowedFlexFuelType(typeID, structure && structure.typeID);
}

// Liquid Ozone dropped into a FLEX structure also counts toward its ozone store.
function getFuelCreditQuantity(item, structure, stackQuantity) {
  return !isDockableStructure(structure) &&
    toPositiveInt(item && item.typeID, 0) === TYPE_LIQUID_OZONE
    ? stackQuantity
    : 0;
}

module.exports = {
  CARGO_HOLDS_VALID_FOR_DELIVERY_SERVICE,
  DEPOSIT_DESTINATION_RULES,
  getFuelCreditQuantity,
  isAllowedFlexFuelType,
  isDepositableHold,
  isDepositableType,
  resolveCargoDepositDestination,
};
