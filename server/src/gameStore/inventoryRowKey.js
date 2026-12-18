"use strict";

function isInventoryItemKey(value) {
  const itemID = Number(value);
  return Number.isSafeInteger(itemID) && itemID > 0 && String(itemID) === String(value);
}

module.exports = { isInventoryItemKey };
