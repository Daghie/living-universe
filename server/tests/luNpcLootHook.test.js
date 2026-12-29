"use strict";
// What stands beside stock's NPC loot (EveJS 261223.2): stock NPCs roll stock's loot untouched, LU
// ships never get goods made of nothing, and the wreck rows of an LU ship or a corp kill are kept right.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };
const { isLuShip, LU_OPERATOR_KINDS } = require("../src/_secondary/npcWrecks/luShip");

const lootModules = () => ({
  npcData: require("../src/space/npc/npcData"),
  stockRoll: require("../src/space/npc/npcLoot").rollNpcLootEntries,
  rollWreckLoot: require("../src/_secondary/npcWrecks/luNpcLoot").rollWreckLoot,
  createRng: require("../src/common/random").createRng,
});
const npcOf = (profile, extra = {}) => ({ profileID: profile.profileID, lootTableID: profile.lootTableID,
  typeID: profile.shipTypeID, ...extra });
const brief = (entries) => entries.map((entry) => [entry.typeID, entry.quantity]);

test("every LU operator kind, pilot mark and procession hull counts as an LU ship; stock kinds do not", () => {
  assert.deepEqual([...LU_OPERATOR_KINDS].sort(), ["allianceAi", "ambientTraffic", "industrial_hireling", "liveEvent",
    "livingSalvageRecovery", "livingUniverse", "living_universe", "player_corp_combat_view", "player_corp_flight",
    "player_corp_haul", "player_corp_idle", "player_corp_op"]);
  for (const operatorKind of LU_OPERATOR_KINDS) {
    assert.equal(isLuShip({ operatorKind }), true, operatorKind);
    assert.equal(isLuShip({}, { operatorKind }), true, `${operatorKind} on the stored row`);
  }
  assert.equal(isLuShip({ livingUniverseActorID: "a" }), true);
  assert.equal(isLuShip({ npcPilotCharacterID: 7 }), true);
  assert.equal(isLuShip({ profileID: "imperial_procession_x" }), true);
  for (const operatorKind of ["asteroidBeltRat", "gateConcord", "trigspawn", "observatoryFlashpoint",
    "startup_industrial_crew", "npctest", ""]) assert.equal(isLuShip({ operatorKind }), false, operatorKind);
});

test("an LU pilot in a hull stock calls a transport drops no minerals; the same hull as a stock NPC does", needsReference, () => {
  const { npcData, stockRoll, rollWreckLoot, createRng } = lootModules();
  const hauler = npcData.getNpcProfile("parity_mission_special_entities_2885_imperial_hauler");
  assert.ok(hauler);
  const table = npcData.getNpcLootTable(hauler.lootTableID);
  const roll = (mark, seed) => rollWreckLoot(stockRoll, table, { npc: npcOf(hauler, mark), entity: {}, random: createRng(seed) });
  let stockMinerals = 0;
  for (let seed = 1; seed <= 20; seed += 1) {
    stockMinerals += roll({}, seed).filter((entry) => entry.itemType.groupName === "Mineral").length;
    assert.deepEqual(roll({ operatorKind: "industrial_hireling" }, seed), [], "its own cargo is all it drops");
  }
  assert.ok(stockMinerals > 0, "control: stock's table choice is in force for the stock NPC");
});

test("a stock NPC's loot is stock's roll, entry for entry", needsReference, () => {
  const { npcData, stockRoll, rollWreckLoot, createRng } = lootModules();
  const rats = npcData.listNpcProfiles().filter((row) => /^loot_belt_normal_/.test(row.lootTableID)).slice(0, 12);
  const mission = npcData.getNpcProfile("parity_mission_generic_16583_aiko_temura");
  assert.ok(rats.length > 0 && mission);
  let dropped = 0;
  for (const profile of [...rats, mission]) {
    const table = npcData.getNpcLootTable(profile.lootTableID);
    for (let seed = 1; seed <= 25; seed += 1) {
      const options = () => ({ npc: npcOf(profile, { operatorKind: "asteroidBeltRat" }), entity: {}, random: createRng(seed) });
      const stock = brief(stockRoll(table, options()));
      dropped += stock.length;
      assert.deepEqual(brief(rollWreckLoot(stockRoll, table, options())), stock, `${profile.profileID} seed ${seed}`);
    }
  }
  assert.ok(dropped > 0);
});

