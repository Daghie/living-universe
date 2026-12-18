"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Owner decision, 28 Oct 2026 (tackler option 1), on real fits in a real scene:
// the wing's tackler burns in with its prop mod, orbits at about 0.7 of its
// shortest tackle reach (not follow range, not gun range), cuts an MWD once in
// the band (an afterburner may stay lit), lands the point first, then the web,
// then the guns -- and the target really cannot warp.

const SYSTEM_ID = 30002813;
const ATTRIBUTE_WARP_SCRAMBLE_STATUS = 104;

function stage(t, doctrineID, { tackler = true, orderTackle = true } = {}) {
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const native = require("../src/space/npc/nativeNpcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const registry = require("../src/space/npc/npcRegistry");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const now = Date.now();
  const scene = space.ensureScene(SYSTEM_ID);
  let simNow = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const anchor = worldData.getStaticSceneForSystem(SYSTEM_ID)
    .find(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
  const result = native.spawnNativeNpcEntityInSystem(SYSTEM_ID, {
    profileQuery: catalog.getLivingProfileID(doctrineID), entityType: "npc", transient: true,
    runtimeKind: "nativeCombat", anchorEntity: anchor, operatorKind: "livingUniverse",
    broadcast: false, skipInitialBehaviorTick: true, distanceFromSurfaceMeters: 1000,
  });
  assert.equal(result.success, true, result.errorMsg);
  const entity = result.data.entity;
  entity.npcWingTackler = tackler;
  const preyType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID))
    .find(x => x.name === "Muninn" && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: 92000992, corporationID: 1000035 }, {
    itemID: 9988400012653, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { ...entity.position, x: entity.position.x + 50_000 }, mode: "STOP" }, radius: 50,
  }, SYSTEM_ID);
  scene.dynamicEntities.set(prey.itemID, prey);
  scene.sessions.set(999998, {});
  prey.session = { characterID: 92000992 };
  t.after(() => {
    scene.dynamicEntities.delete(prey.itemID);
    try { native.destroyNativeNpcController?.(registry.getControllerByEntityID(entity.itemID), { removeContents: true }); } catch {}
  });
  const controller = registry.getControllerByEntityID(entity.itemID);
  // The ship already shot at the wing, which is what clears a responder to fight.
  require("../src/space/npc/npcService").noteNpcIncomingAggression(entity, prey, now);
  const order = behavior.issueManualOrder(entity.itemID, { type: "attack", targetID: prey.itemID,
    allowWeapons: true, ...(orderTackle === null ? {} : { tackle: orderTackle }) });
  assert.equal(order.success, true, order.errorMsg);
  const place = meters => {
    const gap = meters + Number(entity.radius || 0) + Number(prey.radius || 0);
    entity.position = { ...prey.position, x: prey.position.x + gap };
    entity.velocity = { x: 0, y: 0, z: 0 };
  };
  const tick = (stepMs = 1500) => {
    simNow += stepMs;
    controller.nextThinkAtMs = 0;
    scene.validateEntityTargetLocks(entity, simNow);
    behavior.tickControllersByEntityID(scene, [entity.itemID], simNow);
  };
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(scene);
  const propEffects = () => port.effects(entity).filter(e => e &&
    ["moduleBonusAfterburner", "moduleBonusMicrowarpdrive"].includes(e.effectName));
  return { scene, entity, prey, controller, behavior, place, tick, port, propEffects, now: () => simNow };
}

function familyActivations(t, port) {
  const order = [];
  const equipment = require("../src/space/npc/npcEquipment");
  const weapons = new Set();
  const original = port.activateGenericModule.bind(port);
  t.mock.method(port, "activateGenericModule", (entity, moduleItem, effectName, options) => {
    const definition = equipment.resolveNpcHostileModuleDefinition(moduleItem);
    order.push(definition ? definition.family : (weapons.add(moduleItem.itemID), "weapon"));
    return original(entity, moduleItem, effectName, options);
  });
  return order;
}

test("an AB+scram tackler burns in, orbits at 0.7 of its scram, scrams before it shoots, and the target cannot warp", { skip }, (t) => {
  const s = stage(t, "jita_pirate_standard_kestrel_v4");
  const npcTackle = require("../src/space/npc/npcTackle");
  const orbit = npcTackle.tacklerOrbitMeters(s.entity);
  const scram = npcTackle.tackleEnvelopeMeters(s.entity);
  assert.ok(scram > 3000 && scram < 12000, `a warp scrambler reach, not a disruptor: ${scram}`);
  assert.equal(orbit, Math.round(scram * 0.7));
  const port = s.port;
  const activations = familyActivations(t, port);

  // Far out: the prop mod is lit and the hull closes on the orbit band.
  s.place(40_000);
  s.tick();
  assert.equal(s.propEffects().length, 1, "afterburner lit while closing");
  assert.equal(s.entity.mode, "FOLLOW");
  assert.equal(Math.round(s.entity.followRange), orbit, "closing to the tackle orbit, not to follow range");

  // In the band: it orbits at the fit-derived ~0.7 x scram, and an AB stays lit.
  s.place(orbit);
  s.tick();
  assert.equal(s.entity.mode, "ORBIT");
  assert.equal(Math.round(s.entity.orbitDistance), orbit);
  assert.equal(s.propEffects().length, 1, "an afterburner may stay lit for transversal");
  for (let i = 0; i < 6; i += 1) s.tick();
  const first = activations.indexOf("warpScrambler");
  assert.ok(first >= 0, `scram activated: ${activations}`);
  const gun = activations.indexOf("weapon");
  assert.ok(gun < 0 || gun > first, `scram lands before the guns: ${activations}`);
  assert.ok(gun > first, `and then it shoots: ${activations}`);
  const status = require("../src/space/modules/hostileModuleRuntime");
  assert.equal(status.isEntityWarpScrambled(s.prey), true, "the target really is scrambled");
});

