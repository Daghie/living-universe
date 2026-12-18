"use strict";

// The pilot brain inside the real NPC behaviour loop: a flagged hull of an opted-in
// kind warps off, is held (its stock think and any order the supervisor writes do not
// run), is stopped at its safe spot, recovers, and is handed back after the claim
// timeout or an aborted align; a stock rat and an unflagged hull think exactly as they
// do with the kind not opted in. A fake scene records what the loop asks of it.

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const loop = require("../src/space/npc/npcBehaviorLoop");
const registry = require("../src/space/npc/npcRegistry");
const binding = require("../src/_secondary/pilotBrain/engineBinding");
const liveFittingState = require("../src/services/fitting/liveFittingState");

const T = binding.THRESHOLDS;
const KIND = "test_op";
const ARMOR_REPAIRER_TYPE = 3530;
const SYSTEM_ID = 30000142;
const ARMOR_REPAIR_EFFECT_ID = 27;

function makeHull(itemID, operatorKind) {
  return {
    itemID, kind: "ship", typeID: 626, groupID: 26, categoryID: 6, nativeNpc: true,
    npcDoctrineID: operatorKind ? "test_doctrine" : null, operatorKind, pilotBrainHull: Boolean(operatorKind),
    systemID: SYSTEM_ID,
    mode: "STOP", effectStamp: 0, position: { x: 100000, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 }, radius: 100,
    capacitorCapacity: 1000, capacitorChargeRatio: 1,
    armorHP: 2000, shieldCapacity: 500, shieldRechargeRate: 600000,
    // Armor tank (an armor repairer is fitted) at 10 % armor: in danger.
    conditionState: { shieldCharge: 0, armorDamage: 0.9, damage: 0 },
    fittedItems: [{ itemID: itemID * 10, typeID: ARMOR_REPAIRER_TYPE, flagID: 19, locationID: itemID, groupID: 0, categoryID: 7 }],
    nativeCargoItems: [],
    activeModuleEffects: new Map(),
  };
}

