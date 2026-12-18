"use strict";

require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("N2: five real identical LU hulls spread first bank dispatch, cycle, damage and drone wings", { skip }, t => {
  const { setup, firstByHull, spread } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { controlledRange: true });
  for (let i = 0; i < 100; i++) f.step();
  const banks = firstByHull(f.recording.requests, f.hulls, r => r.weapon && r.success);
  const cycles = firstByHull(f.recording.cycles, f.hulls);
  const damage = firstByHull(f.recording.damage, f.hulls);
  const wings = firstByHull(f.recording.launches, f.hulls, r => r.success && r.count > 0);
  const firstBanks = f.hulls.map(h => f.recording.requests.find(r =>
    r.hullID === h.itemID && r.weapon && r.success));
  const evidence = { startAtMs: f.startAtMs, quantumMs: 250, projectileTravelMs: 0,
    hullIDs: f.hulls.map(h => h.itemID), banks, cycles, damage, wings, firstBanks,
    orders: f.controllers.map(c => ({ type: c.manualOrder?.type, movementMode: c.manualOrder?.movementMode,
      targetID: c.manualOrder?.targetID, orbitDistanceMeters: c.manualOrder?.orbitDistanceMeters })),
    spans: { banks: spread(banks), cycles: spread(cycles), damage: spread(damage), wings: spread(wings) },
    locks: f.recording.locks, hulls: f.hulls.map((h, i) => ({ mode: h.mode,
      position: h.position, targetID: f.controllers[i].currentTargetID,
      nextThinkAtMs: f.controllers[i].nextThinkAtMs, runtimeKind: f.controllers[i].runtimeKind,
      admits: require("../src/space/npc/npcBehaviorLoop").admitsCombatTarget(h, f.target),
      warp: Boolean(h.pendingWarp || h.warpState || h.sessionlessWarpIngress),
      posture: h.npcEngagementPosture,
      role: require("../src/space/npc/npcFightFlying").roleOf(h),
      holdsFire: require("../src/space/npc/npcFightFlying").holdsFire(f.scene, h, f.target, f.clock.now),
      range: require("../src/space/npc/npcEquipment").getNpcWeaponModules(h).slice(0, 1).map(m => ({
        id: m.itemID, range: require("../src/space/npc/npcEquipment").estimateNpcWeaponEffectiveRange(h, m),
        bank: m.npcWeaponBankModuleIDs })),
      active: [...h.activeModuleEffects.values()].map(e => ({ moduleID: e.moduleID, targetID: e.targetID })) })) };
  console.log("B21_N2", JSON.stringify(evidence));
  for (const [name, times] of [["banks", banks], ["cycles", cycles], ["damage", damage], ["wings", wings]]) {
    assert.ok(times.every(Number.isFinite), name + " must have five capable positive samples");
  }
  const distances = firstBanks.map(r => r.surfaceDistance);
  assert.ok(distances.every(Number.isFinite));
  assert.ok(Math.max(...distances) - Math.min(...distances) <= 1,
    "controlled first banks have equal actual command-time surface range within 1 m");
  for (const [name, times, min] of [["banks", banks, 2400], ["cycles", cycles, 2000],
    ["damage", damage, 2000], ["wings", wings, 2400]]) {
    assert.ok(spread(times) >= min, name + " span " + spread(times) + " ms is below " + min);
  }
  for (const times of [banks, wings]) {
    const sorted = times.toSorted((a, b) => a - b);
    assert.ok(sorted.slice(1).every((v, i) => v - sorted[i] >= 600), "same-lane gap >=600 ms");
  }
});

test("N6: a quiet LU hull pays real lock reaction and minimum hostile readiness after incoming fire", { skip }, t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { count: 1, episode: "retaliation" });
  for (let i = 0; i < 80; i++) f.step();
  const request = f.recording.locks.find(r => r.targetID === f.target.itemID && r.success);
  const hostile = f.recording.requests.find(r => r.targetID === f.target.itemID && !r.weapon && r.success);
  const bank = f.recording.requests.find(r => r.weapon && r.success);
  console.log("B21_N6", JSON.stringify({ startAtMs: f.startAtMs, request, hostile, bank,
    cycles: f.recording.cycles.slice(0, 1) }));
  assert.ok(request && hostile && bank, "a real capable hull locks, tackles and fires");
  assert.ok(request.atMs - f.startAtMs >= 200, "lock-request reaction minimum 200 ms");
  const completedAt = request.pending.find(p => p.targetID === f.target.itemID)?.completeAtMs;
  assert.ok(Number.isFinite(completedAt));
  assert.ok(hostile.atMs >= completedAt + 100, "hostile minimum starts after its true lock");
  assert.ok(bank.atMs >= completedAt + 250, "bank minimum starts after its true lock");
});

test("N1: LU friendly assistance requests a canonical pending lock before remote repair", { skip }, t => {
  const { setup } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { count: 2, episode: "friendly", profileName: "lore_gallente_police_escort_competent_exequror_v1" });
  const hull = f.hulls[0], controller = f.controllers[0];
  const patient = f.hulls[1];
  patient.conditionState.armorDamage = 0.5;
  const lanes = require("../src/space/npc/npcBehaviorLoop").__testing;
  lanes.npcCombatExecution.assistWithoutTarget(f.scene, hull, controller, { assistTargetID: patient.itemID });
  console.log("B21_N1_FRIENDLY", JSON.stringify({ targets: f.scene.getTargetsForEntity(hull),
    pending: f.scene.getSortedPendingTargetLocks(hull), requests: f.recording.requests }));
  assert.equal(f.scene.getTargetsForEntity(hull).includes(patient.itemID), false,
    "LU remote assistance cannot directly finalize a friendly lock");
  assert.ok(f.scene.getSortedPendingTargetLocks(hull).some(p => p.targetID === patient.itemID),
    "friendly lock is owned by canonical pending targeting");
  assert.equal(f.recording.requests.some(r => r.targetID === patient.itemID && r.success), false);
});
