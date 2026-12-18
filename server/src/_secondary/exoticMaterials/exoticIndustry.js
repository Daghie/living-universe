"use strict";

// Glue between faction industry and the exotic-material policy (#261/#262),
// as a factory with explicit dependencies. The LU adapter
// (space/npc/ambientTraffic/livingExoticMaterials.js) builds the one instance
// the engine uses and supplies:
//   getCatalog()      the resolved exotic catalog (lazy, once)
//   getIndex()        the T2 invention index (lazy, once)
//   getEmployer(id)   faction employer of a corporation, or null
//   goods             the registered faction goods (name, typeID, recipe kind)
//
//   finiteRecipe(recipe, good)  advanced recipes lose permanent access (X7)
//                               and pirate hulls gain their own NET (X2/X3)
//   factionCopies(...)          every finite copy a faction holds for a product
//   pickCopy(blueprints, runs)  the finite copy a line will draw runs from
//   fitToCopy(candidate, copy)  a line never plans more runs than its copy has
//   premiumGate(candidate, n)
//                               the X5 gate for speculative premium hull lines:
//                               n is the faction's premium spares
//   premiumSpares(...)          the faction's premium hulls in stock or spare lines
//   planInvention(...)          one invention attempt for a line with no copy
//   inventionReady(...)         may a line short of materials invent ahead?
//   pickSourceCopy(...)         the faction's idle T1 copy an attempt spends a run of
//   sourceCopyCandidate(...)    the T1 copying line that makes one when none is idle
//   buildInventionJob(...)      the durable job record for that attempt
//   completeInvention(job)      the deterministic outcome and its copy

const exoticCatalog = require("./exoticCatalog");
const invention = require("./factionInvention");
const premium = require("./premiumCap");

const PIRATE_HULL_NAMES = new Set(exoticCatalog.PIRATE_FACTIONS.flatMap(faction => Object.keys(faction.hulls)));

