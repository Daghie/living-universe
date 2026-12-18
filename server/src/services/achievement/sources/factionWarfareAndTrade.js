"use strict";

// Achievement sources for item traders, factional warfare, industry and the market (see ./index.js).
// Every adapter takes facts its domain has already committed and a receipt (a key that stays the same when the
// domain replays the outcome after a restart), so a retried delivery counts once.
//
// Not credited, and why:
//   Contribute to Campaign (c513762c-d8f2-58bb-82c8-b833caf3aeb6): the server has no campaign objective system
//     (the public campaign gateway answers every request empty); the only 24.02 achievements that use it
//     expired on 2026-09-30.
//   Submit Project Discovery Samples (9f224345-20a0-51c5-93e2-0c2e3fc261f6): the server's Project Discovery
//     tasks are EveJS-authored exercises, not accepted science submissions (doc/ACHIEVEMENTS.md).
const { resolveItemByTypeID } = require("../../inventory/itemTypeRegistry");
const common = require("./common");
// The runtime exports its helpers after it has loaded this module, so they are read when an adapter runs.
const helpers = new Proxy({}, { get: (_target, name) => common.helpers[name] });

const METHOD_IDS = {
  ITEM_TRADER_DELIVERY: "2939a366-3c98-5e6e-9b1b-afa0a98a56ed",
  FW_COMPLEX_DEFENCE: "6acea482-7a4c-5d3d-9ee9-afe5a267937c",
  FW_ENLISTMENT: "8cb97357-8c7e-540f-895d-808a9d69ca45",
  REGIONAL_MARKET_ITEM_PURCHASE: "57f50c67-c732-558c-bbc3-591bbe163b06",
  BLUEPRINT_COPY_CREATION: "62c4a71c-74f8-56f6-9dd4-186fbd433915",
  BLUEPRINT_MATERIAL_RESEARCH: "66702e73-9f10-58fd-8002-0259bfa19051",
  BLUEPRINT_TIME_RESEARCH: "fb8f9192-c38d-567e-9a10-d4b8438d9d41",
  RELIC_SITE_COMPLETION: "af8e3050-d2af-543c-82ea-24366e128fb1",
  DATA_SITE_COMPLETION: "279ab912-889a-587e-b7ff-87a05a2521d0",
};

const nothing = () => ({ success: true, data: { changed: false } });

// The inventory_type parameters take a type, its group or its category (parameter_inventory_type.py).
function buildInventoryTypeValues(typeID) {
  const { positiveInteger } = helpers;
  const id = positiveInteger(typeID);
  const itemType = id ? resolveItemByTypeID(id) : null;
  const values = {};
  helpers.addValue(values, "item_type", id);
  helpers.addValue(values, "item_group", positiveInteger(itemType && itemType.groupID));
  helpers.addValue(values, "item_category", positiveInteger(itemType && itemType.categoryID));
  return values;
}

// One contribution of `delta` that counts once per receipt: a second call with the same receipt adds nothing.
function recordReceipted(characterID, methodID, receiptID, delta, valuesByType = {}, valuesByKey = null) {
  const { positiveInteger, nonNegativeInteger, mergeValueMaps } = helpers;
  const receipt = String(receiptID === undefined || receiptID === null ? "" : receiptID).trim();
  if (!positiveInteger(characterID) || !receipt) {
    return { success: false, errorMsg: "ACHIEVEMENT_OUTCOME_RECEIPT_REQUIRED" };
  }
  const amount = nonNegativeInteger(delta);
  if (amount <= 0) return nothing();
  return require("../achievementState").recordContribution(characterID, methodID, {
    delta: amount,
    uniqueValueType: "completed_outcome",
    valuesByType: mergeValueMaps(valuesByType, { completed_outcome: [receipt] }),
    ...(valuesByKey ? { valuesByKey } : {}),
  });
}

// Folds several results into one: failed if any failed, changed if any changed.
function combine(results) {
  const failure = results.find((result) => !result || result.success !== true);
  if (failure) return { success: false, errorMsg: (failure && failure.errorMsg) || "ACHIEVEMENT_CONTRIBUTION_FAILED" };
  return { success: true, data: { changed: results.some((result) => helpers.changed(result)) } };
}

// Deliver item(s) to an Item Trader. The 24.02 client names the trader by its item type (item_trader) and the
// delivered items by type or group (item_traded); both take the value type item_type, so they go by key. Progress
// counts the items delivered ("Items Delivered"). `items` are the stacks the trade consumed, {typeID, quantity}.
function recordItemTraderDelivery(characterID, delivery = {}) {
  const { positiveInteger } = helpers;
  const traderTypeID = positiveInteger(delivery.traderTypeID);
  if (!traderTypeID) return { success: false, errorMsg: "ACHIEVEMENT_ITEM_TRADER_TYPE_REQUIRED" };
  if (!String(delivery.receiptID === undefined || delivery.receiptID === null ? "" : delivery.receiptID).trim()) {
    return { success: false, errorMsg: "ACHIEVEMENT_OUTCOME_RECEIPT_REQUIRED" };
  }
  const results = [];
  for (const item of Array.isArray(delivery.items) ? delivery.items : []) {
    const typeID = positiveInteger(item && item.typeID);
    if (!typeID) continue;
    const traded = buildInventoryTypeValues(typeID);
    results.push(recordReceipted(characterID, METHOD_IDS.ITEM_TRADER_DELIVERY, `${delivery.receiptID}:${typeID}`,
      positiveInteger(item.quantity), {}, {
        item_traded: { item_type: traded.item_type, item_group: traded.item_group },
        item_trader: { item_type: [traderTypeID] },
      }));
  }
  return results.length ? combine(results) : nothing();
}

