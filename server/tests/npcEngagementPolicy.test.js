"use strict";

// Who shoots first, and where.
//
// Three doctrines, and this file is the guard on all three:
//
//   pirates    open on a player on sight in lowsec and nullsec, and follow one
//              that runs, until the player reaches highsec
//   police     and escorts open on a player who shot them or shot one of theirs,
//              and on nobody else -- a bad reputation is not a crime
//   everyone   else shoots back at whoever is shooting them while flying away,
//              and warps off once it has held that line long enough to align
//
// The rules themselves are pure functions in npcEngagementPolicy and are tested
// as such below. The three places that act on them -- the combat-admission check,
// the flee movement, the pursuit warp -- are tested through the behavior loop's
// own seams with the recording-scene fixture npcMovementGoto.test.js established.
//
// What is NOT covered here: the cross-gate half of the hunt, which lives in
// livingUniverseRuntime.tryFlightHuntPursuit and needs a materialized flight on
// a route. livingUniverseCombatPin.test.js is the shape that would cover it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const policy = require(
  path.join(repoRoot, "server/src/space/npc/npcEngagementPolicy"),
);
const factionHostilityRuntime = require(
  path.join(repoRoot, "server/src/services/character/factionHostilityRuntime"),
);
const npcRegistry = require(path.join(repoRoot, "server/src/space/npc/npcRegistry"));
const behaviorLoop = require(
  path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop"),
);

const {
  isLivingPlayerTargetWithoutHostility,
  resolveNpcFleeRunPoint,
  isFleeingMovementDirective,
  tryNpcFleeWarp,
  clearNpcFleeState,
  syncNpcMovement,
  publishNpcPursuitSighting,
  tryNpcPredatorPursuit,
  NPC_FLEE_WARP_DELAY_MS,
  NPC_PURSUIT_WARP_MIN_DISTANCE_METERS,
} = behaviorLoop.__testing;

const { POSTURE } = policy;

// Linked at module scope, before anything asks for a band. worldData loads the
// static universe on its FIRST call and keeps whatever it found, so linking after
// one of the cases below has already read a band leaves an empty world cached for
// the rest of the file. A no-op in the fast lane, where the junction is off.
const world = require("./helpers/referenceData").linkWorldData();

const GURISTAS = 500_010;
const PLAYER_CHARACTER_ID = 92_000_001;
const JITA = 30_000_142;

// THE TWO SYSTEM IDS EVERY CASE BELOW FLIES IN, AND WHY THEY ARE NOT REAL ONES.
//
// The band comes out of the SDE, and the fast lane runs without a world loaded
// (`EVEJS_TEST_WORLD` unset — see server/tests/quiet.env), so a real lowsec ID
// resolves to nothing here. Both branches this file needs are reachable without
// the SDE anyway, and reaching them that way is what lets the doctrine cases run
// in both lanes rather than skipping in the one that runs on every commit:
//
//   wormhole ID range  -> a hunting ground, decided by the ID alone
//   unresolvable ID    -> lawful, because a lookup miss must never hand a pirate
//                         a licence. That is the rule, not a convenience.
//
// The real bands are pinned against the real SDE in the world-lane case below.
const HUNTING_GROUND = 31_000_005;
const LAWFUL_SPACE = 77_777_777;

// ---------------------------------------------------------------- the bands

test("the security band is the empire's own line, at 0.45 and at zero", () => {
  const { classifySecurityStatus } = policy.__testing;
  assert.equal(classifySecurityStatus(0.9), policy.SECURITY_BAND.HIGHSEC);
  assert.equal(classifySecurityStatus(0.45), policy.SECURITY_BAND.HIGHSEC);
  assert.equal(classifySecurityStatus(0.4), policy.SECURITY_BAND.LOWSEC);
  assert.equal(classifySecurityStatus(0.1), policy.SECURITY_BAND.LOWSEC);
  assert.equal(classifySecurityStatus(0), policy.SECURITY_BAND.NULLSEC);
  assert.equal(classifySecurityStatus(-1), policy.SECURITY_BAND.NULLSEC);
});

