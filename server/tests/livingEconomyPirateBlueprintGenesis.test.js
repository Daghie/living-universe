"use strict";
require("./helpers/testEnv")({ blueprintOriginalsInUse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function modules(faction) {
  const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority");
  return { authority, corporation: authority.listCorporations().find(row => row.factionName === faction),
    genesis: require("../src/space/npc/ambientTraffic/livingEconomyBlueprintGenesis"),
    industry: require("../src/services/industry/industryRuntimeState"),
    items: require("../src/services/inventory/itemStore"),
    holdings: require("../src/space/npc/ambientTraffic/livingEconomyBlueprintHoldings") };
}
const originals = (items, id) => Object.values(items.getAllItems()).filter(row => Number(row.ownerID) === id && Number(row.singleton) === 1);

test("a pirate's held original is retained and only its missing library is granted", { skip }, t => {
  const { authority, corporation: c, genesis, industry, items } = modules("Guristas Pirates");
  const first = c.blueprints[0];
  const seed = industry.seedBlueprintForOwner(c.corporationID, c.headquarters.stationID, {
    blueprintTypeID: first.blueprintTypeID, isCorporation: true, original: true,
    materialEfficiency: 8, timeEfficiency: 16 });
  assert.equal(seed.success, true);
  const heldBefore = originals(items, c.corporationID).map(row => row.itemID);
  assert.equal(heldBefore.length, 1);
  t.mock.method(authority, "listCorporations", () => [c]);
  const result = genesis.runGenesis({ force: true });
  assert.equal(result.failures, 0); assert.equal(result.granted, c.blueprints.length - 1);
  const held = industry.listBlueprintInstancesByOwner(c.corporationID, null, null).blueprints;
  assert.equal(held.length, c.blueprints.length);
  assert.equal(held.filter(row => row.typeID === first.blueprintTypeID).length, 1);
  const retained = held.find(row => row.itemID === heldBefore[0]);
  assert.equal(retained.materialEfficiency, 8); assert.equal(retained.timeEfficiency, 16);
  const receipt = items.getIdempotentGrantReceipt(genesis.receiptKeyFor(c.corporationID));
  assert.equal(receipt.data.metadata.blueprints.length, c.blueprints.length - 1);
  const before = originals(items, c.corporationID);
  assert.equal(genesis.runGenesis({ force: true }).granted, 0);
  assert.deepEqual(originals(items, c.corporationID), before);
});

test("a receipt committed before blueprint-state refusal replays its frozen bill without another item", { skip }, t => {
  const { authority, corporation: c, genesis, industry, items, holdings } = modules("Angel Cartel");
  t.mock.method(authority, "listCorporations", () => [c]);
  const first = c.blueprints[0];
  assert.equal(holdings.findOriginal(c.corporationID, first.blueprintTypeID, first.productTypeID), null);
  const database = require("../src/gameStore"), write = database.write;
  let refused = false;
  t.mock.method(database, "write", function(table, ...args) {
    if (String(table).startsWith("industryBlueprintState")) { refused = true; return { success: false, errorMsg: "TEST_BLUEPRINT_STATE_REFUSAL" }; }
    return write.call(this, table, ...args);
  });
  const failed = genesis.runGenesis({ force: true });
  assert.equal(refused, true); assert.equal(failed.failures, 1);
  assert.equal(failed.corporations[0].errorMsg, "BLUEPRINT_STATE_PERSIST_FAILED");
  const before = originals(items, c.corporationID);
  assert.equal(before.length, c.blueprints.length);
  const receipt = items.getIdempotentGrantReceipt(genesis.receiptKeyFor(c.corporationID));
  assert.equal(receipt.found, true); assert.equal(receipt.data.metadata.blueprints.length, c.blueprints.length);
  t.mock.restoreAll(); t.mock.method(authority, "listCorporations", () => [c]);
  const retry = genesis.runGenesis({ force: true });
  assert.equal(retry.failures, 0); assert.equal(retry.granted, 0);
  assert.equal(retry.corporations[0].statesWritten, c.blueprints.length);
  assert.deepEqual(originals(items, c.corporationID), before);
  assert.equal(industry.listBlueprintInstancesByOwner(c.corporationID, null, null).blueprints.length, c.blueprints.length);
  assert.ok(holdings.findOriginal(c.corporationID, first.blueprintTypeID, first.productTypeID), "a repaired grant invalidates a cached miss");
  assert.equal(genesis.runGenesis({ force: true }).granted, 0);
  assert.deepEqual(originals(items, c.corporationID), before);
});

test("a fully held pirate library needs no genesis mint or empty receipt", { skip }, t => {
  const { authority, corporation: c, genesis, industry, items } = modules("Sansha's Nation");
  const result = industry.seedBlueprintsForOwner(c.corporationID, c.headquarters.stationID, c.blueprints, {
    isCorporation: true, receiptKey: "test-prior-sansha-library" });
  assert.equal(result.success, true);
  t.mock.method(authority, "listCorporations", () => [c]);
  const before = originals(items, c.corporationID);
  assert.equal(before.length, c.blueprints.length);
  for (let start = 0; start < 2; start++) {
    const boot = genesis.runGenesis({ force: true });
    assert.equal(boot.failures, 0); assert.equal(boot.granted, 0);
    assert.deepEqual(originals(items, c.corporationID), before);
  }
  assert.equal(items.getIdempotentGrantReceipt(genesis.receiptKeyFor(c.corporationID)).found, false);
});