// One run. base + 1: opted in and flagged (escapes, lands, recovers, is never released);
// base + 2: a stock rat with the flag; base + 3: opted in without the flag; base + 4:
// opted in and flagged, its align never ends (aborted after the leave timeout).
function scenario(base) {
  const calls = [];
  const hulls = new Map([
    [base + 1, makeHull(base + 1, KIND)], [base + 2, makeHull(base + 2, null)],
    [base + 3, makeHull(base + 3, KIND)], [base + 4, makeHull(base + 4, KIND)],
  ]);
  const shipOf = (session) => session && session._space && session._space.shipID;
  const scene = {
    systemID: SYSTEM_ID, sceneKey: `pilot-brain-test-${base}`,
    getEntityByID: (id) => hulls.get(id) || null,
    getCurrentSimTimeMs: () => 1000000,
    hasQueuedMovementChange: () => false,
    hasQueuedWarpOrder: () => false,
    isShipWarpScrambled: () => false,
    stop: (session) => calls.push(["stop", shipOf(session)]),
    stopShipEntity: (entity, options) => {
      calls.push(["stopShip", entity.itemID, options && options.reason]);
      entity.mode = "STOP";
      entity.effectStamp = 0;
      return true;
    },
    gotoDirection: (session) => calls.push(["gotoDirection", shipOf(session)]),
    warpDynamicEntityToPoint: (entity, point) => {
      calls.push(["warp", entity.itemID, Math.round(point.x)]);
      entity.mode = "WARP";
      entity.effectStamp = -1;
      return { success: true };
    },
    clearTargets: (session) => calls.push(["clearTargets", shipOf(session)]),
    getTargetsForEntity: () => [],
    getSortedPendingTargetLocks: () => [],
    refreshShipEntityDerivedState: () => ({ success: true }),
    broadcastSpecialFx: () => {},
    activateGenericModule: (_session, item, effectName) => {
      calls.push(["activateGeneric", item.locationID]);
      hulls.get(item.locationID).activeModuleEffects.set(item.itemID, { moduleID: item.itemID, effectName, deactivateAtMs: 0 });
      return { success: true };
    },
    deactivateGenericModule: () => ({ success: true }),
    activatePropulsionModule: () => ({ success: true }),
    deactivatePropulsionModule: () => ({ success: true }),
  };
  let now = 1000000;
  for (const entityID of hulls.keys()) {
    registry.registerController({
      entityID, systemID: SYSTEM_ID, runtimeKind: "nativeCombat",
      behaviorProfile: { behaviorProfileID: "test", thinkIntervalMs: 1000 },
      manualOrder: { type: "stop" }, nextThinkAtMs: 0,
      lastAggressedAtMs: now, lastAggressorID: 0,
    });
    if (entityID !== base + 3) loop.setBehaviorOverrides(entityID, { allowEscape: true, autoAggro: false });
  }
  const step = () => {
    calls.length = 0;
    for (const entityID of hulls.keys()) {
      registry.getControllerByEntityID(entityID).nextThinkAtMs = 0;
      loop.tickControllersByEntityID(scene, [entityID], now);
    }
    now += 5000;
    return calls.slice();
  };
  const out = { flagKept: registry.getControllerByEntityID(base + 1).behaviorOverrides.allowEscape, steps: {}, states: {} };
  out.steps.first = step();
  out.states.first = binding.escapeState(base + 1);
  // The supervisor writes a travel order: a held hull must not fly it.
  for (const entityID of hulls.keys()) {
    loop.issueManualOrder(entityID, { type: "align", direction: { x: -1, y: 0, z: 0 } });
    registry.getControllerByEntityID(entityID).lastAggressedAtMs = now;
  }
  out.steps.aligning = step();
  hulls.get(base + 1).effectStamp = 5;
  out.steps.inWarp = step();
  // Lands still drifting: the hold at its safe spot stops it.
  Object.assign(hulls.get(base + 1), { mode: "GOTO", effectStamp: 0, position: { x: 100000 + T.escapeWarpMeters, y: 0, z: 0 } });
  out.steps.landed = step();
  out.states.landed = binding.escapeState(base + 1);
  hulls.get(base + 1).conditionState.armorDamage = 0.25;
  out.steps.recovered = step();
  out.states.recovered = binding.escapeState(base + 1);
  // Nobody releases it, and base + 4 is still aligning: both time out.
  now += Math.max(T.claimTimeoutMs, T.escapeLeaveTimeoutMs);
  out.steps.timedOut = step();
  out.states.timedOut = [binding.escapeState(base + 1), binding.escapeState(base + 4)];
  out.modeAfterAbort = hulls.get(base + 4).mode;
  out.steps.after = step();
  return out;
}

