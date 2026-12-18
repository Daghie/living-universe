"use strict";
// A Living Universe hull shot by a player sends its drones at him (b19, rows W1-W3).
//
// Every transient NPC drone task went through the player-companion check, which refuses a ship
// controller without a session, so an LU hull's drones were spawned and refused at every player:
// it fought him with guns only. The traffic sweep (syncFlightDroneEngagement) launches at the
// hull's current target; the drones now take that task when the hull's own admission says the
// guns may shoot him, and let go when it says no.
// Spec: internal-docs/reviewers/combat-logic/SPEC-npc-drones-vs-players-20261103.md.
//
// The C1 fixture (helpers/combatGuardWorld): a real Utopia grid, a real police wing of two
// materialised hulls, a player Rifter at the gate. The wing chooses FIGHT; an outmatched wing
// choosing LEAVE must scoop instead (livingDroneRecallWorld). The sweep reads the actor's bay,
// so each hull is given five Warrior II by hand, as the D1 world row does.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");
const { isEntityInActiveWarp } = require("../src/space/destiny/simulation/warpPhase");

const WARRIOR_II = 2486;
const FULL = () => ({ damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 });

// A wing of two on the gate with a player, five Warrior II in each bay, and every drone hit counted.
function stage(t) {
  const f = G.setup(t, { preyName: "Rifter", wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  for (const actorID of f.guard.actorIDs) {
    f.state.actors[actorID].droneBay = [{ typeID: WARRIOR_II, quantity: 5 }];
  }
  f.prey.conditionState = FULL();
  const hullIDs = [...f.guard.entityIDs];
  const hits = [];
  const interop = f.space.droneInterop;
  const apply = interop.applyWeaponDamageToTarget;
  t.mock.method(interop, "applyWeaponDamageToTarget", (scene, drone, target, damage, now) => {
    const targetInWarp = isEntityInActiveWarp(target);
    const result = apply.call(interop, scene, drone, target, damage, now);
    hits.push({ droneID: drone.itemID, controllerID: Number(drone.controllerID), targetID: target.itemID,
      at: now, targetInWarp,
      amount: interop.getAppliedDamageAmount ? interop.getAppliedDamageAmount(result && result.damageResult) : 0 });
    return result;
  });
  const drones = () => [...f.scene.dynamicEntities.values()]
    .filter(e => e.kind === "drone" && hullIDs.includes(Number(e.controllerID)));
  const on = targetID => drones().filter(d => Number(d.droneCombat && d.droneCombat.targetID) === targetID);
  // The launch rows W1/W3 require a C1 FIGHT verdict on every hull before drones are judged.
  // A LEAVE wing scoops instead (livingDroneRecallWorld); W2 permits either verdict.
  const verdict = { fightSeconds: 0, leaveSeconds: 0 };
  const noteVerdict = () => {
    const hulls = hullIDs.map(id => f.scene.getEntityByID(id)).filter(Boolean);
    if (hulls.length && hulls.every(h => h.c1Fight === true && h.combatEscape !== true)) verdict.fightSeconds += 1;
    if (hulls.some(h => h.combatEscape === true)) verdict.leaveSeconds += 1;
  };
  // One second of the grid: the hulls think, the sweep launches or recalls, the scene ticks the drones.
  const tick = (seconds, each = null) => G.tickHulls(f, hullIDs, seconds, {
    each: now => { f.runtime.machines.syncFlightDroneEngagement(f.space, now); noteVerdict(); if (each) each(now); },
  });
  const assertFight = () => {
    assert.ok(verdict.fightSeconds > 0, `the wing's C1 verdict is FIGHT (c1Fight on every hull): ${JSON.stringify(verdict)}`);
    assert.equal(verdict.leaveSeconds, 0, `no hull of a FIGHT wing is leaving (combatEscape): ${JSON.stringify(verdict)}`);
  };
  const shoot = (shooter = f.prey) => npc.noteNpcIncomingAggression(f.scene.getEntityByID(hullIDs[0]), shooter, f.clock.now);
  return { f, npc, hullIDs, hits, drones, on, tick, shoot, verdict, assertFight };
}

test("W1: an LU hull shot by a player sends its drones at him, and they hurt him", { skip }, t => {
  const w = stage(t);
  assert.equal(w.shoot().success, true);
  let mostOnHim = 0;
  w.tick(90, () => { mostOnHim = Math.max(mostOnHim, w.on(w.f.prey.itemID).length); });
  w.assertFight();
  const onHim = w.hits.filter(h => h.targetID === w.f.prey.itemID);
  assert.ok(mostOnHim >= 5, `drones engaged on the player at once: ${mostOnHim} (drones out ${w.drones().length})`);
  assert.ok(onHim.length > 0 && onHim.some(h => h.amount > 0),
    `drone hits on the player: ${onHim.length}, damage ${onHim.reduce((n, h) => n + h.amount, 0)}`);
  t.diagnostic(`W1 drones on him at most ${mostOnHim}; drone hits ${onHim.length}; ` +
    `damage ${Math.round(onHim.reduce((n, h) => n + h.amount, 0))}`);
});

test("W2: a passive player on the same grid gets no drones for 90 s, fight or no fight", { skip }, t => {
  const w = stage(t);
  const passerBy = w.f.addPlayer("Rifter", w.f.OWNER + 77, { offset: 12_000 });
  passerBy.conditionState = FULL();
  // No one shoots: 90 s on the grid with two players and no drones at either.
  let atAnyPlayer = 0;
  w.tick(90, () => { atAnyPlayer += w.on(w.f.prey.itemID).length + w.on(passerBy.itemID).length; });
  assert.equal(atAnyPlayer, 0, "no drone-second at a player nobody fought");
  // The first Rifter shoots: the passer-by is still left alone for the next 90 s.
  assert.equal(w.shoot().success, true);
  let atPasserBy = 0;
  w.tick(90, () => { atPasserBy += w.on(passerBy.itemID).length; });
  assert.equal(atPasserBy, 0, "no drone-second at the passer-by");
  assert.equal(w.hits.filter(h => h.targetID === passerBy.itemID).length, 0);
  assert.equal(w.hits.filter(h => w.hullIDs.includes(Number(h.targetID))).length, 0, "no drone hit on its own wing");
});

test("W3: the player warps off, the drones let go and do not follow him", { skip }, t => {
  const w = stage(t);
  assert.equal(w.shoot().success, true);
  let mostOnHim = 0;
  w.tick(60, () => { mostOnHim = Math.max(mostOnHim, w.on(w.f.prey.itemID).length); });
  w.assertFight();
  assert.ok(mostOnHim >= 1, `the wing was on him before he warped: ${mostOnHim}`);
  // He warps 30 AU off the gate. While he aligns he is still a target, for guns and drones alike;
  // once he is in warp the hull's admission says no.
  const far = { ...w.f.prey.position, x: w.f.prey.position.x + 30 * 149_597_870_700 };
  const warp = w.f.scene.warpDynamicEntityToPoint(w.f.prey, far, {});
  assert.equal(warp.success, true, JSON.stringify(warp));
  const isOff = () => isEntityInActiveWarp(w.f.prey);
  const startedAt = { ...w.f.prey.position };
  let warpedAt = 0, second = 0, lateSeconds = 0, landed = false, farthest = 0;
  w.tick(90, () => {
    second += 1;
    if (!warpedAt && isOff()) warpedAt = second;
    if (warpedAt && second > warpedAt + 1) lateSeconds += w.on(w.f.prey.itemID).length;
    if (warpedAt && w.f.prey.mode !== "WARP") landed = true;
    for (const d of w.drones()) {
      farthest = Math.max(farthest, Math.hypot(d.position.x - startedAt.x, d.position.y - startedAt.y, d.position.z - startedAt.z));
    }
  });
  assert.ok(warpedAt > 0, "he entered warp");
  assert.equal(lateSeconds, 0, "no drone is still on him from the second after he entered warp");
  const activeWarpHits = w.hits.filter(h => h.targetID === w.f.prey.itemID && h.targetInWarp && h.amount > 0);
  assert.equal(activeWarpHits.length, 0, `no applied drone damage in active warp: ${JSON.stringify(activeWarpHits)}`);
  assert.ok(landed, "he landed 30 AU away inside the window, and no drone went back at him");
  const landingError = Math.hypot(w.f.prey.position.x - far.x, w.f.prey.position.y - far.y, w.f.prey.position.z - far.z);
  assert.ok(landingError < 1_000_000, `he really landed at the commanded 30 AU point: error ${Math.round(landingError)} m`);
  // He landed 30 AU out; a drone that followed would be there, not on the gate grid.
  assert.ok(farthest < 1_000_000, `no drone followed him: farthest ${Math.round(farthest)} m from where he warped`);
  t.diagnostic(`W3 in warp at s${warpedAt}; drones in space after 90 s: ${w.drones().length}; ` +
    `engaged: ${w.drones().filter(d => d.droneCombat && d.droneCombat.targetID).length}; farthest ${Math.round(farthest)} m; ` +
    `late target samples ${lateSeconds}; applied active-warp hits ${activeWarpHits.length}; landing error ${Math.round(landingError)} m`);
});
