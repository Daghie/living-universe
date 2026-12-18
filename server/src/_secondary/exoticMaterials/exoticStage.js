"use strict";

// The economy-pulse entry point for exotic accrual (#262). Built with explicit
// dependencies: the LU adapter (space/npc/ambientTraffic/livingExoticMaterials)
// supplies the ledger, the pilot usage snapshot, the resolved catalog and
// invention index, the faction employers and the registered goods.
//
// Demand (which types a lane accrues, and the indivisible lot floor) comes
// from what the faction's own pilots fly, through the published usage index:
//   datacores     the invention bill of every advanced product its pilots use
//   decryptors    any datacore demand, spread evenly over the eight modifiers
//   own NET       the faction's pirate hulls its pilots use, by class bill
//   relic loot    the products its pilots use that consume the two rig types
// Other lanes with no consumer accrue nothing. Datacores bank up to their cap
// when no invention can start (owner, 23 Oct 2026).
// The datacore weights still size the lane's cap; which cores it actually
// generates follows the bills the faction's factories may start (researchBills.js).

const exoticCatalog = require("./exoticCatalog");
const invention = require("./factionInvention");
const { createExoticAccrual } = require("./exoticAccrual");
const { createGroundedResearchReview } = require("./groundedResearch");
const { createDatacoreSupply } = require("./researchBills");

// MINING-REACH r2 (owner 6 Dec 2026): a grounded fit's invention fields are fed. While a
// 24305 fit waits, its two Mechanical Engineering / two Laser Physics cores carry five times
// their recipe weight, so the lane aims about ten units a day at each side -- enough for the
// ~1.7 attempts a day the 10-hour invention allows, and never more than that.
const GROUNDED_FEED_MULTIPLIER = 5;
const EMPTY_PRODUCTS = new Set();

function createExoticDemand({ catalog, index, usage, goods, groundedProducts = null }) {
  const ADVANCED = goods.filter(good => good.factionRecipe?.kind === "advanced");
  const has = (factionID, typeID) => Boolean(usage && usage.state === "available" && usage.has(factionID, typeID));
  const hullCount = (factionID, typeID) => Math.max(1, Number(usage?.assignedHulls?.(factionID, typeID)) || 0);
  const lootIDs = new Set(catalog.relicLoot.map(row => row.typeID));
  const lootConsumers = goods.filter(good => (good.factionRecipe?.materials || []).some(m => lootIDs.has(m.typeID)));
  const cache = new Map();
  function datacoreWeights(factionID) {
    // Grounded products change without a pilot usage revision, so they are part of the cache key.
    const grounded = groundedProducts ? groundedProducts(Number(factionID)) : EMPTY_PRODUCTS;
    const key = `${Number(factionID)}:${[...grounded].sort((a, b) => a - b).join(",")}`;
    if (cache.has(key)) return cache.get(key);
    const weights = new Map();
    let lotFloor = 1;
    for (const good of ADVANCED) {
      if (!has(factionID, good.typeID)) continue;
      const pirateHull = catalog.pirateHull(good.name);
      // Another faction's pirate hull is never this faction's consumer.
      if (pirateHull && pirateHull.factionID !== Number(factionID)) continue;
      const recipe = invention.recipeFor(good, { catalog, index });
      if (!recipe || !recipe.supported) continue;
      const users = good.category === "ship" ? hullCount(factionID, good.typeID) : 1;
      const feed = grounded.has(Number(good.typeID)) ? GROUNDED_FEED_MULTIPLIER : 1;
      for (const core of recipe.datacores) {
        weights.set(core.typeID, (weights.get(core.typeID) || 0) + core.quantity * users * feed);
        lotFloor = Math.max(lotFloor, recipe.datacores.reduce((sum, entry) => sum + entry.quantity, 0));
      }
    }
    const result = { weights, lotFloor };
    cache.set(key, result);
    return result;
  }
  return function demand(factionID, lane) {
    if (lane === exoticCatalog.LANES.DATACORE) return datacoreWeights(factionID);
    if (lane === exoticCatalog.LANES.DECRYPTOR) {
      const active = datacoreWeights(factionID).weights.size > 0;
      return { weights: new Map(active ? catalog.decryptors.map(row => [row.typeID, 1]) : []), lotFloor: 1 };
    }
    if (lane === exoticCatalog.LANES.OWN_INGREDIENT) {
      const pirate = catalog.pirate(factionID);
      if (!pirate?.ingredientTypeID) return { weights: new Map(), lotFloor: 1 };
      let weight = 0, lotFloor = 1;
      for (const good of goods) {
        if (good.category !== "ship") continue;
        const hull = catalog.pirateHull(good.name);
        if (!hull || hull.factionID !== Number(factionID) || !has(factionID, good.typeID)) continue;
        weight += hull.netPerHull * hullCount(factionID, good.typeID);
        lotFloor = Math.max(lotFloor, hull.netPerHull);
      }
      return { weights: new Map(weight > 0 ? [[pirate.ingredientTypeID, weight]] : []), lotFloor };
    }
    const weights = new Map();
    let lotFloor = 1;
    for (const good of lootConsumers) {
      if (!has(factionID, good.typeID)) continue;
      for (const material of good.factionRecipe.materials) {
        if (!lootIDs.has(material.typeID)) continue;
        weights.set(material.typeID, (weights.get(material.typeID) || 0) + material.quantityPerRun);
        lotFloor = Math.max(lotFloor, material.quantityPerRun);
      }
    }
    return { weights, lotFloor };
  };
}

