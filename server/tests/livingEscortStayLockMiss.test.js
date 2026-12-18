"use strict";
// b22 D7 #399: a lock-range miss while the attacker is still local resets only
// the opening; it never ends the item 14 stay (END stays spec END 1-4).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createNpcGrid } = require("./helpers/npcGrid");
const { createNpcCombatExecution } = require("../src/space/npc/npcCombatExecution");
const registry = require("../src/space/npc/npcRegistry");
const { engagementTiming: timing } = require("../src/_secondary/livingCombatPilots/engagementTiming");

function fixture(t) {
  const entity = { itemID: 999201, kind: "ship", nativeNpc: true, livingUniverseActorID: "escort",
    livingUniverseFlightID: "escort-wing", maxTargetRange: 30000, position: { x: 0, y: 0, z: 0 } };
  const target = { itemID: 999202, kind: "ship", position: { x: 60_000, y: 0, z: 0 } };
  const controller = registry.registerController({ entityID: entity.itemID });
  const scene = createNpcGrid({ entities: [entity, target], now: 1000 });
  const owner = timing.createOwner();
  timing.bind(controller, entity, { owner, flightID: entity.livingUniverseFlightID,
    materializationID: entity.itemID, sceneKey: "", nowMs: 1000 });
  const executor = createNpcCombatExecution({ tickProfiler: { now: () => 0, add() {} },
    logNpcCombatDebug() {}, summarizeNpcCombatEntity: e => e, getSurfaceDistance: () => 60_000,
    syncCapitalNpcSystems() {}, clearNpcEntityMissileOffensiveEffect() {},
    lanes: { assist() {}, self() {}, weapons() {}, hostiles() {}, combatModuleIDs: () => new Set() } });
  const record = timing.selectController(controller, target.itemID);
  record.nativeStayStage = 1;
  record.nativeTargetID = target.itemID;
  t.after(() => { registry.unregisterController(entity.itemID); timing.detach(controller); timing.releaseOwner(owner); });
  return { scene, entity, target, controller, executor, record };
}

test("R2: lock-range miss with the attacker still local keeps the stay at stage 1 and resets only the opening", t => {
  const f = fixture(t);
  assert.ok(timing.inspect(f.controller).targetID, "an opening exists before the miss");
  f.executor.deactivate(f.scene, f.entity);
  assert.equal(f.record.nativeStayStage, 1, "stay not ended");
  assert.equal(timing.inspect(f.controller).targetID, 0, "opening reset");
  f.executor.clearLocks(f.scene, f.entity);
  assert.equal(f.record.nativeStayStage, 1);
});

const R3_CASES = {
  destroyed: (f) => { f.target.destroyed = true; },
  far: (f) => { f.target.position = { x: 300_000, y: 0, z: 0 }; },
  targetWarp: (f) => { f.target.mode = "WARP"; f.target.effectStamp = 1; },
  otherBubble: (f) => { f.entity.bubbleID = 1; f.target.bubbleID = 2; },
  ownEscape: (f) => { f.entity.combatEscape = true; },
  ownWarp: (f) => { f.entity.mode = "WARP"; },
};
// One test per case so each is judged alone (a loop stops at its first failure).
for (const [name, mutate] of Object.entries(R3_CASES)) {
  test(`R3 ${name}: keepStay false, stay ends as today (stage 2)`, t => {
    const f = fixture(t);
    mutate(f);
    f.executor.deactivate(f.scene, f.entity);
    assert.equal(f.record.nativeStayStage, 2);
  });
}

test("R4: re-arm after the miss starts a fresh opening (no pre-aged timer)", t => {
  const f = fixture(t);
  timing.ready(f.record, "drone", 1000);
  f.executor.deactivate(f.scene, f.entity);
  const fresh = timing.selectController(f.controller, f.target.itemID);
  assert.equal(fresh.nativeStayStage, 1);
  assert.equal(fresh.droneAtMs || 0, 0, "no pre-aged drone deadline");
  timing.ready(fresh, "drone", 5000);
  assert.ok(fresh.droneAtMs - 5000 >= 600 && fresh.droneAtMs - 5000 <= 1200, `age 0 at re-arm (${fresh.droneAtMs - 5000})`);
});

test("R3b: an explicit stop/replacement leaves stage 1 by the next owner sweep (plain cancel), no stuck stage 1", t => {
  const f = fixture(t);
  f.executor.deactivate(f.scene, f.entity);
  assert.equal(f.record.nativeStayStage, 1, "lock miss keeps the stay");
  f.controller.manualOrder = { orderID: "replacement", type: "stop" };
  // the owner sweep (livingUniverseRuntime ~:15296) cancels with keepStay false
  timing.cancel(f.controller);
  assert.equal(f.record.nativeStayStage, 2, "END 4 lands on the owner visit");
});

test("R2b: with no stay (stage 0) a lock miss still resets the opening and creates no stay", t => {
  const f = fixture(t);
  f.record.nativeStayStage = 0;
  f.executor.deactivate(f.scene, f.entity);
  assert.equal(f.record.nativeStayStage, 0);
  assert.equal(timing.inspect(f.controller).targetID, 0, "opening reset as today");
});

test("R6: repeated keepStay cancels never extend the stay; END 3 fires at 90 s", t => {
  const f = fixture(t);
  f.record.nativeStayStage = 0;
  const begun = timing.beginDefense(f.record, { ownerID: "o", clientFlightID: "cf", clientProjectionID: "p",
    clientID: 5, targetID: f.target.itemID, commandID: "c1", nowMs: 1000 });
  assert.equal(begun, 91_000, "single non-renewing 90 s window");
  for (let at = 2000; at < 90_000; at += 1000) {
    f.executor.deactivate(f.scene, f.entity);
    assert.equal(f.record.nativeStayStage, 1);
  }
  assert.equal(timing.defenseState(f.record, 90_999), 1, "still inside the original window");
  assert.equal(timing.defenseState(f.record, 91_000), 2, "END 3 at 90 s, not moved by the cancels");
});
