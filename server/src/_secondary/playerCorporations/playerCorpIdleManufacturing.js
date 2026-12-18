"use strict";

// Idle manufacturing for player corporation industrialists: one batch of jobs
// per settlement window at the home station, with materials drawn from LU's
// market seed stock and the product delivered back into it. The member earns
// the margin: the product's value less the materials and the job cost.
//
// Recipes are the LU economy's own (livingEconomyIndustry.getRecipe: SDE
// blueprints in minerals, or its foundation assembly plans). The member's
// industry skills set the batch, as in EVE:
//   job slots       1 + Mass Production + Advanced Mass Production
//   job time        -4% per Industry level, -3% per Advanced Industry level
//   materials       -2% per Advanced Industry level (the member's own
//                   researched copies; LU has no member blueprints)
// The member's rung on the industrialist ladder unlocks product classes and a
// value ceiling, and caps the margin an hour (MARGIN_CAP_PER_HOUR), which
// bounds the ISK manufacturing creates whatever LU's prices do.
//
// Every stock movement is one AdjustSeedStock keyed by the window: inputs
// `<key>:in:<typeID>` (negative), the product `<key>:out:<typeID>`, and the
// return of inputs when a batch cannot complete `<key>:undo:<typeID>`. The
// daemon answers a replayed key from its record, so a retry never moves stock
// twice, and its seed_stock_adjustments table is the ledger of both sides.

const { MEMBER_EFFICIENCY } = require("./playerCorpFieldWork");

const MARKET_UNAVAILABLE = "PLAYER_CORP_MARKET_UNAVAILABLE";
const MATERIALS_SHORT = "PLAYER_CORP_MATERIALS_SHORT";
const NO_PROFITABLE_JOB = "PLAYER_CORP_NO_PROFITABLE_JOB";
const NOT_TRAINED = "PLAYER_CORP_NOT_TRAINED_FOR_JOBS";

const REASON_INPUT = "player-corp-member-manufacturing-input";
const REASON_OUTPUT = "player-corp-member-manufacturing-output";
const REASON_UNDO = "player-corp-member-manufacturing-undo";

// Job installation and sales costs, as a share of the product's value.
const JOB_COST_SHARE = 0.05;
// A product worth more than this many times its materials is mispriced in
// LU's catalog (T2 foundation plans priced at a flat budget); nobody builds it.
const MAX_VALUE_TO_COST = 2;
// A member draws at most this share of one station's stock of a material per
// window, so a corp of industrialists cannot empty a market.
const MAX_STOCK_SHARE = 0.25;
// Products a window considers after the catalog pass, and spreads members over.
const SHORTLIST = 6;
const SPREAD = 3;
const MAX_REMOTE_STATIONS = 10;

// What a player industrialist earns an hour at each rung, scaled to a member.
const PLAYER_MARGIN_PER_HOUR = Object.freeze([2_500_000, 7_000_000, 15_000_000]);
const MARGIN_CAP_PER_HOUR = Object.freeze(PLAYER_MARGIN_PER_HOUR.map((value) => value * MEMBER_EFFICIENCY));

