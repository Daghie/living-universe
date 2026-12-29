"use strict";

// Item size band: which hull size a module or charge belongs to. Rule loot uses it
// to size drops to the hull of the NPC that drops them (npcClassification.classifyNpcHull gives the
// hull's band).
//
// Every module and charge a rule selector can pick sits in exactly one size band:
// small, medium, large or capital. Modules with no size at all (hardeners,
// coatings, relays, ...) are ANY_SIZE and fit every band. A sized item whose size
// cannot be read is null and fits no band.
//
// Turrets and turret charges carry chargeSize (1 S, 2 M, 3 L, 4 XL), which is exact;
// their names are not (a "Dual Heavy" laser and a "720mm" howitzer are not the sizes
// their words suggest). Launchers and missiles are sized by group, the rest by name.

const path = require("path");

const {
  getTypeAttributeValue,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const { firstMatch } = require("./npcClassification");
const { MINING_MODULE_GROUP_NAMES } = require("./npcWeaponFit");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function normalizeLowerText(value) {
  return String(value || "").trim().toLowerCase();
}

const ANY_SIZE = "any";
const SIZE_BANDS = ["small", "medium", "large", "capital"];

const SIZE_BAND_BY_CHARGE_SIZE = { 1: "small", 2: "medium", 3: "large", 4: "capital" };

const TURRET_GROUP_NAMES = new Set(["energy weapon", "hybrid weapon", "projectile weapon"]);

const UNSIZED_MODULE_GROUP_NAMES = new Set([
  "armor hardener",
  "armor coating",
  "energized armor membrane",
  "shield hardener",
  "shield resistance amplifier",
  "capacitor recharger",
  "capacitor power relay",
  "capacitor flux coil",
  "shield power relay",
  "shield flux coil",
]);

// Launcher and missile groups, by the words in the group name. XL first.
const MISSILE_GROUP_SIZE_PATTERNS = [
  [/\bxl\b/, "capital"],
  // Rapid launchers fit a size above their missiles: Rapid Light on cruisers,
  // Rapid Heavy on battleships.
  [/\brapid heavy\b/, "large"],
  [/\brapid light\b/, "medium"],
  [/\b(?:light|rocket)\b/, "small"],
  [/\bheavy\b/, "medium"],
  [/\b(?:cruise|torpedo)\b/, "large"],
];

// Tank and capacitor modules ("Small Shield Booster", "Heavy Capacitor Booster",
// "X-Large Shield Booster", "'Micro' Cap Battery"). Heavy is the battleship size.
const MODULE_NAME_SIZE_PATTERNS = [
  [/\bcapital\b/, "capital"],
  [/\b(?:x-large|large|heavy)\b/, "large"],
  [/\bmedium\b/, "medium"],
  [/\b(?:small|micro)\b/, "small"],
];

// Modules whose size neither chargeSize nor a size word gives: the Lux lances
// (Lancer dreadnought and titan weapons, with no dogma in the SDE) and the
// Civilian rookie-ship tank.
const NAMED_MODULE_SIZE_PATTERNS = [
  [/^lux /, "capital"],
  [/^civilian /, "small"],
];

function sizeBandFromChargeSize(itemType) {
  const chargeSize = Math.trunc(Number(
    getTypeAttributeValue(toPositiveInt(itemType && itemType.typeID, 0), "chargeSize"),
  ) || 0);
  return SIZE_BAND_BY_CHARGE_SIZE[chargeSize] || null;
}

// Mining gear (emulator policy): a strip miner fits only mining barges and
// exhumers, which take medium rigs; every other mining laser is fitted on
// frigates. Mining crystals carry chargeSize 1 and are small.

function sizeBandFromMiningModule(name, groupName) {
  return groupName === "strip miner" || name.includes("strip miner") ? "medium" : "small";
}

// Propulsion: 1MN/5MN frigate, 10MN/50MN cruiser, 100MN/500MN battleship,
// 10000MN and up capital.
function sizeBandFromPropulsionName(name) {
  const match = /\b(\d+)mn\b/.exec(name);
  if (!match) {
    return null;
  }
  const megaNewtons = Number(match[1]);
  if (megaNewtons >= 10000) return "capital";
  if (megaNewtons >= 100) return "large";
  if (megaNewtons >= 10) return "medium";
  return "small";
}

// Armor plates: 50-200mm frigate, 400/800mm cruiser, 1600mm battleship,
// 25000mm capital; the Abyssal plates are named Small/Medium/Large.
function sizeBandFromArmorPlateName(name) {
  const match = /\b(\d+)mm\b/.exec(name);
  if (!match) {
    return firstMatch(name, MODULE_NAME_SIZE_PATTERNS);
  }
  const millimetres = Number(match[1]);
  if (millimetres >= 25000) return "capital";
  if (millimetres >= 1600) return "large";
  if (millimetres >= 400) return "medium";
  return "small";
}

function computeItemSizeBand(itemType) {
  const categoryID = toPositiveInt(itemType && itemType.categoryID, 0);
  const name = normalizeLowerText(itemType && itemType.name);
  const groupName = normalizeLowerText(itemType && itemType.groupName);

  if (categoryID === 8) {
    return sizeBandFromChargeSize(itemType) ||
      (groupName.includes("missile") || groupName.includes("rocket") || groupName.includes("torpedo")
        ? firstMatch(groupName, MISSILE_GROUP_SIZE_PATTERNS)
        : null);
  }
  if (UNSIZED_MODULE_GROUP_NAMES.has(groupName)) {
    return ANY_SIZE;
  }
  const namedBand = firstMatch(name, NAMED_MODULE_SIZE_PATTERNS);
  if (namedBand) {
    return namedBand;
  }
  if (TURRET_GROUP_NAMES.has(groupName)) {
    return sizeBandFromChargeSize(itemType);
  }
  if (MINING_MODULE_GROUP_NAMES.has(groupName)) {
    return sizeBandFromMiningModule(name, groupName);
  }
  if (groupName.startsWith("missile launcher")) {
    return firstMatch(groupName, MISSILE_GROUP_SIZE_PATTERNS);
  }
  if (groupName === "propulsion module") {
    return sizeBandFromPropulsionName(name);
  }
  if (groupName === "armor plate") {
    return sizeBandFromArmorPlateName(name);
  }
  return firstMatch(name, MODULE_NAME_SIZE_PATTERNS);
}

const itemSizeBandByTypeID = new Map();

function getItemSizeBand(itemType) {
  const typeID = toPositiveInt(itemType && itemType.typeID, 0);
  if (typeID > 0 && itemSizeBandByTypeID.has(typeID)) {
    return itemSizeBandByTypeID.get(typeID);
  }
  const band = computeItemSizeBand(itemType);
  if (typeID > 0) {
    itemSizeBandByTypeID.set(typeID, band);
  }
  return band;
}

function itemMatchesSizeBand(itemType, sizeBand) {
  const normalizedSizeBand = normalizeLowerText(sizeBand);
  if (!normalizedSizeBand) {
    return true;
  }
  const itemBand = getItemSizeBand(itemType);
  return itemBand === ANY_SIZE || itemBand === normalizedSizeBand;
}

function clearItemSizeBandCache() {
  itemSizeBandByTypeID.clear();
}

module.exports = {
  SIZE_BANDS,
  clearItemSizeBandCache,
  getItemSizeBand,
  itemMatchesSizeBand,
};
