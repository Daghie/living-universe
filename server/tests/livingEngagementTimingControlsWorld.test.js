"use strict";

require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { engagementTiming: timing } = require("../src/_secondary/livingCombatPilots/engagementTiming");

test("N4/P2 actual overdue callers pace from now and never flush pending first banks at one scene instant", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 5, controlledRange: true, ordered: true, episode: "coarse-sweep" });
  const wakes = new Map(), takeWake = timing.takeWake;
  t.mock.method(timing, "takeWake", function (record, now) {
    const result = takeWake.call(this, record, now);
    if (record && result > now) wakes.set(record.entityID, (wakes.get(record.entityID) || 0) + 1);
    return result;
  });
  const first = () => new Map(f.hulls.map(h => [h.itemID,
    f.recording.cycles.find(row => row.hullID === h.itemID)?.atMs]).filter(([, at]) => Number.isFinite(at)));
  for (let tick = 0; tick < 100 && first().size < 2; tick++) f.step();
  assert.equal(first().size, 2, "two real capable banks act before the deliberately coarse update");
  assert.ok(f.hulls.every(h => f.scene.getTargetsForEntity(h).includes(f.target.itemID)));
  const before = first();
  f.step(10_000);
  const overdueAt = f.clock.now, after = first();
  const newAtNow = [...after].filter(([id, at]) => !before.has(id) && at === overdueAt);
  assert.equal(newAtNow.length, 1, "one overdue first bank, without a catch-up volley");
  for (let tick = 0; tick < 5; tick++) f.step(0);
  assert.equal(first().size, after.size, "repeated actual callers at the same now cannot flush another first bank");
  for (let tick = 0; tick < 10 && first().size < 5; tick++) f.step(600);
  const actual = [...first().values()].toSorted((a, b) => a - b);
  assert.equal(actual.length, 5);
  assert.ok(actual.slice(1).every((at, index) => at - actual[index] >= 600));
  assert.ok(f.hulls.every(h => (wakes.get(h.itemID) || 0) <= 4));
  console.log("B21_N4_P2", JSON.stringify({ before: [...before], overdueAt,
    firstCycles: [...first()], transitionWakes: [...wakes], coarseMs: 10_000,
    subsequentCadenceMs: 600 }));
});

test("N3 natural unordered C4 FIGHT: five real hulls choose the attacker and pace every bank/wing", { skip }, t => {
  const { setup, firstByHull, spread } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { controlledRange: true, natural: true, ordered: false, episode: "natural-c4" });
  assert.ok(f.controllers.every(c => !c.manualOrder));
  for (let index = 0; index < 100; index++) f.step();
  const flying = require("../src/space/npc/npcFightFlying");
  const banks = firstByHull(f.recording.requests, f.hulls, r => r.weapon && r.success);
  const wings = firstByHull(f.recording.launches, f.hulls, r => r.success && r.count > 0);
  const cycles = firstByHull(f.recording.cycles, f.hulls);
  const damage = firstByHull(f.recording.damage, f.hulls);
  const proof = { banks, wings, cycles, damage, startAtMs: f.startAtMs,
    targets: f.controllers.map(c => c.currentTargetID), roles: f.hulls.map(h => flying.roleOf(h)),
    phases: f.controllers.map(c => timing.inspect(c)),
    verdict: f.universe.combatPilots.brain.verdictOf(f.scene.systemID, 500011) };
  console.log("B21_N3_NATURAL", JSON.stringify(proof));
  assert.ok(banks.every(Number.isFinite), "five banks actually open in a natural fight");
  assert.ok(wings.every(Number.isFinite), "five capable wings actually launch");
  assert.ok(cycles.every(Number.isFinite) && damage.every(Number.isFinite));
  assert.ok(spread(banks) >= 2400 && spread(wings) >= 2400);
  assert.equal(proof.verdict, "fight");
  assert.ok(proof.targets.every(id => id === f.target.itemID));
  assert.ok(proof.roles.every(Boolean));
  assert.ok(f.controllers.every(c => !c.manualOrder), "native C4 choice, no attack order");
});

