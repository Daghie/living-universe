"use strict";
// combat-w3: a wing that left a fight under C1 (combat-w1) asks for the attacker's help call, and rejoins the first wave that lands.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");

test("2 Merlins that leave a Muninn open the Muninn pilot's help call, listed as its fighter victims", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const ids = f.guard.entityIDs.slice();
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  f.runtime.protection.callManager.reset();
  assert.equal(npc.noteNpcIncomingAggression(f.scene.getEntityByID(ids[0]), f.prey, f.clock.now).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "leave");
  const calls = f.runtime.protection.callManager.list();
  assert.equal(calls.length, 1, "the wing that left opened one call");
  assert.equal(calls[0].members.has(G.OWNER), true);
  assert.equal(calls[0].victims.get("guard"), "fighter");
  assert.equal(calls[0].fighters.has("guard"), true, "and is waiting to rejoin the first wave that lands");
});

test("a wing that left fights again when it is called back (escape cancelled, guns on)", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const ids = f.guard.entityIDs.slice();
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  npc.noteNpcIncomingAggression(f.scene.getEntityByID(ids[0]), f.prey, f.clock.now);
  assert.ok(f.runtime.fighterEscape.active(f.guard.flightID), "it is leaving");
  f.runtime.combatPilots.rejoinCall(f.guard);
  assert.equal(f.runtime.fighterEscape.active(f.guard.flightID), false, "the escape is cancelled");
  assert.equal(ids.every(id => f.scene.getEntityByID(id).combatEscape === false), true, "the leave flag is off");
});
