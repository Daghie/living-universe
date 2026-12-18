"use strict";

// b30.4 (M2, coord decision 23 Nov 2026): Modulated Deep Core Strip Miner II modules per LU faction, once,
// so the first re-issue of a competent+ miner hull is not blocked until invention delivers the module
// (it needs Morphite, which comes from Mercoxit). Same shape as factionStartingAmmo/Salvage: a saved
// per-faction row (the marker) and a faction-stock credit in one transaction. Later modules come from
// the normal invention chain (good 24305).
//
// MINING-REACH r2 (6 Dec 2026): five modules per faction (contract /2), an older /1 world tops up the
// four it is missing once, and each faction receives one Deep Core Mining Laser I blueprint original
// (12109 -> 12108) at its industry station. No 24305 original and no 24305 BPC is seeded: the T2 strip
// miner stays on the copy -> invention chain (17483 copy, 24306 BPC). Both grants run at boot, are
// idempotent, and a fresh world gets the marker only (genesis stock is exact).
const engine = require("../modApi");

const CONTRACT = "faction-starting-deepcore/2";
const QUANTITY = 5;
const AUTHORITY = "faction-starting-deepcore";
const MODULE_NAME = "Modulated Deep Core Strip Miner II";
const BPO_CONTRACT = "faction-starting-deepcore-bpo/2";
const BPO_AUTHORITY = "faction-starting-deepcore-bpo";
const BPO_TYPEID = 12109;
const BPO_PRODUCT_TYPEID = 12108;
const BPO_NAME = "Deep Core Mining Laser I Blueprint";

// The faction's industry station: the registered station of its industry employer (empires), or the
// first station the owner selected as that pirate faction's extra factory. Static data only, so a boot
// never needs a world read to know where the blueprint belongs.
function defaultBpoStation(factionID) {
  const id = Number(factionID);
  const owners = engine.factionProductionOwners;
  const industry = owners.EMPLOYERS.find(row => Number(row.factionID) === id && row.specialty === "industry" &&
    Number(row.registeredStationID) > 0);
  if (industry) return { stationID: Number(industry.registeredStationID), corporationID: Number(industry.corporationID) };
  const selections = engine.pirateIndustryStations;
  const faction = (selections.factions || []).find(row => Number(row.factionID) === id);
  const row = (faction?.extraFactories || [])[0] || (faction?.reserveDocks || [])[0];
  return row && Number(row.stationID) > 0
    ? { stationID: Number(row.stationID), corporationID: Number(row.corporationID) } : null;
}

function defaultFactions() {
  const owners = engine.factionProductionOwners;
  return [...new Map(owners.EMPLOYERS.map(row => [Number(row.factionID), row])).values()];
}

