"use strict";
// Owner finding F1 (3 Nov 2026, SPEC-wing-cohesion-F1 fix 3, row U3): while an LU hull's C1 state is fight (the c1Fight runtime
// flag), the behaviour loop starts no warp for it: not the posture flee warp, not idle-anchor, pursuit, drifter or manual-follow.
// The pirate hunt's own movement (hunt-move, hunt-retreat) is unchanged.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const NOW = 1_800_000_000_000;

function rig(t, extra = {}) {
  const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
  const npcRuntime = require("../src/space/npc/npcRuntime");
  const warps = [];
  t.mock.method(npcRuntime, "warpToPoint", (entityID, point, options) => {
    warps.push({ entityID, point, sender: options && options.warpSender });
    return { success: true, data: {} };
  });
  const controller = { entityID: 9_500_020 };
  const hull = { itemID: 9_500_020, kind: "ship", mode: "STOP", position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map(), lockedTargets: new Map(),
    pendingTargetLocks: new Map(), livingUniverseFlightID: "wing", npcRole: "highsec_pirate", livingUniversePirate: true, ...extra };
  const threat = { itemID: 9_500_021, kind: "ship", position: { x: 9_000, y: 0, z: 0 } };
  const scene = new Proxy({ systemID: 30001290, getEntityByID: () => null, getCurrentSimTimeMs: () => NOW,
    dynamicEntities: new Map(), staticEntities: [] }, {
    get: (target, key) => key in target ? target[key] : () => null });
  const flee = (atMs = NOW) => {
    const { tryNpcFleeWarp, NPC_FLEE_WARP_DELAY_MS } = behaviorLoop.__testing;
    tryNpcFleeWarp(scene, hull, controller, threat, atMs);
    return tryNpcFleeWarp(scene, hull, controller, threat, atMs + NPC_FLEE_WARP_DELAY_MS);
  };
  const order = (warpSender, atMs = NOW) => behaviorLoop.__testing.beginNpcWarpToPoint(scene, hull, controller,
    { x: -10_000_000_000, y: 0, z: 0 }, { nowMs: atMs, warpSender });
  return { behaviorLoop, warps, controller, hull, threat, scene, flee, order };
}

test("U3: an LU hull fighting (c1Fight) with a flee directive starts no flee warp", t => {
  const r = rig(t, { c1Fight: true });
  const result = r.flee();
  assert.notEqual(result.success, true);
  assert.deepEqual(r.warps, [], "no 10,000,000 km warp off the fight");
});

test("U3: idle-anchor, pursuit, drifter and manual-follow warps are refused while fighting; the hunt's own movement is not", t => {
  const r = rig(t, { c1Fight: true });
  for (const sender of ["nbl-idle-anchor", "nbl-pursuit", "nbl-drifter", "nbl-follow", "nbl-flee", undefined]) {
    const result = r.order(sender);
    assert.equal(result.handled, false, `${sender}: refused, the loop carries on with on-grid movement`);
  }
  assert.deepEqual(r.warps, []);
  for (const sender of ["hunt-move", "hunt-retreat"]) assert.equal(r.order(sender).success, true, `${sender} is unchanged`);
  assert.deepEqual(r.warps.map(w => w.sender), ["hunt-move", "hunt-retreat"]);
});

test("U3 controls: flag cleared -> flee warp again; leave with an escape plan -> no loop warp (as today); a stock NPC still flee-warps", t => {
  const cleared = rig(t, { c1Fight: true });
  cleared.hull.c1Fight = false;
  assert.equal(cleared.flee().success, true, "the fight is over: the loop may warp it again");
  assert.deepEqual(cleared.warps.map(w => w.sender), ["nbl-flee"]);

  const leaving = rig(t, { combatEscape: true });
  leaving.flee();
  assert.deepEqual(leaving.warps, [], "a hull its flight's escape plan flies is never warped by the loop");

  const stock = rig(t, { livingUniverseFlightID: undefined, livingUniversePirate: false, npcRole: "" });
  assert.equal(stock.flee().success, true, "a non-LU NPC flees as before");
  assert.equal(stock.warps.length, 1);
});

// CPL ruling 3 Nov 2026 (F1 R4 x pirate hunt): a leaving LU hull (combatEscape) takes no target, except a hull with a LIVE pirate
// hunt order (the hunt owns targeting). A hunt that gave up (order returning or gone) no longer counts.
test("U15: leaving hull drops its target; a live hunt order keeps it; a hunt that gave up does not", t => {
  const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
  const huntOrders = require("../src/space/npc/pirateHuntOrders");
  const { escapeDropsTarget } = behaviorLoop.__testing;
  const flight = { flightID: "hunt-wing", missionJourney: { stage: "holding" } };
  const state = { flights: { "hunt-wing": flight, "roam-wing": { flightID: "roam-wing" } } };
  huntOrders.reset(state, null);
  huntOrders.enable(true);
  t.after(() => { huntOrders.set(flight, null); huntOrders.reset(null, null); });
  const pirate = (flightID, extra = {}) => ({ itemID: 9_500_030, livingUniversePirate: true, livingUniverseFlightID: flightID, ...extra });

  assert.equal(escapeDropsTarget(pirate("roam-wing", { combatEscape: false }), NOW), false, "a staying pirate keeps its target");
  assert.equal(escapeDropsTarget(pirate("roam-wing", { combatEscape: true }), NOW), true,
    "a leaving pirate with no hunt order (only the default staging answer) takes no target");
  huntOrders.set(flight, { mode: "committed", targetID: 9_500_021 });
  assert.equal(escapeDropsTarget(pirate("hunt-wing", { combatEscape: true }), NOW), false,
    "combatEscape + a live hunt order: the hunt owns targeting, the hull keeps its target");
  huntOrders.set(flight, { mode: "returning" });
  assert.equal(escapeDropsTarget(pirate("hunt-wing", { combatEscape: true }), NOW), true, "a hunt that gave up (returning): no target");
  huntOrders.set(flight, null);
  assert.equal(escapeDropsTarget(pirate("hunt-wing", { combatEscape: true }), NOW), true, "a hunt order that is gone: no target");
  assert.equal(escapeDropsTarget({ itemID: 1, combatEscape: true, livingUniverseFlightID: "police", npcRole: "police" }, NOW), true,
    "a leaving police hull takes no target (unchanged)");
});
