"use strict";

// A wreck that proves a corp operation's kill hands that proof over before it goes. Salvaging moves
// the wreck's loot first, and those unsaved item rows would refuse a hand-over asked for later, so
// salvagerRuntime.js prepares before it touches anything and removes with that same preparation.
// Any other wreck: stock's removal.

const nativeNpcStore = require("../../space/npc/nativeNpcStore");

let prepared = null; // of the one salvage running now; the whole completion is synchronous

function prepare(targetEntity) {
  prepared = null;
  if (targetEntity?.nativeNpcWreck !== true) return { success: true };
  const ready = nativeNpcStore.prepareNativeWreckRemoval(targetEntity.itemID);
  if (ready.success && ready.remove) prepared = { wreckID: Number(targetEntity.itemID), remove: ready.remove };
  return ready;
}

function remove(wreckID) {
  const ready = prepared && prepared.wreckID === Number(wreckID) ? prepared : null;
  prepared = null;
  return ready ? ready.remove() : nativeNpcStore.removeNativeWreck(wreckID);
}

module.exports = { prepare, remove };
