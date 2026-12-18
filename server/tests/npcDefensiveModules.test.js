"use strict";

// Hardeners, and who is allowed to switch them on.
//
// An NPC's untargeted self-modules used to sit entirely behind the weapons
// gate: no permission to shoot, no target lock, no tank. Two things fell
// through that. Active hardeners were not in the effect table at all, so a fit
// carrying them fought at bare hull resists; and the FC fleet's commander --
// the max-tank fit in the whole doctrine, deliberately given no guns and
// therefore `autoActivateWeapons: false` -- never ran any self module of any
// kind, repairer included.
//
// What has to hold:
//
//   an active shield or armour hardener resolves as a defensive self module
//   a defensive module activates on being in a fight, not on being cleared to
//     shoot in it
//   leaving the fight still switches everything off
//
// The other half of the split -- siege, the one self-module family that is not
// defensive and still waits for weapons permission -- is a hull effect on a
// dreadnought rather than a fitted module, and is not covered here.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const { createNpcGrid } = require("./helpers/npcGrid");
const assert = require("node:assert/strict");
const path = require("path");

// The constants below resolve real published types by name at module load, so on a checkout with
// no generated reference data this file throws before a single case registers. That reads as a
// broken file rather than as an absent prerequisite -- the neighbours that guard on
// `reference.available` skip and say why, and this one could not, because there was nothing left
// to skip by the time the cases existed. Stop here instead. A bare `return` is legal at CommonJS
// module scope.
if (!reference.available) {
  test("npc defensive modules need the item registry", { skip: reference.reason }, () => {});
  return;
}

const repoRoot = path.join(__dirname, "..", "..");
const npcEquipment = require(path.join(repoRoot, "server/src/space/npc/npcEquipment"));
const { syncNpcSelfModules, deactivateNpcWeapons } = require(
  path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop"),
).__testing;

// Real published types, resolved by name the way every doctrine is authored.
const { resolveItemByName } = require(
  path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"),
);

function typeIDForName(name) {
  const resolved = resolveItemByName(name);
  const typeID = Number(resolved && resolved.match && resolved.match.typeID) || 0;
  assert.ok(typeID > 0, `${name} is not in this build's item registry`);
  return typeID;
}

const HULL_ID = 9_400_001;
const SHIP_TYPE_ID = typeIDForName("Rokh");
const SHIELD_HARDENER_TYPE_ID = typeIDForName("Multispectrum Shield Hardener II");
const ARMOR_HARDENER_TYPE_ID = typeIDForName("Thermal Armor Hardener II");
const SHIELD_EXTENDER_TYPE_ID = typeIDForName("Large Shield Extender II");

function moduleItem(itemID, typeID, flagID) {
  return { itemID, typeID, locationID: HULL_ID, flagID, online: true };
}

function makeEntity(modules) {
  return {
    itemID: HULL_ID,
    kind: "ship",
    nativeNpc: true,
    typeID: SHIP_TYPE_ID,
    fittedItems: modules,
    activeModuleEffects: new Map(),
  };
}

// A scene that records what was switched on and off rather than simulating it.
function makeScene(entity) {
  const activated = [];
  const deactivated = [];
  const scene = createNpcGrid({ entities: [entity],
    onCommand({ command, args }) {
      if (command === "activate") activated.push({ typeID: args[0].typeID, effectName: args[1] });
      if (command === "deactivate") deactivated.push(args[0]);
    },
  });
  return Object.assign(scene, { activated, deactivated });
}

const target = { itemID: 9_400_900, kind: "ship" };

test("an active hardener resolves as a defensive self module", () => {
  const entries = npcEquipment.getNpcSelfModules(makeEntity([
    moduleItem(9_400_101, SHIELD_HARDENER_TYPE_ID, 20),
    moduleItem(9_400_102, ARMOR_HARDENER_TYPE_ID, 11),
    // Passive buffer: there is nothing to switch on and nothing should try.
    moduleItem(9_400_103, SHIELD_EXTENDER_TYPE_ID, 21),
  ]));
  const byTypeID = new Map(
    entries.map((entry) => [entry.moduleItem.typeID, entry.definition]),
  );

  assert.equal(byTypeID.get(SHIELD_HARDENER_TYPE_ID).family, "shieldHardener");
  assert.equal(byTypeID.get(SHIELD_HARDENER_TYPE_ID).defensive, true);
  assert.equal(byTypeID.get(ARMOR_HARDENER_TYPE_ID).family, "armorHardener");
  assert.equal(byTypeID.get(ARMOR_HARDENER_TYPE_ID).defensive, true);
  assert.equal(byTypeID.has(SHIELD_EXTENDER_TYPE_ID), false);
});

