"use strict";

// LU 1.0.1 B2 (owner playtest 18 Dec, op 98000001-16): the ore field a corp mining op worked in timed out; the dungeon site
// cleanup removed the op's hulls as if they were site content (no wreck) and deleted the ore in their holds, leaving the
// issued-hull custody behind -> CORP_MINING_HOLD_MISMATCH at the next stand-down. The hulls carry the site's scope tags
// (spawnManagedIndustrialMiningCrew forwards buildChildEntityScopeMetadata(centerTarget), miningNpcOperations.js ~8129) so the
// cleanup's content/stored lists matched them.
//
//   X1 site cleanup never removes a corp-op hull (scene path and stored path)
//   X2 a LIVE fleet whose site is gone is asked about (ops.siteExpired) even with nobody waiting to spawn
//   X3 a corp hull removed with its issued-hull hold rows settles (writes off) the custody in the same step
//
// Mutants killed: X1 rows - drop the isCorpOpHull filters in dungeonUniverseSiteService; X2 row - restrict the site check to
// materialize() again; X3 row - drop settleRemovedCorpHold from removeNativeEntityCascade.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const sites = require("../src/services/dungeon/dungeonUniverseSiteService");
const npcService = require("../src/space/npc/npcService");
const nativeStore = require("../src/space/npc/nativeNpcStore");
const { createOpSquads } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");
const { getDefaultOreCustodyService } = require("../src/services/mining/miningOreCustody");

const SYSTEM = 30000144;
const SITE = 5_550_001;
const INSTANCE = 7_770_001;
const HULL = 9_400_201;
const ROCK_NPC = 9_400_202;

function tagged(extra) {
  return { dungeonMaterializedSiteContent: true, dungeonSiteID: SITE, dungeonSiteInstanceID: INSTANCE, nativeNpc: true, ...extra };
}

// ---- X1 -------------------------------------------------------------------------------------------------------------

test("X1 site cleanup removes the site's own NPC but never a corp-op hull (scene + stored lists)", (t) => {
  const corpHull = tagged({ itemID: HULL, operatorKind: "player_corp_op" });
  const siteNpc = tagged({ itemID: ROCK_NPC, operatorKind: "asteroidBeltRat" });
  const scene = { systemID: SYSTEM, staticEntities: [], dynamicEntities: new Map([[HULL, corpHull], [ROCK_NPC, siteNpc]]) };
  const records = [
    { entityID: HULL, dungeonSiteID: SITE, dungeonSiteInstanceID: INSTANCE, operatorKind: "player_corp_op" },
    { entityID: ROCK_NPC, dungeonSiteID: SITE, dungeonSiteInstanceID: INSTANCE, operatorKind: "asteroidBeltRat" },
  ];
  const destroyed = [];
  const cascaded = [];
  t.mock.method(npcService, "destroyNpcControllerByEntityID", (id) => { destroyed.push(Number(id)); return { success: true }; });
  t.mock.method(nativeStore, "listNativeEntitiesForSystem", () => records);
  t.mock.method(nativeStore, "getNativeEntity", (id) => records.find((row) => row.entityID === Number(id)) || null);
  t.mock.method(nativeStore, "removeNativeEntityCascade", (id) => { cascaded.push(Number(id)); return { success: true }; });
  sites.removeSceneSiteContent(scene, SITE, { instanceID: INSTANCE });
  assert.deepEqual(destroyed, [ROCK_NPC], "only the site's own NPC is destroyed; the corp hull is not site content");
  assert.ok(!cascaded.includes(HULL), "the stored cleanup never cascades the corp hull (its hold rows and ore stay)");
  assert.ok(scene.dynamicEntities.has(HULL), "the hull is still in the scene");
});

test("X1 a live hull marked corpIssuedMiningHull is kept even when its stored record has no operator", (t) => {
  const corpHull = tagged({ itemID: HULL });
  Object.defineProperty(corpHull, "corpIssuedMiningHull", { value: { itemID: 1_990_001 } });
  const scene = { systemID: SYSTEM, staticEntities: [], dynamicEntities: new Map([[HULL, corpHull]]) };
  const destroyed = [];
  t.mock.method(npcService, "destroyNpcControllerByEntityID", (id) => { destroyed.push(Number(id)); return { success: true }; });
  t.mock.method(nativeStore, "listNativeEntitiesForSystem", () => []);
  t.mock.method(nativeStore, "getNativeEntity", () => null);
  t.mock.method(nativeStore, "removeNativeEntityCascade", () => ({ success: true }));
  sites.removeSceneSiteContent(scene, SITE, { instanceID: INSTANCE });
  assert.deepEqual(destroyed, []);
});

