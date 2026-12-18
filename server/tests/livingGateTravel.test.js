"use strict";

// Owner Idea 7 (29 Oct 2026): LU ships use real TQ gates. An LU hull that jumps in appears like a
// player's: ~12 km from the gate inside the 45 degree cone, cloaked for a few seconds (invisible
// and unlockable), spread so hulls do not overlap; acting breaks the cloak. Real scene, Jita gate.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const SYSTEM = 30000142;
const NOW = 1_800_000_000_000;
const HULL_RADIUS = 60;

function hull(itemID, over = {}) {
  return {
    itemID, typeID: 24688, groupID: 27, categoryID: 6, kind: "ship", nativeNpc: true,
    systemID: SYSTEM, mode: "STOP", position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 },
    targetPoint: { x: 0, y: 0, z: 0 }, targetEntityID: 0, speedFraction: 0,
    maxVelocity: 300, mass: 1e8, agility: 0.5, inertia: 0.5, alignTime: 5, warpSpeedAU: 3,
    radius: HULL_RADIUS, movementSerial: 1, movementEpoch: 1,
    lockedTargets: new Map(), pendingTargetLocks: new Map(), targetedBy: new Set(),
    activeModuleEffects: new Map(), moduleReactivationLocks: new Map(), ...over,
  };
}

function fixture(t, count = 1) {
  const space = require("../src/space/runtime");
  const { inspectPackagedActionPayload } = require("../src/space/destiny/batching/packagedAction");
  const { createLivingGateTravel } = require("../src/_secondary/livingGateTravel");
  t.mock.method(Date, "now", () => NOW);
  // A real independent scene keeps native ticks in one row out of another row's clock.
  const scene = new space._testing.SolarSystemScene(SYSTEM);
  scene.tick(NOW);   // Seed Evolve-only initialization before any tested Ball or order.
  assert.equal(scene.destinyTickDriver.lastTickSimTimeMs, NOW);
  const gate = scene.staticEntities.find(e => e.kind === "stargate");
  assert.ok(gate, "Jita has a stargate");
  const park = { x: gate.position.x + 400_000, y: gate.position.y, z: gate.position.z };
  const hulls = [];
  for (let i = 0; i < count; i += 1) {
    const h = hull(990200009100 + i, { position: { ...park, x: park.x + i * 500 } });
    assert.equal(scene.spawnDynamicEntity(h, { broadcast: false }).success, true);
    hulls.push(h);
  }
  // A player 30 km off the gate, with a recording session.
  const player = hull(990200009190, {
    nativeNpc: false, position: { x: gate.position.x, y: gate.position.y + 30_000, z: gate.position.z },
    session: { characterID: 140000001 },
  });
  const session = { clientID: 3362, characterID: 140000001, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: SYSTEM, shipID: player.itemID,
    visibleDynamicEntityIDs: new Set(hulls.map(h => h.itemID)),
  } };
  player.session = session;
  assert.equal(scene.spawnDynamicEntity(player, { broadcast: false }).success, true);
  scene.sessions.set(session.clientID, session);
  assert.ok(scene.isBallInGridBubbles(player), "precondition: the observer Ball is in the native Grid");
  assert.ok(scene.getGridBubbleObserver(session), "precondition: the real scene admits this observer");
  const sent = [];
  session.sendNotification = (name, _idType, tuple) => {
    if (name !== "DoDestinyUpdate") return;
    for (const [stamp, payload] of tuple[0].items) {
      const packaged = inspectPackagedActionPayload(payload);
      sent.push(...(packaged ? packaged.actions.map(([nestedStamp, action]) => ({ stamp: nestedStamp,
        name: String(action[0]), args: action[1] })) : [{ stamp,
        name: String(payload && payload[0]), args: payload && payload[1] }]));
    }
  };
  let seed = 7;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const travel = createLivingGateTravel({ random });
  t.after(() => {
    scene.sessions.delete(session.clientID);
    for (const e of [...hulls, player]) {
      if (scene.dynamicEntities.has(e.itemID)) {
        scene.removeDynamicEntity(e.itemID, { broadcast: false, persistSpaceState: false });
      }
    }
  });
  return { space, scene, gate, hulls, player, session, sent, travel };
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const nativeTick = f => f.scene.tick(f.scene.lastWallclockTickAt + 1000);
const placedAfterTick = (f, out) => {
  nativeTick(f);
  return out.placed.map(row => ({ entityID: row.entityID, position: { ...f.scene.getEntityByID(row.entityID).position } }));
};