test("wormhole space is a hunting ground, by system ID alone", () => {
  assert.equal(
    policy.getSecurityBand(HUNTING_GROUND),
    policy.SECURITY_BAND.WORMHOLE,
  );
  assert.equal(policy.isHuntingGround(HUNTING_GROUND), true);
});

test("an unresolvable system counts as lawful, so a lookup miss grants nothing", () => {
  assert.equal(policy.getSecurityBand(0), null);
  assert.equal(policy.getSecurityBand(LAWFUL_SPACE), null);
  assert.equal(policy.isHuntingGround(LAWFUL_SPACE), false, "no licence off a miss");
  assert.equal(policy.isLawfulSpace(LAWFUL_SPACE), true);
});

test(
  "the real bands, against the real SDE",
  { skip: !process.env.EVEJS_TEST_WORLD },
  () => {
    assert.ok(world && world.available === true, (world && world.reason) || "no world");
    const worldData = require(path.join(repoRoot, "server/src/space/worldData"));
    // Every system in the world, counted by band. The shape is what is asserted:
    // a threshold typo puts one of these buckets at zero or at all 8,490.
    const systems = worldData.getSolarSystems();
    assert.equal(policy.getSecurityBand(JITA), policy.SECURITY_BAND.HIGHSEC);
    assert.equal(policy.isHuntingGround(JITA), false);

    const counted = { highsec: 0, lowsec: 0, nullsec: 0, wormhole: 0, unknown: 0 };
    for (const system of systems) {
      const systemID = Number(
        system.solarSystemID ?? system.systemID ?? system.itemID,
      );
      counted[policy.getSecurityBand(systemID) || "unknown"] += 1;
    }
    assert.equal(counted.unknown, 0, "every real system resolves to a band");
    for (const band of ["highsec", "lowsec", "nullsec", "wormhole"]) {
      assert.ok(counted[band] > 100, `${band} has ${counted[band]} systems`);
    }
    assert.ok(
      counted.nullsec > counted.highsec && counted.highsec > counted.lowsec,
      `bands are the wrong sizes: ${JSON.stringify(counted)}`,
    );
  },
);

// ------------------------------------------------------------- the postures

test("a stamped posture wins, and an armed-responder role is the fallback", () => {
  assert.equal(
    policy.resolvePosture({ npcEngagementPosture: "predator" }),
    POSTURE.PREDATOR,
  );
  assert.equal(policy.resolvePosture({ npcRole: "police" }), POSTURE.RESPONDER);
  assert.equal(policy.resolvePosture({ npcRole: "escort" }), POSTURE.RESPONDER);
  assert.equal(
    policy.resolvePosture({ npcRole: "hauler" }),
    null,
    "an unstamped hauler is legacy, not a bystander",
  );
  assert.equal(policy.resolvePosture({}), null);
  assert.equal(
    policy.resolvePosture({ npcEngagementPosture: "nonsense" }),
    null,
    "an unknown stamp is no stamp",
  );
});

test("a pirate opens unprovoked outside empire law and nowhere else", () => {
  const nothing = { aggressionHostile: false, standingHostile: false };
  assert.equal(
    policy.admitsUnprovokedPlayerTarget(POSTURE.PREDATOR, HUNTING_GROUND, nothing),
    true,
    "no timer, no standing, no quarrel -- and it opens anyway",
  );
  assert.equal(
    policy.admitsUnprovokedPlayerTarget(POSTURE.PREDATOR, JITA, nothing),
    false,
    "in highsec a pirate is held to the same bar as everyone else",
  );
  assert.equal(
    policy.admitsUnprovokedPlayerTarget(POSTURE.PREDATOR, JITA, {
      aggressionHostile: false,
      standingHostile: true,
    }),
    true,
    "and clears that bar on standing, as it always did",
  );
});

test("a responder answers aggression and never a reputation", () => {
  for (const posture of [POSTURE.RESPONDER, POSTURE.BYSTANDER]) {
    assert.equal(
      policy.admitsUnprovokedPlayerTarget(posture, HUNTING_GROUND, {
        aggressionHostile: true,
        standingHostile: false,
      }),
      true,
      `${posture} answers a player who shot at it`,
    );
    assert.equal(
      policy.admitsUnprovokedPlayerTarget(posture, HUNTING_GROUND, {
        aggressionHostile: false,
        standingHostile: true,
      }),
      false,
      `${posture} does not open on standing alone, in any band`,
    );
    assert.equal(
      policy.admitsUnprovokedPlayerTarget(posture, JITA, {
        aggressionHostile: false,
        standingHostile: true,
      }),
      false,
    );
  }
});