test("an escaping hull is held by the behaviour loop; a stock rat and an unflagged hull think the stock path", async (t) => {
  // The fast lane has no dogma tables: this one type is an armor repairer needing 40 GJ.
  t.mock.method(liveFittingState, "getTypeEffectRecords", (typeID) => (typeID === ARMOR_REPAIRER_TYPE
    ? [{ effectID: ARMOR_REPAIR_EFFECT_ID, name: "armorRepair", effectCategoryID: 1 }]
    : []));
  t.mock.method(liveFittingState, "getTypeAttributeMap", () => ({ 6: 40 }));
  t.mock.method(liveFittingState, "getAttributeIDByNames", () => 6);
  binding.disable(KIND);
  const events = [];
  const off = binding.onEscapeEvent(KIND, (event) => events.push([event.type, event.entityID, event.reason]));
  t.after(() => {
    off();
    binding.disable(KIND);
    for (const id of [910001, 910002, 910003, 910004, 920001, 920002, 920003, 920004]) registry.unregisterController(id);
  });

  binding.enable(KIND);
  const run = scenario(910000);
  await new Promise((resolve) => setImmediate(resolve));
  const brainEvents = events.slice();
  const brainStats = binding.stats();
  // The same scenario with the kind not opted in: the stock path.
  binding.disable(KIND);
  const stock = scenario(920000);
  await new Promise((resolve) => setImmediate(resolve));
  const stockEvents = events.slice(brainEvents.length);

  const of = (calls, id, kind) => calls.filter((call) => call[1] === id && (!kind || call[0] === kind));
  assert.equal(run.flagKept, true, "setBehaviorOverrides keeps allowEscape");
  // First think: the flagged brain hulls warp off.
  assert.deepEqual(of(run.steps.first, 910001, "warp"), [["warp", 910001, 100000 + T.escapeWarpMeters]]);
  assert.deepEqual(of(run.steps.first, 910004, "warp"), [["warp", 910004, 100000 + T.escapeWarpMeters]]);
  assert.equal(run.states.first.phase, "leaving");
  // Aligning and in warp: the align order the supervisor wrote is not flown, nothing
  // stops the ship; weapons and locks drop.
  for (const id of [910001, 910004]) {
    assert.deepEqual(of(run.steps.aligning, id, "gotoDirection"), [], String(id));
    assert.deepEqual(of(run.steps.aligning, id, "stop"), [], String(id));
    assert.ok(of(run.steps.aligning, id, "clearTargets").length > 0, String(id));
  }
  assert.deepEqual(of(run.steps.inWarp, 910001, "gotoDirection"), []);
  assert.equal(run.states.landed.phase, "recovering", "armor repairer fitted: it can recover");
  assert.deepEqual(of(run.steps.landed, 910001, "gotoDirection"), []);
  // At the safe spot it is held still.
  assert.deepEqual(of(run.steps.recovered, 910001, "stop"), [["stop", 910001]]);
  assert.deepEqual(of(run.steps.recovered, 910001, "gotoDirection"), []);
  assert.equal(run.states.recovered.phase, "ready");
  // Claim timeout and leave timeout.
  assert.deepEqual(run.states.timedOut, [null, null]);
  assert.deepEqual(of(run.steps.timedOut, 910004, "stopShip"), [["stopShip", 910004, "escapeAborted"]], "the align is cancelled");
  assert.equal(run.modeAfterAbort, "STOP");
  // Both back under their stock think: they fly the order, nothing warps.
  for (const id of [910001, 910004]) {
    assert.equal(of(run.steps.after, id, "gotoDirection").length, 1, String(id));
    assert.deepEqual(of(run.steps.after, id, "warp"), [], String(id));
    assert.deepEqual(of(run.steps.after, id, "stopShip"), [], String(id));
  }
  assert.deepEqual(brainEvents, [
    ["escaping", 910001, "armor"], ["escaping", 910004, "armor"],
    ["ready", 910001, "recovered"],
    ["unclaimed", 910001, "ready"], ["aborted", 910004, "timeout"],
  ]);
  assert.equal(brainStats.escapes, 2);
  assert.equal(brainStats.returns, 1);
  assert.equal(brainStats.unclaimed, 1);
  assert.equal(brainStats.escapeAborts, 1);
  assert.equal(brainStats.escaping, 0);
  // The stock rat and the unflagged hull: their think is the stock path, call for
  // call, as in the run with the kind not opted in.
  const thinkCalls = (calls, id) => calls
    .filter((call) => call[1] === id && call[0] !== "activateGeneric")
    .map((call) => call[0]);
  for (const step of Object.keys(run.steps)) {
    for (const offset of [2, 3]) {
      assert.deepEqual(thinkCalls(run.steps[step], 910000 + offset), thinkCalls(stock.steps[step], 920000 + offset), `${step} hull +${offset}`);
    }
    if (step !== "first") {
      assert.equal(of(run.steps[step], 910002, "gotoDirection").length, 1, step);
      assert.equal(of(run.steps[step], 910003, "gotoDirection").length, 1, step);
    }
  }
  assert.deepEqual(stockEvents, [], "no escape with the kind not opted in");
});
