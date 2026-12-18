"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const { stageHunt, atStage } = require("./helpers/npcHuntScenarios");

test("a supplied single Slasher scout activates real fitted tackle and releases real backup", { skip }, (t) => {
  const { scout, point, flights, hunts, space, pass, now, orders, spawned, prey } =
    atStage(t, t => stageHunt(t, { dedicatedScout: true }), "weapon-and-tackle-cycles");
  assert.equal(flights[0].pirateRole, "scout");
  assert.equal(flights[0].actorIDs.length, 1);
  assert.ok(point);
  assert.ok(scout.activeModuleEffects.get(point.moduleItem.itemID));
  hunts.tick({ runtime: space, nowMs: now + 26000, pass });
  assert.equal(orders.get(spawned[1], now + 26000).mode, "committed");
  assert.equal(orders.get(spawned[1], now + 26000).targetID, prey.itemID);
});

test("hunt: retaliation", { skip }, (t) => {
  const { behavior, now, scene, prey, scout, controller, aggression } = atStage(t, stageHunt, "retaliation");
  assert.equal(aggression.success, true);
  assert.equal(controller.runtimeKind, "nativeCombat", "being shot wakes the actual native controller");
  assert.equal(behavior.__testing.isValidCombatTarget(scout, prey), true,
  "hunt orders must admit the actual attacker before support arrives");
  assert.equal(behavior.__testing.handlePirateHuntOrder(scene, scout, controller, now), false);
});

test("hunt: staging", { skip }, (t) => {
  const { behavior, orders, now, flights, prey, scout } = atStage(t, stageHunt, "staging");
  assert.ok(flights[0].pirateHunt, "native discovery reaches the production coordinator");
  assert.equal(orders.get(scout, now).mode, "stalking");
  assert.equal(behavior.__testing.isValidCombatTarget(scout, prey), false, "scout cannot shoot before support");
});

test("hunt: support dispatch", { skip }, (t) => {
  const { flights } = atStage(t, stageHunt, "support-dispatch");
  assert.equal(flights[0].missionJourney.status, "arrived");
  assert.deepEqual(flights[0].pirateHunt.supportIDs, ["backup"]);
  assert.equal(flights[2].missionJourney, undefined);
});

test("hunt: support arrival", { skip }, (t) => {
  const { behavior, flights, prey, scout } = atStage(t, stageHunt, "support-arrival");
  assert.equal(flights[0].pirateHunt.phase, "committed");
  assert.equal(behavior.__testing.isValidCombatTarget(scout, prey), true);
});

test("hunt: native tackle warp finishes alignment and both legs before combat takes over", { skip }, (t) => {
  const { behavior, prey, scout, scene, now, controller } = atStage(t, stageHunt, "support-arrival");
  let time = now + 16000;
  t.mock.method(scene, "getCurrentSimTimeMs", () => time);
  // Fly clear of the fixture's station centre so collision spacing can place
  // the tackler beside the target without intersecting the station model.
  prey.position = { ...prey.position, x: prey.position.x + 2000000 };
  scout.position = { ...prey.position, x: prey.position.x + 100000 };
  scout.velocity = { x: 0, y: 0, z: 0 };
  const handle = () => behavior.__testing.handlePirateHuntOrder(scene, scout, controller, time);
  // EveJS 261028's Destiny tick has no pendingWarp or warpState: a warp order waits in the
  // movement queue for the next Destiny tick, then the Ball is in mode WARP, aligning while its
  // effectStamp is negative and in warp after.
  const { isWarpish, isWarping } = require("../src/space/destiny/simulation/evolve");
  const committed = () => scene.hasQueuedWarpOrder(scout) || isWarpish(scout);
  const fromPrey = () => Math.hypot(scout.position.x - prey.position.x, scout.position.y - prey.position.y,
    scout.position.z - prey.position.z);
  let farthest = fromPrey();
  const land = () => {
    for (let i = 0; i < 90 && committed(); i++) {
      const aligningTo = isWarpish(scout) && !isWarping(scout) ? JSON.stringify(scout.targetPoint) : null;
      assert.equal(handle(), true);
      if (aligningTo) {
        assert.equal(JSON.stringify(scout.targetPoint), aligningTo, "a think must preserve the pending alignment");
      }
      time += 1000;
      scene.tick(time);
      farthest = Math.max(farthest, fromPrey());
    }
    assert.ok(!committed(), "native movement completes the leg");
  };
  assert.equal(handle(), true);
  assert.ok(committed() && !isWarping(scout), "tackle begins with ordinary alignment");
  land();
  // On 261028's Destiny tick the controller's own think runs in the tick the outbound leg lands
  // and queues the return at once, so one land() can fly both legs; the outbound leg is measured
  // by how far it went.
  assert.ok(farthest > 250000, "the outbound leg leaves the prey's grid");
  if (fromPrey() > 10000) {
    assert.equal(handle(), true); land();
  }
  assert.ok(fromPrey() < 10000, "the return leg lands on the prey");
  assert.equal(handle(), false, "landed tackle hands control to weapons and never warps out again");
});

test("hunt: acquisition", { skip }, (t) => {
  const { behavior, equipment, orders, now, prey, scout, controller, point, orbit } = atStage(t, stageHunt, "acquisition");
  assert.equal(orders.get(scout, now + 16000).mode, "committed");
  assert.equal(behavior.__testing.isValidCombatTarget(scout, prey), true,
  "the nearby player remains visible and admitted after pursuit travel");
  assert.equal(controller.currentTargetID, prey.itemID,
  "committed scout acquires its prey through the real behavior tick");
  assert.ok(point, "commit uses an online fitted point");
  assert.ok(orbit.orbitDistanceMeters < equipment.estimateNpcHostileEffectiveRange(scout, point.moduleItem));
  assert.ok(scout.pendingTargetLocks.has(prey.itemID) || scout.lockedTargets.has(prey.itemID),
  "the behavior tick requests its own target lock");
});