test("jumpIn places a hull 12 km + gate radius + hull radius from the gate, inside the 45 degree cone", { skip }, t => {
  const f = fixture(t, 1);
  const out = f.travel.jumpIn({ scene: f.scene, entityIDs: [f.hulls[0].itemID], gate: f.gate, nowMs: NOW });
  assert.equal(out.placed.length, 1);
  const placed = placedAfterTick(f, out);
  assert.equal(placed[0].entityID, f.hulls[0].itemID);
  const { transitions = require("../src/space/transitions") } = {};
  const probe = transitions.buildGateSpawnState(f.gate, f.hulls[0], { random: () => 0.5 });
  const expected = dist(probe.position, f.gate.position);
  assert.ok(expected > 12_000, "stock geometry is gate radius + hull radius beyond 12 km");
  const actual = dist(placed[0].position, f.gate.position);
  assert.ok(Math.abs(actual - expected) <= 1, `distance ${actual} vs stock ${expected}`);
  assert.deepEqual(placed[0].position, f.hulls[0].position, "the hull really is there");
  const forward = transitions.buildGateSpawnState(f.gate, f.hulls[0], { random: () => 0 });
  const toHull = dist(f.hulls[0].position, f.gate.position);
  const dir = ["x", "y", "z"].map(k => (f.hulls[0].position[k] - f.gate.position[k]) / toHull);
  const axis = ["x", "y", "z"].map(k => (forward.position[k] - f.gate.position[k]) / dist(forward.position, f.gate.position));
  const cos = dir.reduce((s, v, i) => s + v * axis[i], 0);
  assert.ok(Math.acos(Math.min(1, cos)) <= (46 * Math.PI) / 180, "inside the 45 degree cone");
  assert.equal(f.hulls[0].mode, "STOP");
  assert.equal(Math.hypot(f.hulls[0].velocity.x, f.hulls[0].velocity.y, f.hulls[0].velocity.z), 0, "stopped");
});

test("five hulls jumping in together do not overlap", { skip }, t => {
  const f = fixture(t, 5);
  const out = f.travel.jumpIn({ scene: f.scene, entityIDs: f.hulls.map(h => h.itemID), gate: f.gate, nowMs: NOW });
  assert.equal(out.placed.length, 5);
  const placed = placedAfterTick(f, out);
  assert.deepEqual(placed.map(row => row.entityID), f.hulls.map(h => h.itemID));
  for (let i = 0; i < 5; i += 1) {
    for (let j = i + 1; j < 5; j += 1) {
      assert.ok(dist(placed[i].position, placed[j].position) >= 2 * HULL_RADIUS,
        `hulls ${i} and ${j} overlap`);
    }
  }
});

test("a jumped-in hull carries the jump cloak for cloakMs (default 3000) and players cannot lock it", { skip }, t => {
  const f = fixture(t, 1);
  const [h] = f.hulls;
  const out = f.travel.jumpIn({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate, nowMs: NOW });
  assert.equal(out.cloakUntilMs, NOW + 3000);
  assert.equal(h.stargateJumpCloak, true);
  assert.equal(h.stargateJumpCloakDurationMs, 3000);
  assert.equal(h.stargateJumpCloakUntilMs, NOW + 3000);
  assert.ok(h.isCloaked > 0 && h.cloaked === true);
  const lock = f.scene.addTarget(f.session, h.itemID);
  assert.equal(lock.success, false, `lock on a cloaked hull must fail: ${JSON.stringify(lock)}`);
  assert.equal(f.player.pendingTargetLocks.has(h.itemID) || f.player.lockedTargets.has(h.itemID), false);
  const { __testing } = require("../src/space/npc/npcBehaviorLoop");
  const hunter = hull(990200009195, { position: { ...h.position, x: h.position.x + 2000 } });
  f.scene.dynamicEntities.set(hunter.itemID, hunter);
  t.after(() => f.scene.removeDynamicEntity(hunter.itemID, { broadcast: false, persistSpaceState: false }));
  const picker = (target) => __testing.findNearestCombatTarget(f.scene, hunter, 0, {
    allowedTargetClasses: [__testing.resolveCombatActorClass(target)],
  });
  assert.notEqual(picker(h), h, "an NPC target picker skips the cloaked hull");
});

