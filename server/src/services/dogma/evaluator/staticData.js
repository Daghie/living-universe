"use strict";

// The Dogma graph's static data, read from the runtime's own typeDogma table
// (_local/gameStore/data/typeDogma) and the item type registry, so the graph
// and the current collectors see the same SDE values.

const path = require("path");
const {
  TABLE,
  readStaticTable,
} = require(path.join(__dirname, "../../_shared/referenceData"));
const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../inventory/itemTypeRegistry"));
const {
  getTypeEffectRecords,
} = require(path.join(__dirname, "../../fitting/liveFittingState"));
const { MIGRATED_EFFECT_MODIFIER_INFO } = require("./migratedEffects");

let cached = null;

function getRuntimeDogmaStaticData() {
  if (cached) return cached;
  const root = readStaticTable(TABLE.TYPE_DOGMA) || {};
  const types = root.typesByTypeID || {};
  const attributes = root.attributeTypesByID || {};
  const typeInfo = new Map();
  const typeAttributes = new Map();
  const typeEffects = new Map();
  cached = Object.freeze({
    // The client's item carries the type row's mass, capacity, volume and
    // radius (4, 38, 161, 162) as attributes beside the Dogma ones.
    getTypeAttributes(typeID) {
      if (!typeAttributes.has(typeID)) {
        const type = types[typeID];
        const row = resolveItemByTypeID(typeID) || {};
        const merged = {};
        for (const [attributeID, field] of [[4, "mass"], [38, "capacity"], [161, "volume"], [162, "radius"]]) {
          const value = Number(row[field]);
          if (Number.isFinite(value)) merged[attributeID] = value;
        }
        Object.assign(merged, type && type.attributes ? type.attributes : {});
        typeAttributes.set(typeID, Object.freeze(merged));
      }
      return typeAttributes.get(typeID);
    },
    // The live fit's effect records: SDE rows with repeated rows removed and
    // the rows the client keeps in Python effect classes filled in
    // (CLIENT_PYTHON_EFFECT_MODIFIER_INFO), so both see the same effects, plus
    // the client's migrated Python effects (migratedEffects.js).
    getTypeEffects(typeID) {
      if (!typeEffects.has(typeID)) {
        typeEffects.set(typeID, Object.freeze(getTypeEffectRecords(typeID).map((effect) => {
          const rows = MIGRATED_EFFECT_MODIFIER_INFO[Number(effect.effectID)];
          return rows && (effect.modifierInfo || []).length === 0
            ? Object.freeze({ ...effect, modifierInfo: rows })
            : effect;
        })));
      }
      return typeEffects.get(typeID);
    },
    getTypeInfo(typeID) {
      if (!typeInfo.has(typeID)) {
        const item = resolveItemByTypeID(typeID) || {};
        typeInfo.set(typeID, { groupID: Number(item.groupID) || 0, categoryID: Number(item.categoryID) || 0 });
      }
      return typeInfo.get(typeID);
    },
    getAttributeDefinition(attributeID) {
      return attributes[attributeID] || null;
    },
  });
  return cached;
}

function clearRuntimeDogmaStaticData() {
  cached = null;
}

module.exports = {
  getRuntimeDogmaStaticData,
  clearRuntimeDogmaStaticData,
};
