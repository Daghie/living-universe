"use strict";

// The order vocabulary.
//
// An order used to have no name and no shape: `normalizeManualOrder` spread
// whatever object it was handed straight through, and five separate places in
// npcBehaviorLoop.js each decided for itself what the result meant. Adding a
// kind meant agreeing with yourself in all five, which is why "rep the called
// target" and "point that one" had nowhere to go.
//
// npcOrders is the table those five now read. This is its test surface, and the
// point of the refactor is that it *is* a test surface: an intent is a plain
// object, so what an order means can be asserted without a scene, a controller
// or a tick.
//
// What has to hold:
//
//   the shape is closed -- an unrecognised field does not reach a controller
//   the six kinds that existed resolve exactly as the old cascades did
//   a kind this engine has no row for is refused, not stored
//   repair names a friendly and tackle splits guns from EWAR
//   reps answer to the order alone, never to autoActivateWeapons

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const npcOrders = require(path.join(repoRoot, "server/src/space/npc/npcOrders"));
const {
  normalizeManualOrder,
  shouldAllowWeapons,
  shouldMaintainLock,
  resolveMovementDirective,
} = require(path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop")).__testing;

const TARGET_ID = 9_100_001;
const FRIEND_ID = 9_100_002;

function intentFor(order, behaviorProfile = {}) {
  return npcOrders.resolveOrderIntent(normalizeManualOrder(order), behaviorProfile);
}

// ---------------------------------------------------------------------------
// The shape
// ---------------------------------------------------------------------------

test("the vocabulary is a closed set, and every row is reachable by name", () => {
  assert.deepEqual(
    [...npcOrders.ORDER_KIND_LIST].sort(),
    [
      "align",
      "attack",
      "follow",
      "goto",
      "holdFire",
      "orbit",
      "repair",
      "returnHome",
      // 261115.2: stock's AIR tutorial scene ships (dungeonUniverseSiteService).
      "scripted",
      "stop",
      "tackle",
      // 261108.1: stock issues these two (AIR rescue fleet, npcBehaviorLoop).
      "warpOff",
    ],
  );
  for (const kind of npcOrders.ORDER_KIND_LIST) {
    assert.equal(npcOrders.resolveOrderKind(kind), kind, `${kind} resolves to itself`);
  }
});

test("a kind is named case- and punctuation-insensitively", () => {
  assert.equal(npcOrders.resolveOrderKind("holdFire"), "holdFire");
  assert.equal(npcOrders.resolveOrderKind("hold-fire"), "holdFire");
  assert.equal(npcOrders.resolveOrderKind("  RETURN_HOME "), "returnHome");
  assert.equal(npcOrders.resolveOrderKind("point"), "tackle");
});

test("an unrecognised field does not survive normalization", () => {
  const order = normalizeManualOrder({
    type: "attack",
    targetID: TARGET_ID,
    smuggledField: "anything at all",
  });
  assert.equal(order.targetID, TARGET_ID);
  assert.equal(
    Object.prototype.hasOwnProperty.call(order, "smuggledField"),
    false,
    "the ...order passthrough is closed",
  );
});

test("an order naming no kind this engine has is no order at all", () => {
  assert.equal(normalizeManualOrder({ type: "selfDestruct" }), null);
  assert.equal(normalizeManualOrder({ type: "" }), null);
  assert.equal(normalizeManualOrder(null), null);
  assert.equal(normalizeManualOrder({ type: "resumeBehavior" }), null);
  assert.equal(npcOrders.isResumeOrder("resumeBehavior"), true);
  assert.equal(npcOrders.isResumeOrder("selfDestruct"), false);
});

test("nonsense numbers are clamped rather than trusted", () => {
  const order = normalizeManualOrder({
    type: "orbit",
    targetID: -4,
    orbitDistanceMeters: -900,
    followRangeMeters: Number.NaN,
    gotoPoint: { x: 1, y: 2, z: "nope" },
  });
  assert.equal(order.targetID, 0);
  assert.equal(order.orbitDistanceMeters, 0);
  assert.equal(order.followRangeMeters, 0);
  assert.equal(order.gotoPoint, null, "two coordinates is not a place");
});

// ---------------------------------------------------------------------------
// The lanes -- the gates the old cascades spelled out one type at a time
// ---------------------------------------------------------------------------

test("no order at all leaves the profile in charge, lock on", () => {
  assert.equal(shouldMaintainLock(null), true);
  assert.equal(shouldAllowWeapons(null, {}), true);
  assert.equal(shouldAllowWeapons(null, { autoActivateWeapons: false }), false);
});

test("attack defers to the profile on weapons and keeps its lock", () => {
  const order = normalizeManualOrder({ type: "attack", targetID: TARGET_ID });
  assert.equal(shouldMaintainLock(order), true);
  assert.equal(shouldAllowWeapons(order, {}), true);
  assert.equal(shouldAllowWeapons(order, { autoActivateWeapons: false }), false);
});

test("holdFire holds its lock and its fire", () => {
  const order = normalizeManualOrder({ type: "holdFire", targetID: TARGET_ID });
  assert.equal(shouldMaintainLock(order), true);
  assert.equal(shouldAllowWeapons(order, {}), false);
});

test("a movement order neither locks nor shoots", () => {
  for (const type of ["orbit", "follow"]) {
    const order = normalizeManualOrder({ type, targetID: TARGET_ID });
    assert.equal(shouldMaintainLock(order), false, `${type} holds no lock`);
    assert.equal(shouldAllowWeapons(order, {}), false, `${type} holds its fire`);
  }
});

test("the order's own flags outrank both the kind and the profile", () => {
  const armed = normalizeManualOrder({ type: "orbit", targetID: TARGET_ID, allowWeapons: true });
  assert.equal(shouldAllowWeapons(armed, { autoActivateWeapons: false }), true);

  const cold = normalizeManualOrder({ type: "attack", targetID: TARGET_ID, allowWeapons: false });
  assert.equal(shouldAllowWeapons(cold, {}), false);

  const unlocked = normalizeManualOrder({ type: "attack", targetID: TARGET_ID, keepLock: false });
  assert.equal(shouldMaintainLock(unlocked), false);
});

test("EWAR follows the guns for every kind written before tackle existed", () => {
  for (const type of ["attack", "orbit", "follow", "holdFire", "stop", "returnHome"]) {
    const intent = intentFor({ type, targetID: TARGET_ID }, { autoActivateWeapons: true });
    assert.equal(
      intent.lanes.hostiles,
      intent.lanes.weapons,
      `${type} did not split guns from EWAR before, and must not now`,
    );
  }
});

test("reps are not a weapon: every kind reps, whatever the profile says", () => {
  for (const type of npcOrders.ORDER_KIND_LIST) {
    const intent = intentFor({ type, targetID: TARGET_ID }, { autoActivateWeapons: false });
    assert.equal(
      intent.lanes.assist,
      true,
      `${type} must not switch off a remote rep`,
    );
  }
  // Including with no order standing at all, which is most hulls most of the time.
  assert.equal(intentFor(null, { autoActivateWeapons: false }).lanes.assist, true);
});

test("holding fire still reps, because holding fire is about guns", () => {
  const intent = intentFor({ type: "holdFire", targetID: TARGET_ID });
  assert.equal(intent.lanes.weapons, false);
  assert.equal(intent.lanes.assist, true);
});

test("an order that means it can still say no reps", () => {
  const intent = intentFor({ type: "attack", targetID: TARGET_ID, allowAssist: false });
  assert.equal(intent.lanes.assist, false);
  assert.equal(intent.lanes.weapons, true, "and that says nothing about the guns");
});

// ---------------------------------------------------------------------------
// Movement
// ---------------------------------------------------------------------------

test("the kind supplies the movement mode, and the order overrides it", () => {
  assert.equal(resolveMovementDirective(
    normalizeManualOrder({ type: "orbit", targetID: TARGET_ID }), {},
  ).movementMode, "orbit");
  assert.equal(resolveMovementDirective(
    normalizeManualOrder({ type: "follow", targetID: TARGET_ID }), {},
  ).movementMode, "follow");
  // The battle line: fly to my station, guns on the called target.
  assert.equal(resolveMovementDirective(
    normalizeManualOrder({
      type: "attack",
      targetID: TARGET_ID,
      movementMode: "goto",
      gotoPoint: { x: 1, y: 2, z: 3 },
    }),
    {},
  ).movementMode, "goto");
});

test("with neither kind nor order saying, the profile does, then orbit", () => {
  const order = normalizeManualOrder({ type: "attack", targetID: TARGET_ID });
  assert.equal(resolveMovementDirective(order, { movementMode: "follow" }).movementMode, "follow");
  assert.equal(resolveMovementDirective(order, {}).movementMode, "orbit");
});

test("ranges come off the order when it names one, the profile otherwise", () => {
  const named = resolveMovementDirective(
    normalizeManualOrder({ type: "orbit", targetID: TARGET_ID, orbitDistanceMeters: 5_000 }),
    { orbitDistanceMeters: 20_000 },
  );
  assert.equal(named.orbitDistanceMeters, 5_000);

  const unnamed = resolveMovementDirective(
    normalizeManualOrder({ type: "orbit", targetID: TARGET_ID }),
    { orbitDistanceMeters: 20_000 },
  );
  assert.equal(unnamed.orbitDistanceMeters, 20_000);
});

// ---------------------------------------------------------------------------
// Standing where the order put you
// ---------------------------------------------------------------------------

test("an order naming a subject holds its position; a posture does not", () => {
  const attacking = intentFor({ type: "attack", targetID: TARGET_ID });
  assert.equal(attacking.holdsPosition, true);
  assert.equal(npcOrders.namesLiveSubject(attacking), true);

  // Hold fire is a posture, not a destination -- a hull under one that acquires
  // nothing goes home, exactly as it did before the table existed.
  const holding = intentFor({ type: "holdFire", targetID: TARGET_ID });
  assert.equal(holding.holdsPosition, false);

  const aimless = intentFor({ type: "attack" });
  assert.equal(npcOrders.namesLiveSubject(aimless), false, "no target named, nothing to hold");
});

test("goto names a place, and is the kind that flies without a target", () => {
  const intent = intentFor({ type: "goto", gotoPoint: { x: 10, y: 20, z: 30 } });
  assert.equal(intent.kind, "goto");
  assert.equal(intent.targetRule, "none");
  assert.equal(intent.standaloneMovement, true);
  assert.equal(intent.movement.movementMode, "goto");
  assert.deepEqual(intent.movement.gotoPoint, { x: 10, y: 20, z: 30 });
  assert.equal(npcOrders.namesLiveSubject(intent), true);

  const pointless = intentFor({ type: "goto" });
  assert.equal(npcOrders.namesLiveSubject(pointless), false, "a goto with no point goes nowhere");
});

// ---------------------------------------------------------------------------
// The two kinds the roadmap was blocked on
// ---------------------------------------------------------------------------

test("repair names a friendly, never a target, and flies with it", () => {
  const intent = intentFor({ type: "repair", assistTargetID: FRIEND_ID });
  assert.equal(intent.kind, "repair");
  assert.equal(intent.targetRule, "assist");
  assert.equal(intent.assistTargetID, FRIEND_ID);
  assert.equal(intent.targetID, 0, "a patient is not something to shoot");
  assert.equal(intent.lanes.weapons, false);
  assert.equal(intent.movement.movementMode, "follow");
  assert.equal(npcOrders.namesLiveSubject(intent), true);
});

test("tackle holds a hull down with its guns cold", () => {
  const intent = intentFor({ type: "tackle", targetID: TARGET_ID }, { autoActivateWeapons: true });
  assert.equal(intent.targetRule, "combat");
  assert.equal(intent.targetID, TARGET_ID);
  assert.equal(intent.lanes.lock, true, "you cannot point what you have not locked");
  assert.equal(intent.lanes.weapons, false);
  assert.equal(intent.lanes.hostiles, true, "the one combination the old vocabulary could not say");
});

test("a tackler ordered to open up does, without a new kind", () => {
  const intent = intentFor({ type: "tackle", targetID: TARGET_ID, allowWeapons: true });
  assert.equal(intent.lanes.weapons, true);
  assert.equal(intent.lanes.hostiles, true);
});

// ---------------------------------------------------------------------------
// The two flags only one or two kinds carry
// ---------------------------------------------------------------------------

test("only follow chases its target into warp", () => {
  assert.equal(
    npcOrders.orderWarpFollows(normalizeManualOrder({ type: "follow", targetID: TARGET_ID })),
    true,
  );
  for (const type of ["attack", "orbit", "goto", "holdFire", "tackle", "repair"]) {
    assert.equal(
      npcOrders.orderWarpFollows(normalizeManualOrder({ type, targetID: TARGET_ID })),
      false,
      `${type} does not leave the grid after anyone`,
    );
  }
  assert.equal(npcOrders.orderWarpFollows(null), false);
});

test("only an ordered engagement lets one NPC shoot another", () => {
  for (const type of ["attack", "tackle"]) {
    assert.equal(
      npcOrders.orderCommandsEngagement(normalizeManualOrder({ type, targetID: TARGET_ID })),
      true,
      `${type} came from an operator`,
    );
  }
  for (const type of ["orbit", "follow", "goto", "holdFire", "repair", "stop"]) {
    assert.equal(
      npcOrders.orderCommandsEngagement(normalizeManualOrder({ type, targetID: TARGET_ID })),
      false,
      `${type} is not a shot anyone called`,
    );
  }
  assert.equal(npcOrders.orderCommandsEngagement(null), false);
});

// ---------------------------------------------------------------------------
// Early exits -- the two tickController used to hold as type comparisons
// ---------------------------------------------------------------------------

test("stop and returnHome are the only kinds that end a think early", () => {
  assert.equal(intentFor({ type: "stop" }).earlyExit, "stop");
  assert.equal(intentFor({ type: "returnHome" }).earlyExit, "returnHome");
  for (const type of ["attack", "orbit", "follow", "goto", "holdFire", "repair", "tackle"]) {
    assert.equal(intentFor({ type, targetID: TARGET_ID }).earlyExit, null, `${type} runs a think`);
  }
});

// H-posture (combat-w1): a hull a bystander promotion left on movementMode "flee" must not fly away under an attack
// (engage) order - the order means "fight", so it takes the responder movement, and the profile's flee is only its default.
test("an attack order overrides a profile left on 'flee' with orbit; a named movement still wins", () => {
  const attack = normalizeManualOrder({ type: "attack", targetID: TARGET_ID });
  assert.equal(resolveMovementDirective(attack, { movementMode: "flee", orbitDistanceMeters: 7_000 }).movementMode, "orbit");
  assert.equal(resolveMovementDirective(attack, { movementMode: "flee", orbitDistanceMeters: 7_000 }).orbitDistanceMeters, 7_000);
  assert.equal(resolveMovementDirective(
    normalizeManualOrder({ type: "attack", targetID: TARGET_ID, movementMode: "goto", gotoPoint: { x: 1, y: 2, z: 3 } }),
    { movementMode: "flee" }).movementMode, "goto");
  // Only an attack order: no order at all keeps the profile (a fleeing hauler still flees).
  assert.equal(resolveMovementDirective(null, { movementMode: "flee" }).movementMode, "flee");
});
