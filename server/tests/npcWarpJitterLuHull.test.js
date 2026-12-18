"use strict";
// Port 261108.1, CPL G3 binding: stock 261108.1 gives every NPC behaviour warp a 20 km landing
// jitter (NPC_WARP_JITTER_RADIUS_METERS, retail NPCWarpTo). An LU hull already lands on a reserved,
// spaced arrival point (npcArrivalSpacing.reserveArrivalPoints), so its warp must carry no jitter:
// C1 regroup, help-call follow-warps and the escort return all depend on landing there.
// Mutant: jitter back for LU hulls -> the first test is RED.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { NPC_WARP_JITTER_RADIUS_METERS } = require("../src/space/destiny/simulation/warpJitter");

const NOW = 1_800_000_000_000;

function rig(t, extra = {}) {
  const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
  const npcRuntime = require("../src/space/npc/npcRuntime");
  const warps = [];
  t.mock.method(npcRuntime, "warpToPoint", (entityID, point, options) => {
    warps.push({ entityID, point: { ...point }, jitter: options && options.jitterRadiusMeters });
    return { success: true, data: {} };
  });
  const controller = { entityID: 9_500_030 };
  const hull = { itemID: 9_500_030, kind: "ship", mode: "STOP", position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, radius: 50, activeModuleEffects: new Map(), lockedTargets: new Map(),
    pendingTargetLocks: new Map(), ...extra };
  const scene = new Proxy({ systemID: 30001290, getEntityByID: () => null, getCurrentSimTimeMs: () => NOW,
    dynamicEntities: new Map(), staticEntities: [] }, {
    get: (target, key) => key in target ? target[key] : () => null });
  const destination = { x: 5_000_000_000, y: 0, z: 0 };
  const warp = () => behaviorLoop.__testing.beginNpcWarpToPoint(scene, hull, controller, destination,
    { nowMs: NOW, warpSender: "nbl-follow" });
  return { warps, warp, destination };
}

test("an LU hull's behaviour warp goes to its reserved arrival point with no stock jitter", t => {
  const r = rig(t, { livingUniverseFlightID: "wing-jitter" });
  assert.equal(r.warp().success, true);
  assert.equal(r.warps.length, 1);
  assert.equal(r.warps[0].jitter, 0, "no 20 km NPC warp jitter on top of the reserved arrival");
  const dx = r.warps[0].point.x - r.destination.x, dy = r.warps[0].point.y - r.destination.y,
    dz = r.warps[0].point.z - r.destination.z;
  assert.ok(Math.hypot(dx, dy, dz) < 1_000, "lands within 1 km of the requested point (spacing only)");
});

test("control: a stock NPC's behaviour warp keeps 261108.1's retail jitter", t => {
  const r = rig(t);
  assert.equal(r.warp().success, true);
  assert.equal(r.warps[0].jitter, NPC_WARP_JITTER_RADIUS_METERS);
  assert.ok(NPC_WARP_JITTER_RADIUS_METERS >= 20_000);
});