test("an unpostured hull keeps the legacy union of both sources", () => {
  assert.equal(
    policy.admitsUnprovokedPlayerTarget(null, JITA, {
      aggressionHostile: false,
      standingHostile: true,
    }),
    true,
  );
  assert.equal(
    policy.admitsUnprovokedPlayerTarget(null, JITA, {
      aggressionHostile: false,
      standingHostile: false,
    }),
    false,
  );
});

// Owner rule 28 Oct 2026 (Q3): this case used an npcRole "hauler" bystander and asserted its
// guns go on. Haulers and miners now run with guns off (see livingFleeShipLevel.test.js);
// the arming rule is kept and asserted here for a bystander that is not a worker (salvager, shuttle,
// courier and mining support also run with guns off since 29 Oct 2026; the fighter roles stay armed).
test("the promotion overrides arm every posture, and only one of them runs", () => {
  const responder = policy.getPromotionOverrides({ npcRole: "police" });
  const bystander = policy.getPromotionOverrides({ npcRole: "combat" });
  assert.equal(policy.getPromotionOverrides({ npcRole: "hauler" }).autoActivateWeapons, false,
    "a hauler runs and does not shoot back");
  for (const overrides of [responder, bystander]) {
    assert.equal(overrides.autoAggro, true);
    assert.equal(
      overrides.autoActivateWeapons,
      true,
      "the flag that also opens the EWAR lane -- see docs/NPC-ENGINE.md",
    );
  }
  assert.equal(responder.movementMode, "orbit", "a patrol stands and fights");
  assert.equal(bystander.movementMode, "flee", "a freighter does not");
  assert.equal(
    policy.getPassiveOverrides().autoActivateWeapons,
    false,
    "the disarm covers what the arm covered",
  );
  assert.notEqual(
    policy.getPromotionOverrides({ npcRole: "police" }),
    responder,
    "a fresh object per call: setBehaviorOverrides stores what it is given",
  );
});

// --------------------------------------------- the admission check, in place

function buildLivingHull(overrides = {}) {
  return {
    itemID: 9_500_001,
    kind: "ship",
    npcEntityType: "npc",
    nativeNpc: true,
    livingUniverseFlightID: "LUF-POSTURE-0001",
    warFactionID: GURISTAS,
    systemID: HUNTING_GROUND,
    position: { x: 0, y: 0, z: 0 },
    ...overrides,
  };
}

function buildPlayerShip(overrides = {}) {
  return {
    itemID: 9_500_900,
    kind: "ship",
    session: { characterID: PLAYER_CHARACTER_ID },
    position: { x: 10_000, y: 0, z: 0 },
    ...overrides,
  };
}

for (const kind of ["ordinary", "passive", "capital", "drifter", "passive-drifter"]) {
  test(`${kind} retaliation uses applied damage despite a later activation`, () => {
    const now = Date.now();
    const hull = buildLivingHull({ livingUniverseFlightID: null, capitalNpc: kind === "capital" });
    const main = buildPlayerShip();
    const poke = buildPlayerShip({ itemID: main.itemID + 1,
      session: { characterID: PLAYER_CHARACTER_ID + 1 } });
    const controller = npcRegistry.registerController({ entityID: hull.itemID });
    const scene = { dynamicEntities: new Map([hull, main, poke].map(e => [e.itemID, e])),
      getEntityByID(id) { return this.dynamicEntities.get(id); }, getCurrentSimTimeMs: () => now };
    const profile = { autoAggro: !kind.startsWith("passive"),
      drifterBehavior: kind.includes("drifter"), aggressionRangeMeters: 30000,
      leashRangeMeters: 150000, autoAggroTargetClasses: ["player"] };
    const tracker = require("../src/space/combat/killmailTracker");
    try {
      behaviorLoop.noteIncomingAggression(hull.itemID, main.itemID, now);
      tracker.noteDamage(main, hull, 1000, { whenMs: now });
      behaviorLoop.noteIncomingAggression(hull.itemID, poke.itemID, now);
      tracker.noteDamage(poke, hull, 1, { whenMs: now });
      behaviorLoop.noteIncomingAggression(hull.itemID, poke.itemID, now);
      assert.equal(behaviorLoop.__testing.resolveBehaviorTarget(scene, controller, hull, profile)?.itemID,
        main.itemID);
      const order = require("../src/space/npc/npcOrders").resolveOrderIntent(
        { type: "attack", targetID: poke.itemID }, profile);
      assert.equal(behaviorLoop.__testing.resolveDesiredTarget(scene, controller, hull, profile, order)?.itemID,
        poke.itemID, "an explicit order outranks accumulated threat");
    } finally { npcRegistry.unregisterController(hull.itemID); }
  });
}