// Categories and the value ceiling each rung (Apprentice, Journeyman, Master)
// may build.
const MODULE_CATEGORIES = Object.freeze(["ammo", "combat_module", "freight_module", "mining_module", "exploration"]);
const RUNG_PRODUCTS = Object.freeze([
  Object.freeze({ categories: MODULE_CATEGORIES, maxValue: 1_000_000 }),
  Object.freeze({ categories: [...MODULE_CATEGORIES, "drone", "ship"], maxValue: 20_000_000 }),
  Object.freeze({ categories: [...MODULE_CATEGORIES, "drone", "ship"], maxValue: 100_000_000 }),
]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function level(levels, name) {
  return Math.max(0, Math.min(5, Math.trunc(Number(levels && levels[name]) || 0)));
}

// levels: { industry, advancedIndustry, massProduction, advancedMassProduction }.
function jobProfile(levels) {
  return {
    slots: 1 + level(levels, "massProduction") + level(levels, "advancedMassProduction"),
    timeMultiplier: (1 - 0.04 * level(levels, "industry")) * (1 - 0.03 * level(levels, "advancedIndustry")),
    materialEfficiency: 2 * level(levels, "advancedIndustry"),
  };
}

// EVE's rule: a material's total is never below one unit a run.
function materialTotal(quantityPerRun, runs, materialEfficiency) {
  const base = toPositiveInt(quantityPerRun, 0);
  return Math.max(runs, Math.ceil(base * runs * (1 - materialEfficiency / 100)));
}

function isUnderflow(error) {
  return /cannot become negative|seed stock not found/i.test(String(error && error.message || error || ""));
}

function createIdleManufacturing(deps = {}) {
  const { catalog, getRecipe, getStationByID, marketDaemon } = deps;
  for (const [name, value] of Object.entries({ catalog, getRecipe, getStationByID, marketDaemon })) {
    if (!value) throw new TypeError(`createIdleManufacturing requires ${name}`);
  }
  // A product's tech level; Tech II and III need skills and components no
  // member has.
  const techLevel = typeof deps.techLevel === "function" ? deps.techLevel : () => 1;
  const notifyStockMutation = typeof deps.notifyStockMutation === "function" ? deps.notifyStockMutation : null;
  const log = deps.log || null;
  let recipes = null;

  function catalogPrice(typeID) {
    const good = catalog.getGood(toPositiveInt(typeID, 0));
    const price = Number(good && good.priceAnchor);
    return Number.isFinite(price) && price > 0 ? price : 0;
  }

  // Every buildable good once: its recipe, priced in catalog terms. Built on
  // first use, after the blueprint table has loaded.
  function buildableGoods() {
    if (recipes) return recipes;
    const list = [];
    for (const good of catalog.GOODS || []) {
      const typeID = toPositiveInt(good && good.typeID, 0);
      const value = Number(good && good.priceAnchor);
      if (!typeID || !(value > 0)) continue;
      if (Number(techLevel(typeID)) >= 2) continue;
      let recipe = null;
      try {
        recipe = getRecipe(good);
      } catch (_) {
        recipe = null;
      }
      if (!recipe || !Array.isArray(recipe.materials) || recipe.materials.length === 0) continue;
      const materials = recipe.materials.map((entry) => ({
        typeID: toPositiveInt(entry && entry.typeID, 0),
        quantityPerRun: toPositiveInt(entry && (entry.quantityPerRun ?? entry.quantity), 0),
      }));
      if (materials.some((entry) => !entry.typeID || !entry.quantityPerRun || !catalogPrice(entry.typeID))) continue;
      list.push(Object.freeze({
        typeID,
        name: String(good.name || typeID),
        category: String(good.category || ""),
        unitValue: value,
        perRun: toPositiveInt(recipe.productQuantityPerRun, 1),
        timePerRunSeconds: Math.max(1, Number(recipe.timePerRunSeconds) || 1),
        materials: Object.freeze(materials.map(Object.freeze)),
      }));
    }
    recipes = list;
    return recipes;
  }

  // One batch of `runs` at the given prices: value, materials and margin.
  function cost(product, runs, profile, priceOf) {
    const inputs = product.materials.map((entry) => {
      const quantity = materialTotal(entry.quantityPerRun, runs, profile.materialEfficiency);
      const unitPrice = priceOf(entry.typeID);
      return { typeID: entry.typeID, quantity, unitPrice, value: roundIsk(quantity * unitPrice) };
    });
    const quantity = runs * product.perRun;
    const unitValue = priceOf(product.typeID, true);
    const value = roundIsk(quantity * unitValue);
    const materialCost = roundIsk(inputs.reduce((sum, entry) => sum + entry.value, 0));
    const jobCost = roundIsk(value * JOB_COST_SHARE);
    return { inputs, quantity, unitValue, value, materialCost, jobCost, margin: roundIsk(value - materialCost - jobCost) };
  }

  // What a member could build this window at catalog prices, best first.
  function shortlist(rungIndex, profile, windowSeconds, capIsk) {
    const allowed = RUNG_PRODUCTS[rungIndex];
    if (!allowed) return [];
    const capacitySeconds = profile.slots * windowSeconds;
    const scored = [];
    for (const product of buildableGoods()) {
      if (!allowed.categories.includes(product.category) || product.unitValue > allowed.maxValue) continue;
      const runSeconds = product.timePerRunSeconds * profile.timeMultiplier;
      // Runs share the slots: each slot runs whole jobs back to back.
      const runsByTime = profile.slots * Math.floor(windowSeconds / runSeconds);
      if (runsByTime < 1 || runSeconds > capacitySeconds) continue;
      const one = cost(product, 1, profile, catalogPrice);
      if (!(one.margin > 0) || one.value > MAX_VALUE_TO_COST * one.materialCost) continue;
      const runsByCap = Math.max(1, Math.floor(capIsk / one.margin));
      const runs = Math.min(runsByTime, runsByCap);
      scored.push({ product, runs, margin: one.margin * runs });
    }
    scored.sort((left, right) => right.margin - left.margin || left.product.typeID - right.product.typeID);
    return scored.slice(0, SHORTLIST);
  }

  // The home station, its region's economy stations, then a few others.
  function stationOrder(homeStationID) {
    // One station per solar system (owner order 26/28 Nov): the corp trades at its home system's main station.
    const homeID = require("../factionMarkets/mainStation").mainStationIDOf(toPositiveInt(homeStationID, 0));
    const home = homeID ? getStationByID(homeID) : null;
    const regionID = toPositiveInt(home && home.regionID, 0);
    const local = [];
    const remote = [];
    let homeIsEconomy = false;
    for (const station of catalog.STATIONS || []) {
      const stationID = toPositiveInt(station && station.stationID, 0);
      if (!stationID) continue;
      if (stationID === homeID) {
        homeIsEconomy = true;
        continue;
      }
      (regionID && toPositiveInt(station.regionID, 0) === regionID ? local : remote).push(stationID);
    }
    local.sort((left, right) => left - right);
    remote.sort((left, right) => left - right);
    return [
      ...(homeID ? [{ stationID: homeID, local: true, economy: homeIsEconomy }] : []),
      ...local.map((stationID) => ({ stationID, local: true, economy: true })),
      ...remote.slice(0, MAX_REMOTE_STATIONS).map((stationID) => ({ stationID, local: false, economy: true })),
    ];
  }

  // request: { homeStationID, levels, rungIndex, windowMs, spread }. Resolves
  // the batch to run, with its stations and prices, or a refusal: NOT_TRAINED,
  // NO_PROFITABLE_JOB, MATERIALS_SHORT, MARKET_UNAVAILABLE. Reads one
  // GetSeedStocks batch; moves nothing.
  async function plan(request = {}) {
    const rungIndex = Math.trunc(Number(request.rungIndex));
    if (!(rungIndex >= 0) || !RUNG_PRODUCTS[Math.min(rungIndex, RUNG_PRODUCTS.length - 1)]) {
      return { success: false, errorMsg: NOT_TRAINED };
    }
    const rung = Math.min(rungIndex, RUNG_PRODUCTS.length - 1);
    const profile = jobProfile(request.levels || {});
    const windowSeconds = Math.max(0, (Number(request.windowMs) || 0) / 1000);
    const capIsk = MARGIN_CAP_PER_HOUR[rung] * windowSeconds / 3600;
    const choices = shortlist(rung, profile, windowSeconds, capIsk);
    if (choices.length === 0) return { success: false, errorMsg: NO_PROFITABLE_JOB };
    // Members spread over the best few, so one product's inputs are not
    // all a corp draws.
    const offset = Math.abs(Math.trunc(Number(request.spread) || 0)) % Math.min(SPREAD, choices.length);
    const ordered = [...choices.slice(offset), ...choices.slice(0, offset)];
    const stations = stationOrder(request.homeStationID);
    if (stations.length === 0) return { success: false, errorMsg: MATERIALS_SHORT };
    const typeIDs = new Set();
    for (const { product } of ordered) {
      typeIDs.add(product.typeID);
      for (const entry of product.materials) typeIDs.add(entry.typeID);
    }
    let rows;
    try {
      rows = await marketDaemon.call("GetSeedStocks", {
        keys: stations.flatMap((station) => [...typeIDs].map((typeID) => ({ station_id: station.stationID, type_id: typeID }))),
      });
    } catch (error) {
      return { success: false, errorMsg: MARKET_UNAVAILABLE, data: { message: error.message } };
    }
    const byKey = new Map((Array.isArray(rows) ? rows : [])
      .map((row) => [`${toPositiveInt(row && row.station_id, 0)}:${toPositiveInt(row && row.type_id, 0)}`, row]));
    const rowAt = (stationID, typeID) => byKey.get(`${stationID}:${typeID}`) || null;

    for (const choice of ordered) {
      const { product } = choice;
      // Each material from the first station whose share covers the most runs.
      const sources = new Map();
      let runs = choice.runs;
      for (const entry of product.materials) {
        let best = null;
        for (const station of stations) {
          const row = rowAt(station.stationID, entry.typeID);
          const available = Math.floor(Math.max(0, Number(row && row.quantity) || 0) * MAX_STOCK_SHARE);
          let coverable = 0;
          while (coverable < runs && materialTotal(entry.quantityPerRun, coverable + 1, profile.materialEfficiency) <= available) {
            coverable += 1;
          }
          if (!best || coverable > best.runs) best = { stationID: station.stationID, runs: coverable, row };
          if (coverable >= runs) break;
        }
        if (!best || best.runs < 1) {
          runs = 0;
          break;
        }
        runs = Math.min(runs, best.runs);
        sources.set(entry.typeID, best);
      }
      if (runs < 1) continue;
      const productStation = stations.find((station) => rowAt(station.stationID, product.typeID)) ||
        stations.find((station) => station.economy) || null;
      if (!productStation) continue;
      const productRow = rowAt(productStation.stationID, product.typeID);
      const priceOf = (typeID, isProduct) => {
        const row = isProduct ? (productStation.local ? productRow : null) : sources.get(typeID).row;
        const price = Number(row && row.price);
        return Number.isFinite(price) && price > 0 ? price : catalogPrice(typeID);
      };
      const batch = cost(product, runs, profile, priceOf);
      if (!(batch.margin > 0)) continue;
      return {
        success: true,
        data: {
          productTypeID: product.typeID,
          productName: product.name,
          runs,
          quantity: batch.quantity,
          slots: profile.slots,
          timeMultiplier: Math.round(profile.timeMultiplier * 1000) / 1000,
          materialEfficiency: profile.materialEfficiency,
          inputs: batch.inputs.map((entry) => ({ ...entry, stationID: sources.get(entry.typeID).stationID })),
          output: {
            stationID: productStation.stationID,
            typeID: product.typeID,
            quantity: batch.quantity,
            unitPrice: roundIsk(batch.unitValue),
            createRow: !productRow,
          },
          value: batch.value,
          materialCost: batch.materialCost,
          jobCost: batch.jobCost,
          margin: batch.margin,
        },
      };
    }
    return { success: false, errorMsg: MATERIALS_SHORT };
  }

  async function adjust(request) {
    const response = await marketDaemon.call("AdjustSeedStock", request);
    if (notifyStockMutation && response) {
      try {
        notifyStockMutation(response);
      } catch (_) {
        // The economy re-reads the row on its next pulse anyway.
      }
    }
    return response;
  }

  // Takes the batch's materials out of seed stock. Resolves success,
  // MATERIALS_SHORT with the inputs already drawn (the caller records them,
  // then returns them with returnInputs; the window builds nothing), or
  // MARKET_UNAVAILABLE (retry with the same keys: a drawn input replays).
  async function drawInputs(pending) {
    const drawn = [];
    for (const input of pending.inputs || []) {
      try {
        await adjust({
          station_id: input.stationID,
          type_id: input.typeID,
          delta_quantity: -input.quantity,
          new_quantity: null,
          new_price: null,
          reason: REASON_INPUT,
          adjustment_id: `${pending.key}:in:${input.typeID}`,
          allow_create: false,
        });
        drawn.push(input);
      } catch (error) {
        if (!isUnderflow(error)) {
          return { success: false, errorMsg: MARKET_UNAVAILABLE, data: { message: error.message } };
        }
        return { success: false, errorMsg: MATERIALS_SHORT, data: { typeID: input.typeID, stationID: input.stationID, drawn } };
      }
    }
    return { success: true };
  }

  // Puts drawn materials back, each on its own undo key, so a retry returns
  // nothing twice. Pass only inputs whose draw landed.
  async function returnInputs(pending, inputs) {
    for (const input of inputs) {
      try {
        await adjust({
          station_id: input.stationID,
          type_id: input.typeID,
          delta_quantity: input.quantity,
          new_quantity: null,
          new_price: null,
          reason: REASON_UNDO,
          adjustment_id: `${pending.key}:undo:${input.typeID}`,
          allow_create: false,
        });
      } catch (error) {
        if (log) log.warn(`[PlayerCorpSim] ${pending.key} could not return ${input.quantity} x ${input.typeID}: ${error.message}`);
        return { success: false, errorMsg: MARKET_UNAVAILABLE, data: { message: error.message } };
      }
    }
    return { success: true };
  }

  // Delivers the product. A row it opens lists at the price the member was
  // paid, not the SDE base price (see playerCorpOreMarket).
  async function deliverOutput(pending) {
    const output = pending.output || {};
    const request = {
      station_id: toPositiveInt(output.stationID, 0),
      type_id: toPositiveInt(output.typeID, 0),
      delta_quantity: toPositiveInt(output.quantity, 0),
      new_quantity: null,
      new_price: null,
      reason: REASON_OUTPUT,
      adjustment_id: `${pending.key}:out:${toPositiveInt(output.typeID, 0)}`,
      allow_create: true,
    };
    if (!request.station_id || !request.type_id || !request.delta_quantity) return { success: true, data: { skipped: true } };
    try {
      let response = null;
      const openPrice = Number(output.unitPrice);
      if (output.createRow && Number.isFinite(openPrice) && openPrice > 0) {
        response = await adjust({ ...request, new_price: openPrice, create_only: true });
      }
      if (!response || response.applied === false) await adjust(request);
    } catch (error) {
      return { success: false, errorMsg: MARKET_UNAVAILABLE, data: { message: error.message } };
    }
    return { success: true };
  }

  return Object.freeze({ buildableGoods, deliverOutput, drawInputs, plan, returnInputs, shortlist, stationOrder });
}

module.exports = {
  JOB_COST_SHARE,
  MARGIN_CAP_PER_HOUR,
  MARKET_UNAVAILABLE,
  MATERIALS_SHORT,
  MAX_STOCK_SHARE,
  MAX_VALUE_TO_COST,
  NOT_TRAINED,
  NO_PROFITABLE_JOB,
  PLAYER_MARGIN_PER_HOUR,
  REASON_INPUT,
  REASON_OUTPUT,
  REASON_UNDO,
  RUNG_PRODUCTS,
  createIdleManufacturing,
  jobProfile,
  materialTotal,
};