test("Khanid, Thukker, Mordu, CONCORD and navy NPCs roll stock's loot; an LU mission's copy rolls its own table", needsReference, () => {
  const { npcData, stockRoll, rollWreckLoot, createRng } = lootModules();
  const globalLoot = require("../src/_secondary/luMissions/globalLoot");
  assert.equal(globalLoot.ensureRowSource(), true);
  const both = (profile, seed) => {
    const table = npcData.getNpcLootTable(profile.lootTableID);
    assert.ok(table, profile.lootTableID);
    const options = () => ({ npc: npcOf(profile), entity: {}, random: createRng(seed) });
    return [brief(rollWreckLoot(stockRoll, table, options())), brief(stockRoll(table, options()))];
  };
  const special = npcData.listNpcProfiles()
    .filter((row) => String(row.profileID).startsWith("parity_mission_special_entities_"));
  assert.equal(special.length, 110);
  for (const profile of special) {
    for (let seed = 1; seed <= 5; seed += 1) {
      const [lu, stock] = both(profile, seed);
      assert.deepEqual(lu, stock, `${profile.profileID} seed ${seed}`);
    }
  }
  const copies = npcData.listNpcProfiles()
    .filter((row) => String(row.profileID).startsWith("lu_global_mordu_parity_mission_special_entities_"));
  assert.ok(copies.length > 0, "control: LU missions field their own copies");
  for (const profile of copies) {
    assert.ok(String(profile.lootTableID).startsWith("lu_global_mordu_"), profile.lootTableID);
    for (let seed = 1; seed <= 25; seed += 1) assert.ok(both(profile, seed)[0].length >= 1, `${profile.profileID} seed ${seed}: guaranteed`);
  }
});

test("gate customs police have stock's loot table and may still spawn with it", () => {
  const { getEmpireSecurityGeneratedRows } = require("../src/space/npc/empireSecurity/empireSecurityNpcCatalog");
  const { validateGovernedNpcDefinition } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const loadouts = new Map(getEmpireSecurityGeneratedRows("npcLoadouts").map((row) => [row.loadoutID, row]));
  const profiles = getEmpireSecurityGeneratedRows("npcProfiles");
  for (const name of ["evermore_gate_customs_major", "evermore_gate_customs_official"]) {
    assert.ok(profiles.some((row) => row.profileID === name), name);
  }
  for (const profile of profiles) {
    assert.equal(profile.lootTableID, "generic_random_any", profile.profileID);
    const loadout = loadouts.get(profile.loadoutID);
    assert.ok(loadout, profile.loadoutID);
    // LU refuses a hull that has both a governance block and this table (NPC_GOVERNED_GENERIC_LOOT_FORBIDDEN).
    const checked = validateGovernedNpcDefinition({ profile, loadout });
    assert.equal(checked.success, true, `${profile.profileID}: ${checked.errorMsg}`);
  }
});

// --- wreck rows: the complete wreck service with fixtures for its ports -------------------------

const SAVED_ID = 980_400_000_000;
const RESTARTING_ID = 980_450_000_000;

function wreckService({ hull = null } = {}) {
  const calls = { authored: [], written: [], warnings: [] };
  const wrecks = new Map();
  let saved = SAVED_ID, restarting = RESTARTING_ID;
  const ship = { itemID: 42, kind: "ship", nativeNpc: true, typeID: 1, systemID: 30000142, transient: true };
  const descriptor = { sceneKey: "solarSystem:30000142", sceneKind: "solarSystem", locationID: 30000142 };
  const attacker = { itemID: 77, issuedCombatHullItemID: hull && hull.itemID };
  const scene = { systemID: 30000142, ...descriptor, sceneDescriptor: descriptor, getCurrentSimTimeMs: () => 100,
    getEntityByID: (id) => ({ 42: ship, 77: attacker })[id] || null };
  const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const stubs = {
    clone: require("../src/common/clone"), numbers: { toFiniteNumber: number },
    logger: { warn: (message) => calls.warnings.push(message), debug() {} },
    runtime: { normalizeSceneDescriptor: () => descriptor, getSceneByDescriptor: () => scene, ensureScene: () => scene },
    spatialTrace: { recordWreckRecordCreated() {} },
    itemStore: { ITEM_FLAGS: { HANGAR: 4, CARGO_HOLD: 5 }, getItemMetadata: () => ({ volume: 1 }), findItemById: () => hull },
    itemCustody: {}, spaceDebrisState: { getSpaceDebrisLifetimeMs: () => 10000 },
    itemTypeRegistry: { resolveItemByTypeID: (typeID) => ({ typeID, name: "Tritanium" }) },
    liveFittingState: {}, npcData: { getNpcLootTable: () => ({ lootTableID: "t" }) },
    npcLoot: { rollNpcLootEntries: () => [{ typeID: 34, name: "Tritanium", quantity: 3, itemType: { typeID: 34, name: "Tritanium" } }] },
    npcDropIdentity: { resolveNpcDropIdentity: () => ({}) }, npcRegistry: { getControllerByEntityID: () => null },
    nativeNpcStore: {
      getNativeEntity: () => ({ typeID: 1, transient: true, createdAtMs: 5, lootTableID: "t" }),
      resolveStoredEntityScopeMetadata: () => ({ success: true, data: { metadata: {} } }),
      getMiningCargoWreckTransfer: () => null, listNativeCargoForEntity: () => [], buildNativeCargoItems: () => [],
      allocateWreckID: () => ({ success: true, data: 900 }),
      allocateWreckItemID: ({ transient }) => ({ success: true, data: transient === true ? restarting++ : saved++ }),
      getNativeWreck: (id) => wrecks.get(id) || null,
      upsertNativeWreckItem: (row, options = {}) => { calls.written.push({ row, options }); return { success: true }; },
      removeNativeWreckCascade() {},
    },
    wreckUtils: { resolveEntityWreckType: () => ({ typeID: 2, name: "Wreck" }), buildDunRotationFromDirection: () => [] },
    interactionScope: { resolveEntityInteractionScope: () => ({ valid: true }), buildChildEntityScopeMetadata: () => ({}) },
    spaceLootEntitlement: { LOOT_RIGHTS_SNAPSHOT_VERSION: 1 }, npcEquipment: {},
    npcSentryPolicy: { isDestructibleNpcSentry: () => false }, characterState: { getCharacterRecord: () => null },
    miningCargoCommits: { reconcileActor: () => ({ success: true }) },
    dungeonUniverseSiteService: {}, ratLootChance: { resolveRatLootChanceMultiplier: () => 1, scaleChance: Number },
    nativeCommit: require("../src/_secondary/capsuleerRecovery/nativeCommit"), killProfile: require("../src/_secondary/killProfile"),
    nativeNpcDeathWrecks: { commitAuthored(_scene, _ship, plan) {
      calls.authored.push(plan); return { success: true, pendingCleanup: true, data: {} };
    } },
  };
  const addOns = new Set(["luNpcWrecks", "luNpcLoot", "luShip"]);
  const load = (file) => {
    const loaded = new Module(file, module); loaded.filename = file;
    loaded.require = (id) => {
      if (id === "path") return path;
      const name = path.basename(id);
      if (addOns.has(name)) return load(path.resolve(path.dirname(file), `${id}.js`)).exports;
      assert.ok(Object.hasOwn(stubs, name), `unexpected dependency ${id}`);
      return stubs[name];
    };
    loaded._compile(fs.readFileSync(file, "utf8"), file);
    return loaded;
  };
  const service = load(path.resolve(__dirname, "../src/space/npc/nativeNpcWreckService.js")).exports;
  return { service, ship, scene, attacker, calls, wrecks };
}