test("observers receive no cloaked arrival ball or FX, then AddBalls and Uncloak on the next Destiny tick", { skip }, t => {
  const f = fixture(t, 1);
  const [h] = f.hulls;
  const mentionsHull = u => JSON.stringify(u.args, (_key, value) => typeof value === "bigint" ? value.toString() : value).includes(String(h.itemID));
  const hullFx = () => f.sent.filter(u => u.name === "OnSpecialFX" && Number(u.args[0]) === h.itemID);
  f.travel.jumpIn({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate, nowMs: NOW });
  for (let step = 1; step <= 3; step += 1) {
    nativeTick(f);
    assert.equal(f.sent.some(u => /AddBalls/.test(u.name) && mentionsHull(u)), false, "no arrival ball while cloaked");
    assert.equal(hullFx().length, 0, "no FX naming the cloaked hull");
  }
  assert.ok(!h.stargateJumpCloak, "cloak expires at +3000 ms");
  nativeTick(f);
  assert.ok(f.sent.some(u => /AddBalls/.test(u.name) && mentionsHull(u)), "observer receives the arrival ball at +4000 ms");
  assert.ok(!h.cloaked && !(h.isCloaked > 0) && !h.stargateJumpCloak, "the arrival hull is uncloaked");
  assert.ok(hullFx().some(u => u.args.includes("effects.Uncloak")), "observer receives Uncloak on that hull");
  assert.equal(hullFx().some(u => u.args.includes("effects.JumpIn")), false, "stock queued JumpIn stays hidden");
});

test("the expiry tick ends the cloak after cloakMs; breakCloak ends it at once", { skip }, t => {
  const f = fixture(t, 2);
  const [a, b] = f.hulls;
  f.travel.jumpIn({ scene: f.scene, entityIDs: [a.itemID, b.itemID], gate: f.gate, nowMs: NOW });
  f.scene.processStargateJumpCloakExpirations(NOW + 2999);
  assert.equal(a.stargateJumpCloak, true, "still cloaked just before cloakMs");
  const early = f.travel.breakCloak({ scene: f.scene, entityID: b.itemID, nowMs: NOW + 1000 });
  assert.equal(early.success, true);
  assert.ok(!b.cloaked && !b.stargateJumpCloak && !(b.isCloaked > 0), "breakCloak uncloaks at once");
  f.scene.processStargateJumpCloakExpirations(NOW + 3000);
  assert.ok(!a.cloaked && !a.stargateJumpCloak && !(a.isCloaked > 0), "expired at cloakMs");
  const lock = f.scene.addTarget(f.session, a.itemID);
  assert.notEqual(lock.errorMsg, "TARGET_NOT_FOUND", `a decloaked hull is a valid lock target: ${JSON.stringify(lock)}`);
});

test("a warp, goto, orbit, follow or stop command on a jump-cloaked sessionless hull drops the cloak first", { skip }, t => {
  const f = fixture(t, 5);
  f.travel.jumpIn({ scene: f.scene, entityIDs: f.hulls.map(h => h.itemID), gate: f.gate, nowMs: NOW });
  const far = { x: f.gate.position.x + 5_000_000, y: f.gate.position.y, z: f.gate.position.z };
  const commands = [
    h => f.scene.warpDynamicEntityToPoint(h, far, {}),
    h => f.scene.gotoDynamicEntityPoint(h, far, {}),
    h => f.scene.orbitShipEntity(h, f.gate.itemID, 5000, {}),
    h => f.scene.followShipEntity(h, f.gate.itemID, 5000, {}),
    h => f.scene.stopShipEntity(h, {}),
  ];
  commands.forEach((command, index) => {
    const h = f.hulls[index];
    assert.equal(h.stargateJumpCloak, true);
    // A stop only ends the cloak when the hull is moving (a stop on a stopped hull is a no-op).
    if (index === 4) { h.mode = "GOTO"; h.speedFraction = 1; }
    try { command(h); } catch (_) { /* the command's own result is not under test */ }
    assert.ok(!h.stargateJumpCloak && !h.cloaked, `command ${index} left the jump cloak on`);
  });
});

test("a stop on a hull that is already stopped keeps the jump cloak; a stop on a moving hull ends it", { skip }, t => {
  const f = fixture(t, 2);
  f.travel.jumpIn({ scene: f.scene, entityIDs: f.hulls.map(h => h.itemID), gate: f.gate, nowMs: NOW });
  const [still, moving] = f.hulls;
  assert.equal(still.mode, "STOP");
  assert.equal(still.speedFraction, 0);
  f.scene.stopShipEntity(still, {});
  f.scene.stopShipEntity(still.itemID, {});
  assert.equal(still.stargateJumpCloak, true, "a no-op STOP on a stopped hull leaves the cloak");
  moving.mode = "GOTO"; moving.speedFraction = 1;
  f.scene.stopShipEntity(moving, {});
  assert.ok(!moving.stargateJumpCloak, "a STOP on a moving hull is a pilot action and ends the cloak");
});