test("a hull with no permission to shoot still runs its hardeners", () => {
  const entity = makeEntity([
    moduleItem(9_400_201, SHIELD_HARDENER_TYPE_ID, 20),
    moduleItem(9_400_202, ARMOR_HARDENER_TYPE_ID, 11),
  ]);
  const scene = makeScene(entity);

  syncNpcSelfModules(scene, entity, target, {
    combatEnabled: true,
    weaponsEnabled: false,
  });

  assert.deepEqual(
    scene.activated.map((entry) => entry.typeID).sort(),
    [ARMOR_HARDENER_TYPE_ID, SHIELD_HARDENER_TYPE_ID].sort(),
    "the FC fleet's gunless commander is the fit this exists for",
  );
  assert.deepEqual(scene.deactivated, []);
});

test("out of the fight, the hardeners come back off", () => {
  const entity = makeEntity([moduleItem(9_400_301, SHIELD_HARDENER_TYPE_ID, 20)]);
  const scene = makeScene(entity);

  syncNpcSelfModules(scene, entity, target, { combatEnabled: true, weaponsEnabled: false });
  assert.equal(scene.activated.length, 1);

  syncNpcSelfModules(scene, entity, null, { combatEnabled: false, weaponsEnabled: false });
  assert.deepEqual(scene.deactivated, [9_400_301]);
});

// The two tests above pass while the tank still blinks, because they only ever
// call syncNpcSelfModules. In a real think the no-lock branch runs the weapons
// sweep twelve lines later, and that sweep used to include the self modules --
// so the hardener that had just been switched on was switched straight back off,
// every think, paying a full ship dogma recompute each way. That was 69% of all
// NPC think time in a 65v65. These two pin the pair, not each half alone.

test("in a fight without a lock, the weapons sweep leaves the hardeners running", () => {
  const entity = makeEntity([
    moduleItem(9_400_501, SHIELD_HARDENER_TYPE_ID, 20),
    moduleItem(9_400_502, ARMOR_HARDENER_TYPE_ID, 11),
  ]);
  const scene = makeScene(entity);

  // The think switches the tank on: in a fight, not cleared to shoot.
  syncNpcSelfModules(scene, entity, target, { combatEnabled: true, weaponsEnabled: false });
  assert.equal(scene.activated.length, 2);

  // ...and then reaches the branch that sweeps the guns it may not fire.
  deactivateNpcWeapons(scene, entity, {
    deactivateAssistance: false,
    deactivateSelf: false,
  });

  assert.deepEqual(scene.deactivated, [], "the tank must survive the weapons sweep");
  assert.equal(entity.activeModuleEffects.size, 2);
});

test("leaving the fight, the weapons sweep does take the hardeners with it", () => {
  const entity = makeEntity([
    moduleItem(9_400_601, SHIELD_HARDENER_TYPE_ID, 20),
    moduleItem(9_400_602, ARMOR_HARDENER_TYPE_ID, 11),
  ]);
  const scene = makeScene(entity);

  syncNpcSelfModules(scene, entity, target, { combatEnabled: true, weaponsEnabled: false });
  assert.equal(entity.activeModuleEffects.size, 2);

  // clearNpcCombatState calls it with no options at all. That is combat exit,
  // and it must still switch the tank off.
  deactivateNpcWeapons(scene, entity);

  assert.deepEqual(
    scene.deactivated.slice().sort(),
    [9_400_601, 9_400_602].sort(),
    "combat exit still switches everything off",
  );
  assert.equal(entity.activeModuleEffects.size, 0);
});

test("an already-cycling hardener is left alone rather than re-activated", () => {
  const entity = makeEntity([moduleItem(9_400_401, SHIELD_HARDENER_TYPE_ID, 20)]);
  const scene = makeScene(entity);

  syncNpcSelfModules(scene, entity, target, { combatEnabled: true, weaponsEnabled: false });
  syncNpcSelfModules(scene, entity, target, { combatEnabled: true, weaponsEnabled: false });

  assert.equal(scene.activated.length, 1);
});
