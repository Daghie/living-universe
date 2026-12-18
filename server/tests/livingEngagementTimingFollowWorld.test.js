"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("A3 ordinary control: native issuer and an escort role label cannot replace an actual employer assignment or parent lock", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, ordered: true, episode: "ordinary-drone-lock-control" });
  const drones = require("../src/services/drone/droneRuntime");
  const hull = f.hulls[0], originalRole = hull.npcRole;
  for (const role of [originalRole, "escort"]) {
    hull.npcRole = role;
    const gate = drones.prepareLivingDroneOpening(f.scene, hull, f.target, f.clock.now,
      { nativeDefenseIssuer: true });
    assert.equal(gate.ready, false);
    assert.equal(gate.followDefense, false);
    assert.equal(gate.record.droneAtMs, 0);
    assert.deepEqual(f.scene.getTargetsForEntity(hull), []);
  }
  hull.npcRole = originalRole;
  for (let tick = 0; tick < 120 && !f.recording.launches.some(row => row.success && row.count); tick++) f.step();
  const completed = f.recording.completions.find(row => row.hullID === hull.itemID);
  const launched = f.recording.launches.find(row => row.success && row.count);
  assert.ok(completed && launched);
  assert.ok(launched.atMs >= completed.atMs + 600);
  console.log("B21_A3_ORDINARY_LOCK", JSON.stringify({ completed, launched, role: originalRole }));
});