test("retaliation respects target-switch cadence and can replace an out-of-leash attacker", () => {
  const now = Date.now();
  const hull = buildLivingHull({ livingUniverseFlightID: null });
  const main = buildPlayerShip();
  const challenger = buildPlayerShip({ itemID: main.itemID + 1 });
  const controller = npcRegistry.registerController({ entityID: hull.itemID, currentTargetID: main.itemID });
  let simNow = now;
  const scene = { dynamicEntities: new Map([hull, main, challenger].map(e => [e.itemID, e])),
    getEntityByID(id) { return this.dynamicEntities.get(id); }, getCurrentSimTimeMs: () => simNow };
  const profile = { autoAggro: true, aggressionRangeMeters: 30000, leashRangeMeters: 150000,
    allowTargetSwitching: true, targetSwitchIntervalMs: 1000, autoAggroTargetClasses: ["player"] };
  const tracker = require("../src/space/combat/killmailTracker");
  const pick = () => behaviorLoop.__testing.resolveBehaviorTarget(scene, controller, hull, profile)?.itemID;
  try {
    tracker.noteDamage(main, hull, 100, { whenMs: now });
    tracker.noteDamage(challenger, hull, 1000, { whenMs: now });
    assert.equal(pick(), main.itemID);
    simNow += 1000;
    assert.equal(pick(), challenger.itemID);
    controller.currentTargetID = challenger.itemID;
    challenger.position = { x: 200000, y: 0, z: 0 };
    assert.equal(pick(), main.itemID);
  } finally { npcRegistry.unregisterController(hull.itemID); }
});

// The admission check is a no-op with the gate off, so every case below asserts
// something only while it is on. Skipping loudly beats passing quietly.
const hostilityEnabled = factionHostilityRuntime.isEnabled();

test("a pirate in nullsec admits a player it has no quarrel with", (t) => {
  if (!hostilityEnabled) return t.skip("livingHostility gate is off");
  factionHostilityRuntime._reset();
  const hull = buildLivingHull({ npcEngagementPosture: POSTURE.PREDATOR });
  assert.equal(
    isLivingPlayerTargetWithoutHostility(hull, buildPlayerShip()),
    false,
    "false means admitted",
  );
});

test("the same pirate in highsec does not", (t) => {
  if (!hostilityEnabled) return t.skip("livingHostility gate is off");
  factionHostilityRuntime._reset();
  const hull = buildLivingHull({
    npcEngagementPosture: POSTURE.PREDATOR,
    systemID: JITA,
  });
  assert.equal(isLivingPlayerTargetWithoutHostility(hull, buildPlayerShip()), true);

  factionHostilityRuntime.markHostile(PLAYER_CHARACTER_ID, GURISTAS);
  assert.equal(
    isLivingPlayerTargetWithoutHostility(hull, buildPlayerShip()),
    false,
    "until the player shoots at it, at which point highsec changes nothing",
  );
});