test("an MWD+point+web tackler cuts the MWD inside the band, and lands the point before the web", { skip }, (t) => {
  const s = stage(t, "regional_guristas_piratescout_v1");
  const npcTackle = require("../src/space/npc/npcTackle");
  const orbit = npcTackle.tacklerOrbitMeters(s.entity);
  assert.ok(orbit > 4000 && orbit < 8000, `orbit inside the web as well as the point: ${orbit}`);
  const activations = familyActivations(t, s.port);
  s.place(60_000);
  s.tick();
  assert.equal(s.propEffects().length, 1, "MWD lit while closing");
  assert.equal(s.propEffects()[0].effectName, "moduleBonusMicrowarpdrive");
  s.place(orbit);
  s.tick();
  assert.equal(s.propEffects().length, 0, "MWD cut once inside the orbit band");
  assert.equal(s.entity.mode, "ORBIT");
  for (let i = 0; i < 6; i += 1) s.tick();
  const point = activations.findIndex(f => f === "warpDisruptor" || f === "warpScrambler");
  const web = activations.indexOf("stasisWebifier");
  assert.ok(point >= 0 && web > point, `point first, then web: ${activations}`);
});

test("a spare tackler (tackle:false) and an ordinary wing hull fight at weapon range, prop rules unchanged", { skip }, (t) => {
  const s = stage(t, "jita_pirate_standard_kestrel_v4", { orderTackle: false });
  const range = require("../src/space/npc/npcEngagementRange").resolveNpcEngagementRangeMeters(s.entity);
  s.place(range);
  s.tick();
  assert.equal(Math.round(s.entity.orbitDistance), range, "orbit at the hull's ordinary engagement range");
  assert.equal(require("../src/space/npc/npcTackle").isActiveTackler(s.entity), false);
});

test("the spawned salvage crew names its tackle Merlin, and that hull really carries a scram and a web", { skip }, (t) => {
  const native = require("../src/space/npc/nativeNpcService");
  const registry = require("../src/space/npc/npcRegistry");
  const equipment = require("../src/space/npc/npcEquipment");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const worldData = require("../src/space/worldData");
  const wingTackler = require("../src/space/npc/ambientTraffic/livingWingTackler");
  const anchor = worldData.getStaticSceneForSystem(SYSTEM_ID)
    .find(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
  const group = catalog.getAmbientTrafficGeneratedRows("npcSpawnGroups")
    .find(row => row.spawnGroupID === catalog.LIVING_UNIVERSE_GROUPS.salvageStandard);
  const profiles = group.entries.flatMap(e => Array(e.count || 1).fill(e.profileID));
  assert.deepEqual(profiles, ["jita_salvager_cormorant_v1", "jita_escort_standard_merlin_v1",
    "jita_escort_standard_merlin_tackle_v1"].map(catalog.getLivingProfileID));
  const crew = profiles.map((profileQuery, index) => {
    const result = native.spawnNativeNpcEntityInSystem(SYSTEM_ID, { profileQuery, entityType: "npc",
      transient: true, runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse",
      broadcast: false, skipInitialBehaviorTick: true, distanceFromSurfaceMeters: 1000 + index * 500 });
    assert.equal(result.success, true, result.errorMsg);
    const entity = result.data.entity;
    entity.npcRole = index === 0 ? "salvage" : "escort";
    t.after(() => { try { native.destroyNativeNpcController(registry.getControllerByEntityID(entity.itemID)); } catch {} });
    return entity;
  });
  const tacklerID = wingTackler.designate({ family: "salvage" }, crew);
  assert.equal(tacklerID, crew[2].itemID, "the Merlin built to tackle is the tackler");
  const families = equipment.getNpcHostileModules(crew[2]).map(m => m.definition.family);
  assert.ok(families.includes("warpScrambler"), `scram fitted: ${families}`);
  assert.ok(families.includes("stasisWebifier"), `web fitted: ${families}`);
  assert.equal(crew.filter(e => e.npcWingTackler).length, 1);
});
