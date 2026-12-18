"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtectionCombat } = require("../src/space/npc/ambientTraffic/livingProtectionCombat");

function fixture() {
  const ships = [1, 2, 3].map(itemID => ({ itemID, kind: "ship", nativeNpc: true,
    position: { x: itemID * 1000, y: 0, z: 0 } }));
  const controllers = new Map(ships.map(e => [e.itemID, {}]));
  const orders = [];
  const npc = { getControllerByEntityID: id => controllers.get(id),
    issueManualOrder(id, spec) {
      orders.push({ id, ...spec });
      controllers.get(id).manualOrder = { ...spec, orderID: orders.length };
      return { success: true, orderID: orders.length };
    } };
  const client = { materialized: true, entityIDs: [1] }, guard = { materialized: true, entityIDs: [2] };
  // EveJS 261028: a warp order waits in the scene's movement queue until the next Destiny tick.
  const queuedWarps = new Set();
  const scene = { getCurrentSimTimeMs: () => 10000, dynamicEntities: new Map(ships.map(e => [e.itemID, e])),
    hasQueuedWarpOrder: entity => queuedWarps.has(entity) };
  const combat = createProtectionCombat({ npc: () => npc, scene: () => scene,
    live: f => f.entityIDs.map(id => ships.find(e => e.itemID === id)),
    entity: (_f, id) => ships.find(e => e.itemID === id) });
  return { combat, client, guard, controllers, orders, ships, scene, queuedWarps };
}

test("escorts answer a fresh hit using the victim scene clock during time dilation", () => {
  const f = fixture();
  Object.assign(f.controllers.get(1), { lastAggressorID: 3, lastAggressedAtMs: 9000 });
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 1800000000000);
  assert.equal(f.orders[0]?.type, "attack");
  assert.equal(f.orders[0]?.targetID, 3);
});

test("escorts intercept a nearby pirate before it damages a miner", () => {
  const f = fixture();
  f.ships[2].livingUniversePirate = true;
  f.ships[2].position.x = 70000;
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10000);
  assert.equal(f.orders[0]?.type, "attack");
  assert.equal(f.orders[0]?.targetID, 3);
  const orders = require("../src/space/npc/npcOrders");
  const intent = orders.resolveOrderIntent(orders.normalizeOrder(f.orders[0]), { autoActivateWeapons: false });
  assert.equal(intent.lanes.weapons, true, "a peaceful travel profile must not leave the escort's guns cold");
});

test("idle escorts follow their miners and resume formation after the pirate leaves", () => {
  const f = fixture();
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10000);
  assert.equal(f.orders.at(-1)?.type, "follow");
  assert.equal(f.orders.at(-1)?.targetID, 1);
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10001);
  assert.equal(f.orders.length, 1, "formation orders do not reset every sweep");
  f.ships[2].livingUniversePirate = true;
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10002);
  assert.equal(f.orders.at(-1).type, "attack");
  f.ships[2].position.x = 500000;
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10003);
  assert.equal(f.orders.at(-1).type, "follow");
});

test("interception excludes neutral players, hidden ships and other grids", () => {
  for (const changes of [{}, { livingUniversePirate: true, isCloaked: 1 },
    { livingUniversePirate: true, mode: "WARP" }, { livingUniversePirate: true, queuedWarp: true },
    { livingUniversePirate: true, bubbleID: 2 },
    { livingUniversePirate: true, position: { x: 300000, y: 0, z: 0 } }]) {
    const f = fixture();
    f.ships[0].bubbleID = 1;
    const { queuedWarp, ...shipChanges } = changes;
    Object.assign(f.ships[2], shipChanges);
    if (queuedWarp) f.queuedWarps.add(f.ships[2]);
    f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10000);
    assert.equal(f.orders.at(-1)?.type, "follow", JSON.stringify(changes));
  }
});

test("expired aggression does not keep an escort chasing and fresh hits outrank sightings", () => {
  const f = fixture();
  Object.assign(f.controllers.get(1), { lastAggressorID: 3, lastAggressedAtMs: 1000 });
  f.scene.getCurrentSimTimeMs = () => 62000;
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 1800000000000);
  assert.equal(f.orders.at(-1).type, "follow");
  f.controllers.get(1).lastAggressedAtMs = 62000;
  f.scene.dynamicEntities.set(4, { itemID: 4, kind: "ship", livingUniversePirate: true,
    position: { x: 1000, y: 0, z: 0 } });
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 1800000000001);
  assert.equal(f.orders.at(-1).targetID, 3);
});

test("journey departure clears formation orders instead of fighting the return warp", () => {
  const f = fixture();
  f.guard.missionJourney = { status: "arrived" };
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10000);
  f.guard.missionJourney.pending = { returning: true };
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10001);
  assert.equal(f.orders.at(-1).type, "resume");
  const count = f.orders.length;
  f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10002);
  assert.equal(f.orders.length, count);
});

test("local interception reads one bubble per pass regardless of unrelated system population", () => {
  const f = fixture();
  f.ships[0].bubbleID = 1;
  f.client.entityIDs.push(2);
  f.ships[1].bubbleID = 1;
  f.guard.entityIDs = [3];
  let reads = 0;
  f.scene.getDynamicEntitiesInBubble = id => { assert.equal(id, 1); reads++; return f.ships; };
  for (let i = 0; i < 10000; i++) f.scene.dynamicEntities.set(100 + i, {
    get kind() { assert.fail("unrelated bubbles must not be enumerated"); },
  });
  for (let i = 0; i < 100; i++) f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10000 + i);
  assert.equal(reads, 100);
  f.ships[2].livingUniversePirate = true;
  assert.deepEqual(f.combat.contacts(f.client, 10101), [3], "the next pass observes new arrivals");
});

// b22 D3 (#364 part 2, CPL spec): the attack-vs-follow branch is one INFO line per change per hull, never per sweep; logging only.
test("D3: engage writes ONE [LivingEscortStay] branch line per change per hull (no line per sweep)", t => {
  const logger = require("../src/utils/logger");
  const lines = [];
  t.mock.method(logger, "info", line => { lines.push(String(line)); });
  const f = fixture();
  Object.assign(f.controllers.get(1), { lastAggressorID: 3, lastAggressedAtMs: 9000 });
  for (let sweep = 0; sweep < 5; sweep++) f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10000 + sweep);
  const branch = () => lines.filter(l => l.startsWith("[LivingEscortStay]") && l.includes("kind=branch"));
  assert.equal(f.orders[0]?.type, "attack", "behaviour unchanged: the escort still attacks");
  assert.equal(branch().length, 1, "five sweeps with the same facts: one line");
  assert.match(branch()[0], /ship=2 .*branch=attack targets=3 /);
  // a change (second attacker joins the threat list) is a new line, once
  f.ships.push({ itemID: 4, kind: "ship", nativeNpc: true, position: { x: 4000, y: 0, z: 0 } });
  f.controllers.set(4, {});
  Object.assign(f.controllers.get(2), { lastAggressorID: 4, lastAggressedAtMs: 9500 });
  for (let sweep = 0; sweep < 3; sweep++) f.combat.engage(f.client, [f.guard], { ownerID: "mining" }, 10010 + sweep);
  assert.ok(branch().length <= 2, "a changed target set adds at most one more line");
  // nothing to fight: the follow branch logs once too
  const g = fixture(); lines.length = 0;
  for (let sweep = 0; sweep < 5; sweep++) g.combat.engage(g.client, [g.guard], { ownerID: "mining" }, 10000 + sweep);
  assert.equal(branch().length, 1);
  assert.match(branch()[0], /ship=2 .*branch=follow /);
});
