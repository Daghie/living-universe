"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("weapon firing effects exclude mining turrets and support charges while retaining laser weapons", { skip }, () => {
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const { isWeaponModule } = require("../src/_secondary/factionStartingAmmo");
  for (const name of ["150mm Light AutoCannon I", "200mm Railgun I", "Dual Light Pulse Laser I", "Light Missile Launcher I"]) {
    const type = registry.resolveItemByName(name).match; assert.ok(type, name);
    assert.equal(isWeaponModule(type.typeID), true, name);
  }
  for (const name of ["Miner I", "Miner II", "Modulated Deep Core Miner II", "Modulated Strip Miner II", "Mining Foreman Burst I"]) {
    const type = registry.resolveItemByName(name).match; assert.ok(type, name);
    assert.equal(isWeaponModule(type.typeID), false, name);
  }
});

// Owner, 8 October 2026 (#275): salvage alone is the starting-material exception.
test("real nine-faction genesis has only the approved salvage and a local million shelf for each used weapon charge", { skip }, () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createDeploymentFitResolver } = require("../src/space/npc/ambientTraffic/livingDeploymentFits");
  const { isWeaponModule } = require("../src/_secondary/factionStartingAmmo");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const passive = require("../src/space/npc/ambientTraffic/livingFactionPassiveSupply");
  const resolveFit = createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const runtime = createLivingUniverseRuntime({ livingEconomyRuntime: {
    shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
  } });
  const nowMs = 1_700_000_000_000;
  const state = runtime.plan.buildPopulationPlan(1000, nowMs);
  runtime._testing.setRuntimeStateForTest(state, nowMs);
  const ledger = runtime.machines.getCorporationStockLedger(); ledger.clear();
  const result = runtime.machines.ensureCorporationStockGenesis(state, nowMs);
  assert.equal(result.issued, Object.keys(state.actors).length);
  assert.equal(result.deficits, 0);
  for (const tick of [nowMs, nowMs + 60000, nowMs + 86400000]) passive.process({ ledger, catalog, nowMs: tick });
  const pairs = new Map();
  for (const actor of Object.values(state.actors)) {
    const fit = resolveFit(actor); assert.ok(fit, actor.actorID);
    for (const binding of fit.chargeBindings) {
      if (!isWeaponModule(binding.moduleTypeID)) continue;
      const key = `${actor.factionID}:${binding.chargeTypeID}`;
      if (!pairs.has(key)) pairs.set(key, new Set());
      pairs.get(key).add(Number(actor.homeStationID));
    }
  }
  const factionIDs = new Set(Object.values(state.actors).map(actor => Number(actor.factionID)));
  assert.equal(factionIDs.size, 9);
  let lines = 0;
  for (const factionID of factionIDs) {
    const plan = ledger.factionResources.getStartingAmmo(factionID); assert.ok(plan);
    for (const line of plan.lines) {
      lines++;
      assert.deepEqual(new Set(line.bases.map(base => base.stationID)), pairs.get(`${factionID}:${line.typeID}`));
      assert.equal(ledger.factionResources.available(factionID, line.typeID), Math.max(1000000, line.spareQuantity));
      for (const base of line.bases) assert.ok(ledger.factionResources.available(factionID, line.typeID, base.stationID) >= base.spareQuantity);
    }
  }
  assert.equal(lines, pairs.size);
  assert.ok(lines > 30, "all factions' current weapon types are counted");
  const salvage = require("../src/_secondary/factionStartingSalvage");
  const salvageTypes = salvage.resolveSalvageTypes(require("../src/services/inventory/itemTypeRegistry").listItemTypes());
  const salvageIDs = new Set(salvageTypes.map(type => type.typeID));
  assert.equal(result.salvageGranted, 9 * 60 * 5000);
  for (const factionID of factionIDs) {
    const receipt = ledger.factionResources.getStartingSalvage(factionID);
    assert.equal(receipt.mode, "creation"); assert.equal(receipt.bases.length, 2);
    assert.deepEqual(receipt.types, salvageTypes.map(type => ({ ...type, quantity: 5000 })));
    for (const type of salvageTypes) {
      assert.equal(ledger.factionResources.available(factionID, type.typeID), 5000);
      for (const base of receipt.bases) {
        assert.equal(base.quantity, 2500);
        assert.equal(ledger.factionResources.available(factionID, type.typeID, base.stationID), 2500);
      }
    }
  }
  const materialTypes = new Set(catalog.TRADE_GOODS.filter(good =>
    ["low_mineral", "high_mineral", "salvage", "planetary", "ore", "ice", "ice_product"].includes(good.category)).map(good => good.typeID));
  for (const row of ledger.factionResources.listBalances()) if (materialTypes.has(row.typeID) && !salvageIDs.has(row.typeID)) assert.equal(row.available, 0);
  const before = ledger.getIndustrySnapshot();
  runtime.machines.ensureCorporationStockGenesis(state, nowMs + 1);
  const after = ledger.getIndustrySnapshot();
  assert.deepEqual(after.balances, before.balances);
  assert.deepEqual(after.custody, before.custody);
});
