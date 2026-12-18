"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Genuine-producer positive for R-ESCORT. A4 removed follow-only defense authority, so the old FollowWorld
// positive and its P3 obligations (25 drones / 5 parents / 3 s, per-hull admissions > 0 and <= 4, total <= 20,
// real damage) live here unchanged in number; FollowWorld R-ESCORT is now the pure-follow 0-wing negative.
// Ruling: TO db108fd9 06 Nov 00:40, internal-docs/reviewers/fights/PROPOSAL-b21-14-A4-existing-assertions-20261106.md
// line 22 (A4 assertion inventory rows 9/10).
test("A4 P3: genuine native Protection supplies25 real drones on5 parents, shared admissions and a real hire end", { skip }, async t => {
  const { setup } = require("./helpers/nativeEscortDefenseWorld");
  const profileName = "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1";
  const w = await setup(t, { guardCount: 5, guardProfileName: profileName });
  const tankFit = [
    ...[0, 1, 2].map(slot => ({ name: "Large Shield Extender II", family: "med", slot })),
    ...[3, 4].map(slot => ({ name: "Multispectrum Shield Hardener II", family: "med", slot, active: true })),
    // The Rokh in this SDE has 4 low slots (a fifth module is INVALID_FIT_SLOT).
    ...[0, 1, 2, 3].map(slot => ({ name: "Power Diagnostic System II", family: "low", slot })),
    ...[0, 1, 2].map(slot => ({ name: "Large Core Defense Field Extender I", family: "rig", slot })),
  ];
  const attacker = require("./helpers/nativePlayerAttacker")(t, w, { tankFit });
  const target = attacker.entity;
  const drones = require("../src/services/drone/droneRuntime");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const timing = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
  const hulls = w.escort.entityIDs.map(id => w.scene.getEntityByID(id));
  assert.equal(hulls.length, 5);
  for (const hull of hulls) {
    const actor = w.state.actors[hull.livingUniverseActorID];
    const issue = w.universe.machines.getCorporationStockLedger().deployments
      .getIssue(actor.corporationID, actor.stockReservationID);
    assert.equal(actor.doctrineID, profileName);
    assert.equal(hull.typeID, actor.shipTypeID);
    assert.equal(actor.droneBay.reduce((sum, row) => sum + row.quantity, 0), 5);
    assert.ok(actor.droneBay.every(row => issue.items.some(item => item.typeID === row.typeID && item.quantity === row.quantity)),
      "each native parent owns five genuinely stock-issued authored drones");
  }
  const commands = () => w.nativeOrders.filter(row => row.targetID === target.itemID);
  // The producer's own response lands one native second after the first real hit (diagnosed: +1000 ms);
  // one native tick, never an order to a guard.
  w.tick();
  assert.equal(new Set(commands().map(row => row.hullID)).size, 5, "the actual native producer commanded all five real current guards");
  const commandAt = Math.min(...commands().map(row => row.atMs));
  const first = new Map();
  const collect = () => { for (const row of w.launches) if (row.success && row.targetID === target.itemID &&
    w.escort.entityIDs.includes(row.controllerID) && !first.has(row.controllerID)) first.set(row.controllerID, row.atMs); };
  collect();
  for (let visit = 0; visit < 14 && first.size < 5; visit++) { w.tick(); collect(); }
  assert.equal(first.size, 5);
  const starts = [...first.values()].sort((a, b) => a - b);
  assert.ok(starts.at(-1) - starts[0] >= 2400);
  assert.ok(starts[0] - commandAt >= 600);
  assert.ok(starts.at(-1) - commandAt <= 7000);
  assert.ok(starts.slice(1).every((at, i) => at - starts[i] >= 600));
  const live = w.scene.getDynamicEntities().filter(e => e.kind === "drone" &&
    w.escort.entityIDs.includes(Number(e.controllerID)));
  assert.equal(live.length, 25);
  assert.ok(!target.destroyed && w.scene.getEntityByID(target.itemID) === target,
    "a real legal SDE tank keeps the genuine attacker alive, with no authored HP override");
  const fullCalls = new Map(), attempts = new Map(), hits = new Map();
  const liveIDs = new Set(live.map(e => e.itemID));
  const admits = behavior.admitsCombatTarget;
  t.mock.method(behavior, "admitsCombatTarget", function (parent, victim, ...args) {
    if (w.escort.entityIDs.includes(parent?.itemID)) fullCalls.set(parent.itemID, (fullCalls.get(parent.itemID) || 0) + 1);
    return admits.call(this, parent, victim, ...args);
  });
  const damage = w.space.droneInterop.applyWeaponDamageToTarget;
  t.mock.method(w.space.droneInterop, "applyWeaponDamageToTarget", function (scene, source, victim, ...args) {
    const result = damage.call(this, scene, source, victim, ...args);
    if (liveIDs.has(source?.itemID) && victim?.itemID === target.itemID) {
      attempts.set(source.itemID, (attempts.get(source.itemID) || 0) + 1);
      const applied = w.space.droneInterop.getAppliedDamageAmount(result?.damageResult);
      if (applied > 0) hits.set(source.itemID, (hits.get(source.itemID) || 0) + applied);
    }
    return result;
  });
  const witnessBefore = { alive: !target.destroyed && w.scene.getEntityByID(target.itemID) === target,
    modules: [...(target.modules || target.fittedModules || [])].length, condition: { ...(target.conditionState || {}) } };
  assert.equal(witnessBefore.alive, true, "the fitted player hull is alive at the start of the measured window");
  w.clock.now += 1000;
  const sampleAt = w.clock.now;
  for (let tick = 0; tick <= 30; tick++) {
    w.clock.now = sampleAt + tick * 100;
    drones.tickScene(w.scene, w.clock.now);
  }
  const witnessAfter = { alive: !target.destroyed && w.scene.getEntityByID(target.itemID) === target,
    modules: [...(target.modules || target.fittedModules || [])].length, condition: { ...(target.conditionState || {}) } };
  assert.equal(witnessAfter.alive, true, "the fitted player hull is still alive after the whole measured window");
  assert.equal(witnessAfter.modules, witnessBefore.modules, "its fitted modules are unchanged through the window");
  const counts = hulls.map(h => fullCalls.get(h.itemID) || 0);
  console.log("B21_A4_NATIVE_P3", JSON.stringify({ commandAt, starts, droneCount: live.length,
    parentCount: hulls.length, elapsedMs: w.clock.now - sampleAt, counts,
    fullCalls: counts.reduce((sum, n) => sum + n, 0), attackDroneCount: attempts.size,
    positiveHitters: hits.size, actualDamage: [...hits.values()].reduce((sum, n) => sum + n, 0),
    nativeCommands: commands(), parentLocks: hulls.map(h => w.scene.getTargetsForEntity(h)) }));
  assert.equal(w.clock.now - sampleAt, 3000);
  assert.ok(counts.every(n => n > 0 && n <= 4));
  assert.ok(counts.reduce((sum, n) => sum + n, 0) <= 20);
  assert.ok(attempts.size > 0 && hits.size > 0, "capable already-out drones deal actual native damage during the sample");
  assert.equal(w.scene.getDynamicEntities().filter(e => e.kind === "drone" &&
    w.escort.entityIDs.includes(Number(e.controllerID))).length, 25);

  const hull = hulls[0], controller = w.npc.getControllerByEntityID(hull.itemID);
  const old = timing.inspect(controller);
  assert.equal(controller.manualOrder.orderID, old.nativeCommandID);
  assert.equal(old.followDefense, true);
  // TO 00:30 option (B): a hired guard never keeps an outside order (npcOrderDispatch re-issues the producer's
  // own order whenever the current orderID is not its own). So the hire ends first through its normal path,
  // expeditions.release (the miner goes home "cancelled", the escort "miner-returning"), and the SAME guard hull,
  // which keeps its native stay history, takes the ordinary order only after its real return journey has landed.
  const ownerID = w.miner.lowsecExpedition?.ownerID;
  assert.ok(ownerID, "precondition: the mining wing still holds its expedition owner");
  assert.equal(w.universe.expeditions.release(w.miner.flightID, ownerID, w.clock.now), true,
    "the hire ends through the normal expedition release path");
  // TO 01:15 refined (B): release() ends the miner's hire at once, but the escort keeps it while escortMayDepart is
  // false (livingLowsecExpeditions.js:179/228), i.e. until the released miner really departs. The bound is a loop bound.
  const escortOp = () => w.escort.lowsecExpedition;
  const hireEnded = () => !escortOp() || escortOp().ownerID !== ownerID || escortOp().status !== "outbound";
  // c3 option D: w.tick has no journey runner, so the released miner could never depart; run the fixture's own
  // runner (the setup step's) after each native step.
  for (let i = 0; i < 600 && !hireEnded(); i++) { w.tick(); w.stepJourneys(); }
  assert.ok(hireEnded(), "the escort is no longer under the ended hire once the released miner departs");
  // TO 07 Nov (c6 ruling 2): the ordinary-opening tail is RETIRED here. D proves the hire really ends, but the
  // released escort then leaves the target's scene through a gate (phase warping_to_gate), the pre-approved (C)
  // condition, so the same hull can never take an ordinary order on this scene. The tail's asserts are covered by
  // existing GREEN rows, each at least as strong:
  // - true parent lock before an ordinary drone opening, followDefense false, launch >= lock completion + 600 ms:
  //   livingEngagementTimingFollowWorld "A3 ordinary control" (gate.ready/followDefense false, launched >= completed + 600);
  // - the same hull's employer-defense grant is not inherited by an ordinary same-hostile attack order (order accepted,
  //   ready false, followDefense false, completed & 8 == 0, and the native spawner refuses): gunHullCombatDronesWorld
  //   "A3 T-ESC";
  // - an ordinary replacement closes the old grant (completed & 8 == 0, followDefense false): livingEngagementTiming
  //   "same-command native defense upgrade preserves real gun readiness; an ordinary replacement closes the old grant";
  // - ordinary encounter drones open only after the real lock (arm >= lock completion, due >= arm + 600 ms):
  //   livingEngagementTimingEncounterWorld N7.
});

test.after(async () => {
  await new Promise(resolve => setImmediate(resolve));
  const killmails = await require("../src/services/killmail/killmailPostCommitPipeline").shutdown();
  const store = await require("../src/gameStore").shutdown("natural-protection-world");
  console.log("B21_P3_WORLD_CLEANUP", JSON.stringify({ killmails, store: store.success,
    resources: process.getActiveResourcesInfo() }));
});
