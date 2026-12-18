"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createNpcCombatExecution } = require("../src/space/npc/npcCombatExecution");
const npcOrders = require("../src/space/npc/npcOrders");
const { createNpcGrid } = require("./helpers/npcGrid");

// No world import: record lane calls and run the actual lock, cadence and
// cleanup coordinator. Each lane's module implementation has integration tests.
function fixture({ locked = true, pending = [], lanes = {}, kind = "ship" } = {}) {
  const calls = [];
  const modules = { weapons: 11, hostiles: 12, assist: 13, self: 14 };
  const entity = { itemID: 101, nativeNpc: true, activeModuleEffects: new Map() };
  const target = { itemID: 201, kind };
  const controller = {};
  const scene = createNpcGrid({ entities: [entity, target],
    onCommand({ command, args }) {
      calls.push([command, ...(command === "deactivate" ? args.slice(0, 1) : args)]);
    },
  });
  const locks = scene.getTargetsForEntity(entity);
  if (locked) locks.push(target.itemID);
  scene.getSortedPendingTargetLocks(entity).push(...pending);
  pending = scene.getSortedPendingTargetLocks(entity);
  // One module per lane, so a sweep that spared or took the wrong one is visible
  // by module ID. npcModuleLanes.test.js flies the real lanes against real fits.
  const laneStubs = {
    combatModuleIDs: (entity, options = {}) => new Set([
      modules.weapons,
      ...(options.includeHostile === false ? [] : [modules.hostiles]),
      ...(options.includeAssistance === false ? [] : [modules.assist]),
      ...(options.includeSelf === false ? [] : [modules.self]),
    ]),
    assist: (...args) => { calls.push(["assist", args[3]]); return true; },
    self: (...args) => calls.push(["self", args[3]]),
    weapons: (...args) => calls.push(["weapons", args[2].itemID]),
    hostiles: (...args) => calls.push(["hostiles", args[2].itemID]),
  };
  const owner = createNpcCombatExecution({
    tickProfiler: { now: () => 0, add() {} },
    logNpcCombatDebug() {},
    summarizeNpcCombatEntity: value => value,
    getSurfaceDistance: () => 100,
    syncCapitalNpcSystems: (...args) => calls.push(["capital", args[4].itemID]),
    lanes: laneStubs,
    clearNpcEntityMissileOffensiveEffect() {},
  });
  const input = {
    scene, entity, controller, desiredTarget: target, behaviorProfile: {},
    intent: { lanes: { lock: true, weapons: true, hostiles: true, assist: true, ...lanes }, assistTargetID: 301 },
    capitalEngagement: null, drifterEngagement: {}, movementDirective: {},
    now: 10_000,
  };
  function run(overrides = {}) {
    Object.assign(input, overrides);
    const combatMaintenanceTargetChanged = owner.prepareTarget(controller, input.desiredTarget.itemID);
    return owner.execute({ ...input, combatMaintenanceTargetChanged });
  }
  const did = name => calls.some(call => call[0] === name);
  const lightAll = () => Object.values(modules).forEach(moduleID => entity.activeModuleEffects.set(moduleID, { moduleID }));
  return { owner, scene, entity, controller, target, calls, input, run, did, modules, locks, pending, lightAll };
}

for (let bits = 0; bits < 16; bits += 1) {
  const lanes = Object.fromEntries(["lock", "weapons", "hostiles", "assist"].map((key, index) => [key, Boolean(bits & (1 << index))]));
  test(`independent lane permissions ${JSON.stringify(lanes)}`, () => {
    const f = fixture({ lanes });
    f.run();
    assert.equal(f.did("weapons"), lanes.lock && lanes.weapons);
    assert.equal(f.did("hostiles"), lanes.lock && lanes.hostiles);
    assert.equal(f.did("assist"), lanes.assist);
    assert.equal(f.did("capital"), lanes.lock);
    assert.equal(f.did("self"), true);
    assert.deepEqual(f.calls.find(call => call[0] === "self")[1], {
      combatEnabled: true, weaponsEnabled: lanes.lock && lanes.weapons,
    });
  });
}

