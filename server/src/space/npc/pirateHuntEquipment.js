"use strict";
const path = require("path");
const equipment = require(path.join(__dirname, "npcEquipment"));
const { isModuleOnline } = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const isPoint = definition => ["warpScrambler", "warpDisruptor"].includes(definition?.family);
function fittedPoint(entity, entry) {
  return isPoint(entry.definition) && entity.fittedItems?.some(item =>
    Number(item.itemID) > 0 && item.itemID === entry.moduleItem.itemID && isModuleOnline(item));
}
function points(entity) {
  return equipment.getNpcHostileModules(entity).filter(entry => fittedPoint(entity, entry));
}
function movement(entity, directive) {
  const ranges = points(entity).map(entry => equipment.estimateNpcHostileEffectiveRange(entity, entry.moduleItem))
    .filter(range => range > 0);
  return ranges.length ? { ...directive, movementMode: "orbit",
    orbitDistanceMeters: Math.max(500, Math.min(...ranges) * 0.7) } : directive;
}
module.exports = { points, fittedPoint, isPoint, movement };
