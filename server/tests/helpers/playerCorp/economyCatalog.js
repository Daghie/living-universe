"use strict";

// The slice of LU's livingEconomyCatalog that hull supply, the ore market,
// the op ore value, idle mining's ore ordering and idle manufacturing read:
// getGood(typeID) (priceAnchor, volume, category), isMineralGood, GOODS and
// STATIONS.
//
// Raw eve.js has no economy catalog. A good's price anchor here is the item's
// SDE basePrice, except ore, which is priced at its refine value per unit; STATIONS is every NPC station, so a seed-stock draw tries the
// home station, then its region, then the rest (the LU modules sort and cap
// the list). The stock itself is eve.js's market daemon seed stock
// (GetSeedStocks / AdjustSeedStock), which raw already serves.

const ASTEROID_CATEGORY_ID = 25;

// LU's good categories, as playerCorpIdleManufacturing's rungs name them,
// from the SDE category (ship 6, module 7, charge 8, drone 18) and, for
// mining modules and minerals, the group.
const MINERAL = "mineral";
const MINERAL_GROUP_ID = 18;
const MINING_MODULE_GROUP_IDS = new Set([54, 464, 483, 546]);
function categoryOf(record) {
  const categoryID = Number(record && record.categoryID);
  const groupID = Number(record && record.groupID);
  if (groupID === MINERAL_GROUP_ID) return MINERAL;
  if (categoryID === 6) return "ship";
  if (categoryID === 18) return "drone";
  if (categoryID === 8) return "ammo";
  if (categoryID === 7) return MINING_MODULE_GROUP_IDS.has(groupID) ? "mining_module" : "combat_module";
  return null;
}

function createEconomyCatalog(deps = {}) {
  const { itemTypeRegistry, listStations } = deps;
  if (!itemTypeRegistry || typeof listStations !== "function") {
    throw new TypeError("createEconomyCatalog requires itemTypeRegistry and listStations");
  }
  // Optional per-type price overrides (settings), ISK.
  const priceOverrides = new Map(Object.entries(deps.priceOverrides || {})
    .map(([typeID, price]) => [Number(typeID), Number(price)]));
  let stations = null;
  let goods = null;
  // The SDE blueprint table (eve.js's industryStaticData), for GOODS.
  const listBlueprintDefinitions = typeof deps.listBlueprintDefinitions === "function"
    ? deps.listBlueprintDefinitions
    : () => [];

  const getTypeMaterials = typeof deps.getTypeMaterials === "function" ? deps.getTypeMaterials : null;

  // An ore's SDE basePrice is not a unit price: older ores carry it per
  // portion (Scordite 4,994 per 100), the graded ones per unit (Veldspar
  // IV-Grade 17). Its refine value is consistent: the minerals one portion
  // reprocesses into, at their base prices, divided by the portion size.
  function refineValuePerUnit(record) {
    if (!getTypeMaterials) return 0;
    const materials = getTypeMaterials(record.typeID) || [];
    let batch = 0;
    for (const entry of materials) {
      const mineral = itemTypeRegistry.resolveItemByTypeID(Number(entry && entry.materialTypeID) || 0);
      batch += (Number(entry && entry.quantity) || 0) * (Number(mineral && mineral.basePrice) || 0);
    }
    return batch > 0 ? batch / Math.max(1, Number(record.portionSize) || 1) : 0;
  }

  function basePriceOf(record) {
    if (Number(record.categoryID) === ASTEROID_CATEGORY_ID) {
      const refined = refineValuePerUnit(record);
      if (refined > 0) return refined;
      return (Number(record.basePrice) || 0) / Math.max(1, Number(record.portionSize) || 1);
    }
    return Number(record.basePrice) || 0;
  }

  function getGood(typeID) {
    const numeric = Math.trunc(Number(typeID) || 0);
    if (numeric <= 0) return null;
    const record = itemTypeRegistry.resolveItemByTypeID(numeric);
    if (!record) return null;
    const override = priceOverrides.get(numeric);
    const priceAnchor = Number.isFinite(override) && override > 0 ? override : basePriceOf({ ...record, typeID: numeric });
    if (!(priceAnchor > 0)) return null;
    return {
      typeID: numeric,
      name: record.name || null,
      priceAnchor,
      volume: Number(record.volume) || 0,
      category: categoryOf(record),
    };
  }

  function isMineralGood(good) {
    return Boolean(good && good.category === MINERAL);
  }

  // What idle manufacturing may build: every product with an SDE blueprint,
  // priced, in a category LU's industrialist rungs know. LU's GOODS is a
  // curated list; eve.js has none, so this is the blueprint table's.
  function listGoods() {
    if (!goods) {
      const seen = new Set();
      goods = [];
      for (const definition of listBlueprintDefinitions() || []) {
        const typeID = Math.trunc(Number(definition && definition.productTypeID) || 0);
        if (typeID <= 0 || seen.has(typeID)) continue;
        seen.add(typeID);
        const good = getGood(typeID);
        if (good && good.category && good.category !== MINERAL) goods.push(Object.freeze(good));
      }
      goods.sort((left, right) => left.typeID - right.typeID);
      goods = Object.freeze(goods);
    }
    return goods;
  }

  return Object.freeze({
    getGood,
    isMineralGood,
    get GOODS() {
      return listGoods();
    },
    get STATIONS() {
      if (!stations) {
        stations = (listStations() || [])
          .filter((row) => row && Number(row.stationID) > 0)
          .map((row) => Object.freeze({ stationID: Number(row.stationID), regionID: Number(row.regionID) || 0 }));
      }
      return stations;
    },
  });
}

module.exports = { createEconomyCatalog };
