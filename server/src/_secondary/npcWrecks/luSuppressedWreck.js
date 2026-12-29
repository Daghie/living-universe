"use strict";

// #56: an LU ship destroyed without a wreck still lists its fit and cargo in the kill report, all of
// it destroyed (nothing drops from a suppressed wreck). A stock NPC lists nothing, as in stock.
// space/shipDestruction.js asks before the ship's rows are removed.

const nativeNpcStore = require("../../space/npc/nativeNpcStore");
const log = require("../../utils/logger");
const { isLuShip } = require("./luShip");

const CARGO_HOLD_FLAG = 5; // itemStore ITEM_FLAGS.CARGO_HOLD
const positiveInt = (value, fallback = 0) => {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
};
const burned = (row, flag, singleton, quantity) => ({ typeID: positiveInt(row.typeID), flag, singleton,
  qtyDropped: 0, qtyDestroyed: quantity, contents: [] });
const hasType = (row) => positiveInt(row && row.typeID) > 0;

function destroyedItems(shipEntity) {
  const entityID = positiveInt(shipEntity.itemID);
  try {
    if (!isLuShip(shipEntity, nativeNpcStore.getNativeEntity(entityID))) return [];
    return [
      ...nativeNpcStore.buildNativeFittedItems(entityID).filter(hasType)
        .map((row) => burned(row, positiveInt(row.flagID), 1, 1)),
      ...nativeNpcStore.buildNativeCargoItems(entityID).filter(hasType)
        .map((row) => burned(row, positiveInt(row.flagID, CARGO_HOLD_FLAG), row.singleton === true ? 1 : 0, positiveInt(row.quantity, 1))),
    ];
  } catch (error) {
    log.warn(`[ShipDestruction] native suppressed wreck ${entityID}: destroyed items unreadable (${error.message})`);
    return [];
  }
}

module.exports = { destroyedItems };
