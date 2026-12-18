"use strict";

// Keep the existing ore ordering, skipping only units that cannot fit this
// miner's remaining hold. The caller already visits this list once per cycle.
function createMiningRemainderTarget({ compatible }) {
  return function select(snapshot, mineables, availableVolume) {
    let capacityBlocked = false;
    const target = mineables.find(state => {
      if (!(state.remainingQuantity > 0) || !compatible(snapshot, state)) return false;
      // Match the native cycle's floor(availableVolume / unitVolume). Rounding
      // up here can choose a zero-yield target and hide a smaller fitting ore.
      if (Number(state.unitVolume) > availableVolume) {
        capacityBlocked = true;
        return false;
      }
      return true;
    });
    return { target, capacityBlocked };
  };
}
module.exports = { createMiningRemainderTarget };
