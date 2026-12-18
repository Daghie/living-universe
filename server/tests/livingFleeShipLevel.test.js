"use strict";

// Ship-level half of the hauler/miner flee (owner answers, 28 Oct 2026).
//
// Q3: a fleeing hauler or miner does NOT shoot back, so it never earns a weapons timer that
// would stop it jumping or docking. Escorts, police, pirates and other bystanders are unchanged.
// The flight layer owns where a Living Universe hauler or miner goes (gate, station, celestial);
// the old ship-level flee warp went 10,000,000 km into empty space, which the owner ruled out.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("../src/space/npc/npcEngagementPolicy");
const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
const npcRuntime = require("../src/space/npc/npcRuntime");

const { POSTURE } = policy;

test("a promoted hauler or miner runs with its guns off", () => {
  for (const npcRole of ["hauler", "miner"]) {
    const overrides = policy.getPromotionOverrides({ npcRole, npcEngagementPosture: POSTURE.BYSTANDER });
    assert.equal(overrides.movementMode, "flee", npcRole);
    assert.equal(overrides.autoActivateWeapons, false, `${npcRole} does not shoot back`);
  }
});

test("escorts, police, pirates and other bystanders keep their guns on promotion", () => {
  assert.equal(policy.getPromotionOverrides({ npcRole: "police" }).autoActivateWeapons, true);
  assert.equal(policy.getPromotionOverrides({ npcRole: "escort", npcEngagementPosture: POSTURE.RESPONDER })
    .autoActivateWeapons, true);
  // A fighter role that is not a worker stays armed (salvager moved to the workers below, 29 Oct 2026).
  assert.equal(policy.getPromotionOverrides({ npcRole: "combat", npcEngagementPosture: POSTURE.BYSTANDER })
    .autoActivateWeapons, true);
});

test("every worker role (Idea 3) runs without returning fire and leaves by its flight", () => {
  for (const npcRole of ["shuttle", "courier", "mining_support", "salvager"]) {
    const overrides = policy.getPromotionOverrides({ npcRole, npcEngagementPosture: POSTURE.BYSTANDER });
    assert.equal(overrides.autoActivateWeapons, false, npcRole);
    assert.equal(policy.fleesByFlight({ npcRole, livingUniverseFlightID: "f" }), true, npcRole);
  }
  for (const npcRole of ["police", "escort", "combat", "pirate"]) {
    assert.equal(policy.fleesByFlight({ npcRole, livingUniverseFlightID: "f" }), false, npcRole);
  }
});

test("a Living Universe hauler never flee-warps into empty space on its own", () => {
  const { tryNpcFleeWarp, NPC_FLEE_WARP_DELAY_MS } = behaviorLoop.__testing;
  const nowMs = 1_800_000_000_000;
  const controller = { entityID: 9_500_010 };
  const hull = { itemID: 9_500_010, kind: "ship", mode: "STOP", npcRole: "hauler", livingUniverseFlightID: "f-1",
    position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map(),
    lockedTargets: new Map(), pendingTargetLocks: new Map() };
  const threat = { itemID: 9_500_011, kind: "ship", position: { x: 9_000, y: 0, z: 0 } };
  const scene = new Proxy({ systemID: 30001045, getEntityByID: () => null }, {
    get: (target, key) => key in target ? target[key] : () => null });
  const original = npcRuntime.warpToPoint;
  const warps = [];
  npcRuntime.warpToPoint = (entityID, point) => { warps.push({ entityID, point }); return { success: true, data: {} }; };
  try {
    tryNpcFleeWarp(scene, hull, controller, threat, nowMs);
    tryNpcFleeWarp(scene, hull, controller, threat, nowMs + NPC_FLEE_WARP_DELAY_MS);
    tryNpcFleeWarp(scene, hull, controller, threat, nowMs + 60_000);
  } finally { npcRuntime.warpToPoint = original; }
  assert.deepEqual(warps, [], "the flight layer chooses its gate, station or celestial");
  assert.equal(Number(controller._npcFleeAlignStartedAtMs || 0), 0,
    "the ship-level flee warp clock never starts for a Living Universe hauler");
});

test("a fleeing hull already committed to a warp is not given a movement command", () => {
  const calls = [];
  const queued = new Set();
  // EveJS 261028: the escape warp's order waits in the scene's movement queue until the next Destiny tick.
  const scene = new Proxy({ systemID: 30001045, hasQueuedWarpOrder: entity => queued.has(entity) },
    { get: (target, key) => key in target ? target[key]
      : (...args) => { calls.push(key); return { success: true }; } });
  const hull = { itemID: 1, kind: "ship", mode: "STOP", position: { x: 0, y: 0, z: 0 } };
  queued.add(hull);
  const threat = { itemID: 2, kind: "ship", position: { x: 9_000, y: 0, z: 0 } };
  behaviorLoop.__testing.syncNpcMovement(scene, hull, threat, { movementMode: "flee" });
  assert.ok(!calls.includes("gotoPoint"), "a run order would cancel the escape warp");
});
