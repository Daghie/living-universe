"use strict";
// Fresh-process reader for the P9b crash row: opens the isolated store exactly as a restart
// would (read path only: listWraps refresh:false, findItemById) and prints one READ json line.
require("../helpers/testEnv")();

const itemStore = require("../../src/services/inventory/itemStore");
const assetSafety = require("../../src/services/structure/structureAssetSafetyState");

const [assetWrapID, itemID] = process.argv.slice(2).map((value) => Number(value));
const wrap = assetSafety.listWraps({ refresh: false, includeDelivered: true })
  .find((candidate) => Number(candidate.assetWrapID) === assetWrapID) || null;
const item = itemID > 0 && typeof itemStore.findItemById === "function"
  ? itemStore.findItemById(itemID)
  : null;
console.log(`READ ${JSON.stringify({
  found: Boolean(wrap),
  wrap: wrap ? {
    assetWrapID: wrap.assetWrapID,
    ownerID: wrap.ownerID,
    ownerKind: wrap.ownerKind,
    sourceStructureID: wrap.sourceStructureID,
    collectionState: wrap.collectionState,
    itemIDs: wrap.itemIDs,
    legStates: (wrap.collectionLegs || []).map((leg) => leg.status),
  } : null,
  item: item ? {
    itemID: item.itemID,
    ownerID: item.ownerID,
    locationID: item.locationID,
    flagID: item.flagID,
  } : null,
})}`);
