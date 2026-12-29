"use strict";

// Living Universe: mining drones of a miner nobody is watching. Beside stock
// droneDogma, which hands in its own drone effect lookup.
const path = require("path");
const { round6, toFiniteNumber, toInt } = require("../../common/numbers");
const {
  getAttributeIDByNames,
  getTypeAttributeValue,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));

const ATTRIBUTE_SPEED = getAttributeIDByNames("speed") || 51;
const ATTRIBUTE_DURATION = getAttributeIDByNames("duration") || 73;
const ATTRIBUTE_MAX_RANGE = getAttributeIDByNames("maxRange") || 54;
const ATTRIBUTE_MINING_AMOUNT = getAttributeIDByNames("miningAmount") || 77;
const ATTRIBUTE_MAX_ACTIVE_DRONES = getAttributeIDByNames("maxActiveDrones") || 352;
const ATTRIBUTE_DRONE_BANDWIDTH = getAttributeIDByNames("droneBandwidth") || 1271;
// Pseudo item IDs for drones an unobserved miner never launches. Offset well
// clear of the pseudo-module band `miningOffGridCycle` issues, so a snapshot
// list holding both cannot have two entries claiming one moduleID.
const OFF_GRID_DRONE_PSEUDO_ITEM_ID_BASE = 100_000;

