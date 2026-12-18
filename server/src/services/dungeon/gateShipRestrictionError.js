"use strict";

const { throwWrappedUserError } = require("../../common/machoErrors");
const { listShipTypeIDs, resolveItemByTypeID } = require("../inventory/itemTypeRegistry");

function throwGateShipRestrictionError(shipTypeID, isAllowed) {
  const allowedHullNames = listShipTypeIDs()
    .map(({ typeID }) => resolveItemByTypeID(typeID))
    .filter((type) => type?.published === true && isAllowed(type))
    .map((type) => type.name)
    .sort((left, right) => left.localeCompare(right, "en"));

  throwWrappedUserError("DunShipCannotWarp", {
    ship: shipTypeID,
    whitelist: allowedHullNames.join(", ") || "No ships",
  });
}

module.exports = { throwGateShipRestrictionError };