test("a tackle order keeps EWAR and support running with cold guns", () => {
  const f = fixture();
  f.lightAll();
  f.run({ intent: npcOrders.resolveOrderIntent(npcOrders.normalizeOrder({ type: "tackle", targetID: 201 }), {}) });
  assert.equal(f.did("weapons"), false);
  assert.equal(f.did("hostiles"), true);
  assert.equal(f.did("assist"), true);
  assert.deepEqual(f.calls.filter(call => call[0] === "deactivate"), [["deactivate", f.modules.weapons]]);
});

test("logistics works with weapons disabled and no enemy lock permission", () => {
  const f = fixture({ locked: false, lanes: { lock: false, weapons: false, hostiles: false } });
  f.run();
  assert.deepEqual(f.calls.find(call => call[0] === "assist"), ["assist", { preferredTargetID: 301 }]);
  assert.equal(f.did("lock"), false);
  assert.equal(f.did("self"), true);
});

test("pending locks keep tank and repairs running without spending weapon or EWAR cadence", () => {
  const f = fixture({ locked: false, pending: [{ targetID: 201, completeAtMs: 50_000 }] });
  f.lightAll();
  assert.equal(f.run().nextThinkOverrideMs, 40_000);
  assert.equal(f.did("weapons"), false);
  assert.equal(f.did("hostiles"), false);
  assert.equal(f.did("self"), true);
  assert.equal(f.did("assist"), true);
  assert.equal(f.did("lock"), false);
  f.calls.length = 0;
  f.run({ now: 10_100 });
  assert.equal(f.controller._lastNpcWeaponMaintenanceAtMs, 0);
  assert.equal(f.controller._lastNpcHostileMaintenanceAtMs, 0);
  assert.equal(f.entity.activeModuleEffects.has(f.modules.self), true);
  assert.equal(f.entity.activeModuleEffects.has(f.modules.assist), true);
  f.locks.push(201);
  f.calls.length = 0;
  f.run({ now: 10_200 });
  assert.equal(f.did("weapons"), true);
  assert.equal(f.did("hostiles"), true);
});

test("a new enemy lock is requested once and its deadline respects an earlier caller deadline", () => {
  const f = fixture({ locked: false });
  assert.equal(f.run({ nextThinkOverrideMs: 11_000 }).nextThinkOverrideMs, 11_000);
  f.run({ now: 10_100, nextThinkOverrideMs: null });
  assert.equal(f.calls.filter(call => call[0] === "lock").length, 1);
});

test("lock validation can complete the lock before combat lanes are dispatched", () => {
  const f = fixture({ locked: false });
  f.scene.validateEntityTargetLocks = () => f.locks.push(201);
  f.run();
  assert.equal(f.did("weapons"), true);
  assert.equal(f.did("lock"), false);
});

test("disallowing locks clears existing and pending locks", () => {
  const f = fixture({ lanes: { lock: false }, pending: [{ targetID: 202, completeAtMs: 12_000 }] });
  f.run();
  assert.equal(f.did("validate"), false);
  assert.equal(f.did("clearLocks"), true);
  assert.deepEqual(f.locks, []);
  assert.deepEqual(f.pending, []);
});

test("steady combat preserves each lane's cadence, jitter and first-followup behavior", () => {
  const f = fixture();
  const first = f.run();
  // 261115.2: settled re-check is 3 s plus the same 1.25 s jitter window (795 ms for hull 101).
  assert.equal(first.stableCombatNotBeforeMs, 13_795);
  // A target-change think bypasses the clock reads. The next think stamps them.
  assert.equal(f.controller._lastNpcWeaponMaintenanceAtMs, 0);
  f.run({ now: 10_100 });
  f.calls.length = 0;
  f.run({ now: 10_200 });
  assert.deepEqual(f.calls.map(call => call[0]), ["validate", "capital"]);
  for (const [at, expected] of [[12_187, []], [12_188, ["assist"]], [12_890, ["weapons"]], [13_491, ["hostiles"]], [15_289, ["assist", "self"]]]) {
    f.calls.length = 0;
    f.run({ now: at });
    assert.deepEqual(f.calls.map(call => call[0]).filter(name => !["validate", "capital"].includes(name)), expected);
  }
});