test("N4/P1/P5: pending native thinks skip heavy weapon synchronization, no reroll or maintenance spend", { skip }, t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { count: 1, ordered: true, episode: "work-count" });
  const controller = f.controllers[0];
  for (let index = 0; index < 24 && !timing.inspect(controller)?.weaponAtMs; index++) f.step();
  const before = timing.inspect(controller);
  assert.ok(before.weaponAtMs > f.clock.now, "the real weapon owner armed a future deadline");
  const equipment = require("../src/space/npc/npcEquipment");
  // Modules already captured the enumerator; the profiler row counts that
  // captured production caller rather than replacing it with a mock gate.
  const profiler = require("../src/space/tickProfiler");
  const add = profiler.add;
  const counts = { enumerations: 0, activations: 0, deactivations: 0, saves: 0, pilotHydration: 0 };
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const write = stateStore.writeState;
  t.mock.method(stateStore, "writeState", function (...args) { counts.saves++; return write.apply(this, args); });
  const npcData = require("../src/space/npc/npcData"), getProfile = npcData.getNpcProfile;
  t.mock.method(npcData, "getNpcProfile", function (...args) { counts.pilotHydration++; return getProfile.apply(this, args); });
  t.mock.method(profiler, "add", function (name, ...args) {
    if (name === "npc.think.combat.modules.weapons.enumerate") counts.enumerations++;
    return add.call(this, name, ...args);
  });
  const activate = f.scene.activateGenericModule, deactivate = f.scene.deactivateGenericModule;
  t.mock.method(f.scene, "activateGenericModule", function (...args) { counts.activations++; return activate.apply(this, args); });
  t.mock.method(f.scene, "deactivateGenericModule", function (...args) { counts.deactivations++; return deactivate.apply(this, args); });
  const cadence = controller._lastNpcWeaponMaintenanceAtMs;
  const executor = require("../src/space/npc/npcBehaviorLoop").__testing.npcCombatExecution;
  // Drive the real executor repeatedly at the same pending scene instant, with
  // existing lock/order/admission inputs, not the pure helper in isolation.
  for (let index = 0; index < 30; index++) executor.execute({ scene: f.scene, entity: f.hulls[0],
    controller, behaviorProfile: controller.behaviorOverrides, desiredTarget: f.target,
    intent: { lanes: { lock: true, weapons: true, hostiles: true, assist: false } },
    drifterEngagement: {}, capitalEngagement: null, movementDirective: {}, now: f.clock.now,
    combatMaintenanceTargetChanged: false });
  assert.equal(counts.enumerations, 0);
  assert.equal(counts.activations, 0);
  assert.equal(counts.deactivations, 0);
  assert.equal(counts.saves, 0);
  assert.equal(counts.pilotHydration, 0);
  assert.equal(controller._lastNpcWeaponMaintenanceAtMs, cadence);
  assert.equal(timing.inspect(controller).weaponAtMs, before.weaponAtMs);
  assert.equal(timing.inspect(controller).seed, before.seed);
  const cardinality = timing.flightCount();
  for (let i = 0; i < 10000; i++) {
    f.state.flights[`unrelated${i}`] = { flightID: `unrelated${i}`, materialized: false };
    f.state.actors[`unrelated${i}`] = { actorID: `unrelated${i}`, state: "virtual" };
  }
  f.universe.machines.syncFlightDroneEngagement(f.space, f.clock.now);
  assert.equal(timing.flightCount(), cardinality, "unrelated virtual rows add zero timing records");
  for (let index = 0; index < 24; index++) f.step();
  assert.ok(f.recording.cycles.length > 0, "waiting does not spend the eventual startup window");
  console.log("B21_P1_P5", JSON.stringify({ counts, cadence, before, after: timing.inspect(controller),
    weaponModules: equipment.getNpcWeaponModules(f.hulls[0]).length }));
});