test("the NPC scene port reaches the pilot-command wrappers, which drop the jump cloak (movement and module)", { skip }, t => {
  const f = fixture(t, 2);
  f.travel.jumpIn({ scene: f.scene, entityIDs: f.hulls.map(h => h.itemID), gate: f.gate, nowMs: NOW });
  const { createNpcScenePort } = require("../src/space/npc/npcScenePort");
  const port = createNpcScenePort(f.scene);
  const far = { x: f.gate.position.x + 5_000_000, y: f.gate.position.y, z: f.gate.position.z };
  port.gotoPoint(f.hulls[0], far, {});
  assert.ok(!f.hulls[0].stargateJumpCloak, "a port goto breaks the gate cloak");
  // Module finalizers end in cancelStargateJumpCloakAfterCommand(session, result, "module").
  const { buildNpcPseudoSession } = require("../src/space/npc/npcBehaviorLoop").__testing;
  f.scene.cancelStargateJumpCloakAfterCommand(buildNpcPseudoSession(f.hulls[1]), { success: true }, "module");
  assert.ok(!f.hulls[1].stargateJumpCloak, "a module activation breaks the gate cloak");
});

test("burnToGate orders a jump-cloaked hull to the gate (cloak drops), reports arrival within 2,500 m of the gate surface", { skip }, t => {
  const f = fixture(t, 1);
  const [h] = f.hulls;
  f.travel.jumpIn({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate, nowMs: NOW });
  const first = f.travel.burnToGate({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate });
  assert.equal(first.arrived, false);
  assert.deepEqual(first.pending, [h.itemID]);
  assert.deepEqual(first.ordered, [h.itemID]);
  assert.ok(!h.stargateJumpCloak, "the approach drops the jump cloak");
  nativeTick(f);
  assert.equal(h.mode, "FOLLOW");
  assert.equal(h.targetEntityID, f.gate.itemID);
  const again = f.travel.burnToGate({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate });
  assert.deepEqual(again.ordered, [], "an approach already under way is not re-ordered");
  const gateRadius = Number(f.gate.radius) || 0;
  h.position = { x: f.gate.position.x + gateRadius + HULL_RADIUS + 2000, y: f.gate.position.y, z: f.gate.position.z };
  assert.equal(f.travel.burnToGate({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate }).arrived, true);
});

test("jumpIn logs one '[LivingGateTravel] jumpIn ship= gate= cloakUntilMs=' line per placed hull", { skip }, t => {
  const f = fixture(t, 2);
  const lines = [];
  const { createLivingGateTravel } = require("../src/_secondary/livingGateTravel");
  const travel = createLivingGateTravel({ log: { info: line => lines.push(String(line)), warn() {} } });
  const out = travel.jumpIn({ scene: f.scene, entityIDs: f.hulls.map(h => h.itemID), gate: f.gate, nowMs: NOW });
  assert.equal(lines.length, 2);
  f.hulls.forEach((h, i) => assert.equal(lines[i],
    `[LivingGateTravel] jumpIn ship=${h.itemID} gate=${f.gate.itemID} cloakUntilMs=${out.cloakUntilMs}`));
});

test("an NPC's jump cloak that ends early logs one line saying which hull and why (movement, module, expiry)", { skip }, t => {
  const log = require("../src/utils/logger");
  const lines = [];
  t.mock.method(log, "info", (line) => { lines.push(String(line)); });
  const f = fixture(t, 3);
  f.travel.jumpIn({ scene: f.scene, entityIDs: f.hulls.map(h => h.itemID), gate: f.gate, nowMs: NOW });
  const { createNpcScenePort } = require("../src/space/npc/npcScenePort");
  const port = createNpcScenePort(f.scene);
  const far = { x: f.gate.position.x + 5_000_000, y: f.gate.position.y, z: f.gate.position.z };
  port.gotoPoint(f.hulls[0], far, {});
  const { buildNpcPseudoSession } = require("../src/space/npc/npcBehaviorLoop").__testing;
  f.scene.cancelStargateJumpCloakAfterCommand(buildNpcPseudoSession(f.hulls[1]), { success: true }, "module");
  f.scene.processStargateJumpCloakExpirations(NOW + 10_000);
  const cancelled = lines.filter(line => line.includes("[LivingGateTravel] cloak cancelled"));
  assert.equal(cancelled.length, 3, cancelled.join(" | "));
  assert.ok(cancelled.some(line => line.includes(`ship=${f.hulls[0].itemID} reason=movement`)));
  assert.ok(cancelled.some(line => line.includes(`ship=${f.hulls[1].itemID} reason=module`)));
  assert.ok(cancelled.some(line => line.includes(`ship=${f.hulls[2].itemID} reason=expired`)));
  assert.equal(lines.filter(line => line.includes("[LivingGateTravel] cloak cancelled")).length, 3, "once per hull");
});

