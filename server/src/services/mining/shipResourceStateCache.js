"use strict";

const { getActiveBoosters } = require("../dogma/implants/activeImplantModifiers");

// Adapted from ciefa/evejs-ciefa-fork 98d7ca1fa1484b0a2bb0f825d0d86218fc1f5fdf.
// Keep one fitting result per live Ball. Weak keys release retired ships rather
// than retaining every inventory revision or every ship ever seen by a process.
let entries = new WeakMap();
let hits = 0;
let builds = 0;
let bypasses = 0;
const VOLATILE_SHIP_FIELDS = new Set([
  "conditionState", "spaceState", "inventoryCustodyRevision",
]);
const ROW_METADATA_FIELDS = new Set(["inventoryCustodyRevision"]);

function gameplayRow(row, ignored = ROW_METADATA_FIELDS) {
  return Object.fromEntries(Object.entries(row || {}).filter(([key]) => !ignored.has(key)));
}

function getShipResourceState(entity, inputs, build) {
  const {
    characterID, shipItem, fittedItems, hiddenModifierItems, skillMap, characterRecord,
  } = inputs;
  if (!entity || typeof entity !== "object") {
    bypasses += 1;
    return build();
  }
  const key = JSON.stringify([
    characterID,
    gameplayRow(shipItem, VOLATILE_SHIP_FIELDS),
    fittedItems.map((item) => gameplayRow(item)),
    hiddenModifierItems.map((item) => gameplayRow(item)),
    characterRecord && characterRecord.implants || [],
    // Booster effects expire by the clock and the record keeps the expired
    // dose, so the key holds only the boosters that are active at this read.
    getActiveBoosters(characterRecord).map((booster) => [
      booster.typeID, booster.slot, booster.sideEffectIDs,
    ]),
  ]);
  const previous = entries.get(entity);
  if (previous && previous.key === key && previous.skillMap === skillMap) {
    hits += 1;
    return previous.resourceState;
  }
  const resourceState = build();
  builds += 1;
  entries.set(entity, { key, skillMap, resourceState });
  return resourceState;
}

function reset() {
  entries = new WeakMap();
  hits = 0;
  builds = 0;
  bypasses = 0;
}

module.exports = {
  getShipResourceState,
  _testing: { reset, getStats: () => ({ hits, builds, bypasses }) },
};