// unlistedPile(factionID, stationID, typeID): datacore SALE PILE units at a station that invention must not use
// (b22 C3 3b); 0 without it.
function createExoticIndustry({ getCatalog, getIndex, getEmployer, goods, unlistedPile = () => 0 }) {
  // Stock an attempt at this station may count: the station's stock minus the unlisted sale pile.
  const billStock = (station, available) => typeID => {
    const factionID = Number(getEmployer(station?.corporationID)?.factionID) || 0;
    const stock = Number(available(typeID)) || 0;
    return factionID && station?.stationID ? Math.max(0, stock - unlistedPile(factionID, Number(station.stationID), typeID)) : stock;
  };
  const factionOf = corporationID => Number(getEmployer(corporationID)?.factionID) || 0;
  let premiumSet = null;
  function premiumIDs() {
    // Permanent pirate recipes keep the same premium cap and spare policy.
    premiumSet ||= new Set(goods.filter(good => good.category === "ship" &&
      (good.factionRecipe?.kind === "advanced" || PIRATE_HULL_NAMES.has(good.name)))
      .map(good => Number(good.typeID)));
    return premiumSet;
  }

  // Pirate hulls consume their own NET Resonator at the native class quantity.
  // An unresolved NET leaves the recipe visibly blocked instead of mineral-only.
  function exoticMaterials(good) {
    if (!PIRATE_HULL_NAMES.has(String(good?.name || ""))) return { materials: [], blocked: null };
    const catalog = getCatalog();
    const hull = catalog.pirateHull(good.name);
    const pirate = catalog.pirate(hull.factionID);
    if (!pirate?.ingredientTypeID) return { materials: [], blocked: "OWN_INGREDIENT_UNRESOLVED" };
    return { materials: [{ typeID: pirate.ingredientTypeID, typeName: pirate.ingredient, quantityPerRun: hull.netPerHull }],
      blocked: null };
  }

  function finiteRecipe(recipe, good) {
    if (!recipe || good?.factionRecipe?.kind !== "advanced") return recipe;
    const extra = exoticMaterials(good);
    return { ...recipe, permanentAccess: false, finiteRuns: true,
      blueprintName: `${good.name} Blueprint Copy`,
      ...(extra.blocked ? { exoticBlocked: extra.blocked } : {}),
      materials: [...recipe.materials, ...extra.materials] };
  }

  // Every finite copy the faction holds for this product, whatever blueprint
  // type minted it: invented here, or earned under an earlier chain (X7).
  // Blueprint assets stamp factionID from the empire employer table only, so a
  // pirate corporation's copy is matched through its corporation.
  function factionCopies(blueprints, corporationID, productTypeID, lookup = null) {
    if (lookup) return lookup.factionCopies(corporationID, productTypeID);
    const factionID = getEmployer(corporationID)?.factionID || 0;
    if (!factionID) return [];
    const ownerOf = blueprint => Number(blueprint.factionID) || getEmployer(blueprint.corporationID)?.factionID || 0;
    return Object.values(blueprints || {}).filter(blueprint => blueprint.original !== true &&
      Number(blueprint.productTypeID) === Number(productTypeID) && ownerOf(blueprint) === factionID);
  }

  // Owner decision, 4 Oct 2026: a T2 attempt spends one run of a T1 copy, and
  // copies serve the whole faction. The faction's idle copy of the source
  // blueprint with the fewest runs left, so part-used copies are finished first.
  function pickSourceCopy(blueprints, corporationID, sourceBlueprintTypeID, lookup = null) {
    if (lookup) return lookup.pickSourceCopy(corporationID, sourceBlueprintTypeID);
    const factionID = factionOf(corporationID);
    if (!factionID || !(Number(sourceBlueprintTypeID) > 0)) return null;
    const ownerOf = blueprint => Number(blueprint.factionID) || factionOf(blueprint.corporationID);
    return Object.values(blueprints || {}).filter(blueprint => blueprint.original !== true &&
      Number(blueprint.blueprintTypeID) === Number(sourceBlueprintTypeID) && ownerOf(blueprint) === factionID &&
      !String(blueprint.inUseByJobID || "").trim() && Number(blueprint.runsRemaining) >= 1)
      .sort((left, right) => Number(left.runsRemaining) - Number(right.runsRemaining) ||
        String(left.blueprintAssetID).localeCompare(String(right.blueprintAssetID)))[0] || null;
  }

  // One synchronous planning slice owns this disposable index. It keeps live
  // asset references, so locking/spending a copy is visible to the next query.
  // The caller drops it before every await; the next slice sees new, removed
  // or transferred assets and employer changes without an invalidation cache.
  function createBlueprintLookup(blueprints) {
    const products = new Map(), sources = new Map();
    function add(index, key, blueprint) {
      let rows = index.get(key);
      if (!rows) index.set(key, rows = []);
      rows.push(blueprint);
    }
    for (const blueprint of Object.values(blueprints || {})) {
      if (blueprint.original === true) continue;
      const factionID = Number(blueprint.factionID) || factionOf(blueprint.corporationID);
      if (!factionID) continue;
      add(products, `${factionID}:${Number(blueprint.productTypeID)}`, blueprint);
      add(sources, `${factionID}:${Number(blueprint.blueprintTypeID)}`, blueprint);
    }
    return {
      factionCopies(corporationID, productTypeID) {
        return (products.get(`${factionOf(corporationID)}:${Number(productTypeID)}`) || []).slice();
      },
      pickSourceCopy(corporationID, sourceBlueprintTypeID) {
        if (!(Number(sourceBlueprintTypeID) > 0)) return null;
        let best = null;
        for (const blueprint of sources.get(`${factionOf(corporationID)}:${Number(sourceBlueprintTypeID)}`) || []) {
          if (String(blueprint.inUseByJobID || "").trim() || !(Number(blueprint.runsRemaining) >= 1)) continue;
          if (!best || Number(blueprint.runsRemaining) < Number(best.runsRemaining) ||
              (Number(blueprint.runsRemaining) === Number(best.runsRemaining) &&
               String(blueprint.blueprintAssetID).localeCompare(String(best.blueprintAssetID)) < 0)) best = blueprint;
        }
        return best;
      },
    };
  }

  // Faction T1 authority: a registered faction good with a non-advanced recipe
  // is built with permanent access by every faction factory, which is how this
  // tree models a faction holding that T1 original.
  let t1Authority = null;
  function factionHoldsT1Original(productTypeID) {
    t1Authority ||= new Set(goods.filter(good => good?.factionRecipe && good.factionRecipe.kind !== "advanced")
      .map(good => Number(good.typeID)));
    return t1Authority.has(Number(productTypeID));
  }

  // The T1 copying line for an attempt with no idle source copy: the faction's
  // T1 original is copied at the inventing factory, at the copying time and
  // run limit the blueprint publishes, as the economy's copying jobs model it.
  // `factionT1Authority` lets the scheduler make the faction's original for a
  // T1 design it builds with permanent access even where a library corporation
  // also holds that design.
  function sourceCopyCandidate(candidate, recipe, productName = "", grantedAccess = false) {
    if (!recipe?.requiresSourceCopy || !(recipe.sourceProductTypeID > 0)) return null;
    return {
      factionT1Authority: grantedAccess || factionHoldsT1Original(recipe.sourceProductTypeID),
      station: candidate.station,
      good: { typeID: recipe.sourceProductTypeID, name: productName || String(recipe.sourceProductTypeID) },
      recipe: {
        blueprintTypeID: recipe.sourceBlueprintTypeID,
        blueprintName: recipe.sourceBlueprintName || `${productName || recipe.sourceProductTypeID} Blueprint`,
        copyingTimeSeconds: recipe.sourceCopyingSeconds,
        maxProductionLimit: recipe.sourceMaxProductionLimit,
      },
      runs: Math.min(recipe.sourceMaxProductionLimit, invention.INVENTION_SOURCE_COPY_RUNS),
      demandDriven: candidate.demandDriven === true,
      inventionFor: Number(candidate.good?.typeID) || 0,
    };
  }

  // Premium hull gate (X5, owner decisions 4 Oct 2026) for one candidate line.
  // `spares` is the faction's premium hulls in stock or in spare lines (see
  // premiumSpares), or a function returning it. Hulls and fits have separate
  // production lines; module stock never gates a hull line.
  function premiumGate(candidate, spares) {
    if (!premiumIDs().has(Number(candidate.good?.typeID))) return { allowed: true, reason: "NOT_A_PREMIUM_HULL" };
    const factionID = factionOf(candidate.station?.corporationID);
    const measurement = premium.measure(candidate.station?.pilotProductionUsage, factionID, premiumIDs());
    const demandDriven = candidate.demandDriven === true;
    // `spares` may be a function so a replacement never pays for the count.
    const count = demandDriven ? 0 : typeof spares === "function" ? spares() : spares;
    return { ...premium.mayStartPremiumHull({ demandDriven, measurement, spares: count,
      hullTypeID: Number(candidate.good.typeID) }), measurement };
  }

  // One faction's spare count: finished premium hulls at every station it
  // stocks (each inventory once) plus premium hulls in running spare lines.
  // `read(station, typeID)` returns a quantity; `inventoryKey(station)` names
  // the inventory a station draws on, so a shared faction pool counts once.
  function premiumSpares({ factionID, stations = [], read, inventoryKey = station => String(station.stationID),
    jobs = [] }) {
    if (!(factionID > 0)) return 0;
    let held = 0;
    const seen = new Set();
    for (const station of stations) {
      if (factionOf(station.corporationID) !== factionID) continue;
      const key = inventoryKey(station);
      if (seen.has(key)) continue;
      seen.add(key);
      for (const typeID of premiumIDs()) held += Math.max(0, Number(read(station, typeID)) || 0);
    }
    for (const job of jobs) {
      if (job?.premiumSpare === true && factionOf(job.corporationID) === factionID) {
        held += Math.max(0, Number(job.productQuantity) || 0);
      }
    }
    return held;
  }

  // billStock: true when `available` already excludes the sale pile (the research bills read bill stock directly).
  function planInvention({ candidate, pilot, available: stock, billStock: alreadyBillStock = false }) {
    const available = alreadyBillStock ? stock : billStock(candidate.station, stock);
    if (candidate.recipe.exoticBlocked) return { ok: false, reason: candidate.recipe.exoticBlocked };
    const catalog = getCatalog();
    const recipe = invention.recipeFor(candidate.good, { catalog, index: getIndex() });
    const plan = invention.planAttempt({ recipe, pilot, decryptors: catalog.decryptors, available });
    return { ...plan, recipe };
  }

  // Owner decision, 4 Oct 2026 (invent ahead): may a finite line whose other
  // materials are short still invent its copy here? Only when its invention
  // recipe is supported and the attempt's datacores are already in stock.
  function inventionReady({ good, recipe, available: stock, station }) {
    const available = billStock(station, stock);
    if (recipe?.finiteRuns !== true || recipe.exoticBlocked) return false;
    const plan = invention.recipeFor(good, { catalog: getCatalog(), index: getIndex() });
    return Boolean(plan?.supported) &&
      plan.datacores.every(core => Number(available(core.typeID)) >= core.quantity);
  }

  // Owner decision, 6 Oct 2026: prepare a missing T1 source copy before the
  // datacores or assembly inputs arrive. The scheduler still checks faction
  // copies, pending work, originals, worker slots and payment before starting.
  function sourceCopyReady({ good, recipe }) {
    if (recipe?.finiteRuns !== true || recipe.exoticBlocked) return false;
    const plan = invention.recipeFor(good, { catalog: getCatalog(), index: getIndex() });
    return plan?.supported === true && plan.requiresSourceCopy === true;
  }

  function buildInventionJob({ jobID, candidate, plan, pilot, corporationID, durationSeconds, nowMs, valueOf,
    sourceCopy = null }) {
    const catalog = getCatalog();
    const inputs = plan.inputs.map(input => {
      const unitValue = Math.max(0.01, Number(valueOf(input.typeID)) || 0.01);
      return { typeID: input.typeID, typeName: catalog.get(input.typeID)?.name || String(input.typeID),
        quantity: input.quantity, unitValue, valueISK: Math.round(input.quantity * unitValue * 100) / 100 };
    });
    return {
      jobID, status: "reserving", activity: invention.ACTIVITY, activityGroup: "science",
      pilotID: pilot.pilotID, pilotName: pilot.name, corporationID,
      stationID: candidate.station.stationID, systemID: candidate.station.systemID,
      // The T1 copy this attempt spends one run of (T2 only); the ordinary
      // input reservation commits that run exactly once.
      blueprintAssetID: sourceCopy ? sourceCopy.blueprintAssetID : null,
      sourceBlueprintTypeID: sourceCopy ? Number(sourceCopy.blueprintTypeID) : 0,
      blueprintTypeID: candidate.recipe.blueprintTypeID,
      blueprintName: candidate.recipe.blueprintName,
      productTypeID: candidate.good.typeID, productTypeName: candidate.good.name,
      // The outcome inputs are frozen at installation: chance, copy and recipe.
      inventionKind: plan.recipe.kind, inventionProvisional: plan.recipe.provisional === true,
      inventionChance: plan.chance, inventionCopy: plan.copy,
      decryptorTypeID: plan.decryptor ? plan.decryptor.typeID : 0,
      runs: 1, productQuantity: 0, durationSeconds,
      inputs, reservedInputTypeIDs: [],
      inputValueISK: Math.round(inputs.reduce((sum, entry) => sum + entry.valueISK, 0) * 100) / 100,
      outputValueISK: 0,
      createdAtMs: nowMs, updatedAtMs: nowMs,
    };
  }

  return { finiteRecipe, factionCopies, createBlueprintLookup, pickCopy, fitToCopy, premiumGate, premiumSpares, premiumIDs, factionOf,
    planInvention, inventionReady, sourceCopyReady, pickSourceCopy, sourceCopyCandidate,
    buildInventionJob, completeInvention, factionHoldsT1Original, ACTIVITY: invention.ACTIVITY };
}