test("a jumped-in passive hull stays hidden from an observer session for the whole cloakMs, then shows", { skip }, t => {
  const f = fixture(t, 1);
  const [h] = f.hulls;
  let simNow = NOW;
  t.mock.method(f.scene, "getCurrentSimTimeMs", () => simNow);
  f.session._space.visibleDynamicEntityIDs.delete(h.itemID);
  f.travel.jumpIn({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate, nowMs: NOW, cloakMs: 3000 });
  const addsOfHull = () => f.sent.filter(u => /AddBalls/.test(u.name) && JSON.stringify(u.args, (_key, value) => typeof value === "bigint" ? value.toString() : value).includes(String(h.itemID)));
  f.sent.length = 0;
  for (let step = 1; step <= 5; step += 1) {
    simNow = NOW + step * 500;
    f.scene.tick(simNow);
    t.diagnostic(`cloak wall+${step * 500}ms native+${f.scene.simTimeMs - NOW}ms flag=${h.stargateJumpCloak} visible=${f.session._space.visibleDynamicEntityIDs.has(h.itemID)}`);
    assert.equal(h.stargateJumpCloak, true, `still cloaked at +${step * 500} ms`);
    assert.equal(f.session._space.visibleDynamicEntityIDs.has(h.itemID), false, `hidden from the observer at +${step * 500} ms`);
    assert.equal(addsOfHull().length, 0, `no ball sent to the observer at +${step * 500} ms`);
  }
  simNow = NOW + 3000;
  f.scene.tick(simNow);
  f.scene.processStargateJumpCloakExpirations(simNow);
  assert.ok(!h.stargateJumpCloak, "the cloak ended at cloakMs");
  simNow = NOW + 4000;
  f.scene.tick(simNow);
  assert.ok(addsOfHull().length > 0, "the next Destiny tick gives the observer the ball");
  assert.ok(f.sent.some(u => u.name === "OnSpecialFX" && Number(u.args[0]) === h.itemID &&
    u.args.includes("effects.Uncloak")), "the arrival ball is accompanied by its Uncloak FX");
});

test("breakCloak names its reason (default gateTravel; a caller may pass its own)", { skip }, t => {
  const f = fixture(t, 2);
  const [a, b] = f.hulls;
  f.travel.jumpIn({ scene: f.scene, entityIDs: [a.itemID, b.itemID], gate: f.gate, nowMs: NOW });
  const plain = f.travel.breakCloak({ scene: f.scene, entityID: a.itemID, nowMs: NOW + 500 });
  assert.equal(plain.data.reason, "gateTravel");
  const late = f.travel.breakCloak({ scene: f.scene, entityID: b.itemID, nowMs: NOW + 500, reason: "arrived-late" });
  assert.equal(late.data.reason, "arrived-late");
});


test("jumpIn refuses an already-ticked hull without leaving a queued permanent cloak", { skip }, t => {
  const f = fixture(t, 1);
  const [h] = f.hulls;
  nativeTick(f);
  const position = { ...h.position };
  f.sent.length = 0;
  const lines = [];
  const { createLivingGateTravel } = require("../src/_secondary/livingGateTravel");
  const travel = createLivingGateTravel({ log: { info() {}, warn: line => lines.push(String(line)) } });
  const now = f.scene.getCurrentSimTimeMs();
  const out = travel.jumpIn({ scene: f.scene, entityIDs: [h.itemID], gate: f.gate, nowMs: now });
  const cloakedAtTick = [];
  for (let step = 1; step <= 6; step += 1) {
    nativeTick(f);
    cloakedAtTick.push(Boolean(h.cloaked || h.isCloaked > 0 || h.stargateJumpCloak));
  }
  assert.equal(cloakedAtTick[5], false, "no permanent cloak remains after 6 seconds");
  assert.deepEqual(cloakedAtTick, [false, false, false, false, false, false], "never cloaked after refusal");
  assert.equal(out.placed.length, 0, "a queued cloak cannot be accepted as an immediate gate arrival");
  assert.deepEqual(out.refused, [{ entityID: h.itemID, reason: "not-fresh" }]);
  assert.deepEqual(h.position, position, "refusal queues no teleport");
  assert.equal(lines.length, 1, "one warning per refusal");
  assert.ok(lines[0].includes(String(h.itemID)) && lines[0].includes("not-fresh"), "refusal names hull and reason");
  assert.equal(f.sent.some(u => u.name === "OnSpecialFX" && Number(u.args[0]) === h.itemID), false,
    "refusal queues no arrival FX");
});