test("the loot of an authored site rat killed by a corp hull is saved, with IDs that never restart", () => {
  const victory = { authored: true, token: "k", opID: "op", corporationID: 9, characterID: 8, hullItemID: 70, birth: 5 };
  const f = wreckService({ hull: { itemID: 70, issuedCombatAmmo: { token: "k", opID: "op", corporationID: 9, characterID: 8,
    dispatch: { scope: { targetID: 42, nativeBirth: 5 } } } } });
  const result = f.service.destroyNativeNpcEntityWithWreck(30000142, f.ship,
    { scene: f.scene, attackerEntity: f.attacker, issuedVictory: victory });
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(f.calls.warnings, []);
  assert.equal(f.calls.authored.length, 1);
  const { wreck, items } = f.calls.authored[0];
  assert.equal(wreck.transient, false);
  assert.equal(items.length, 1);
  assert.equal(items[0].transient, false);
  assert.ok(items[0].wreckItemID >= SAVED_ID && items[0].wreckItemID < RESTARTING_ID, String(items[0].wreckItemID));
});

test("a mission's objective item is saved exactly when its wreck is", () => {
  for (const transient of [true, false]) {
    const f = wreckService();
    f.wrecks.set(900, { wreckID: 900, systemID: 30000142, transient });
    // The live wreck's refresh has no ball here and only logs that: not this row's business.
    const added = f.service.addNativeWreckItem(900, 34, 1, { missionObjective: { missionID: 1 } });
    assert.equal(added.success, true, added.errorMsg);
    const { written } = f.calls;
    assert.equal(written.length, 1);
    assert.equal(written[0].options.transient, transient);
    assert.equal(written[0].row.transient, transient);
    assert.deepEqual(written[0].row.missionObjective, { missionID: 1 });
  }
});

test("salvage of a corp-retained wreck asks for one hand-over and removes with it", (t) => {
  const store = require("../src/space/npc/nativeNpcStore");
  const removal = require("../src/_secondary/npcWrecks/luWreckRemoval");
  const log = [];
  t.mock.method(store, "prepareNativeWreckRemoval", (id) => { log.push(`prepare ${id}`); return { success: true, remove: () => { log.push("hand-over"); return { success: true }; } }; });
  t.mock.method(store, "removeNativeWreck", (id) => { log.push(`plain ${id}`); return { success: true }; });
  const wreck = { itemID: 900, nativeNpcWreck: true };
  assert.equal(removal.prepare(wreck).success, true);
  assert.equal(removal.remove(900).success, true);
  assert.deepEqual(log, ["prepare 900", "hand-over"]);
  removal.remove(900);
  assert.deepEqual(log.slice(2), ["plain 900"], "a used hand-over is never used twice");
  removal.prepare(wreck); removal.remove(901);
  assert.deepEqual(log.slice(3), ["prepare 900", "plain 901"], "never another wreck's");
});
