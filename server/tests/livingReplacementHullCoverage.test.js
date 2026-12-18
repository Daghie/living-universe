"use strict";

require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const world = require("./helpers/referenceData").linkWorldData();
const config = require("../src/config");
const registry = require("../src/services/inventory/itemTypeRegistry");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");

test("each added hull can enter a funded replacement production line", { skip: !world.available }, () => {
  const original = config.livingEconomyFactionShipyardEnabled;
  config.livingEconomyFactionShipyardEnabled = false;
  try {
    for (const name of ["Alligator", "Khizriel", "Cerberus", "Vagabond", "Deimos", "Zealot"]) {
      const good = catalog.getGood(registry.resolveItemByName(name).match.typeID);
      assert.ok(good, name);
      const recipe = industry.getRecipe(good);
      assert.ok(recipe, name);
      const state = stateStore.buildDefaultState();
      industry._testing.ensureIndustryState(state);
      // Stock every station with the inputs of the recipe that station actually
      // runs: a pirate employer's headquarters buys funded minerals, so its
      // recipe differs from the generic (corporation-less) one.
      const candidate = catalog.STATIONS.map(station => {
        const stationRecipe = industry.getRecipe(good, station.corporationID);
        const getStockRow = (_stock, stationID, typeID) => ({
          station_id: stationID,
          type_id: typeID,
          quantity: (stationRecipe?.materials.find(row => row.typeID === typeID)?.quantityPerRun || 0) * 100,
          price: catalog.getGood(typeID)?.priceAnchor || 1,
        });
        return industry._testing.buildCandidate(
          state, new Map(), getStockRow, station, good, 1700000000000,
          { priorityDemandUnits: 1, priorityRequirementKind: "hull" },
        );
      }).find(Boolean);
      assert.ok(candidate, `${name} has no station that accepts its replacement job`);
      assert.equal(candidate.outputQuantity, 1);
      assert.ok(candidate.inputs.every(row => row.quantity > 0 && row.available >= row.quantity));
    }
  } finally {
    config.livingEconomyFactionShipyardEnabled = original;
  }
});

for (const name of ["Alligator", "Khizriel", "Cerberus", "Vagabond", "Deimos", "Zealot"]) {
  test(`${name} has stock and a funded replacement recipe`, { skip: !reference.available }, () => {
    const resolved = registry.resolveItemByName(name);
    assert.equal(resolved.success, true);
    const good = catalog.getGood(resolved.match.typeID);
    assert.ok(good, `${name} is missing from replacement stock`);
    assert.equal(good.name, name);
    const original = config.livingEconomyFactionShipyardEnabled;
    config.livingEconomyFactionShipyardEnabled = false;
    try {
      const recipe = industry.getRecipe(good);
      assert.ok(recipe, `${name} cannot be rebuilt`);
      assert.equal(recipe.productTypeID, good.typeID);
      assert.ok(recipe.materials.length > 0);
      // DECISIONS-queue-20261002.md, #254/#264 item 9 (3 Oct 2026): refine
      // every ore first; advanced replacement bills consume its real outputs.
      assert.ok(recipe.materials.every(row => row.quantityPerRun > 0 &&
        catalog.getGood(row.typeID) && catalog.getGood(row.typeID).category !== catalog.CATEGORY.ORE));
      assert.ok(recipe.materials.some(row => catalog.isMineralGood(catalog.getGood(row.typeID))));
      if (!catalog.isPirateFactionHull(good.typeID)) {
        assert.equal(catalog.getProductRaceID(good), resolved.match.raceID);
      }
    } finally {
      config.livingEconomyFactionShipyardEnabled = original;
    }
  });
}

for (const [name, factionID] of [["Alligator", 500010], ["Khizriel", 500011]]) {
  test(`${name} comes from its owning faction's shipyard`, { skip: !world.available }, () => {
    const good = catalog.getGood(registry.resolveItemByName(name).match.typeID);
    assert.ok(good);
    assert.equal(catalog.getPirateFactionID(good), factionID);
    const original = config.livingEconomyFactionShipyardEnabled;
    config.livingEconomyFactionShipyardEnabled = true;
    try {
      assert.equal(industry.getRecipe(good).factionRecipe, "materials");
      assert.equal(industry.getRecipe(good).permanentAccess, true);
      const stations = catalog.getFactionShipyardStations(factionID, good);
      assert.ok(stations.length > 0);
      assert.ok(stations.every(station => station.factionID === factionID));
    } finally {
      config.livingEconomyFactionShipyardEnabled = original;
    }
  });
}
