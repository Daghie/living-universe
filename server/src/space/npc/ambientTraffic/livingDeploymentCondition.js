"use strict";

const clone = value => JSON.parse(JSON.stringify(value));

// Native entities are projections. Save their condition and magazines before
// deleting that projection, then restore them before broadcasting another one.
function capture(actor, entity, nativeStore) {
  if (!entity || !actor.stockReservationID) return;
  const modules = nativeStore.listNativeModulesForEntity(entity.itemID);
  const flags = new Map(modules.map(module => [module.moduleID, module.flagID]));
  actor.shipCondition = clone(entity.conditionState || {});
  actor.shipEquipment = {
    snapshotID: `${entity.itemID}:${Date.now()}`,
    modules: modules.map(module => ({ flagID: module.flagID, typeID: module.typeID, moduleState: clone(module.moduleState || {}) })),
    charges: nativeStore.listNativeCargoForEntity(entity.itemID)
      .filter(item => flags.has(item.moduleID))
      .map(item => ({ flagID: flags.get(item.moduleID), typeID: item.typeID, quantity: Number(item.quantity) || 0 })),
  };
}

function restore(actor, entity, nativeStore) {
  if (!actor.shipCondition) return;
  entity.conditionState = clone(actor.shipCondition);
  const stored = nativeStore.getNativeEntity(entity.itemID);
  if (stored) nativeStore.upsertNativeEntity({ ...stored, conditionState: clone(actor.shipCondition) }, { transient: true });
  const modules = nativeStore.listNativeModulesForEntity(entity.itemID);
  const flags = new Map(modules.map(module => [module.moduleID, module.flagID]));
  for (const module of modules) {
    const old = actor.shipEquipment?.modules.find(item => item.flagID === module.flagID && item.typeID === module.typeID);
    if (old) nativeStore.upsertNativeModule({ ...module, moduleState: clone(old.moduleState) }, { transient: true });
  }
  for (const charge of nativeStore.listNativeCargoForEntity(entity.itemID)) {
    if (!flags.has(charge.moduleID)) continue;
    const old = actor.shipEquipment?.charges.find(item => item.flagID === flags.get(charge.moduleID) && item.typeID === charge.typeID);
    nativeStore.upsertNativeCargo({ ...charge, quantity: old ? old.quantity : 0 }, { transient: true });
  }
}

function damaged(actor) {
  const condition = actor.shipCondition || {};
  return Number(condition.damage || 0) > 0 || Number(condition.armorDamage || 0) > 0 ||
    (actor.shipEquipment?.modules || []).some(module => Number(module.moduleState.damage || 0) > 0);
}

function remainingItems(actor) {
  return [
    { typeID: Number(actor.shipTypeID), quantity: 1 },
    ...(actor.shipEquipment?.modules || []).map(item => ({ typeID: item.typeID, quantity: 1 })),
    ...(actor.shipEquipment?.charges || []).filter(item => item.quantity > 0),
    ...(actor.remainingDroneBay || actor.droneBay || []).filter(item => item.quantity > 0),
  ];
}

function droneBay(actor) {
  return actor?.remainingDroneBay || actor?.droneBay || [];
}

function reconcileDrones(actor, getEntity) {
  for (const [id, typeID] of Object.entries(actor.launchedDroneTypes || {})) {
    if (getEntity(Number(id))) continue;
    actor.remainingDroneBay ||= clone(actor.droneBay || []);
    const stack = actor.remainingDroneBay.find(item => Number(item.typeID) === Number(typeID));
    if (stack) stack.quantity = Math.max(0, stack.quantity - 1);
    delete actor.launchedDroneTypes[id];
  }
}

function recordLaunchedDrones(actor, getEntity) {
  actor.remainingDroneBay ||= clone(actor.droneBay || []);
  actor.launchedDroneTypes = {};
  for (const id of actor.liveDroneEntityIDs || []) {
    const entity = getEntity(id);
    if (entity) actor.launchedDroneTypes[id] = Number(entity.typeID);
  }
}

module.exports = { capture, restore, damaged, remainingItems, droneBay, reconcileDrones, recordLaunchedDrones };