test("N5/P4: actual stop, clear-lock, unregister, physical cleanup and reset reject pending old work", { skip }, t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { count: 1, ordered: true, episode: "cancel" });
  const controller = f.controllers[0], hull = f.hulls[0];
  f.step();
  const old = timing.inspect(controller);
  assert.equal(old.targetID, f.target.itemID);
  assert.equal(f.npc.issueManualOrder(hull.itemID, { type: "stop" }).success, true);
  for (let index = 0; index < 12; index++) f.step();
  assert.equal(f.recording.cycles.length, 0);
  assert.equal(timing.inspect(controller)?.targetID || 0, 0);
  const execution = require("../src/space/npc/npcBehaviorLoop").__testing.npcCombatExecution;
  execution.clearLocks(f.scene, hull);
  assert.equal(timing.inspect(controller)?.armed || 0, 0);
  const registry = require("../src/space/npc/npcRegistry");
  registry.unregisterController(hull.itemID);
  const gate = require("../src/services/drone/droneRuntime")
    .prepareLivingDroneOpening(f.scene, hull, f.target, f.clock.now);
  assert.equal(gate.ready, false);
  execution.execute({ scene: f.scene, entity: hull, controller, desiredTarget: f.target,
    behaviorProfile: controller.behaviorOverrides, intent: { lanes: { lock: true, weapons: false, hostiles: false, assist: false } },
    drifterEngagement: {}, capitalEngagement: null, movementDirective: {}, now: f.clock.now });
  assert.equal(timing.inspect(controller), null, "the real execution reader rejects the unregistered controller");
  const before = timing.flightCount();
  f.universe.machines.cleanupPhysicalFlight(f.flight);
  assert.equal(timing.flightCount(), before - 1);
  assert.equal(f.flight.materialized, false);
  f.universe._testing.setRuntimeStateForTest(f.state, f.clock.now);
  assert.equal(timing.inspect(controller), null);
  console.log("B21_P4", JSON.stringify({ beforeCleanup: before, afterCleanup: timing.flightCount(), old }));
});

test("N9: genuine effective100/sig40 lock stays pending through20s and later fires", { skip }, t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { count: 1, ordered: true, episode: "slow-lock" });
  const hull = f.hulls[0];
  hull.scanResolution = 100; f.target.signatureRadius = 40;
  const canonical = require("../src/space/runtime/targeting").computeTargetLockDurationMs(hull, f.target);
  assert.ok(canonical > 20800 && canonical < 20860);
  for (let index = 0; index < 80; index++) f.step();
  const request = f.recording.locks.find(r => r.success);
  assert.ok(request);
  const completeAtMs = request.pending.find(r => r.targetID === f.target.itemID)?.completeAtMs;
  assert.ok(completeAtMs - request.atMs > 20800);
  assert.equal(f.scene.getTargetsForEntity(hull).includes(f.target.itemID), false);
  assert.equal(f.recording.cycles.length, 0);
  for (let index = 0; index < 50; index++) f.step();
  assert.ok(f.scene.getTargetsForEntity(hull).includes(f.target.itemID));
  assert.ok(f.recording.cycles.some(r => r.atMs >= completeAtMs + 250));
  console.log("B21_N9", JSON.stringify({ canonical, request, completeAtMs,
    firstCycle: f.recording.cycles[0], completions: f.recording.completions }));
});

test("P5 absent drones: no bay/no live wing arms no phase and performs no stock/spawn/reservation work", { skip }, t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { count: 1, ordered: true, episode: "no-drone-capability" });
  f.actors[0].droneBay = [];
  f.actors[0].liveDroneEntityIDs = [];
  const condition = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");
  const budget = require("../src/space/npc/npcPhysicalBudget");
  const counts = { reconciles: 0, reservations: 0 };
  const reconcile = condition.reconcileDrones, reserve = budget.reserve;
  t.mock.method(condition, "reconcileDrones", function (...args) { counts.reconciles++; return reconcile.apply(this, args); });
  t.mock.method(budget, "reserve", function (request, ...args) {
    if (request.metadata?.drones === "true") counts.reservations++;
    return reserve.call(this, request, ...args);
  });
  for (let index = 0; index < 100; index++) f.step();
  const record = timing.inspect(f.controllers[0]);
  assert.equal(record.armed & 8, 0);
  assert.equal(record.droneAtMs, 0);
  assert.equal(record.encounterPending, false);
  assert.equal(record.woken & 8, 0);
  assert.equal(f.recording.launches.length, 0);
  assert.deepEqual(counts, { reconciles: 0, reservations: 0 });
  assert.ok(f.recording.cycles.length > 0, "the capable weapon lane resumes native fire");
  console.log("B21_ABSENT_PHASE", JSON.stringify({ counts, record }));
});
