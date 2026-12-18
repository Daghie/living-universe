"use strict";

// The yielded item, rather than an asteroid's visual type, owns crystal rights.
// Both scene and virtual cycles call this with the same type-list authority.
function isCrystalTargetCompatibleWithYield(snapshot, state, matchesTypeList) {
  if (!snapshot || !state) return false;
  if (!(Number(snapshot.chargeTypeID) > 0)) return true;
  const listID = Number(snapshot.crystalTargetTypeListID);
  const typeID = Number(state.yieldTypeID);
  return listID > 0 && typeID > 0 && state.yieldKind === "ore" &&
    matchesTypeList({ typeID }, listID);
}

module.exports = { isCrystalTargetCompatibleWithYield };
