"use strict";

// The weapons timer of a Living Universe hull, as in TQ: for 60 s after it activates ANY
// offensive module (guns, missiles, drones, tackle, EWAR, neuts) on a player or a player's
// property, the hull cannot jump a gate or dock. Memory-only: nothing is saved, nothing is
// notified, a restart forgets it. Written by crimewatchState at the one choke point every
// offensive activation reports through; read by the pilot logic through modApi.livingWeaponsTimer.
//
// Bound: one number per hull itemID, expired entries swept when the map passes SWEEP_AT and
// dropped on forget(); hulls leaving the scene are covered by the sweep.

const WEAPONS_TIMER_MS = 60_000;
const SWEEP_AT = 2_048;

const untilByItemID = new Map();

function itemIDOf(entity) {
  const id = Math.trunc(Number(entity && entity.itemID));
  return id > 0 ? id : 0;
}

function note(entity, nowMs) {
  const id = itemIDOf(entity);
  if (!id) return 0;
  const until = Number(nowMs) + WEAPONS_TIMER_MS;
  if (untilByItemID.size >= SWEEP_AT && !untilByItemID.has(id)) {
    for (const [key, value] of untilByItemID) {
      if (value <= Number(nowMs)) untilByItemID.delete(key);
    }
  }
  untilByItemID.set(id, Math.max(untilByItemID.get(id) || 0, until));
  return untilByItemID.get(id);
}

function weaponsTimerUntil(entity) {
  return untilByItemID.get(itemIDOf(entity)) || 0;
}

function hasWeaponsTimer(entity, nowMs = Date.now()) {
  return weaponsTimerUntil(entity) > Number(nowMs);
}

function forget(entity) {
  untilByItemID.delete(itemIDOf(entity));
}

function size() {
  return untilByItemID.size;
}

function resetForTests() {
  untilByItemID.clear();
}

module.exports = {
  SWEEP_AT,
  WEAPONS_TIMER_MS,
  forget,
  hasWeaponsTimer,
  note,
  resetForTests,
  size,
  weaponsTimerUntil,
};