test("retargeting resets all maintenance clocks immediately, before execution", () => {
  const f = fixture();
  f.run();
  f.run({ now: 10_100 });
  f.calls.length = 0;
  assert.equal(f.owner.prepareTarget(f.controller, 202), true);
  for (const key of ["_lastNpcWeaponMaintenanceAtMs", "_lastNpcHostileMaintenanceAtMs", "_lastNpcSelfModuleMaintenanceAtMs", "_lastNpcAssistanceMaintenanceAtMs"]) assert.equal(f.controller[key], 0);
  f.locks.push(202);
  f.scene.dynamicEntities.set(202, { itemID: 202, kind: "ship" });
  f.owner.execute({ ...f.input, desiredTarget: { itemID: 202, kind: "ship" }, combatMaintenanceTargetChanged: true });
  assert.deepEqual(f.calls.filter(call => ["weapons", "hostiles"].includes(call[0])), [["weapons", 202], ["hostiles", 202]]);
  assert.equal(f.did("assist"), true);
  assert.equal(f.did("self"), true);
});

test("capital fire clearance suppresses guns and EWAR but leaves capital, tank and logistics dispatch", () => {
  const f = fixture();
  f.run({ capitalEngagement: { allowWeapons: false } });
  assert.equal(f.did("weapons"), false);
  assert.equal(f.did("hostiles"), false);
  assert.equal(f.did("capital"), true);
  assert.equal(f.did("assist"), true);
  assert.equal(f.did("self"), true);
});

test("Drifter suppression does not relight repairs and preserves the named scramble", () => {
  const f = fixture({ lanes: { lock: false } });
  f.lightAll();
  f.run({ drifterEngagement: { forceMaintainLock: true, suppressWeapons: true, suppressHostiles: true, preservedModuleIDs: [f.modules.hostiles] } });
  assert.equal(f.did("validate"), true);
  assert.equal(f.did("capital"), true);
  assert.equal(f.did("weapons"), false);
  assert.equal(f.did("hostiles"), false);
  assert.equal(f.did("assist"), false);
  assert.equal(f.entity.activeModuleEffects.has(f.modules.hostiles), true);
  assert.equal(f.did("self"), true);
});

test("hostile-only suppression leaves weapons and logistics enabled", () => {
  const f = fixture();
  f.run({ drifterEngagement: { suppressHostiles: true } });
  assert.equal(f.did("weapons"), true);
  assert.equal(f.did("hostiles"), false);
  assert.equal(f.did("assist"), true);
});

test("a non-ship target does not dispatch EWAR or tear down its existing cycle", () => {
  const f = fixture({ kind: "structure", lanes: { weapons: false } });
  f.lightAll();
  f.run();
  assert.equal(f.did("hostiles"), false);
  assert.equal(f.entity.activeModuleEffects.has(f.modules.hostiles), true);
});

test("blocked-weapon cleanup still runs on every think", () => {
  const f = fixture({ lanes: { weapons: false } });
  for (const now of [10_000, 10_001, 10_002]) {
    f.lightAll();
    f.run({ now });
  }
  assert.equal(f.calls.filter(call => call[0] === "deactivate" && call[1] === f.modules.weapons).length, 3);
});

test("disabled assistance still spends its existing maintenance check", () => {
  const f = fixture({ lanes: { assist: false } });
  f.run();
  f.run({ now: 10_100 });
  assert.equal(f.controller._lastNpcAssistanceMaintenanceAtMs, 10_100);
  f.input.intent.lanes.assist = true;
  f.run({ now: 10_200 });
  assert.equal(f.did("assist"), false);
});

test("targetless repair and fallback assistance return the lane result without touching combat clocks", () => {
  const f = fixture();
  for (const assistTargetID of [301, 0]) {
    assert.equal(f.owner.assistWithoutTarget(f.scene, f.entity, f.controller, { assistTargetID }), true);
    assert.deepEqual(f.calls.at(-1), ["assist", { preferredTargetID: assistTargetID }]);
  }
  assert.deepEqual(f.controller, {});
});

test("combat exit sweeps every combat family while selective cleanup preserves only requested lanes", () => {
  const f = fixture();
  f.lightAll();
  f.owner.deactivate(f.scene, f.entity, { deactivateAssistance: false, deactivateSelf: false, excludeModuleIDs: [f.modules.hostiles] });
  assert.deepEqual([...f.entity.activeModuleEffects.keys()], [f.modules.hostiles, f.modules.assist, f.modules.self]);
  f.owner.deactivate(f.scene, f.entity);
  assert.equal(f.entity.activeModuleEffects.size, 0);
});