test("a police wing in nullsec still waits to be shot at", (t) => {
  if (!hostilityEnabled) return t.skip("livingHostility gate is off");
  factionHostilityRuntime._reset();
  const hull = buildLivingHull({
    npcEngagementPosture: POSTURE.RESPONDER,
    npcRole: "police",
  });
  assert.equal(
    isLivingPlayerTargetWithoutHostility(hull, buildPlayerShip()),
    true,
    "lawless space is a pirate's licence, not a patrol's",
  );

  factionHostilityRuntime.markHostile(PLAYER_CHARACTER_ID, GURISTAS);
  assert.equal(
    isLivingPlayerTargetWithoutHostility(hull, buildPlayerShip()),
    false,
    "the aggression timer is what opens it -- set by shooting it OR one of its own",
  );
});

test("being shot admits the shooter whatever the posture says", (t) => {
  if (!hostilityEnabled) return t.skip("livingHostility gate is off");
  factionHostilityRuntime._reset();
  const hull = buildLivingHull({
    npcEngagementPosture: POSTURE.BYSTANDER,
    npcRole: "hauler",
    warFactionID: 0,
    systemID: JITA,
  });
  const player = buildPlayerShip();
  assert.equal(
    isLivingPlayerTargetWithoutHostility(hull, player),
    true,
    "a hauler with no faction opens on nobody",
  );

  npcRegistry.unregisterController(hull.itemID);
  const controller = {
    entityID: hull.itemID,
    lastAggressorID: player.itemID,
    lastAggressorOwnerID: PLAYER_CHARACTER_ID,
    lastAggressedAtMs: Date.now(),
  };
  npcRegistry.registerController(controller);
  try {
    assert.equal(
      isLivingPlayerTargetWithoutHostility(hull, player),
      false,
      "self-defense is checked before the posture and outranks it",
    );
  } finally {
    npcRegistry.unregisterController(hull.itemID);
  }
});

// -------------------------------------------------------------- the fleeing

test("the run point is directly away from the threat", () => {
  const hull = { position: { x: 0, y: 0, z: 0 } };
  const threat = { position: { x: -1_000, y: 0, z: 0 } };
  const point = resolveNpcFleeRunPoint(hull, threat, 500_000);
  assert.equal(Math.round(point.x), 500_000);
  assert.equal(Math.round(point.y), 0);
  assert.equal(Math.round(point.z), 0);
});

test("two hulls in the same place have no away to fly to", () => {
  const shared = { position: { x: 5, y: 5, z: 5 } };
  assert.equal(resolveNpcFleeRunPoint(shared, { position: { x: 5, y: 5, z: 5 } }), null);
  assert.equal(resolveNpcFleeRunPoint(shared, {}), null);
});

test("flee is a movement mode, and only that mode", () => {
  assert.equal(isFleeingMovementDirective({ movementMode: "flee" }), true);
  assert.equal(isFleeingMovementDirective({ movementMode: "orbit" }), false);
  assert.equal(isFleeingMovementDirective(null), false);
});

function makeRecordingScene() {
  const calls = { gotoPoint: [], followBall: [], orbit: [] };
  return {
    calls,
    gotoPoint(_session, point) {
      calls.gotoPoint.push({ point: { ...point } });
    },
    followBall(_session, targetID, rangeMeters) {
      calls.followBall.push({ targetID, rangeMeters });
    },
    orbit(_session, targetID, distanceMeters) {
      calls.orbit.push({ targetID, distanceMeters });
    },
  };
}

test("a fleeing hull is flown at a point away from what it is shooting", () => {
  const scene = makeRecordingScene();
  const hull = {
    itemID: 9_500_010,
    kind: "ship",
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    radius: 10,
  };
  const threat = {
    itemID: 9_500_011,
    kind: "ship",
    position: { x: 20_000, y: 0, z: 0 },
    radius: 10,
  };
  syncNpcMovement(scene, hull, threat, { movementMode: "flee" });
  assert.equal(scene.calls.gotoPoint.length, 1);
  assert.ok(
    scene.calls.gotoPoint[0].point.x < 0,
    "the run point is on the far side of the hull from the threat",
  );
  assert.equal(scene.calls.orbit.length, 0);
  assert.equal(scene.calls.followBall.length, 0, "it is not closing range");
});