// Defend Factional Warfare Complexes. `factionID` is the militia whose complex was defended (the parameter is
// "Faction to Defend"), `complexArchetypeID` the complex's dungeon archetype (33 to 36, appConst).
function recordFwComplexDefence(characterID, outcome = {}) {
  const { positiveInteger, mergeValueMaps, buildLocationValues } = helpers;
  const keyed = {};
  const factionID = positiveInteger(outcome.factionID);
  const archetypeID = positiveInteger(outcome.complexArchetypeID);
  if (factionID) keyed.faction_dungeon_owner = { faction: [factionID] };
  if (archetypeID) keyed.fw_complex_type = { archetype: [archetypeID] };
  return helpers.recordCompletedOutcome(characterID, METHOD_IDS.FW_COMPLEX_DEFENCE, outcome.receiptID,
    mergeValueMaps(buildLocationValues(outcome.solarSystemID)), keyed);
}

// Enlist in Factional Warfare: one count per enlistment ("enlistments"), by the militia joined.
function recordFwEnlistment(characterID, enlistment = {}) {
  const { positiveInteger, nonNegativeInteger } = helpers;
  const factionID = positiveInteger(enlistment.factionID);
  const enlistedAtMs = nonNegativeInteger(enlistment.enlistedAtMs);
  if (!positiveInteger(characterID) || !factionID || !enlistedAtMs) {
    return { success: false, errorMsg: "ACHIEVEMENT_OUTCOME_RECEIPT_REQUIRED" };
  }
  return helpers.recordCompletedOutcome(characterID, METHOD_IDS.FW_ENLISTMENT,
    `fw-enlistment:${characterID}:${factionID}:${enlistedAtMs}`, { faction: [factionID] });
}

// Buy items through the Regional Marketplace: the items of a completed market fill, by type, group or category.
// Progress counts the items bought ("items bought").
function recordRegionalMarketItemPurchase(characterID, purchase = {}) {
  const { positiveInteger } = helpers;
  const typeID = positiveInteger(purchase.typeID);
  if (!typeID) return nothing();
  return recordReceipted(characterID, METHOD_IDS.REGIONAL_MARKET_ITEM_PURCHASE, purchase.receiptID,
    positiveInteger(purchase.quantity), buildInventoryTypeValues(typeID));
}

// Create Blueprint Copies: one count per copy delivered ("BPCs created"), by the copy's item type.
function recordBlueprintCopies(characterID, job = {}) {
  const { positiveInteger } = helpers;
  const typeID = positiveInteger(job.blueprintTypeID);
  if (!typeID) return nothing();
  return recordReceipted(characterID, METHOD_IDS.BLUEPRINT_COPY_CREATION, job.receiptID, positiveInteger(job.copies),
    {}, { output_item_type: buildInventoryTypeValues(typeID) });
}

// Research Material / Time Efficiency on a Blueprint Original: one count per delivered research job.
function recordBlueprintMaterialResearch(characterID, job = {}) {
  return recordReceipted(characterID, METHOD_IDS.BLUEPRINT_MATERIAL_RESEARCH, job.receiptID, 1);
}

function recordBlueprintTimeResearch(characterID, job = {}) {
  return recordReceipted(characterID, METHOD_IDS.BLUEPRINT_TIME_RESEARCH, job.receiptID, 1);
}

// Complete Relic Sites and Complete Data Sites are the client's separate counters for the two hacking site
// families (24.02 has no achievement that uses them yet); the completed site's family picks the method.
function recordHackingSiteFamilyCompletion(characterID, family, site = {}, options = {}) {
  const methodID = family === "relic" ? METHOD_IDS.RELIC_SITE_COMPLETION
    : family === "data" ? METHOD_IDS.DATA_SITE_COMPLETION : null;
  if (!methodID) return nothing();
  return helpers.recordCompletedOutcome(characterID, methodID, options.eventKey,
    helpers.buildLocationValues(site.solarSystemID || site.systemID));
}

module.exports = {
  METHOD_IDS,
  recordItemTraderDelivery,
  recordFwComplexDefence,
  recordFwEnlistment,
  recordRegionalMarketItemPurchase,
  recordBlueprintCopies,
  recordBlueprintMaterialResearch,
  recordBlueprintTimeResearch,
  recordHackingSiteFamilyCompletion,
};
