"use strict";

function deliverMonthlyItem(characterID, rewardID, item, redeemAtCurrentLocation) {
  const inventory = require("../inventory/itemStore");
  const receiptKey = `daily-goal-reward:monthly:${characterID}:${rewardID}:item`;
  // Check the receipt before resolving the destination. The pilot may have moved
  // after delivery but before the milestone's claimed state was persisted.
  const received = inventory.getIdempotentGrantReceipt(receiptKey, {
    requireDurable: true,
    reconcileWriteRefusal: true,
  });
  if (!received.success || received.found) return received;

  const sessions = require("../chat/sessionRegistry");
  const characters = require("../character/characterState");
  const homeStation = require("../character/homeStationService");
  const worldData = require("../../space/worldData");
  const session = sessions.findSessionByCharacterID(characterID);
  const character = characters.getCharacterRecord(characterID);
  const locationID = !character ? 0 : redeemAtCurrentLocation
    ? homeStation.resolveDockedStationID(session, session ? undefined : character)
    : homeStation.resolveHomeStation(session, [characterID]).station.stationID;
  if (!locationID || (!worldData.getStationByID(locationID) && !worldData.getStructureByID(locationID))) {
    return { success: false, errorMsg: "DAILY_ITEM_DESTINATION_UNAVAILABLE" };
  }
  const result = inventory.grantItemsToOwnerLocationIdempotent(
    characterID, locationID, inventory.ITEM_FLAGS.HANGAR,
    [{ itemType: item.typeID, quantity: item.quantity }],
    { receiptKey },
  );
  if (result.success && !result.duplicate) {
    for (const target of sessions.getSessions()) {
      if (Number(target.characterID || target.charid) === characterID) {
        characters.emitItemsChangedBatchForSession(target, result.data.changes);
      }
    }
  }
  return result;
}

module.exports = { deliverMonthlyItem };