test("a hull already running is not re-commanded every think", () => {
  const scene = makeRecordingScene();
  const threat = {
    itemID: 9_500_011,
    kind: "ship",
    position: { x: 20_000, y: 0, z: 0 },
    radius: 10,
  };
  const hull = {
    itemID: 9_500_010,
    kind: "ship",
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    radius: 10,
  };
  syncNpcMovement(scene, hull, threat, { movementMode: "flee" });
  hull.mode = "GOTO";
  hull.targetPoint = { ...scene.calls.gotoPoint[0].point };
  syncNpcMovement(scene, hull, threat, { movementMode: "flee" });
  assert.equal(scene.calls.gotoPoint.length, 1, "the second command would be a no-op");
});

test("fleeing aligns before it warps, and the align clock starts on the first think", () => {
  const nowMs = 1_800_000_000_000;
  const controller = { entityID: 9_500_010 };
  const hull = { itemID: 9_500_010, kind: "ship", position: { x: 0, y: 0, z: 0 } };
  const threat = { itemID: 9_500_011, kind: "ship", position: { x: 9_000, y: 0, z: 0 } };
  const scene = makeRecordingScene();

  const first = tryNpcFleeWarp(scene, hull, controller, threat, nowMs);
  assert.equal(first.handled, false, "not yet -- it is still aligning");
  assert.equal(
    first.nextThinkAtMs,
    nowMs + NPC_FLEE_WARP_DELAY_MS,
    "and it says when to come back",
  );

  const during = tryNpcFleeWarp(scene, hull, controller, threat, nowMs + 1_000);
  assert.equal(during.handled, false);
  assert.equal(during.nextThinkAtMs, nowMs + NPC_FLEE_WARP_DELAY_MS);

  clearNpcFleeState(controller);
  assert.equal(
    tryNpcFleeWarp(scene, hull, controller, threat, nowMs + NPC_FLEE_WARP_DELAY_MS + 1)
      .handled,
    false,
    "leaving the fight restarts the clock rather than banking the wait",
  );
});

// -------------------------------------------------------------- the hunting

function buildPredatorGang(systemID) {
  const scene = {
    dynamicEntities: new Map(),
    getEntityByID(entityID) {
      return scene.dynamicEntities.get(entityID) || null;
    },
  };
  const controllers = [];
  for (let index = 0; index < 3; index += 1) {
    const entityID = 9_600_000 + index;
    const entity = {
      itemID: entityID,
      kind: "ship",
      npcEntityType: "npc",
      npcEngagementPosture: POSTURE.PREDATOR,
      livingUniverseFlightID: "LUF-HUNT-0001",
      systemID,
      position: { x: index * 100, y: 0, z: 0 },
    };
    scene.dynamicEntities.set(entityID, entity);
    npcRegistry.unregisterController(entityID);
    // registerController normalizes into a copy and that copy is the one the loop
    // will find, so the registry's object is the one to hold on to.
    const controller = npcRegistry.registerController({
      entityID,
      nextThinkAtMs: Number.MAX_SAFE_INTEGER,
    });
    controllers.push({ entity, controller });
  }
  return { scene, controllers };
}

function releaseGang(gang) {
  for (const { controller } of gang.controllers) {
    npcRegistry.unregisterController(controller.entityID);
  }
}

test("a sighting is published to the whole gang, and wakes the ones asleep", () => {
  const gang = buildPredatorGang(HUNTING_GROUND);
  try {
    const nowMs = 1_800_000_000_000;
    const mark = {
      itemID: 9_600_900,
      kind: "ship",
      session: { characterID: PLAYER_CHARACTER_ID },
      position: { x: 90_000, y: 0, z: 0 },
    };
    gang.scene.dynamicEntities.set(mark.itemID, mark);
    publishNpcPursuitSighting(
      gang.scene,
      gang.controllers[0].entity,
      gang.controllers[0].controller,
      mark,
      nowMs,
    );
    for (const { controller } of gang.controllers) {
      assert.equal(controller.hunterReports[0].targetID, mark.itemID);
      assert.equal(controller.hunterReports[0].targetCharacterID, PLAYER_CHARACTER_ID);
      assert.equal(controller.hunterReports[0].observedAtMs, nowMs);
    }
    assert.equal(
      gang.controllers[1].controller.nextThinkAtMs,
      nowMs,
      "a wingman asleep for another minute is woken to follow",
    );
  } finally {
    releaseGang(gang);
  }
});

