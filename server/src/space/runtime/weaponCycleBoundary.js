"use strict";

const { round6, toFiniteNumber } = require("../../common/numbers");
const { isTurretCycleWeaponFamily } = require("../combat/weaponDogma");
const {
  getEntityRuntimeLoadedCharge,
} = require("./entityDogmaView");
const {
  resolveGroupedWeaponBankContext,
} = require("./groupedWeaponBank");
const {
  buildWeaponSnapshotForEntity,
} = require("./weaponSnapshot");

function refreshWeaponCycleRuntimeState(entity, moduleItem, effectState) {
  const bankContext = resolveGroupedWeaponBankContext(entity, effectState, moduleItem, {
    family: effectState.weaponFamily,
  });
  const primary = bankContext.primaryEntry || { moduleItem };
  const primaryModule = primary.moduleItem || moduleItem;
  const primaryCharge = primary.chargeItem || getEntityRuntimeLoadedCharge(entity, primaryModule);
  const snapshot = buildWeaponSnapshotForEntity(entity, primaryModule, primaryCharge);
  if (!snapshot) {
    // An empty weapon can still reach its existing automatic-reload handler.
    // Leave validation and reload/stop decisions to the weapon cycle owner.
    return { success: true };
  }

  let capNeed = Math.max(0, toFiniteNumber(snapshot.capNeed, 0));
  if (isTurretCycleWeaponFamily(snapshot.family)) {
    const entries = bankContext.contributingEntries;
    if (snapshot.npcCapitalHullDamageAuthority === true) {
      // Native capital banks present one hull attack through multiple barrels.
      // Keep their existing activation capacitor accounting when refreshing it.
      capNeed *= Math.max(1, entries.length);
    } else if (entries.length > 1) {
      capNeed = 0;
      for (const entry of entries) {
        const member = entry.moduleItem === primaryModule
          ? snapshot
          : buildWeaponSnapshotForEntity(entity, entry.moduleItem, entry.chargeItem);
        if (!member) {
          return { success: false, stopReason: "weapon" };
        }
        capNeed += Math.max(0, toFiniteNumber(member.capNeed, 0));
      }
    }
  }

  // The completed cycle keeps the duration it started with. Only the cycle
  // being paid for now reads changed heat, hull modes, ammo and other Dogma.
  // Do not move startedAtMs, nextCycleAtMs or any reload/deactivation deadline.
  effectState.durationMs = Math.max(1, toFiniteNumber(snapshot.durationMs, effectState.durationMs));
  effectState.capNeed = round6(capNeed);
  return { success: true };
}

module.exports = { refreshWeaponCycleRuntimeState };
