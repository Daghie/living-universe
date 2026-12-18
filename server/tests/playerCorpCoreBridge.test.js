"use strict";

require("./helpers/testEnv")();

// LU Corp's code reads its managed-fleet layer through coreBridge. On LU that
// layer is the server's own engine: these are the features it offers, and the
// ones it leaves out so the corp takes the paths it has for their absence.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const bridge = require("../src/_secondary/playerCorporations/coreBridge");
const engine = require("../src/modApi");

test("the engine, ship cap, identity, stand-in and doctrine come from LU's own modules", () => {
  const core = bridge.getCore();
  for (const feature of ["engine", "budget", "identity", "standIn", "doctrine"]) {
    assert.equal(bridge.coreHas(feature), true, feature);
  }
  assert.equal(core.engine, engine.miningNpcOperations);
  assert.equal(core.budget, engine.npcPhysicalBudget);
  assert.equal(core.npcCatalogRegistry, engine.npcCatalogRegistry);
  assert.equal(core.doctrine, engine.doctrineAuthoring);
  assert.equal(typeof core.standIn.registerProvider, "function");
  assert.equal(typeof core.standIn.createSession, "function");
  assert.equal(core.standIn.supportsStructures, true);
});

test("member hull salvage and the site helpers are not offered yet; the pilot brain is", () => {
  assert.equal(bridge.coreHas("pilotBrain"), true);
  for (const feature of ["memberSalvage", "sites", "scan", "offGridMining", "command", "client", "tags", "ids"]) {
    assert.equal(bridge.coreHas(feature), false, feature);
  }
  assert.deepEqual(bridge.registerWithCore({ start: 9_000_000, end: 9_999_999 }), []);
  assert.equal(bridge.resolveCommands(), null, "/corpmember goes through chatCommands' own route");
});

test("services answer once the corp's exec hands over the ServiceManager", () => {
  bridge.setServiceManager(null);
  assert.equal(bridge.coreHas("services"), false);
  assert.equal(bridge.getCore().services.lookup("marketProxy"), null);
  bridge.setServiceManager({ lookup: (name) => (name === "marketProxy" ? { name } : null) });
  assert.equal(bridge.coreHas("services"), true);
  assert.deepEqual(bridge.getCore().services.lookup("marketProxy"), { name: "marketProxy" });
  bridge.setServiceManager(null);
});

test("identity is LU's pilot directory, chat runtime and employee projection", () => {
  const identity = bridge.resolveIdentity();
  assert.equal(identity.interim, false);
  assert.equal(identity.pilotDirectory, engine.livingUniversePilotDirectory);
  assert.equal(identity.projection, engine.corpReadOnlyEmployeeProjection);
  assert.equal(identity.chatRuntime, require(path.join(__dirname, "..", "src", "_secondary", "chat", "chatRuntime")));
  assert.equal(typeof identity.projection.registerSyntheticEmployeeRemover, "function");
});
