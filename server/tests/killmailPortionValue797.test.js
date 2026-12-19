"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// PR 797 (Monitor killmails): basePrice is the price of one PORTION (ore, ammunition: 100 or more), so a killmail
// values a unit at basePrice / portionSize. The stored killmail iskLost feeds the bounty cap (playerBountyState),
// so a x100 error here is a money error. The type registry is stubbed BEFORE the two modules load (both
// destructure resolveItemByTypeID), so these rows do not depend on the game data tables.

const TYPES = {
  99001: { basePrice: 10_000, portionSize: 100 },   // an ore: 10000 per portion of 100
  99002: { basePrice: 50, portionSize: 1 },
  99003: { basePrice: 700 },                         // no portionSize on the record
  99004: { basePrice: 900, portionSize: 0 },         // a bad portion must not divide by zero
  99005: { basePrice: 10_000, portionSize: 100 },
};
const registry = require(path.join(__dirname, "..", "src", "services", "inventory", "itemTypeRegistry"));
registry.resolveItemByTypeID = (typeID) => TYPES[typeID] || null;
const { sumItemLossValue } = require("../src/space/combat/killmailTracker")._testing;
const { buildKillmailPreparationOptions } = require("../src/services/killmail/killmailState");

test("sumItemLossValue values a 825-unit ore hold at basePrice/portionSize per unit, not per portion", () => {
  assert.equal(sumItemLossValue([{ typeID: 99001, qtyDropped: 825, qtyDestroyed: 0 }]), 82_500, "825 x 10000/100");
  assert.equal(sumItemLossValue([{ typeID: 99001, qtyDropped: 400, qtyDestroyed: 425 }]), 82_500, "dropped + destroyed");
});

test("sumItemLossValue: portion 1, a missing portionSize and a zero portionSize all price per unit, and contents add up", () => {
  assert.equal(sumItemLossValue([{ typeID: 99002, qtyDestroyed: 3 }]), 150);
  assert.equal(sumItemLossValue([{ typeID: 99003, qtyDestroyed: 2 }]), 1_400);
  assert.equal(sumItemLossValue([{ typeID: 99004, qtyDestroyed: 1 }]), 900);
  assert.equal(sumItemLossValue([{ typeID: 99002, qtyDestroyed: 1,
    contents: [{ typeID: 99005, qtyDropped: 100, qtyDestroyed: 0 }] }]), 50 + 10_000, "a hold's cargo is priced by its portion too");
});

test("the killmail record's basePrices (getTypeBasePrice) carry the per-unit price", () => {
  const options = buildKillmailPreparationOptions({ victimShipTypeID: 99002,
    items: [{ typeID: 99001, contents: [{ typeID: 99004 }] }, { typeID: 99003 }] }, 1);
  assert.deepEqual(options.basePrices, { 99002: 50, 99001: 100, 99004: 900, 99003: 700 });
});
