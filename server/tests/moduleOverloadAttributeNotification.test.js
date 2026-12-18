"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const runtimeDir = path.resolve(__dirname, "../src/space/runtime");
const modulesDir = path.resolve(runtimeDir, "../modules");

// Pre-heating a non-cycling module reaches this owner-tooltip notification
// immediately (scene/modules.js setModuleOverloadState). Execute the real heat,
// moduleAttributes and liveModuleAttributes modules without opening a store.
function fixture(hot, { owner = true, ready = true } = {}) {
  const moduleItem = { itemID: 42, typeID: 100 };
  const shipItem = { itemID: 99, typeID: 200 };
  const session = { characterID: 90_000_001 };
  const entity = { kind: "ship", itemID: 99, session };
  const calls = [];
  const notifications = [];
  const value = hot ? 800 : 1000;
  // Since EveJS 261115.2 liveModuleAttributes reads the module's map from the
  // Dogma graph (dogma/evaluator/fitGraph): one graph for the fit, then the
  // module's attributes read off it. The stubs stand in for that graph; the
  // value still comes from the module's own attribute map, read for item 42.
  const graph = { stub: "fit graph" };
  const graphReads = [];
  const dependencies = new Map([
    ["liveFittingState", {
      getAttributeIDByNames: () => 0,
      getTypeEffectRecords: () => [],
      buildEffectiveItemAttributeMap: item => {
        calls.push(item);
        return { 51: value };
      },
      isStructureDogmaHost: () => false,
      resolveDogmaSkillMapForHost: () => new Map(),
      resolveFitEvaluationContext: (_charID, ship, options) => ({ ship, options }),
    }],
    ["fitGraph", {
      buildFitGraphFromContext: (context) => {
        assert.equal(context.ship, shipItem);
        return { graph };
      },
      readModuleAttributeMap: (builtGraph, moduleID, attributes) => {
        assert.equal(builtGraph, graph);
        graphReads.push(moduleID);
        return attributes;
      },
    }],
    ["npcCapabilityResolver", { buildNpcEffectiveModuleItem: item => item }],
    ["entityDogmaView", {
      getEntityRuntimeShipItem: () => shipItem,
      getEntityRuntimeLoadedCharge: () => null,
      getEntityRuntimeSkillMap: () => new Map(),
      getEntityRuntimeFittedItems: () => [moduleItem],
      getEntityRuntimeActiveModuleContexts: (_entity, options) => {
        assert.equal(options.excludeModuleID, moduleItem.itemID);
        assert.equal(options.includeOverloadModuleID, moduleItem.itemID);
        return [];
      },
    }],
    ["entityOwnerSession", { getOwningSessionForEntity: () => owner ? session : null }],
    ["destinyDeliveryEligibility", { isReadyForDestiny: () => ready }],
    ["sessionNotificationTime", { resolveSessionNotificationFileTime: () => 123 }],
    ["attributeChangeNotification", {
      buildAttributeChange: (_session, itemID, attributeID, amount, _oldValue, when) =>
        ({ itemID, attributeID, amount, when }),
      notifyAttributeChanges: (owner, changes) => {
        assert.equal(owner, session);
        notifications.push(...changes);
        return true;
      },
    }],
    ["numbers", {
      toInt: (number, fallback = 0) => Number.isFinite(Number(number)) ? Math.trunc(Number(number)) : fallback,
      toFiniteNumber: (number, fallback = 0) => Number.isFinite(Number(number)) ? Number(number) : fallback,
      roundNumber: number => number,
    }],
  ]);
  const cache = new Map();
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports;
    const dirname = name === "liveModuleAttributes" ? modulesDir : runtimeDir;
    const filename = path.join(dirname, `${name}.js`);
    const module = { exports: {} };
    cache.set(name, module);
    const wrapper = vm.runInThisContext(
      `(function(require, module, exports, __dirname, __filename) {\n${fs.readFileSync(filename, "utf8")}\n})`,
      { filename },
    );
    wrapper(id => {
      if (id === "path") return path;
      const basename = path.basename(id, ".js");
      if (["moduleAttributes", "liveModuleAttributes"].includes(basename)) return load(basename);
      return dependencies.get(basename) || {};
    }, module, module.exports, dirname, filename);
    return module.exports;
  }
  return {
    notify: load("moduleHeat").notifyOverloadModifiedModuleAttributesToOwner,
    entity, moduleItem, calls, notifications, value, graphReads,
  };
}

for (const hot of [true, false]) {
  test(`owner receives modified attributes when pre-heat is ${hot ? "enabled" : "disabled"}`, () => {
    const f = fixture(hot);
    const effectRecord = {
      effectCategoryID: 5,
      modifierInfo: [{ func: "ItemModifier", domain: "itemID", modifiedAttributeID: 51 }],
    };
    assert.equal(f.notify({}, f.entity, f.moduleItem, effectRecord, 100), true);
    assert.deepEqual(f.calls, [f.moduleItem]);
    assert.deepEqual(f.graphReads, [42], "the module's map is read off the fit's Dogma graph");
    assert.deepEqual(f.notifications, [{ itemID: 42, attributeID: 51, amount: f.value, when: 123 }]);
  });
}

for (const [name, options, modifierInfo] of [
  ["no owner", { owner: false }, [{ func: "ItemModifier", domain: "itemID", modifiedAttributeID: 51 }]],
  ["owner not ready", { ready: false }, [{ func: "ItemModifier", domain: "itemID", modifiedAttributeID: 51 }]],
  ["missing modifier metadata", {}, undefined],
  ["no item attribute modifiers", {}, [{ func: "LocationModifier", domain: "shipID", modifiedAttributeID: 51 }]],
]) {
  test(`overload notification skips ${name} without building attributes`, () => {
    const f = fixture(true, options);
    assert.equal(f.notify({}, f.entity, f.moduleItem, { modifierInfo }, 100), false);
    assert.equal(f.calls.length, 0);
    assert.equal(f.graphReads.length, 0);
    assert.equal(f.notifications.length, 0);
  });
}
