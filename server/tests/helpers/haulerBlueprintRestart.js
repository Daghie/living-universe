"use strict";
process.env.EVEJS_TEST_STORE_KEEP = "1";
const isolation = require("./testEnv")({ livingEconomy: true, testWorld: true });
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [stage, receiptFile] = process.argv.slice(2);
if (stage === "cold") {
  const saved = JSON.parse(fs.readFileSync(receiptFile));
  fs.copyFileSync(path.join(saved.storeRoot, "gamestore.sqlite"),
    path.join(isolation.storeRoot, "gamestore.sqlite"), fs.constants.COPYFILE_EXCL);
}
assert.equal(require("./referenceData").linkWorldData().available, true);
const root = "../../src/space/npc/ambientTraffic/";
const genesis = require(root + "livingEconomyBlueprintGenesis");
const authority = require(root + "livingEconomyBlueprintAuthority");
const industry = require("../../src/services/industry/industryRuntimeState");
const itemStore = require("../../src/services/inventory/itemStore");
const author = require("../../src/space/npc/governance/doctrineAuthoring");
const corporation = authority.listCorporations().find(row => row.factionName === "Caldari State");
const ownerID = corporation.corporationID, key = genesis.receiptKeyFor(ownerID);
const held = () => industry.listBlueprintInstancesByOwner(ownerID, null, null).blueprints
  .map(row => ({ itemID: row.itemID, typeID: row.typeID, materialEfficiency: row.materialEfficiency,
    timeEfficiency: row.timeEfficiency, original: row.original }))
  .sort((a, b) => a.itemID - b.itemID);

if (stage === "warm") {
  const rows = ["Bantam Blueprint", "Merlin Blueprint"].map(name => ({
    blueprintTypeID: author.itemTypeIDByName(name), blueprintName: name,
    materialEfficiency: 7, timeEfficiency: 14,
  }));
  assert.ok(!corporation.blueprints.some(row => row.blueprintTypeID === rows[1].blueprintTypeID),
    "the legacy library contains a design the new list no longer requires");
  const seeded = industry.seedBlueprintsForOwner(ownerID, corporation.headquarters.stationID, rows,
    { receiptKey: key, isCorporation: true,
      receiptMetadata: { source: "living-economy-bpo-genesis", revision: 1 } });
  assert.equal(seeded.success, true);
  const receipt = itemStore.getIdempotentGrantReceipt(key);
  assert.equal(receipt.success, true);
  assert.equal(receipt.data.metadata.blueprints, undefined, "legacy empire receipt has no frozen named list");
  assert.equal(held().length, 2);
  const saved = { storeRoot: isolation.storeRoot, receipt: receipt.data, held: held() };
  assert.equal(require("../../src/gameStore").flushAllSync().success, true);
  require("../../src/gameStore").shutdown("hauler-blueprint-warm");
  fs.writeFileSync(receiptFile, JSON.stringify(saved));
} else {
  assert.equal(stage, "cold");
  const saved = JSON.parse(fs.readFileSync(receiptFile));
  assert.deepEqual(held(), saved.held, "cold process loads the original items and research");
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = genesis.runGenesis({ force: true });
    assert.equal(result.success, true, JSON.stringify(result.corporations.filter(row => !row.success)));
    assert.equal(result.failures, 0);
    const own = result.corporations.find(row => row.corporationID === ownerID);
    assert.equal(own.duplicate, true);
    assert.equal(own.granted, 2);
    assert.deepEqual(held(), saved.held, "a new list neither adds nor removes an old world's originals");
    assert.deepEqual(itemStore.getIdempotentGrantReceipt(key).data, saved.receipt);
    if (attempt) assert.equal(result.granted, 0, "a repeated boot grants no faction another library");
  }
  require("../../src/gameStore").shutdown("hauler-blueprint-cold");
}
console.log("HAULER_BLUEPRINT_" + stage.toUpperCase() + "_OK");
