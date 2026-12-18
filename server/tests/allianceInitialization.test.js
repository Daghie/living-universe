"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const database = require("../src/gameStore");
const statePath = require.resolve("../src/services/corporation/corporationState");

for (const [label, payload] of [
  ["empty store", {}],
  ["missing counter", { _meta: {}, records: {} }],
  ["invalid counter", { _meta: { nextCustomAllianceID: 0 }, records: {} }],
  ["existing counter", { _meta: { nextCustomAllianceID: 99012345 }, records: {} }],
]) {
  test(`alliance creation survives repeated initialization with ${label}`, () => {
    database.ensureTable("alliances");
    assert.equal(database.write("alliances", "/", payload).success, true);
    delete require.cache[statePath];
    const state = require(statePath);
    const first = state.ensureAlliancesInitialized();
    const nextID = first._meta.nextCustomAllianceID;
    assert.ok(Number.isSafeInteger(nextID) && nextID > 0);
    if (label === "existing counter") assert.equal(nextID, 99012345);
    assert.equal(state.ensureAlliancesInitialized()._meta.nextCustomAllianceID, nextID);
    assert.equal(state.setCorporationRecord({
      corporationID: 98012345,
      corporationName: "Initialization Test Corporation",
      tickerName: "INITC",
      isNPC: false,
      allianceID: null,
    }).success, true);
    const create = () => state.createCustomAllianceForCorporation(
      90012345, 98012345, "Initialization Test Alliance",
      { shortName: "INITA", foundingOperationID: "test:alliance-initialization" },
    );
    const created = create();
    assert.equal(created.success, true, created.errorMsg);
    assert.equal(created.data.allianceID, nextID);
    assert.equal(state.getAllianceRecord(nextID).allianceName, "Initialization Test Alliance");
    assert.equal(state.getCorporationRecord(98012345).allianceID, nextID);
    const repeated = create();
    assert.equal(repeated.success, true, repeated.errorMsg);
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.data.allianceID, nextID);
    assert.equal(state.ensureAlliancesInitialized()._meta.nextCustomAllianceID, nextID + 1);
  });
}