test("hunt: lock completion", { skip }, (t) => {
  const { prey, scout } = atStage(t, stageHunt, "lock-completion");
  assert.ok(scout.lockedTargets.has(prey.itemID), "the scene completes the requested lock");
});

test("hunt: weapon and tackle cycles", { skip }, (t) => {
  const { equipment, scout, point } = atStage(t, stageHunt, "weapon-and-tackle-cycles");
  assert.ok(scout.activeModuleEffects.has(point.moduleItem.itemID), "the actual fitted scrambler activates");
  assert.ok(equipment.getNpcWeaponModules(scout).some(module => scout.activeModuleEffects.has(module.itemID)),
  "the behavior tick also activates the fitted weapons");
});

test("hunt: confirmed tackle releases staged backup, whose native tick fires its weapons", { skip }, (t) => {
  const { equipment, scout, hunts, space, pass, now, flights, spawned, prey, scene, registry, orders, behavior } =
    atStage(t, stageHunt, "weapon-and-tackle-cycles");
  const backup = spawned[1], controller = registry.getControllerByEntityID(backup.itemID);
  assert.equal(orders.get(backup, now + 20000).mode, "staging", "backup holds off-grid before tackle confirmation");
  hunts.tick({ runtime: space, nowMs: now + 20000, pass });
  assert.equal(flights[0].pirateHunt.attackReleased, true);
  const order = orders.get(backup, now + 20000);
  assert.equal(order.mode, "committed");
  assert.equal(order.role, "response");
  assert.equal(order.rendezvous.entityID, scout.itemID);
  assert.deepEqual(order.rendezvous.position, scout.position);
  // Arrival is set here; the movement suite owns the two warp legs. From
  // this point the real target locks and fitted weapon cycle must work.
  backup.position = { ...prey.position, x: prey.position.x + 1000 };
  controller.nextThinkAtMs = 0;
  behavior.tickControllersByEntityID(scene, [backup.itemID], now + 20000);
  scene.validateEntityTargetLocks(backup, now + 24000);
  behavior.tickControllersByEntityID(scene, [backup.itemID], now + 24000);
  assert.ok(equipment.getNpcWeaponModules(backup).some(m => backup.activeModuleEffects.has(m.itemID)));
  flights[0].missionJourney.casualties.push("scout");
  flights[0].missionJourney = null;
  const lateTick = now + 300001;
  t.mock.method(scene, "getCurrentSimTimeMs", () => lateTick);
  assert.equal(orders.get(backup, scene.getCurrentSimTimeMs()).mode, "returning",
    "the previous native order has expired before the late hunt tick");
  hunts.tick({ runtime: space, nowMs: lateTick, pass });
  assert.equal(flights[0].pirateHunt.phase, "committed", "backup keeps fighting after losing the scout and passing the search deadline");
  assert.equal(orders.get(backup, scene.getCurrentSimTimeMs()).mode, "committed");
});

test("hunt: lowsec pursuit", { skip }, (t) => {
  const { systemID, flights, lowGate } = atStage(t, stageHunt, "lowsec-pursuit");
  assert.ok(lowGate);
  assert.equal(flights[0].missionJourney.pending.destination.systemID, lowGate.destinationSolarSystemID);
  assert.equal(flights[0].currentSystemID, systemID, "off-route dispatch does not teleport");
  assert.equal(flights[0].currentNodeIndex, 0, "the patrol cursor stays untouched");
  assert.equal(flights[0].huntTravel.jumps, 1, "replayed exit evidence does not spend another leg");
});

test("hunt: highsec cancellation", { skip }, (t) => {
  const { behavior, orders, now, scene, flights, spawned, prey, scout } = atStage(t, stageHunt, "highsec-cancellation");
  assert.equal(flights[0].pirateHunt.phase, "returning");
  assert.equal(orders.get(spawned[1], now + 27000).mode, "returning");
  // A CANCELLED HUNT IS NOT A CEASEFIRE.
  //
  // This asserted false, which is the same rule that left a staging gang unable
  // to shoot anything: the coordinator calling the hunt off dropped the target
  // out from under hulls that were in weapons range of it. The gang is standing
  // in a hunting ground (the stage asserts it) and the mark is a player on its
  // grid, so the predator doctrine applies exactly as it would to any other
  // player who flew in. What the cancellation decides is that nobody chases it
  // any further, which is the four assertions around this one.
  assert.equal(behavior.__testing.isValidCombatTarget(scout, prey), true);
  assert.equal(flights[0].missionJourney.pending.returning, true);
  assert.equal(flights[1].missionJourney.pending.returning, true);
  assert.equal(scene.getEntityByID(scout.itemID), scout, "cancellation preserves hulls");
});

test("hunt: funded survivor", { skip }, (t) => {
  const { runtime, flights } = atStage(t, stageHunt, "funded-survivor");
  assert.equal(runtime.machines.canMaterialize(flights[0]), true,
  "a casualty's missing stock cannot ground the funded survivor");
});

test("hunt: ordinary spawn leash", { skip }, (t) => {
  const { behavior, prey, scout, controller } = atStage(t, stageHunt, "ordinary-spawn-leash");
  assert.equal(behavior.__testing.isValidCombatTarget(scout, prey), true);
  assert.equal(controller.currentTargetID, 0, "ordinary NPC combat still respects the spawn leash");
});