// The idle copy with enough runs and the fewest of them; otherwise the idle
// copy with the most runs, which the line then fits itself to.
function pickCopy(blueprints, runs) {
  const idle = blueprints.filter(blueprint => blueprint.original !== true &&
    !String(blueprint.inUseByJobID || "").trim() && Number(blueprint.runsRemaining) > 0);
  if (!idle.length) return null;
  const order = (left, right) => Number(left.runsRemaining) - Number(right.runsRemaining) ||
    String(left.blueprintAssetID).localeCompare(String(right.blueprintAssetID));
  const enough = idle.filter(blueprint => Number(blueprint.runsRemaining) >= runs).sort(order);
  return enough[0] || idle.sort(order).at(-1);
}

function fitToCopy(candidate, copy) {
  const runs = Math.max(1, Math.min(Number(candidate.runs) || 1, Number(copy.runsRemaining) || 1));
  if (runs === candidate.runs) return candidate;
  return { ...candidate, runs, outputQuantity: candidate.recipe.productQuantityPerRun * runs };
}

function completeInvention(job) {
  const succeeded = invention.rollSucceeds(job.jobID, job.inventionChance);
  return { succeeded, copy: succeeded ? { ...job.inventionCopy } : null };
}

module.exports = { createExoticIndustry, pickCopy, fitToCopy, completeInvention };
