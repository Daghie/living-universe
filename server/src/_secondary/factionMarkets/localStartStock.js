"use strict";

// Phase 1 start stock: which stations of a NEW world open with minerals, and how many.
//
// Today only the 37 regional hubs open with stock (80% of their target, eight minerals), so every
// hub lists the same price. Here the stations with a real use open with a modest stock of each
// mineral instead, once, and nothing refills it:
//
//   supplier        stations the catalog makes a producer of that very mineral: today's rule
//   mineralReserve  other mineral-reserve stations
//   border          border and boundary bases
//   hub             regional hubs, at a reduced share
//   factory         stations with factory production
//
// "About three days of the station's own need" is not something the catalog measures: it holds a
// stocking TARGET per station and good, not a daily burn. The opening stock is therefore the
// target times one documented fraction per role (START_FRACTIONS). The fractions are the tuning
// knob; the baseline report (tools/faction-markets/baseline.js) shows what they add up to.
//
// Pure: stations, goods and the catalog's own lookups in, rows out. No clock, no config, no state.

const { isMineralReserveStation } = require("./localPricing");

const ROLE = Object.freeze({
  SUPPLIER: "supplier",
  MINERAL_RESERVE: "mineralReserve",
  BORDER: "border",
  HUB: "hub",
  FACTORY: "factory",
});

// Share of the station's catalog target that opens in stock. See the tuning table in the report.
const START_FRACTIONS = Object.freeze({
  [ROLE.SUPPLIER]: 0.8,
  [ROLE.MINERAL_RESERVE]: 0.2,
  [ROLE.BORDER]: 0.25,
  [ROLE.HUB]: 0.05,
  [ROLE.FACTORY]: 0.01,
});

// No station opens with more than this share of any one item's total opening stock.
const MAX_STATION_SHARE = 0.35;

const FACTORY_CATEGORY_KEYS = Object.freeze([
  "AMMO", "DRONE", "COMBAT_MODULE", "FREIGHT_MODULE", "MINING_MODULE", "EXPLORATION", "REPAIR", "SHIP",
]);

// The station's role, first match wins; null for a station with no real use for minerals.
// A producer of the mineral in question (never a regional hub, which only stores) is its supplier.
// With a seed plan (b23 O1, new worlds) the hub share goes to the plan's seed stations, up to five
// per region, and a regional hub the plan left out falls through to its other role. A null-sec regional hub
// is not left out: null-sec keeps its old opening stock.
function roleOf(station, catalog, good = null, seedPlan = null) {
  if (good && station.hubTier !== "regional" &&
      catalog.getProductionMultiplier(station, good.category) > 0) return ROLE.SUPPLIER;
  if (isMineralReserveStation(station)) return ROLE.MINERAL_RESERVE;
  if (station.archetype === "border_logistics" || station.archetype === "lowsec_boundary" ||
      station.hubTier === "border") return ROLE.BORDER;
  if (seedPlan ? (seedPlan.stationIDs.has(Number(station.stationID)) ||
    (station.hubTier === "regional" && seedPlan.keepsOldHub(station))) : station.hubTier === "regional") return ROLE.HUB;
  const factory = FACTORY_CATEGORY_KEYS.some((key) => (
    catalog.CATEGORY[key] && catalog.getProductionMultiplier(station, catalog.CATEGORY[key]) > 0
  ));
  return factory ? ROLE.FACTORY : null;
}

// Lower any station above `cap` of an item's total until none is. Pure arithmetic on the rows.
function capStationShares(rows, cap) {
  const byGood = new Map();
  for (const row of rows) {
    if (!byGood.has(row.good.typeID)) byGood.set(row.good.typeID, []);
    byGood.get(row.good.typeID).push(row);
  }
  for (const group of byGood.values()) {
    // Three stations is the fewest that can each stay at or under the cap.
    if (group.length * cap < 1) continue;
    for (let pass = 0; pass < 16; pass += 1) {
      const total = group.reduce((sum, row) => sum + row.quantity, 0);
      const over = group.filter((row) => row.quantity > total * cap + 0.5);
      if (over.length <= 0) break;
      for (const row of over) {
        const others = total - row.quantity;
        row.quantity = Math.max(1, Math.floor(others * cap / (1 - cap)));
      }
    }
  }
}

function planStartStock({ catalog, stations = catalog.STATIONS, goods = catalog.GOODS,
  fractions = START_FRACTIONS, maxStationShare = MAX_STATION_SHARE, seedPlan = null }) {
  const minerals = goods.filter((good) => catalog.isMineralGood(good));
  const rows = [];
  const roleByStation = new Map();
  for (const station of stations) {
    for (const good of minerals) {
      const role = roleOf(station, catalog, good, seedPlan);
      const fraction = role ? Number(fractions[role]) || 0 : 0;
      if (!role || !(fraction > 0)) continue;
      const target = catalog.getTargetQuantity(station, good);
      if (!(target > 0)) continue;
      const quantity = Math.max(1, Math.round(target * fraction));
      rows.push({ station, good, quantity, role });
      if (!roleByStation.has(station.stationID)) {
        roleByStation.set(station.stationID, roleOf(station, catalog, null, seedPlan) || role);
      }
    }
  }
  capStationShares(rows, maxStationShare);
  return { rows, roleByStation };
}

module.exports = { ROLE, START_FRACTIONS, MAX_STATION_SHARE, roleOf, planStartStock };
