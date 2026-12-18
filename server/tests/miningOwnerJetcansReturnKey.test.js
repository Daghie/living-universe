"use strict";

require("./helpers/testEnv")();

// Item 23 R3: his ore returned to his hangar is granted under a key from the custody receipt, so a crash
// between the grant and the receipt's removal (the replay) grants once.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require("./helpers/referenceData").linkReferenceData();

const VELDSPAR = 1_230;
const OWNER = 140000501;

test("R3 his hangar grant is keyed by the receipt: a crash between the grant and the receipt removal grants once", () => {
  const itemStore = require(path.join(__dirname, "..", "src", "services", "inventory", "itemStore"));
  const characterState = require(path.join(__dirname, "..", "src", "services", "character", "characterState"));
  const { returnForeignOre } = require(path.join(__dirname, "..", "src", "services", "mining", "miningNpcOperations"));
  const grants = new Map();
  const saved = { idem: itemStore.grantItemsToOwnerLocationIdempotent, plain: itemStore.grantItemsToOwnerLocation, rec: characterState.getCharacterRecord };
  let plainCalls = 0;
  itemStore.grantItemsToOwnerLocationIdempotent = (owner, loc, flag, entries, options) => {
    const dup = grants.has(options.receiptKey);
    if (!dup) grants.set(options.receiptKey, entries.map((e) => e.quantity));
    return { success: true, duplicate: dup };
  };
  itemStore.grantItemsToOwnerLocation = () => { plainCalls += 1; return { success: true }; };
  characterState.getCharacterRecord = () => ({ stationID: 60003760 });
  try {
    const lines = [{ typeID: VELDSPAR, units: 1_000 }];
    assert.equal(returnForeignOre(OWNER, lines, "foreign-can:5151:7001:1:1").success, true);
    assert.equal(returnForeignOre(OWNER, lines, "foreign-can:5151:7001:1:1").success, true, "the replay after the crash");
    assert.equal(grants.size, 1, "one grant");
    assert.equal(plainCalls, 0, "never the un-keyed grant");
  } finally {
    itemStore.grantItemsToOwnerLocationIdempotent = saved.idem;
    itemStore.grantItemsToOwnerLocation = saved.plain;
    characterState.getCharacterRecord = saved.rec;
  }
});
