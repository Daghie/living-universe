"use strict";

require("./helpers/testEnv")();

// b34 combat in view, slice 2: the engine side of the combat presence (where a
// pilot is drawn, profile rows, spawn and order calls). Fakes only.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { SITE_STANDOFF_METERS, SITE_RING_METERS, buildCombatHulls } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpCombatWiring"));

const A = 30000001;
const B = 30000002;
const C = 30000003;
const CORP = 98000001;
const CHAR1 = 2129000001;
const CHAR2 = 2129000002;

function make({ registry = true, instances = null } = {}) {
  const rows = [];
  const calls = { spawn: [], order: [], destroy: [] };
  const entities = new Map();
  const list = instances || {
    [A]: [
      { instanceID: 12, siteFamily: "combat", siteKind: "anomaly" },
      { instanceID: 11, siteFamily: "combat", siteKind: "anomaly" },
      { instanceID: 10, siteFamily: "combat", siteKind: "signature" },
    ],
  };
  const positions = { 10: { x: 999, y: 0, z: 0 }, 11: { x: 1000, y: 0, z: 0 }, 12: { x: 2000, y: 0, z: 0 } };
  const npc = {
    spawnNpcBatchInSystem: (systemID, options) => {
      calls.spawn.push([systemID, options]);
      entities.set(777, { itemID: 777 });
      return { success: true, data: { spawnedEntityIDs: [777] } };
    },
    issueManualOrder: (entityID, order) => { calls.order.push([entityID, order]); return { success: true }; },
    destroyNpcControllerByEntityID: (entityID) => { calls.destroy.push(entityID); entities.delete(entityID); return { success: true }; },
  };
  const scene = { getEntityByID: (id) => entities.get(id) || null };
  const built = buildCombatHulls({
    engine: {
      worldData: { getAsteroidBeltsForSystem: (id) => (id === B ? [{ itemID: 5, position: { x: 50, y: 0, z: 0 } }] : []) },
      dungeonRuntime: {
        listActiveInstancesBySystem: (id) => list[id] || [],
        getInstance: (instanceID) => ({ instanceID, position: positions[instanceID] }),
      },
    },
    core: registry ? { npcCatalogRegistry: { registerRuntimeNpcRowSource: (source) => { rows.push(source); return { success: true }; } } } : null,
    npc,
    getScene: (systemID) => (systemID === A ? scene : null),
    typeName: (typeID) => `Type ${typeID}`,
    log: { warn() {} },
  });
  return { built, rows, calls, entities, scene };
}

test("siteFor: a combat anomaly (never a signature) is the site, picked by member from the instances in ID order, stood off its beacon", () => {
  const { built } = make();
  const one = built.siteFor(A, 2);
  const two = built.siteFor(A, 3);
  assert.equal(one.kind, "anomaly");
  assert.ok(Math.abs(one.position.x - (1000 + SITE_STANDOFF_METERS)) <= SITE_RING_METERS, "member 2 stands off anomaly 11 (first by ID)");
  assert.ok(Math.abs(two.position.x - (2000 + SITE_STANDOFF_METERS)) <= SITE_RING_METERS, "member 3 stands off anomaly 12");
});

test("siteFor: two members at one site do not share a point", () => {
  const { built } = make();
  const first = built.siteFor(A, CHAR1);
  const second = built.siteFor(A, CHAR1 + 2);
  assert.notDeepEqual(first.position, second.position);
});

test("siteFor: no anomaly falls back to a belt, no belt either gives nothing", () => {
  const { built } = make();
  const belt = built.siteFor(B, CHAR1);
  assert.equal(belt.kind, "belt");
  assert.ok(Math.abs(belt.position.x - (50 + SITE_STANDOFF_METERS)) <= SITE_RING_METERS);
  assert.equal(built.siteFor(C, CHAR1), null);
});

test("spawn registers one unarmed profile per hull type under its own operator kind, apart from the haulers", () => {
  const { built, rows, calls } = make();
  const request = {
    systemID: A, characterID: CHAR1, corporationID: CORP, hullTypeID: 587, name: "Rat Ron", key: String(CHAR1), position: { x: 5, y: 0, z: 0 },
    scene: { getEntityByID: (id) => ({ itemID: id }) },
  };
  assert.equal(built.hulls.spawn(request), 777);
  const [systemID, options] = calls.spawn[0];
  assert.equal(systemID, A);
  assert.deepEqual([options.amount, options.transient, options.corporationIDOverride, options.slimNameOverride], [1, true, CORP, "Rat Ron"]);
  assert.equal(options.operatorKind, "player_corp_combat_view");
  assert.equal(options.anchorName, "Corp pilot");
  const profile = rows[rows.length - 1].getRows("npcProfiles")[0];
  assert.match(profile.profileID, /^player_corp_combat_view_587$/);
  assert.equal(profile.behaviorProfileID, "npc_passive_idle");
  assert.deepEqual(rows[rows.length - 1].getRows("npcLoadouts")[0].modules, [], "no modules, no guns: the window result stays virtual");
  built.hulls.spawn({ ...request, characterID: CHAR2 });
  assert.equal(rows[rows.length - 1].getRows("npcProfiles").length, 1, "the same hull type reuses its profile");
});

test("warpOff, remove and exists go to the npc engine", () => {
  const { built, calls } = make();
  built.hulls.warpOff(9);
  built.hulls.remove(A, 9);
  assert.deepEqual(calls.order, [[9, { type: "warpOff" }]]);
  assert.deepEqual(calls.destroy, [9]);
  assert.equal(built.hulls.exists(B, 777), false, "a system with no loaded scene has no hull");
});

test("without the npc catalog registry there is no combat in view (virtual as before)", () => {
  assert.equal(make({ registry: false }).built, null);
});

test("the switch playerCorpCombatOnGridEnabled is on by default and turns off only when false", () => {
  const { settingsFromConfig } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "config"));
  assert.equal(settingsFromConfig({}).combatOnGrid, true);
  assert.equal(settingsFromConfig({ playerCorpCombatOnGridEnabled: true }).combatOnGrid, true);
  assert.equal(settingsFromConfig({ playerCorpCombatOnGridEnabled: false }).combatOnGrid, false);
});

test("the Monitor lists the switch with its config reader", () => {
  const fs = require("node:fs");
  const text = fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMonitor", "featureSettings.js"), "utf8");
  assert.match(text, /key: "playerCorpCombatOnGridEnabled"/);
  assert.match(text, /combatOnGrid: config\.playerCorpCombatOnGridEnabled !== false/);
  const schema = fs.readFileSync(path.join(__dirname, "..", "src", "config", "schema", "xeve.js"), "utf8");
  assert.match(schema, /key: "playerCorpCombatOnGridEnabled",\s+defaultValue: true,\s+envVar: "EVEJS_PLAYER_CORP_COMBAT_ON_GRID_ENABLED"/);
});
