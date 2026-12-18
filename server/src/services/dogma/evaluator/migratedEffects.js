"use strict";

// Effects the SDE ships without modifierInfo because the client implements
// them as Python classes. Each row is transcribed from
// tools/ClientCodeGrabber/Latest/eve/common/script/dogma/pythonEffects/
// migratedeffects.py (build 3396210). Their Start adds one modifier whose
// required skill is the effect's own item type (env.itemTypeID); the graph
// resolves skillTypeID "self" to the source item's type.
//
// Attribute IDs from dogma/const.py: damageMultiplierBonus 292, emDamage 114,
// explosiveDamage 116, kineticDamage 117, thermalDamage 118,
// damageMultiplier 64, rofBonus 293, rateOfFire 51. PostPercent is 6.

const ownerRow = (modifiedAttributeID) => Object.freeze({
  domain: "charID", func: "OwnerRequiredSkillModifier", skillTypeID: "self",
  modifiedAttributeID, operation: 6, modifyingAttributeID: 292,
});

// Fitting effects, also Python classes with no SDE rows:
//   eve/common/script/dogma/online.py OnlineEffect: cpuLoad (49) += cpu (50),
//     powerLoad (15) += power (30), on the ship
//   eve/common/script/dogma/fitting.py LauncherFittedEffect, TurretFittedEffect,
//     UpgradeFittedEffect: launcherSlotsLeft (101) / turretSlotsLeft (102) /
//     upgradeSlotsLeft (1154) -= slots (47); upgradeLoad (1152) += upgradeCost (1153)
//   eve/common/script/dogma/slotModifier.py SlotModifier (3774): hiSlots (14) /
//     medSlots (13) / lowSlots (12) += hi/med/lowSlotModifier (1374/1375/1376)
//   eve/common/script/dogma/hardPointModifierEffect.py HardpointModifierEffect
//     (3773): launcherSlotsLeft (101) += 1369, turretSlotsLeft (102) += 1368
// The rest of baseEffectCompiler.GetPythonEffects (armor repair, shield
// boosting, passive targeting, subsystem and service slot fitting) changes no
// attributes.
const shipRow = (operation, modifiedAttributeID, modifyingAttributeID) => Object.freeze({
  domain: "shipID", func: "ItemModifier", modifiedAttributeID, operation, modifyingAttributeID,
});

const MIGRATED_EFFECT_MODIFIER_INFO = Object.freeze({
  16: Object.freeze([shipRow(2, 49, 50), shipRow(2, 15, 30)]), // OnlineEffect
  40: Object.freeze([shipRow(3, 101, 47)]), // LauncherFittedEffect
  42: Object.freeze([shipRow(3, 102, 47)]), // TurretFittedEffect
  2663: Object.freeze([shipRow(3, 1154, 47), shipRow(2, 1152, 1153)]), // UpgradeFittedEffect
  3773: Object.freeze([shipRow(2, 101, 1369), shipRow(2, 102, 1368)]), // HardpointModifierEffect
  3774: Object.freeze([shipRow(2, 14, 1374), shipRow(2, 13, 1375), shipRow(2, 12, 1376)]), // SlotModifier
  660: Object.freeze([ownerRow(114)]), // MissileEMDmgBonus
  661: Object.freeze([ownerRow(116)]), // MissileExplosiveDmgBonus
  662: Object.freeze([ownerRow(118)]), // MissileThermalDmgBonus
  668: Object.freeze([ownerRow(117)]), // MissileKineticDmgBonus2
  1730: Object.freeze([ownerRow(64)]), // DroneDmgBonus
  1851: Object.freeze([Object.freeze({ // SelfRof
    domain: "shipID", func: "LocationRequiredSkillModifier", skillTypeID: "self",
    modifiedAttributeID: 51, operation: 6, modifyingAttributeID: 293,
  })]),
});

module.exports = { MIGRATED_EFFECT_MODIFIER_INFO };