// 101 probe row (B2 review F2, mutant M3: drop the !isCorpOpHull guard of isCanonicalNativeNpc in removeSceneSiteContent).
// The REAL hull shape: site scope tags only (no dungeonMaterializedSiteContent), and a stored record that carries the site tags
// but NO operatorKind, so the stored-list filter cannot see it. Only the live entity's corpIssuedMiningHull keeps the scene
// path from destroying it.
test("X1 a live corp hull with only the site scope tags and an operator-less stored record is not destroyed (the scene guard alone)", (t) => {
  const hull = { itemID: HULL, nativeNpc: true, kind: "ship", dungeonSiteID: SITE, dungeonSiteInstanceID: INSTANCE };
  Object.defineProperty(hull, "corpIssuedMiningHull", { value: { itemID: 1_990_002 } });
  const scene = { systemID: SYSTEM, staticEntities: [], dynamicEntities: new Map([[HULL, hull]]) };
  const records = [{ entityID: HULL, dungeonSiteID: SITE, dungeonSiteInstanceID: INSTANCE }];
  const destroyed = [];
  t.mock.method(npcService, "destroyNpcControllerByEntityID", (id) => { destroyed.push(Number(id)); return { success: true }; });
  t.mock.method(nativeStore, "listNativeEntitiesForSystem", () => records);
  t.mock.method(nativeStore, "getNativeEntity", (id) => records.find((row) => row.entityID === Number(id)) || null);
  t.mock.method(nativeStore, "removeNativeEntityCascade", () => ({ success: true }));
  sites.removeSceneSiteContent(scene, SITE, { instanceID: INSTANCE });
  assert.deepEqual(destroyed, [], "the live corp hull is never destroyed as site content (mutant M3: the scene guard is gone)");
  assert.ok(scene.dynamicEntities.has(HULL), "the hull is still in the scene");
});

// ---- X2 -------------------------------------------------------------------------------------------------------------

const CORP = 98000001;
const CEO = 140000001;
const VENTURE = 32880;
const A1 = 700001;
const at = (x) => ({ x, y: 0, z: 0 });

function liveWorld() {
  const entities = new Map([[A1, { itemID: A1, kind: "anomaly", position: at(7) }]]);
  const scene = { systemID: SYSTEM, sessions: new Map([[1, {}]]), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  const spawns = [];
  const asked = [];
  const op = { opID: `${CORP}-1`, corporationID: CORP, status: "running", staging: { solarSystemID: SYSTEM, beltID: A1 },
    squads: { miner: { squadID: "miner", order: { kind: "mine", beltID: A1 } } },
    attendees: { 2129000001: { characterID: 2129000001, name: "Miner", shipTypeID: VENTURE, state: "staged", squadID: "miner" } } };
  const squads = createOpSquads({
    ladders: { isAvailable: () => true, listHullDoctrines: () => [{ doctrine: { doctrineID: "v", shipTypeID: VENTURE, hullName: "Venture", role: "miner", modules: [], charges: [] }, careerRole: "miner" }] },
    miningOps: { spawnManagedIndustrialMiningCrew: (_scene, options) => { spawns.push(options); return { success: true, data: { fleetRecord: { fleetID: 5 }, memberBindings: options.roster.map((member) => ({ memberID: member.memberID, entityID: 9_000_001, role: member.role })) } }; } },
    getScene: (systemID) => (systemID === SYSTEM ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    oreSite: { materialize: () => true },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    setRepeating: () => ({ fake: true }), clearRepeating: () => {}, now: () => 1_000_000,
  });
  let verdict = { success: true, data: { expired: false } };
  squads.attach({ listCalledOps: () => [JSON.parse(JSON.stringify(op))], creditLiveOre: () => ({ success: true }), markLost: () => ({ success: true }),
    siteExpired: (req) => { asked.push(req); return verdict; } });
  return { squads, spawns, asked, setVerdict: (next) => { verdict = next; } };
}

test("X2 live fleet on an ore site: the squad poll asks whether the site is gone although nobody waits to spawn", () => {
  const w = liveWorld();
  w.squads.poll();
  assert.equal(w.spawns.length, 1, "the fleet is on grid");
  assert.equal(w.asked.length, 1, "spawn path asked once");
  w.setVerdict({ success: true, data: { expired: true, movedTo: 700002 } });
  w.squads.poll();
  assert.equal(w.asked.length, 2, "the live fleet's site is asked about again on the next poll (nobody is waiting to spawn)");
  assert.equal(w.asked[1].beltID, A1);
  assert.deepEqual(w.asked[1].position, at(7), "the dead site's position steers the nearest pick");
  assert.equal(w.spawns.length, 1, "and no second fleet is spawned at the dead site");
});

test("X2 a live site is not disturbed (no move, no extra spawn)", () => {
  const w = liveWorld();
  w.squads.poll();
  w.squads.poll();
  w.squads.poll();
  assert.equal(w.spawns.length, 1);
});

// ---- X3 -------------------------------------------------------------------------------------------------------------

test("X3 removing a corp hull that still has issued-hull hold rows writes the custody off in the same step", () => {
  const custody = getDefaultOreCustodyService();
  const ISSUED = 1_990_777;
  const ENTITY = 9_400_301;
  const KEY = `98000001-9:2129000001:${ISSUED}`;
  const hull = { itemID: ENTITY, corpIssuedMiningHull: { itemID: ISSUED } };
  custody.recordMinedOre(hull, 1230, 420);
  assert.deepEqual(custody.getEntityHoldings(ISSUED), { 1230: 420 }, "custody holds the ore of the issued hull");
  assert.equal(nativeStore.upsertNativeEntity({ entityID: ENTITY, operatorKind: "player_corp_op", systemID: SYSTEM, typeID: VENTURE }).success, true);
  assert.equal(nativeStore.upsertNativeCargo({ cargoID: 9_400_302, entityID: ENTITY, ownerID: 2129000001, typeID: 1230, quantity: 420, corpMiningHold: KEY, moduleID: 0 }).success, true);
  const removed = nativeStore.removeNativeEntityCascade(ENTITY, { skipMiningRecovery: true });
  assert.equal(removed.success, true, removed.errorMsg);
  assert.equal(nativeStore.listNativeCargoForEntity(ENTITY).length, 0, "the rows are gone with the hull");
  assert.deepEqual(custody.getEntityHoldings(ISSUED), {}, "custody == rows: nothing left behind to mismatch at stand-down");
});