// R-ESCORT under A4 (TO db108fd9 ruling 06 Nov 00:40, A4 assertion inventory rows 9/10):
// A4 (commit 1c0b2aaa) removed unconditional follow-only defense authority. An escort defends only
// through a genuine native Protection command (readLivingDefenseAuthority). This case is the approved
// row-10 negative: a cold pure follow order, with the hostile genuinely shooting the hulls, gives
// 0 wings, 0 owned children, 0 parent locks and 0 weapon requests through the original direct issuer.
// The old positive and its P3 obligations (25 drones / 5 parents / 3 s, per-hull admissions > 0 and
// <= 4, total <= 20, real damage) moved unchanged in number to livingEngagementTimingProtectionWorld
// "A4 P3", which uses the real Protection producer. The ordinary-control tail below proves the same
// fixture still launches through a true parent lock, so the zero here is authority, not a broken fixture.
test("R-ESCORT: five physical LU pure-follow escorts without a genuine Protection command launch no wing and take no parent lock", { skip }, t => {
  const { setup, firstByHull } = require("./helpers/livingEngagementTimingWorld");
  const f = setup(t, { count: 5, controlledRange: true, ordered: false, episode: "follow-defense" });
  const drones = require("../src/services/drone/droneRuntime");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const orders = require("../src/space/npc/npcOrders");
  const client = f.space._testing.buildShipEntityForTesting({ characterID: 0, corporationID: 1000133 }, {
    itemID: f.target.itemID + 20, typeID: f.target.typeID, groupID: 27, categoryID: 6,
    spaceState: { position: { ...f.target.position, y: f.target.position.y + 1000 }, mode: "STOP" },
    radius: 250,
  }, f.scene.systemID);
  client.nativeNpc = true; client.warFactionID = 500011;
  f.scene.dynamicEntities.set(client.itemID, client);
  t.after(() => f.scene.dynamicEntities.delete(client.itemID));
  for (const hull of f.hulls) {
    hull.npcRole = "escort";
    assert.equal(f.npc.issueManualOrder(hull.itemID, { type: "follow", targetID: client.itemID,
      followRangeMeters: 3000 }).success, true);
  }
  t.after(() => {
    for (const hull of f.hulls) drones.cleanupManagedTransientNpcDroneFlightsForController(f.scene,
      hull.itemID, { nowMs: f.clock.now, reason: "follow-proof-cleanup", forgetStock: true });
  });
  const ownedDrones = () => f.scene.getDynamicEntities().filter(e => e.kind === "drone" &&
    f.flight.entityIDs.includes(Number(e.controllerID)));
  // Same 7 s window (28 x 250 ms) as the old positive's <= 7000 ms ceiling, same direct issuer each tick.
  const refusals = new Map();
  for (let tick = 0; tick < 28; tick++) {
    f.clock.now += 250;
    f.scene.tick(f.clock.now);
    behavior.tickControllersByEntityID(f.scene, f.flight.entityIDs, f.clock.now);
    for (const [index, hull] of f.hulls.entries()) {
      const result = drones.spawnTransientNpcDroneWing(f.scene, hull, f.target,
        f.actors[index].droneBay, { nowMs: f.clock.now });
      assert.equal(result.success, false, "a pure follow order is no defense authority");
      assert.deepEqual(result.droneEntityIDs, []);
      refusals.set(result.errorMsg, (refusals.get(result.errorMsg) || 0) + 1);
    }
    drones.tickScene(f.scene, f.clock.now);
  }
  console.log("B23_PURE_FOLLOW_NEGATIVE", JSON.stringify({ startAtMs: f.startAtMs, endAtMs: f.clock.now,
    refusals: Object.fromEntries(refusals), launches: f.recording.launches.length,
    parentLocks: f.hulls.map(h => f.scene.getTargetsForEntity(h)), wingIDs: f.flight.entityIDs }));
  assert.deepEqual([...refusals.keys()], ["LU_DRONE_OPENING_PENDING"],
    "every refusal is the LU opening gate, before any child entity, stock or reservation work");
  assert.equal(refusals.get("LU_DRONE_OPENING_PENDING"), 5 * 28);
  assert.ok(f.recording.launches.every(row => !row.success && row.count === 0), "no wing, natural or direct");
  assert.equal(ownedDrones().length, 0, "0 owned children");
  assert.ok(f.hulls.every(h => f.scene.getTargetsForEntity(h).length === 0));
  assert.equal(f.recording.requests.filter(row => row.weapon).length, 0);
  assert.ok(f.controllers.every(c => {
    const intent = orders.resolveOrderIntent(c.manualOrder);
    return intent.kind === "follow" && !intent.lanes.lock && !intent.lanes.weapons;
  }));

  // Ordinary control on the same fixture: an attack order on the same hostile must pay its own true
  // parent lock (no inherited grant), then really launches >= lock completion + 600 ms.
  const hull = f.hulls[0];
  assert.equal(f.npc.issueManualOrder(hull.itemID, { type: "attack", targetID: f.target.itemID,
    movementMode: "stop" }).success, true);
  assert.equal(f.scene.getTargetsForEntity(hull).includes(f.target.itemID), false);
  const ordinary = drones.prepareLivingDroneOpening(f.scene, hull, f.target, f.clock.now);
  assert.equal(ordinary.ready, false, "ordinary combat requires its own true parent lock");
  assert.equal(ordinary.followDefense, false);
  assert.equal(((ordinary.record && ordinary.record.completed) || 0) & 8, 0, "new mode pays fresh drone readiness");
  const launchedOf = () => f.recording.launches.find(row => row.hullID === hull.itemID && row.success && row.count > 0);
  for (let tick = 0; tick < 120 && !launchedOf(); tick++) f.step();
  const completed = f.recording.completions.find(row => row.hullID === hull.itemID && row.targetID === f.target.itemID);
  const launched = launchedOf();
  console.log("B23_PURE_FOLLOW_TO_COMBAT", JSON.stringify({ completed, launched,
    others: firstByHull(f.recording.launches, f.hulls.slice(1), row => row.success && row.count > 0) }));
  assert.ok(completed && launched, "the same fixture hull launches once it holds a true lock");
  assert.ok(launched.atMs >= completed.atMs + 600);
  assert.ok(f.hulls.slice(1).every(h => !f.recording.launches.some(row => row.hullID === h.itemID && row.success)),
    "the four hulls still on pure follow never launch");
});