function createFactionStartingDeepCore({ resources, resolveFit, moduleTypeID, getEmployer,
  seedBlueprints = null, resolveBpoStation = defaultBpoStation, listFactions = defaultFactions,
  bpoTypeID = BPO_TYPEID, bpoName = BPO_NAME, bpoEfficiency = null }) {
  function initialize(actors, nowMs, mode = "existing-world") {
    const typeID = Number(moduleTypeID());
    const factions = new Map();
    if (typeID > 0) {
      for (const actor of actors) {
        if (actor.role !== "miner" || actor.retirementOperationID) continue;
        const employer = getEmployer(actor.corporationID);
        if (!employer) continue;
        // A /2 marker means this faction already holds the five; a /1 marker still calls once so
        // startingDeepCoreOnce can top it up to five at the station it was first issued from.
        if (resources.getStartingDeepCore(employer.factionID)?.contract === CONTRACT) continue;
        const stationID = Number(actor.homeStationID);
        if (!(stationID > 0)) continue;
        const fit = resolveFit(actor);
        if (!fit || !fit.items.some(item => Number(item.typeID) === typeID)) continue;
        const row = factions.get(employer.factionID);
        if (!row || stationID < row.stationID) {
          factions.set(employer.factionID, { factionID: employer.factionID, stationID,
            corporationID: Number(actor.corporationID) });
        }
      }
    }
    let deepCoreGranted = 0;
    for (const base of factions.values()) {
      const result = resources.startingDeepCoreOnce({ contract: CONTRACT, authority: AUTHORITY, factionID: base.factionID,
        atMs: nowMs, mode, typeID, itemName: MODULE_NAME, quantity: QUANTITY, stationID: base.stationID,
        corporationID: base.corporationID });
      if (!result.replayed && !result.marked) deepCoreGranted += 1;
    }
    const bpo = seedBpo(nowMs, mode, bpoTypeID, bpoName, bpoEfficiency);
    return { deepCoreGranted, deepCoreQuantity: QUANTITY, ...bpo };
  }

  // One 12109 original per faction at the faction industry station. The marker is written after the
  // grant: seedBlueprintsForOwner's own receipt is idempotent, so a crash between the two replays the
  // grant (minting nothing) and then records the marker instead of losing it.
  function seedBpo(nowMs, mode, bpoTypeID, bpoName, bpoEfficiency) {
    let deepCoreBpoGranted = 0, deepCoreBpoMarked = 0, deepCoreBpoFailures = 0;
    for (const faction of listFactions()) {
      const factionID = Number(faction.factionID);
      if (!(factionID > 0)) continue;
      if (resources.getStartingDeepCoreBpo?.(factionID)?.contract === BPO_CONTRACT) continue;
      const base = resolveBpoStation(factionID);
      const corporationID = Number(base?.corporationID || faction.corporationID);
      const stationID = Number(base?.stationID);
      if (!(stationID > 0) || !(corporationID > 0)) { deepCoreBpoFailures += 1; continue; }
      const plan = { contract: BPO_CONTRACT, authority: BPO_AUTHORITY, factionID, atMs: nowMs, mode,
        typeID: Number(bpoTypeID), blueprintTypeID: Number(bpoTypeID), itemName: bpoName, productTypeID: BPO_PRODUCT_TYPEID,
        quantity: 1, stationID, corporationID };
      if (mode === "creation") {
        const marked = resources.startingDeepCoreBpoOnce?.(plan);
        if (marked?.success) deepCoreBpoMarked += 1; else deepCoreBpoFailures += 1;
        continue;
      }
      if (typeof seedBlueprints !== "function" || !resources.startingDeepCoreBpoOnce) { deepCoreBpoFailures += 1; continue; }
      const efficiency = bpoEfficiency || {};
      const seeded = seedBlueprints(corporationID, stationID, [{
        blueprintTypeID: Number(bpoTypeID), blueprintName: bpoName,
        materialEfficiency: Number(efficiency.materialEfficiency) || 0,
        timeEfficiency: Number(efficiency.timeEfficiency) || 0,
      }], {
        receiptKey: `faction-starting-deepcore-bpo:v2:${factionID}:${stationID}`,
        isCorporation: true,
        receiptMetadata: { source: "faction-starting-deepcore-bpo", factionID, stationID,
          blueprintTypeID: Number(bpoTypeID), productTypeID: BPO_PRODUCT_TYPEID },
      });
      if (seeded?.success !== true) { deepCoreBpoFailures += 1; continue; }
      const saved = resources.startingDeepCoreBpoOnce(plan);
      if (saved?.success !== true) { deepCoreBpoFailures += 1; continue; }
      deepCoreBpoGranted += 1;
    }
    return { deepCoreBpoGranted, deepCoreBpoMarked, deepCoreBpoFailures };
  }

  return { initialize };
}

module.exports = { createFactionStartingDeepCore, CONTRACT, QUANTITY, AUTHORITY, MODULE_NAME,
  BPO_CONTRACT, BPO_AUTHORITY, BPO_TYPEID, BPO_PRODUCT_TYPEID, BPO_NAME, defaultBpoStation };