// Pending replacement products by faction, the same demand the grounded research review serves.
function pendingReplacementProducts(state, factionOf, factionID) {
  const products = new Set();
  for (const demand of Object.values(state?.replacementDemands || {})) {
    if (demand.status !== "pending" || Number(factionOf(demand.corporationID)) !== Number(factionID)) continue;
    for (const item of demand.requirements || []) {
      if (Number(item.quantity) > Number(demand.fulfilledQuantities?.[item.typeID] || 0)) products.add(Number(item.typeID));
    }
  }
  return products;
}

const accruals = new WeakMap();
const runtimeTrades = runtimeState => runtimeState?.stationTrades || {};
let lastStatus = { reviewedAtMs: 0, lanes: [], problems: [] };

// `researchBills` (researchBills.js createResearchBills) is optional: with it the
// datacore lane supplies only the bills the faction's factories may start
// (#275, owner 18 Oct 2026); without it the consumer-weighted mix is unchanged.
function run({ ledger, usage, nowMs, reportFailure = () => {}, catalog, index, employers, goods, state, livingState,
  researchBills = null }) {
  const pool = ledger.factionResources, access = ledger.factionAccess;
  if (!access.active()) return { skipped: "TERRITORY_PLAN_INACTIVE" };
  let accrual = accruals.get(pool);
  const employerByID = new Map(employers.map(employer => [Number(employer.corporationID), employer]));
  const factionOfCorporation = corporationID => Number(employerByID.get(Number(corporationID))?.factionID) || 0;
  const demand = createExoticDemand({ catalog, index, usage, goods,
    // MINING-REACH r2: a grounded product's cores are weighted up while its fit waits.
    groundedProducts: factionID => pendingReplacementProducts(state, factionOfCorporation, factionID) });
  if (!accrual) {
    const factionRows = [...new Map(employers.map(e => [e.factionID, { factionID: e.factionID, pirate: e.pirate === true }])).values()];
    const state = { demand };
    accrual = { state, engine: createExoticAccrual({
      pool, catalog,
      factions: () => factionRows,
      roster: factionID => state.usage?.roster?.(factionID) || 0,
      demand: (factionID, lane) => state.demand(factionID, lane),
      priority: (factionID, stationID) => state.priority.get(factionID, stationID),
      ordinary: (factionID, stationID) => state.ordinary ? state.ordinary.get(factionID, stationID) : null,
      // #253: the configured multiplier, read at each review so a config reload applies without a restart.
      datacoreMultiplier: () => require("../../config").livingEconomyDatacoreSupplyMultiplier,
      // #253 3b: the sale pile days (invalid -> 7) and the pile units sitting in open asks (out of `available`).
      salePileDays: () => require("../../config").livingEconomyDatacoreSalePileDays,
      // b24 TEST ONLY: proof-run datacore speed-up; 1 unless the env var is set in a source checkout.
      accrualSpeed: () => require("./exoticPolicy").datacoreAccrualTestMultiplier(),
      listed: (factionID, typeID, stationID) => state.listed(factionID, typeID, stationID),
      sourceBase(factionID) {
        // Headquarters first, lowest station ID: one stable source per faction.
        const bases = access.productionStations().filter(base => Number(base.factionID) === Number(factionID))
          .sort((left, right) => Number(right.kind === "headquarters") - Number(left.kind === "headquarters") ||
            Number(left.stationID) - Number(right.stationID));
        return bases[0] ? { stationID: Number(bases[0].stationID), corporationID: Number(bases[0].corporationID) } : null;
      },
      employerAt: (factionID, stationID) => employers.find(employer => employer.factionID === Number(factionID) &&
        access.authorize(employer, Number(stationID)))?.corporationID || 0,
      onFailure: (item, error) => reportFailure("exoticAccrual", `${item.factionID}:${item.lane}`, error),
    }) };
    accruals.set(pool, accrual);
  }
  accrual.state.usage = usage;
  // Open asks by faction:station:type, scanned once per run and only when a pile entry needs it.
  let listedIndex = null;
  accrual.state.listed = (factionID, typeID, stationID) => {
    if (!listedIndex) {
      listedIndex = new Map();
      for (const trade of Object.values(runtimeTrades(state))) {
        if (!trade || !["sell", "bidfill"].includes(trade.kind) || !["placing", "open", "cancelling"].includes(trade.status)) continue;
        const faction = Number(employerOf(trade.corporationID)?.factionID);
        const key = `${faction}:${Number(trade.stationID)}:${Number(trade.typeID)}`;
        listedIndex.set(key, (listedIndex.get(key) || 0) + Math.max(0, Number(trade.kind === "sell" ? trade.remainingQuantity : trade.quantity) || 0));
      }
    }
    return listedIndex.get(`${Number(factionID)}:${Number(stationID)}:${Number(typeID)}`) || 0;
  };
  accrual.state.demand = demand;
  const employerOf = corporationID => employerByID.get(Number(corporationID));
  accrual.state.priority = createGroundedResearchReview({ state, livingState, goods, pool,
    factionOf: factionOfCorporation,
    recipeFor: (good, factionID) => {
      const hull = catalog.pirateHull(good.name);
      return hull && hull.factionID !== Number(factionID) ? null : invention.recipeFor(good, { catalog, index });
    } });
  // One eligible-bill review per run, built only when a datacore lane is due.
  let review;
  accrual.state.ordinary = researchBills ? createDatacoreSupply({ pool, livingState,
    factionOf: factionOfCorporation,
    view: () => review === undefined ? (review = researchBills.review({ state, usage, ledger })) : review }) : null;
  const onlineMs = Number(pool.usageSnapshot().clock?.onlineMs) || 0;
  const result = accrual.engine.review(onlineMs, nowMs);
  lastStatus = { reviewedAtMs: nowMs, onlineMs, lanes: accrual.engine.status(), problems: catalog.problems };
  return result;
}

module.exports = { run, createExoticDemand, getStatus: () => lastStatus };
