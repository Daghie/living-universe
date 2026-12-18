"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const runtimeDir = path.resolve(__dirname, "../src/space/runtime");

// Execute the production boundary, weaponCycle and weaponSnapshot modules with
// explicit dogma dependencies. No product dependency graph or store is opened.
// In particular, do not manufacture weaponCycle's export shape in this fixture:
// importing the builder from that real module must reproduce the live failure.
function fixture(family, overloaded, previouslyOverloaded) {
  const moduleItem = { itemID: 42, typeID: 100, flagID: 27 };
  const shipItem = { itemID: 99, typeID: 200 };
  const chargeItem = { itemID: 43, typeID: 300 };
  const skillMap = new Map();
  const contexts = [{ moduleID: 42, isOverload: true }];
  const calls = [];
  const entity = {
    kind: "ship",
    itemID: shipItem.itemID,
    characterID: 90_000_001,
    overloadModuleEffects: new Map(overloaded ? [[42, contexts[0]]] : []),
  };
  const state = {
    moduleID: 42,
    weaponFamily: family,
    isGeneric: true,
    durationMs: 1000,
    durationAttributeID: 51,
    capNeed: 10,
    reactivationDelayMs: 0,
    overloadAppliedToAttrs: previouslyOverloaded,
  };
  const fittedItems = [moduleItem, chargeItem];
  const modifiers = {
    collectWeaponModifierEntriesForTarget: () => ({ moduleEntries: [], chargeEntries: [] }),
  };
  const dependencies = new Map([
    ["entityDogmaView", {
      getEntityRuntimeShipItem: () => shipItem,
      getEntityRuntimeSkillMap: () => skillMap,
      getEntityRuntimeFittedItems: () => fittedItems,
      getEntityRuntimeLoadedCharge: () => chargeItem,
      getShipEntityInventoryCharacterID: () => entity.characterID,
      getEntityRuntimeActiveModuleContexts: (_entity, options) => {
        assert.equal(options.excludeModuleID, moduleItem.itemID);
        assert.equal(options.includeOverloadModuleID, moduleItem.itemID);
        return overloaded ? contexts : [];
      },
    }],
    ["numbers", {
      toInt: (value, fallback = 0) => Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback,
      toFiniteNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    }],
    ["liveFittingState", { isStructureDogmaHost: () => false }],
    ["starbaseDefenseRuntime", { isStarbaseBattery: () => false }],
    ["npcEquipment", { isNativeNpcEntity: () => false }],
    ["activeShipModifiers", { collectEntityWormholeLocationModifierSources: () => [] }],
    ["propulsionModule", { isPropulsionModuleEffectState: () => false }],
    ["shipCloak", { resolveActiveModuleEffectRecord: () => null }],
    ["hostileModuleRuntime", modifiers],
    ["assistanceModuleRuntime", modifiers],
    ["weaponDogma", {
      isTurretCycleWeaponFamily: value => value === "projectileTurret",
      isMissileWeaponFamily: value => value === "missileLauncher",
      buildWeaponModuleSnapshot: options => {
        calls.push(options);
        assert.equal(options.shipItem, shipItem);
        assert.equal(options.moduleItem, moduleItem);
        assert.equal(options.chargeItem, chargeItem);
        assert.equal(options.fittedItems, fittedItems);
        assert.equal(options.skillMap, skillMap);
        assert.equal(options.activeModuleContexts.length, overloaded ? 1 : 0);
        return { durationMs: overloaded ? 800 : 1000, capNeed: overloaded ? 12 : 10 };
      },
    }],
    ["moduleAttributes", {
      getGenericModuleRuntimeAttributes: (_character, _ship, _module, _charge, snapshot) => snapshot,
    }],
  ]);
  const cache = new Map();
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports;
    const filename = path.join(runtimeDir, `${name}.js`);
    const module = { exports: {} };
    cache.set(name, module);
    const wrapper = vm.runInThisContext(
      `(function(require, module, exports, __dirname, __filename) {\n${fs.readFileSync(filename, "utf8")}\n})`,
      { filename },
    );
    wrapper(id => {
      if (id === "path") return path;
      const basename = path.basename(id, ".js");
      if (["weaponCycle", "weaponSnapshot"].includes(basename)) return load(basename);
      return dependencies.get(basename) || {};
    }, module, module.exports, runtimeDir, filename);
    return module.exports;
  }
  return {
    refresh: load("moduleCycleBoundarySnapshot").refreshEffectRuntimeAttributesForOverloadChange,
    entity, moduleItem, state, calls,
  };
}

for (const family of ["missileLauncher", "projectileTurret"]) {
  for (const overloaded of [true, false]) {
    test(`${family} refreshes overload ${!overloaded} -> ${overloaded} at the cycle boundary`, () => {
      const f = fixture(family, overloaded, !overloaded);
      assert.equal(f.refresh({}, f.entity, f.moduleItem, f.state), true);
      assert.equal(f.calls.length, 1);
      assert.equal(f.state.durationMs, overloaded ? 800 : 1000);
      assert.equal(f.state.capNeed, overloaded ? 12 : 10);
      assert.equal(f.state.overloadAppliedToAttrs, overloaded);
      // Repeated ticks after the transition do not rebuild the snapshot.
      assert.equal(f.refresh({}, f.entity, f.moduleItem, f.state), false);
      assert.equal(f.calls.length, 1);
    });
    test(`${family} leaves unchanged overload=${overloaded} alone`, () => {
      const f = fixture(family, overloaded, overloaded);
      assert.equal(f.refresh({}, f.entity, f.moduleItem, f.state), false);
      assert.equal(f.calls.length, 0);
      assert.equal(f.state.durationMs, 1000);
      assert.equal(f.state.overloadAppliedToAttrs, overloaded);
    });
  }
}