test("the same mark, moved a little, is not re-published to the whole grid", () => {
  const gang = buildPredatorGang(HUNTING_GROUND);
  try {
    const nowMs = 1_800_000_000_000;
    const mark = {
      itemID: 9_600_900,
      kind: "ship",
      session: { characterID: PLAYER_CHARACTER_ID },
      position: { x: 90_000, y: 0, z: 0 },
    };
    gang.scene.dynamicEntities.set(mark.itemID, mark);
    const publish = (atMs) => publishNpcPursuitSighting(
      gang.scene,
      gang.controllers[0].entity,
      gang.controllers[0].controller,
      mark,
      atMs,
    );

    publish(nowMs);
    mark.position = { x: 94_000, y: 0, z: 0 };
    publish(nowMs + 500);
    assert.equal(
      gang.controllers[0].controller.hunterReports[0].location.position.x,
      90_000,
      "the pack walk is a scan of the whole grid, so it is throttled",
    );

    mark.position = { x: 200_000, y: 0, z: 0 };
    publish(nowMs + 3_000);
    assert.equal(gang.controllers[0].controller.hunterReports[0].location.position.x, 200_000);
  } finally {
    releaseGang(gang);
  }
});

test("nothing but a predator publishes a sighting", () => {
  const gang = buildPredatorGang(HUNTING_GROUND);
  try {
    for (const entry of gang.controllers) {
      entry.entity.npcEngagementPosture = POSTURE.RESPONDER;
    }
    publishNpcPursuitSighting(
      gang.scene,
      gang.controllers[0].entity,
      gang.controllers[0].controller,
      {
        itemID: 9_600_900,
        kind: "ship",
        session: { characterID: PLAYER_CHARACTER_ID },
        position: { x: 900_000, y: 0, z: 0 },
      },
      1_800_000_000_000,
    );
    assert.equal(gang.controllers[0].controller._npcPursuitTargetID, undefined);
  } finally {
    releaseGang(gang);
  }
});

test("the hunt stops at the border, and the sighting is forgotten there", () => {
  const gang = buildPredatorGang(JITA);
  try {
    const nowMs = 1_800_000_000_000;
    const { controller, entity } = gang.controllers[0];
    controller._npcPursuitPoint = { x: 900_000, y: 0, z: 0 };
    controller._npcPursuitPostedAtMs = nowMs;
    controller._npcPursuitCharacterID = PLAYER_CHARACTER_ID;

    const result = tryNpcPredatorPursuit(gang.scene, entity, controller, nowMs);
    assert.equal(result.handled, false);
    assert.equal(
      controller._npcPursuitPoint,
      null,
      "a gang standing in empire space has nothing left to chase",
    );
  } finally {
    releaseGang(gang);
  }
});

test("a sighting close enough to see is not worth a warp", () => {
  const gang = buildPredatorGang(HUNTING_GROUND);
  try {
    const nowMs = 1_800_000_000_000;
    const { controller, entity } = gang.controllers[0];
    controller._npcPursuitPoint = {
      x: NPC_PURSUIT_WARP_MIN_DISTANCE_METERS - 10_000,
      y: 0,
      z: 0,
    };
    controller._npcPursuitPostedAtMs = nowMs;
    assert.equal(
      tryNpcPredatorPursuit(gang.scene, entity, controller, nowMs).handled,
      false,
    );
    assert.notEqual(
      controller._npcPursuitPoint,
      null,
      "and the sighting is kept -- the mark may still be on this grid",
    );
  } finally {
    releaseGang(gang);
  }
});

test("a stale sighting is not chased", () => {
  const gang = buildPredatorGang(HUNTING_GROUND);
  try {
    const nowMs = 1_800_000_000_000;
    const { controller, entity } = gang.controllers[0];
    controller._npcPursuitPoint = { x: 9_000_000, y: 0, z: 0 };
    controller._npcPursuitPostedAtMs =
      nowMs - behaviorLoop.__testing.NPC_PURSUIT_LOCATION_MEMORY_MS - 1;
    assert.equal(
      tryNpcPredatorPursuit(gang.scene, entity, controller, nowMs).handled,
      false,
    );
  } finally {
    releaseGang(gang);
  }
});
