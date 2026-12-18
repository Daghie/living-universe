"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const memory = require("../src/space/npc/npcThreatMemory");

function fixture() {
  const controller = {};
  const ships = [2, 3, 4].map(itemID => ({ itemID, kind: "ship", pilotCharacterID: itemID + 20 }));
  const scene = { dynamicEntities: new Map(ships.map(ship => [ship.itemID, ship])),
    getEntityByID(id) { return this.dynamicEntities.get(id); } };
  const hit = (id, damageDone, at = 1000, extra = {}) =>
    memory.note(controller, id, at, { damageDone, attackerOwnerID: id + 20, ...extra });
  const select = (at = 1000) => memory.select(controller, scene, at, ship => !ship.invalid)?.target.itemID;
  return { controller, ships, scene, hit, select };
}

test("one late shot or repeated offensive activations cannot steal damage aggro", () => {
  const f = fixture();
  f.hit(2, 900);
  f.hit(3, 1, 1100);
  for (let i = 0; i < 20; i++) f.hit(3, 0, 1200 + i);
  assert.equal(f.select(1300), 2);
  assert.equal(memory.matches(f.controller, f.ships[0], 1300), true);
  assert.equal(memory.matches(f.controller, f.ships[1], 1300), true);
});

test("a challenger must exceed the current attacker's damage by twenty percent", () => {
  const f = fixture();
  f.hit(2, 100);
  f.controller.currentTargetID = 2;
  f.hit(3, 120);
  assert.equal(f.select(), 2);
  f.hit(3, 1);
  assert.equal(f.select(), 3);
  f.controller.currentTargetID = 3;
  f.hit(2, 30);
  assert.equal(f.select(), 3);
});

test("zero-damage aggressors have stable ties, favouring the current target", () => {
  const f = fixture();
  f.hit(3, 0); f.hit(2, 0);
  assert.equal(f.select(), 2);
  f.controller.currentTargetID = 3;
  assert.equal(f.select(), 3);
});

test("attackers expire independently and a returning attacker starts at zero", () => {
  const f = fixture();
  f.hit(2, 1000); f.hit(3, 20, 2000);
  assert.equal(f.select(61000), 2);
  assert.equal(f.select(61001), 3);
  f.hit(2, 1, 61002);
  assert.equal(f.select(61002), 3);
  assert.equal(f.select(122003), undefined);
  assert.equal(memory.has(f.controller), true, "expiry must not revive legacy last-hit fields");
});

test("future events cannot authorize or select a target", () => {
  const f = fixture(); f.hit(2, 1000, 2000);
  assert.equal(f.select(1999), undefined);
  assert.equal(memory.matches(f.controller, f.ships[0], 1999), false);
});

test("missing and invalid attackers fall through to another remembered attacker", () => {
  const f = fixture(); f.hit(2, 1000); f.hit(3, 100); f.hit(4, 1);
  f.scene.dynamicEntities.delete(2);
  assert.equal(f.select(), 3);
  f.ships[1].invalid = true;
  assert.equal(f.select(), 4);
});

test("drone and ship damage combine against the launching hull", () => {
  const f = fixture();
  f.hit(2, 40);
  f.hit(30, 40, 1000, { sourceShipID: 2, attackerOwnerID: 22 });
  f.hit(31, 40, 1000, { sourceShipID: 2, attackerOwnerID: 22 });
  f.hit(3, 100);
  assert.equal(f.select(), 2);
  assert.equal(memory.read(f.controller, 1000).size, 2);
});

test("owner fallback follows a pilot's replacement hull, never their corporation", () => {
  const f = fixture(); f.hit(2, 100);
  f.scene.dynamicEntities.delete(2);
  f.ships[1].corporationID = 22;
  assert.equal(f.select(), undefined);
  f.ships[2].pilotCharacterID = 22;
  assert.equal(f.select(), 4);
  f.ships[2].invalid = true;
  assert.equal(f.select(), undefined);
});

test("memory is bounded and token attackers cannot evict the main attacker", () => {
  const f = fixture(); f.hit(2, 1000);
  for (let id = 100; id < 300; id++) f.hit(id, 1, 2000);
  assert.equal(memory.read(f.controller, 2000).size, memory.MAX_ATTACKERS);
  assert.equal(f.select(2000), 2);
  assert.equal(memory.has({ ...f.controller }), false, "a replacement controller inherits nothing");
});

test("invalid damage does not poison the ranking", () => {
  const f = fixture();
  for (const amount of [NaN, Infinity, -1]) f.hit(2, amount);
  f.hit(3, 1);
  assert.equal(f.select(), 3);
});

// LU-latent (not port-caused): livingUniverseRuntime hasTakenDamage (solo hauler/miner tookDamage)
// calls npcThreatMemory.live(), which was never exported -> TypeError the first time a solo flight
// asked whether it had been hurt. Red before the export, green after.
test("live() is exported and tells a damaged controller from an undamaged one (solo tookDamage)", () => {
  assert.equal(typeof memory.live, "function");
  const hurt = fixture();
  hurt.hit(2, 50, 1000);
  assert.equal(memory.live(hurt.controller, 1100).some(entry => entry.damageDone > 0), true);
  const calm = fixture();
  calm.hit(2, 0, 1000);
  assert.equal(memory.live(calm.controller, 1100).some(entry => entry.damageDone > 0), false);
  assert.deepEqual(memory.live(hurt.controller, 1000 + memory.MEMORY_MS + 1), []);
});
