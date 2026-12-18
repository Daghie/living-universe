"use strict";
// P9b crash-row fixture: a destroyed structure's asset-safety wrap is created and acknowledged
// by the product path, then the process SIGKILLs itself before any debounce/slot flush can run.
// On the head (fence restored in structureAssetSafetyState.writeWrapTable) the acknowledged wrap
// and its item list are already on disk; on the base the wrap row is only in the game-store cache
// and the kill loses it (the item move itself is a durable local move, so the items land either
// way - the wrap that names them is what the sync fence protects).
require("../helpers/testEnv")();

const store = require("../../src/gameStore");
const itemStore = require("../../src/services/inventory/itemStore");
const { resolveItemByTypeID } = require("../../src/services/inventory/itemTypeRegistry");
const assetSafety = require("../../src/services/structure/structureAssetSafetyState");

const OWNER = 140000123;          // a character range id: getOwnerKindForAssetSafety -> "char"
const STRUCTURE_ID = 990000123;   // not a real world row: handleStructureDestroyed takes the object
const SOLAR_SYSTEM_ID = 30000142; // The Forge, has NPC stations for the default delivery target
const ITEM_TYPE_ID = 34;          // Tritanium: the registry's built-in fallback type, always resolvable

function fail(stage, detail) {
  console.log(`FIXTURE_FAIL ${stage} ${JSON.stringify(detail)}`);
  process.exit(2);
}

store.ensureTable("items");
const grant = itemStore.grantItemToOwnerLocation(
  OWNER,
  STRUCTURE_ID,
  itemStore.ITEM_FLAGS.HANGAR,
  resolveItemByTypeID(ITEM_TYPE_ID),
  5,
);
if (!grant.success) fail("seed-grant", grant);
const itemID = Number(grant.data.items[0].itemID);
const seeded = store.flushTableSync("items");
if (!seeded.success) fail("seed-flush", seeded);
console.log(`SEEDED ${JSON.stringify({ itemID, ownerID: OWNER, structureID: STRUCTURE_ID })}`);

const result = assetSafety.handleStructureDestroyed({
  structureID: STRUCTURE_ID,
  solarSystemID: SOLAR_SYSTEM_ID,
  typeID: 32226, // a SOV-family structure: asset safety is not disabled for it
  itemName: "P9b fence crash structure",
  ownerID: 98000001,
  ownerCorpID: 98000001,
}, { nowMs: Date.now() });

const wraps = result.success && result.data && Array.isArray(result.data.createdWraps)
  ? result.data.createdWraps.map((wrap) => ({ id: wrap.assetWrapID, itemIDs: wrap.itemIDs,
      collectionState: wrap.collectionState }))
  : [];
console.log(`ACK asset-safety wrap ${JSON.stringify({ success: result.success,
  errorMsg: result.errorMsg || null, wraps, movedItemIDs: result.data && result.data.movedItemIDs })}`);
if (!result.success) fail("handleStructureDestroyed", result);
// Right after the acknowledged call returns: no debounce, no worker slot, no cleanup.
process.kill(process.pid, "SIGKILL");