function createOffGridDroneMiningSnapshots({
  resolveDroneEffectRecord,
  miningEffectNames: MINING_EFFECT_NAMES,
}) {
  // Loaded here, not at the top: weaponDogma and droneDogma are loading.
  const {
    buildGraphOwnedItemAttributeMap,
    buildGraphShipAttributeMap,
  } = require(path.join(__dirname, "../../space/combat/weaponDogma"));

  // Mining drones for a miner nobody is watching.
  //
  // The observed path above resolves a drone's yield off a live drone entity in a
  // controller's Dogma context. An unobserved miner has neither, so it has a
  // stored fit and a drone bay instead -- the same trick `miningOffGridCycle`
  // plays for modules, one lane over. Everything below the pseudo-item is the
  // same call `resolveDroneMiningSnapshot` makes: the same Dogma-graph attribute
  // map with the owner-required rule for a drone, the same two attributes read off it.
  // That is what makes the two agree rather than merely resemble each other.
  //
  // Bandwidth and the active-drone cap are enforced here for the same reason the
  // launch path enforces them: a bay holding ten mining drones flies as many as
  // the hull and the pilot's Drones level allow, and no more.
  return function buildOffGridDroneMiningSnapshots(options = {}) {
    const shipItem = options.shipItem;
    const shipTypeID = toInt(shipItem && shipItem.typeID, 0);
    if (!shipItem || shipTypeID <= 0) {
      return [];
    }
    const resourceFamily = String(options.resourceFamily || "ore")
      .trim()
      .toLowerCase() || "ore";
    const skillMap = options.skillMap instanceof Map ? options.skillMap : new Map();
    const fittedItems = Array.isArray(options.fittedItems) ? options.fittedItems : [];
    const droneBay = Array.isArray(options.droneBay) ? options.droneBay : [];
    if (droneBay.length <= 0) {
      return [];
    }

    // Required lazily: miningDogma is a mining-domain module and this is the only
    // line of drone code that needs it, so a top-level import would put the whole
    // mining chain on every drone consumer's require path.
    const {
      resolveMiningFamily,
    } = require(path.join(__dirname, "../../services/mining/miningDogma"));
    const {
      resolveItemByTypeID,
    } = require(path.join(__dirname, "../../services/inventory/itemTypeRegistry"));

    // EveJS 261115.2 moved ship and owned-item maths onto the Dogma graph and
    // deleted collectShipModifierAttributes / buildLocationModifiedAttributeMap;
    // the same two questions are asked of the graph (hull and skills only here,
    // as before).
    const shipModifierAttributes = buildGraphShipAttributeMap({ shipItem, skillMap });
    // The same two reads the launch path makes, defaults included: five active
    // drones when the hull declares no `maxActiveDrones` -- which most hulls do
    // not, because the cap is the pilot's, not the ship's -- and a hard
    // bandwidth ceiling. Off-grid must not fly a flight the ship could not
    // launch.
    const maxActiveDrones = Math.max(
      0,
      toInt(shipModifierAttributes[ATTRIBUTE_MAX_ACTIVE_DRONES], 5),
    );
    const droneBandwidth = Math.max(
      0,
      toFiniteNumber(shipModifierAttributes[ATTRIBUTE_DRONE_BANDWIDTH], 0),
    );

    const snapshots = [];
    let usedBandwidth = 0;
    let droneNumber = 0;
    for (const entry of droneBay) {
      const typeID = toInt(entry && entry.typeID, 0);
      const quantity = Math.max(0, toInt(entry && entry.quantity, 0));
      if (typeID <= 0 || quantity <= 0) {
        continue;
      }
      const effectRecord = resolveDroneEffectRecord(typeID, MINING_EFFECT_NAMES);
      if (!effectRecord) {
        continue;
      }
      const droneType = resolveItemByTypeID(typeID) || {};
      const bandwidthPerDrone = Math.max(
        0,
        toFiniteNumber(
          getTypeAttributeValue(
            typeID,
            "droneBandwidthUsed",
            "droneBandwidthLoad",
          ),
          0,
        ),
      );
      for (let index = 0; index < quantity; index += 1) {
        if (maxActiveDrones <= 0 || snapshots.length >= maxActiveDrones) {
          return snapshots;
        }
        if (bandwidthPerDrone > 0 && usedBandwidth + bandwidthPerDrone > droneBandwidth + 1e-6) {
          return snapshots;
        }
        droneNumber += 1;
        const droneItem = {
          // Negative, like the pseudo-modules, so nothing the inventory
          // projection could issue can collide with it.
          itemID: -(OFF_GRID_DRONE_PSEUDO_ITEM_ID_BASE + droneNumber),
          typeID,
          itemName: String(droneType.name || droneType.typeName || ""),
          groupID: toInt(droneType.groupID, 0),
          categoryID: toInt(droneType.categoryID, 0),
          quantity: 1,
          stacksize: 1,
          singleton: 1,
        };
        const attributes = buildGraphOwnedItemAttributeMap({
          shipItem,
          ownedItem: droneItem,
          kind: "drone",
          fittedItems,
          skillMap,
          activeModuleContexts: [],
        });
        const miningAmountM3 = Math.max(
          0,
          round6(toFiniteNumber(attributes[ATTRIBUTE_MINING_AMOUNT], 0)),
        );
        if (miningAmountM3 <= 0) {
          continue;
        }
        const family = resolveMiningFamily(droneItem, effectRecord);
        if (family !== resourceFamily) {
          continue;
        }
        const durationMs = Math.max(
          1,
          round6(
            toFiniteNumber(
              attributes[ATTRIBUTE_DURATION],
              toFiniteNumber(attributes[ATTRIBUTE_SPEED], 1000),
            ),
          ),
        );
        usedBandwidth += bandwidthPerDrone;
        snapshots.push({
          family,
          moduleID: droneItem.itemID,
          moduleTypeID: typeID,
          effectID: toInt(effectRecord.effectID, 0),
          effectName: String(effectRecord.name || ""),
          durationMs,
          miningAmountM3,
          maxRangeMeters: Math.max(
            0,
            round6(toFiniteNumber(attributes[ATTRIBUTE_MAX_RANGE], 0)),
          ),
          // A drone rolls neither waste nor criticals, which is what the zeroes
          // say -- the same four the observed drone lane passes into
          // `computeMiningCycleOutcome`.
          wasteVolumeMultiplier: 0,
          wasteProbability: 0,
          critChance: 0,
          critQuantityMultiplier: 0,
          drone: true,
        });
      }
    }
    return snapshots;
  };
}

module.exports = { createOffGridDroneMiningSnapshots };
