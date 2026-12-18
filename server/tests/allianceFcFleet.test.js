"use strict";

// The FC fleet, driven around a fake grid.
//
// What is worth pinning is the doctrine's behaviour contract, each point of
// which is silent when it breaks: a forming line must anchor on its own
// commander (not the enemy's, not each other), an engaged back line must hold
// station on it while brawlers take their own banded orbits on the call, every
// hull in a fleet must hold the same called target, the called target must
// never be the enemy commander while the enemy line stands, the commander must
// fly at its slowest member and crawl for stragglers, and a decided duel must
// leave the grid on its own.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const modulePath = (name) =>
  path.join(repoRoot, "server/src/_secondary/allianceAi", name);

const state = require(modulePath("allianceState"));
const catalog = require(modulePath("allianceCatalog"));
const fcFleet = require(modulePath("allianceFcFleet"));
const npcService = require(path.join(repoRoot, "server/src/space/npc/npcService"));

const LINE_SPEED = 110;
const FC_SPEED = 95;

// A scene the supervisor can steer against: entities with positions and
// speeds, removable to stand in for a kill.
function makeScene(systemID = 30000196) {
  const entities = new Map();
  return {
    systemID,
    entities,
    getEntityByID: (entityID) => entities.get(Number(entityID) || 0) || null,
    kill(entityID) { entities.delete(Number(entityID) || 0); },
  };
}

// The alliance modules reach npcService through require(), so the module
// object is the seam -- same discipline as allianceSkirmish.test.js. The
// spawn stub also materializes entities into the fake scene, because the
// supervisor reads positions and speeds straight off the grid.
function withStubbedWorld(run) {
  const scene = makeScene();
  const original = {};
  const calls = { spawns: [], destroyed: [], orders: [] };
  const controllers = new Map();
  let nextEntityID = 9_200_000;

  const stubs = {
    spawnNpcBatchInSystem(systemID, options) {
      calls.spawns.push({ systemID, options });
      if (options.__refuse === true) return { success: false, errorMsg: "SPAWN_REFUSED" };
      const spawnedEntityIDs = [];
      const isFc = String(options.profileID || "").includes("_fc_");
      for (let index = 0; index < options.amount; index += 1) {
        nextEntityID += 1;
        spawnedEntityIDs.push(nextEntityID);
        // The profile ID rides the controller the way it does in the engine.
        // It is what the supervisor reads a hull's declared fleet role and its
        // commander flag off, so a stub without it cannot exercise either.
        controllers.set(nextEntityID, {
          behaviorOverrides: {},
          profileID: String(options.profileID || ""),
        });
        scene.entities.set(nextEntityID, {
          itemID: nextEntityID,
          kind: "ship",
          position: { ...options.position },
          maxVelocity: isFc ? FC_SPEED : LINE_SPEED,
        });
      }
      return { success: true, data: { spawnedEntityIDs } };
    },
    destroyNpcControllerByEntityID(entityID) {
      calls.destroyed.push(entityID);
      controllers.delete(entityID);
      scene.kill(entityID);
    },
    getControllerByEntityID: (entityID) => controllers.get(entityID) || null,
    setBehaviorOverrides(entityID, overrides) {
      const controller = controllers.get(entityID);
      if (controller) controller.behaviorOverrides = { ...overrides };
    },
    issueManualOrder(entityID, order) {
      calls.orders.push({ entityID, order });
      const controller = controllers.get(entityID);
      if (!controller) return { success: false, errorMsg: "NPC_NOT_FOUND" };
      controller.manualOrder = { ...order };
      controller.currentTargetID = Number(order.targetID) || 0;
      controller.preferredTargetID = Number(order.targetID) || 0;
      return { success: true, data: controller };
    },
    setControllerAnchor(entityID, anchorEntityID) {
      const controller = controllers.get(entityID);
      if (!controller) return { success: false, errorMsg: "NPC_NOT_FOUND" };
      controller.anchorID = Number(anchorEntityID) || 0;
      return { success: true, data: controller };
    },
    clearManualOrder(entityID) {
      const controller = controllers.get(entityID);
      if (!controller) return { success: false, errorMsg: "NPC_NOT_FOUND" };
      controller.manualOrder = null;
      controller.preferredTargetID = 0;
      controller.currentTargetID = 0;
      return { success: true, data: controller };
    },
    wakeNpcController() {},
  };

  for (const [name, implementation] of Object.entries(stubs)) {
    original[name] = npcService[name];
    npcService[name] = implementation;
  }
  fcFleet.__testing.setSceneResolver(() => scene);
  try {
    return run({ scene, calls, controllers });
  } finally {
    for (const [name, implementation] of Object.entries(original)) {
      npcService[name] = implementation;
    }
    fcFleet.__testing.reset();
    fcFleet.__testing.setSceneResolver(null);
    fcFleet.__testing.setEquipmentResolver(null);
  }
}

function bootstrappedState() {
  const runtimeState = state.createState({ nowMs: 1_000_000 });
  let id = 98_000_001;
  for (const alliance of state.listAlliances(runtimeState)) {
    alliance.corporationID = id;
    alliance.allianceID = id + 1000;
    id += 1;
  }
  runtimeState.bootstrapped = true;
  return runtimeState;
}

const OBSERVER = { x: 0, y: 0, z: 0 };

function spawnDuel(options = {}) {
  return fcFleet.spawnFcDuel(bootstrappedState(), {
    systemID: 30000196,
    position: OBSERVER,
    ...options,
  });
}

function duelFleets() {
  return fcFleet.__testing.getLiveDuel().fleets;
}

function pointGap(a, b) {
  return Math.sqrt(
    ((a.x - b.x) ** 2) + ((a.y - b.y) ** 2) + ((a.z - b.z) ** 2),
  );
}

// Stand every ship of a fleet on its commander so the fleet reads as formed.
function formUp(scene, fleet) {
  const fc = scene.getEntityByID(fleet.fcEntityID);
  for (const entityID of fleet.memberEntityIDs) {
    const member = scene.getEntityByID(entityID);
    if (member) member.position = { ...fc.position };
  }
}

// The authored escape hatch on the behaviour profile: the movement doctrine
// takes `fleetRole` over derivation, which is how a fake hull with no fitted
// guns -- a brawler by default -- reads as back line here.
function setLineRoles(controllers, fleet, fleetRole) {
  for (const entityID of fleet.memberEntityIDs) {
    controllers.get(entityID).behaviorProfile = { fleetRole };
  }
}

test("a duel is two fleets of one commander and a line, on two sides", () => {
  withStubbedWorld(({ calls }) => {
    const result = spawnDuel();
    assert.equal(result.success, true);
    assert.equal(calls.spawns.length, 4, "an FC batch and a line batch a side");

    const [fcA, lineA, fcB, lineB] = calls.spawns.map((entry) => entry.options);
    assert.equal(fcA.profileID, catalog.ALLIANCES[0].fcProfileID);
    assert.equal(lineA.profileID, catalog.ALLIANCES[0].fcLineProfileID);
    assert.equal(fcB.profileID, catalog.ALLIANCES[1].fcProfileID);
    assert.equal(lineB.profileID, catalog.ALLIANCES[1].fcLineProfileID);
    assert.equal(fcA.amount, 1);
    assert.equal(lineA.amount, fcFleet.FC_FLEET_LINE_SIZE);
    assert.notEqual(
      fcA.allianceIDOverride,
      fcB.allianceIDOverride,
      "one alliance on both sides would put both fleets on one team",
    );
    assert.equal(
      Math.abs(fcA.position.x - fcB.position.x),
      fcFleet.DUEL_SEPARATION_METERS,
      "the two fleets start 10 km apart by default",
    );
  });
});

test("the panel's separation sets how far apart the two fleets land", () => {
  withStubbedWorld(({ calls }) => {
    assert.equal(spawnDuel({ separationMeters: 40_000 }).success, true);
    const [fcA, , fcB] = calls.spawns.map((entry) => entry.options);
    assert.equal(Math.abs(fcA.position.x - fcB.position.x), 40_000);
  });
});

test("an absurd separation is clamped rather than refused", () => {
  withStubbedWorld(({ calls }) => {
    assert.equal(spawnDuel({ separationMeters: 9_000_000 }).success, true);
    const [fcA, , fcB] = calls.spawns.map((entry) => entry.options);
    assert.equal(
      Math.abs(fcA.position.x - fcB.position.x),
      fcFleet.MAX_DUEL_SEPARATION_METERS,
      "past 200 km neither side would ever see the other",
    );
  });
});

test("a ship class picks that class's FC and line hulls for both fleets", () => {
  withStubbedWorld(({ calls }) => {
    const result = spawnDuel({ shipClass: "dreadnought" });
    assert.equal(result.success, true);
    assert.equal(result.duel.shipClass, "dreadnought");
    const [fcA, lineA, fcB, lineB] = calls.spawns.map((entry) => entry.options);
    assert.equal(fcA.profileID, "alliance_war_fc_phoenix");
    assert.equal(lineA.profileID, "alliance_war_line_phoenix");
    assert.equal(fcB.profileID, "alliance_war_fc_moros");
    assert.equal(lineB.profileID, "alliance_war_line_moros");
  });
});

// The bug this replaces: the engagement range was a hand-written table, and
// its numbers did not match the fits. The Gallente battleship line reaches
// 10.4 km with Void L and the Caldari fleet was told to hold 12 km, so one
// side spent the fight locked on and unable to land a shot. The range is read
// off the guns now, so it cannot drift from them.
test("the engagement range comes from the line's own guns", () => {
  withStubbedWorld(({ scene }) => {
    // A line hull whose shortest gun has a 6 km optimal and 20 km of reach.
    fcFleet.__testing.setEquipmentResolver(() => ({
      getNpcWeaponModules: () => [{ itemID: 1 }, { itemID: 2 }],
      buildNpcWeaponModuleSnapshot: (_entity, moduleItem) => ({
        optimalRange: moduleItem.itemID === 1 ? 6_000 : 9_000,
      }),
      estimateNpcWeaponEffectiveRange: () => 20_000,
    }));

    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    // The shorter of the two guns decides, at ENGAGEMENT_OPTIMAL_FRACTION of
    // its optimal -- inside it, so a hull off station is still doing full
    // damage rather than falling into falloff.
    const expected = Math.round(6_000 * fcFleet.ENGAGEMENT_OPTIMAL_FRACTION);
    assert.equal(first.engagementRangeMeters, expected);
    assert.equal(second.engagementRangeMeters, expected);
  });
});

test("a fleet whose guns cannot be read falls back rather than failing", () => {
  withStubbedWorld(({ scene }) => {
    // The fast lane has no fitted modules on its fake hulls, which is exactly
    // what a tree with no static weapon data looks like.
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.equal(first.engagementRangeMeters, fcFleet.DEFAULT_ENGAGEMENT_RANGE_METERS);
    assert.equal(second.engagementRangeMeters, fcFleet.DEFAULT_ENGAGEMENT_RANGE_METERS);
  });
});

test("the line anchors on its own commander, at anchor range, prop mod armed", () => {
  withStubbedWorld(({ controllers }) => {
    spawnDuel();
    for (const fleet of duelFleets()) {
      assert.equal(fleet.phase, fcFleet.PHASE.FORMING);
      fleet.memberEntityIDs.forEach((entityID, hullIndex) => {
        const controller = controllers.get(entityID);
        assert.equal(controller.anchorID, fleet.fcEntityID, "anchored on its own FC");
        assert.equal(controller.combatTeamID, fleet.allianceKey);
        const overrides = controller.behaviorOverrides;
        assert.equal(overrides.idleAnchorOrbit, true);
        // Staggered while forming for the same reason it is staggered in the
        // fight: one number for ten hulls is one sphere for ten hulls.
        assert.equal(
          overrides.idleAnchorOrbitDistanceMeters,
          fcFleet.ANCHOR_RANGE_METERS + hullIndex * fcFleet.FORMATION_RANGE_STEP_METERS,
        );
        assert.equal(overrides.useChasePropulsion, true, "the afterburner closes the gap");
        assert.equal(overrides.autoAggro, false, "a forming ship freelances at nobody");
        assert.equal(controller.manualOrder, null);
      });
      const fcController = controllers.get(fleet.fcEntityID);
      assert.equal(fcController.behaviorOverrides.movementMode, "hold", "the FC waits");
    }
  });
});

// The call reaches the line and the logi; brawlers do not read it. Duel hulls
// carry no readable guns, so they are brawlers by derivation -- which makes
// this the wing behaviour, and the called target the thing the *snipers* would
// shoot if the fleet had any.
test("a formed fleet engages, calls a target, and puts every hull on an order", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);

    fcFleet.__testing.superviseDuel(Date.now());

    for (const [fleet, enemy] of [[first, second], [second, first]]) {
      assert.equal(fleet.phase, fcFleet.PHASE.ENGAGED);
      assert.ok(fleet.targetEntityID > 0);
      assert.notEqual(
        fleet.targetEntityID,
        enemy.fcEntityID,
        "the enemy commander is never the first call",
      );
      assert.ok(enemy.memberEntityIDs.includes(fleet.targetEntityID));
      for (const entityID of fleet.memberEntityIDs) {
        const order = controllers.get(entityID).manualOrder;
        assert.ok(order, `hull ${entityID} has no order`);
        assert.ok(
          enemy.memberEntityIDs.includes(Number(order.targetID)),
          "a brawler shoots something of the enemy's, wing-chosen",
        );
        assert.ok(order.orbitDistanceMeters > 0);
        assert.ok(!order.movementAnchorID, "nothing holds station on the commander now");
      }

      // The commander flies a slot behind the line rather than manoeuvring
      // against anything: it is a point in space. Its modules are cleared
      // though, and its target is the fleet's own call -- that pair is the
      // whole of "the FC paints what it called", because the fit's one
      // offensive module is a target painter.
      const fcOrder = controllers.get(fleet.fcEntityID).manualOrder;
      assert.equal(fcOrder.movementMode, "goto");
      assert.ok(fcOrder.gotoPoint, "the commander has a flagship slot");
      assert.equal(fcOrder.allowWeapons, true, "the FC is cleared to paint");
      assert.equal(
        Number(fcOrder.targetID),
        fleet.targetEntityID,
        "the FC paints the target it called",
      );
    }
  });
});

// Five hulls is one wing, and one wing is one target. This is the whole point
// of cutting brawlers into fives: without it, five hulls pick five nearest
// enemies and nothing dies.
test("a wing of brawlers shoots one ship between them", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const called = new Set(
      first.memberEntityIDs.map(
        (entityID) => Number(controllers.get(entityID).manualOrder.targetID),
      ),
    );
    assert.equal(called.size, 1, "five brawlers, one wing, one ship");
  });
});

// A wing keeps its call. Re-picking every pass is five ships changing their
// minds in unison every 1.5 seconds, which is worse than not winging at all.
test("a wing holds its target until it dies", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const wingTarget = Number(
      controllers.get(first.memberEntityIDs[0]).manualOrder.targetID,
    );
    fcFleet.__testing.superviseDuel(Date.now());
    assert.equal(
      Number(controllers.get(first.memberEntityIDs[0]).manualOrder.targetID),
      wingTarget,
      "a quiet pass does not re-deal the wing's call",
    );

    scene.kill(wingTarget);
    fcFleet.__testing.superviseDuel(Date.now());
    const replacement = Number(
      controllers.get(first.memberEntityIDs[0]).manualOrder.targetID,
    );
    assert.notEqual(replacement, wingTarget, "a dead target is replaced");
    assert.ok(second.memberEntityIDs.includes(replacement));
  });
});

// An external fleet's player call (player corp ops set `calledTargetID`) puts
// every brawler on it, whatever its wing picked; alliance fleets never set it.
test("a called target beats the wing's pick for every brawler", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());
    const brawlers = first.memberEntityIDs.filter((entityID) => entityID !== first.fcEntityID);
    const wingTarget = Number(controllers.get(brawlers[0]).manualOrder.targetID);
    const called = second.memberEntityIDs.find((entityID) => entityID !== wingTarget);
    first.calledTargetID = called;
    fcFleet.__testing.superviseDuel(Date.now());
    for (const entityID of brawlers) {
      assert.equal(Number(controllers.get(entityID).manualOrder.targetID), called);
    }
    scene.kill(called);
    fcFleet.__testing.superviseDuel(Date.now());
    assert.notEqual(Number(controllers.get(brawlers[0]).manualOrder.targetID), called, "a dead call falls back to the wing");
  });
});

// The battle line. Both fleets compute the midpoint between the two sniper
// centroids and each stands half the separation back from it, so the two
// lines land the shorter fleet's own fighting range apart without either
// supervisor knowing what the other decided.
test("two sniper fleets form lines the shorter fleet's range apart", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 150_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.ok(first.line, "the line is laid on the pass that engages");
    assert.equal(
      first.line.separationMeters,
      Math.min(first.engagementRangeMeters, second.engagementRangeMeters),
      "the longer-ranged fleet gives up its advantage",
    );
    assert.ok(
      Math.abs(pointGap(first.line.lineCenter, second.line.lineCenter) -
        first.line.separationMeters) < 1,
      "the two line centres are exactly the separation apart",
    );
    assert.ok(
      Math.abs(pointGap(first.line.midpoint, second.line.midpoint)) < 1,
      "both supervisors agreed on the midpoint without coordinating",
    );
  });
});

test("a sniper flies to a station of its own, guns on the call", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 150_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const points = first.memberEntityIDs.map((entityID) => {
      const order = controllers.get(entityID).manualOrder;
      assert.equal(order.movementMode, "goto", "a hull in a line flies to a place");
      assert.ok(order.gotoPoint);
      assert.equal(
        Number(order.targetID),
        first.targetEntityID,
        "its guns are on the call while it flies",
      );
      assert.equal(order.allowWeapons, true);
      assert.equal(order.keepLock, true);
      assert.ok(!order.orbitPlaneNormal, "a hull holding a line is not orbiting");
      return order.gotoPoint;
    });
    assert.equal(
      new Set(points.map((point) => JSON.stringify(point))).size,
      points.length,
      "five hulls, five stations -- no shared spot to collapse onto",
    );
  });
});

// The line stands on its own side of the midpoint. Both fleets aiming at where
// the other currently stands is the chase loop the whole design removes, and
// the symptom was two fleets swapping ends of the field at full burn.
test("neither line is ever sent into the enemy's half", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 150_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const midlineX = first.line.midpoint.x;
    for (const fleet of [first, second]) {
      const side = Math.sign(scene.getEntityByID(fleet.fcEntityID).position.x - midlineX);
      for (const entityID of [...fleet.memberEntityIDs, fleet.fcEntityID]) {
        const order = controllers.get(entityID).manualOrder;
        assert.ok(order.gotoPoint, "every hull of a sniper fleet has a station");
        assert.equal(
          Math.sign(order.gotoPoint.x - midlineX),
          side,
          `${fleet.ticker} hull ${entityID} was sent into the enemy's half`,
        );
      }
    }
  });
});

// A fleet that starts inside the range flies backwards to its station. No
// special case: the slot is an absolute point and getting there is the same
// order either way.
test("a fleet that lands too close backs off to its line", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 2_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const enemyCentre = scene.getEntityByID(second.fcEntityID).position;
    for (const entityID of first.memberEntityIDs) {
      const here = scene.getEntityByID(entityID).position;
      const station = controllers.get(entityID).manualOrder.gotoPoint;
      assert.ok(
        pointGap(station, enemyCentre) > pointGap(here, enemyCentre),
        "the station is further from the enemy than the hull already is",
      );
    }
  });
});

// The line's address is laid once and does not chase. A pass where the enemy
// has moved must not move our stations.
test("the line does not follow the enemy around", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 150_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const laidAt = { ...first.line.lineCenter };
    for (const entityID of [...second.memberEntityIDs, second.fcEntityID]) {
      const entity = scene.getEntityByID(entityID);
      entity.position = { x: entity.position.x + 40_000, y: 0, z: entity.position.z };
    }
    fcFleet.__testing.superviseDuel(Date.now());

    assert.deepEqual(first.line.lineCenter, laidAt, "the enemy moving does not move us");
  });
});

// It sails, though. Both lines slide along the same world axis at the same
// speed and the same phase, so the separation between them never changes and
// the fight is not two firing squads at zero angular velocity.
test("the two lines sail parallel without closing on each other", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 150_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);

    const startedMs = 1_700_000_000_000;
    fcFleet.__testing.superviseDuel(startedMs);
    const opening = pointGap(
      controllers.get(first.memberEntityIDs[0]).manualOrder.gotoPoint,
      controllers.get(second.memberEntityIDs[0]).manualOrder.gotoPoint,
    );

    // Far enough into the leg that the stations have genuinely moved.
    const laterMs = startedMs + 120_000;
    fcFleet.__testing.superviseDuel(laterMs);
    const sailed = controllers.get(first.memberEntityIDs[0]).manualOrder.gotoPoint;
    const theirs = controllers.get(second.memberEntityIDs[0]).manualOrder.gotoPoint;

    assert.ok(
      pointGap(sailed, first.line.lineCenter) > 0,
      "the station is no longer sitting on the line's own centre",
    );
    assert.ok(
      Math.abs(pointGap(sailed, theirs) - opening) < 1,
      "the two lines held their distance while they sailed",
    );
  });
});

// ...but a line with nothing in reach for long enough re-lays, so a fleet
// whose opposite number died or left does not sit at an address that stopped
// meaning anything.
test("a line with nothing in reach eventually re-lays", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 150_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const laidAt = { ...first.line.lineCenter };
    for (const entityID of [...second.memberEntityIDs, second.fcEntityID]) {
      const entity = scene.getEntityByID(entityID);
      entity.position = { x: entity.position.x + 900_000, y: 0, z: entity.position.z };
    }
    first.line.lastContactAtMs -= 1_000_000;
    fcFleet.__testing.superviseDuel(Date.now());

    assert.notDeepEqual(first.line.lineCenter, laidAt, "the line goes where the fight went");
  });
});

// Stand a fleet's brawlers on top of whatever they were last told to shoot, so
// the next pass sees them settled inside their band rather than closing on it.
function closeToWingTargets(scene, fleet, controllers) {
  for (const entityID of fleet.memberEntityIDs) {
    const order = controllers.get(entityID).manualOrder;
    const target = scene.getEntityByID(Number(order && order.targetID) || 0);
    if (target) scene.getEntityByID(entityID).position = { ...target.position };
  }
}

// The fleet-movement doctrine, effort 1: one orbit number for the whole line
// is one orbit shell for the whole line. Each brawler flies its own radius
// inside its role band, seeded at spawn -- the clump's first mechanical cause,
// fixed at the order. This is the part of the first design that worked.
test("an engaged brawler line spreads across its own orbit band", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());
    closeToWingTargets(scene, first, controllers);
    fcFleet.__testing.superviseDuel(Date.now());

    // Hulls with no readable guns are brawlers on the doctrine's default
    // 10 km envelope, so the band is 4.5 km to 9.5 km.
    const radii = first.memberEntityIDs.map((entityID) => {
      const order = controllers.get(entityID).manualOrder;
      assert.equal(order.movementMode, "orbit", "a settled brawler orbits its wing's target");
      assert.ok(!order.gotoPoint, "and does not hold a station");
      assert.ok(
        order.orbitDistanceMeters >= 4_500 && order.orbitDistanceMeters <= 9_500,
        `${order.orbitDistanceMeters} m is outside the brawler band`,
      );
      return order.orbitDistanceMeters;
    });
    assert.equal(
      new Set(radii).size,
      radii.length,
      "five hulls, five radii -- no shared shell",
    );
  });
});

// The conga and the faceplant. Handed a plain orbit order for something outside
// the band, the engine flies followBall -- a straight line to a keep-at-range
// point and a full stop nose-on -- so five hulls on one target flew down one
// wire and parked facing it. The approach is planned here instead: a point per
// hull, all of them the band radius from the target and none of them on the
// straight line to it.
test("a closing brawler flies its own approach point, not the target's face", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 60_000 });
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const points = [];
    for (const entityID of first.memberEntityIDs) {
      const order = controllers.get(entityID).manualOrder;
      const hull = scene.getEntityByID(entityID);
      const target = scene.getEntityByID(order.targetID);
      assert.equal(order.movementMode, "goto", "a brawler outside its band flies an approach");
      assert.ok(order.gotoPoint, "and the approach is a point");

      const radius = order.orbitDistanceMeters;
      // On its own orbit sphere...
      assert.ok(
        Math.abs(pointGap(order.gotoPoint, target.position) - radius) < 1,
        "the approach point sits on the hull's own orbit radius",
      );
      // ...a lead angle round from the keep-at-range point the engine would
      // have parked it on, which is the faceplant. At a 60 degree lead the two
      // are a full band radius apart.
      const gap = pointGap(hull.position, target.position);
      const noseOnPoint = {
        x: target.position.x + ((hull.position.x - target.position.x) * (radius / gap)),
        y: target.position.y + ((hull.position.y - target.position.y) * (radius / gap)),
        z: target.position.z + ((hull.position.z - target.position.z) * (radius / gap)),
      };
      assert.ok(
        Math.abs(pointGap(order.gotoPoint, noseOnPoint) - radius) < radius * 0.01,
        "the approach point is a lead angle off the nose-on keep-at-range point",
      );
      points.push(order.gotoPoint);
    }
    assert.equal(
      new Set(points.map((point) => JSON.stringify(point))).size,
      points.length,
      "five hulls, five approach points -- no conga",
    );
  });
});

// The other half of the clump fix: the doctrine's well-separated orbit planes
// have to reach the engine, and the order is how they travel.
test("an engaged brawler's order carries its doctrine plane", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());
    closeToWingTargets(scene, first, controllers);
    fcFleet.__testing.superviseDuel(Date.now());

    const planes = first.memberEntityIDs.map((entityID) => {
      const order = controllers.get(entityID).manualOrder;
      assert.ok(order.orbitPlaneNormal, "a brawler flies an assigned plane");
      assert.ok(
        order.orbitDirection === 1 || order.orbitDirection === -1,
        "and an assigned direction",
      );
      return order.orbitPlaneNormal;
    });
    assert.equal(
      new Set(planes.map((plane) => JSON.stringify(plane))).size,
      planes.length,
      "five hulls, five planes -- no shared plane to circle in",
    );
  });
});

// The band radius is seeded off the spawn slot, like the line slots: a live
// index would re-deal every survivor's orbit each time a hull died, which is
// ten ships all picking a new sphere mid-fight.
test("a brawler's band radius survives the call dying and a wingman dying", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const survivor = first.memberEntityIDs[3];
    const before = controllers.get(survivor).manualOrder.orbitDistanceMeters;

    scene.kill(first.memberEntityIDs[0]);
    scene.kill(first.targetEntityID);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.equal(
      controllers.get(survivor).manualOrder.orbitDistanceMeters,
      before,
      "the fourth hull keeps the orbit band it spawned with",
    );
  });
});

// A sniper's station is fixed at spawn too. Re-numbering the survivors would
// send every one of them to a new address at once.
test("a sniper's station does not move when the hull ahead of it dies", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ separationMeters: 150_000 });
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    // One frozen instant for both passes: the line sails, so a real clock
    // would creep every station a metre between them and hide the thing this
    // test is about.
    const frozenMs = 1_700_000_000_000;
    fcFleet.__testing.superviseDuel(frozenMs);

    const survivor = first.memberEntityIDs[3];
    const before = { ...controllers.get(survivor).manualOrder.gotoPoint };

    scene.kill(first.memberEntityIDs[0]);
    scene.kill(first.targetEntityID);
    fcFleet.__testing.superviseDuel(frozenMs);

    assert.deepEqual(
      controllers.get(survivor).manualOrder.gotoPoint,
      before,
      "the fourth hull of the line keeps the slot it spawned with",
    );
  });
});

// Requirement five, re-tiered. `pickTarget` is the sniper line's call and
// nobody else's -- the melee wings pick their own nearest -- so the ladder is
// written for snipers: the enemy's back line first, because those are the hulls
// that can hurt ours from where they stand and the ones our own brawlers are
// least likely to already be on. Distance does not break the tier.
test("the call is an enemy sniper before an enemy brawler", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    second.memberEntityIDs.forEach((entityID, index) => {
      controllers.get(entityID).behaviorProfile = {
        fleetRole: index === 0 ? "brawler" : "sniper",
      };
    });
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const ourCentre = first.line.lineCenter;
    const [enemyBrawler, farSniper] = second.memberEntityIDs;
    // The enemy's one brawler sits nearer than any of its snipers, and still
    // does not get called.
    scene.getEntityByID(enemyBrawler).position = { x: ourCentre.x + 5_000, y: 0, z: ourCentre.z };
    for (const entityID of second.memberEntityIDs.slice(1)) {
      scene.getEntityByID(entityID).position = { x: ourCentre.x + 60_000, y: 0, z: ourCentre.z };
    }
    scene.getEntityByID(farSniper).position = { x: ourCentre.x + 20_000, y: 0, z: ourCentre.z };

    assert.equal(
      fcFleet.__testing.pickTarget(scene, first, second),
      farSniper,
      "snipers before brawlers, whatever the distance",
    );
  });
});

// The other half of requirement five: with the enemy's back line gone there is
// nothing left to focus but the brawlers, so the ladder drops a tier.
test("with the enemy snipers dead the call moves to the enemy's brawlers", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    second.memberEntityIDs.forEach((entityID, index) => {
      controllers.get(entityID).behaviorProfile = {
        fleetRole: index === 0 ? "brawler" : "sniper",
      };
    });
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const [enemyBrawler] = second.memberEntityIDs;
    for (const entityID of second.memberEntityIDs.slice(1)) scene.kill(entityID);
    second.memberEntityIDs = [enemyBrawler];

    assert.equal(
      fcFleet.__testing.pickTarget(scene, first, second),
      enemyBrawler,
      "the last tier before the enemy commander",
    );
  });
});

test("with the enemy brawlers dead the call moves to the enemy's line", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    setLineRoles(controllers, first, "sniper");
    setLineRoles(controllers, second, "sniper");
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const ourCentre = first.line.lineCenter;
    const [nearHull, farHull] = second.memberEntityIDs;
    scene.getEntityByID(nearHull).position = { x: ourCentre.x + 5_000, y: 0, z: ourCentre.z };
    scene.getEntityByID(farHull).position = { x: ourCentre.x + 60_000, y: 0, z: ourCentre.z };

    assert.equal(fcFleet.__testing.pickTarget(scene, first, second), nearHull);
  });
});

// The panel's "Ship spacing" box. Fighting stations are slots in a line the
// commander is not the centre of, so the box governs the form-up: hulls given
// one identical keep-at-range on their commander converge on one shell and
// spend the wait shouldering each other off it.
test("the panel's ship spacing sets the gap between form-up stations", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ stationStepMeters: 250 });
    const [first] = duelFleets();

    const ranges = first.memberEntityIDs.map(
      (entityID) => controllers.get(entityID).behaviorOverrides.idleAnchorOrbitDistanceMeters,
    );
    const base = fcFleet.ANCHOR_RANGE_METERS;
    assert.deepEqual(ranges, [base, base + 250, base + 500, base + 750, base + 1_000]);
  });
});

test("a spacing of zero puts the whole form-up back on one station", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel({ stationStepMeters: 0 });
    const [first] = duelFleets();

    for (const entityID of first.memberEntityIDs) {
      assert.equal(
        controllers.get(entityID).behaviorOverrides.idleAnchorOrbitDistanceMeters,
        fcFleet.ANCHOR_RANGE_METERS,
      );
    }
  });
});

// A commander dying used to end the fleet as a fleet: the call stopped, the
// formation dissolved and every survivor closed on whatever it could see, for
// the rest of the fight. Effort 2 makes leadership an election that reruns, so
// the fleet keeps fighting coherently through its leader's death -- one of the
// four things a watched fight has to show.
test("a fleet promotes a new commander when it loses the old one", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const oldFcEntityID = first.fcEntityID;
    scene.kill(oldFcEntityID);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.notEqual(first.fcEntityID, oldFcEntityID, "somebody took the fleet");
    assert.ok(
      first.memberEntityIDs.includes(first.fcEntityID),
      "the new commander came from the fleet's own hulls",
    );
    assert.ok(first.targetEntityID > 0, "the fleet is still calling a target");

    // Everybody else is still holding a station and still shooting the call.
    for (const entityID of first.memberEntityIDs) {
      if (entityID === first.fcEntityID) continue;
      const order = controllers.get(entityID).manualOrder;
      assert.equal(order.targetID, first.targetEntityID, "still on the fleet's call");
      assert.equal(
        order.movementAnchorID,
        undefined,
        "the fighting postures do not anchor on the commander",
      );
    }
  });
});

test("the promoted commander stops being ordered as a line hull", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    scene.kill(first.fcEntityID);
    fcFleet.__testing.superviseDuel(Date.now());

    // The flagship slot sits behind the last rank on the line's centre line,
    // further back than any slot a line hull holds. Its old slot is left as a
    // gap rather than re-dealt, which is the rule every other death follows.
    const flagship = controllers.get(first.fcEntityID).manualOrder;
    assert.ok(flagship.gotoPoint, "the commander flies a flagship slot");
    const target = scene.getEntityByID(flagship.targetID);
    assert.ok(
      pointGap(flagship.gotoPoint, target.position) >
        pointGap(
          controllers.get(
            first.memberEntityIDs.find((entityID) => entityID !== first.fcEntityID),
          ).manualOrder.gotoPoint,
          target.position,
        ),
      "the commander sits behind the line it used to stand in",
    );
  });
});

test("a dead call is replaced with one new target for the whole fleet", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const firstCall = first.targetEntityID;
    scene.kill(firstCall);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.ok(first.targetEntityID > 0);
    assert.notEqual(first.targetEntityID, firstCall);
    assert.notEqual(first.targetEntityID, second.fcEntityID);
    for (const entityID of first.memberEntityIDs) {
      const controller = controllers.get(entityID);
      assert.equal(
        Number(controller.manualOrder && controller.manualOrder.targetID),
        first.targetEntityID,
      );
    }
  });
});

test("the enemy FC is called only once it is the last enemy ship", () => {
  withStubbedWorld(({ scene }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    for (const entityID of [...second.memberEntityIDs]) scene.kill(entityID);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.equal(
      first.targetEntityID,
      second.fcEntityID,
      "with the line down, the commander is all that is left to shoot",
    );
  });
});

// Two fleets used to meet, pass through each other and turn around, over and
// over. The prop-mod band was the reason: light at orbit + 10 km, cut at
// orbit + 2.5 km, which two microwarpdriving fleets crossed in about two
// seconds while their controllers thought once a second. Each commander
// arrived at its orbit still boosted, at a speed whose turning circle was far
// wider than the orbit, so it flew straight through and out the far side --
// through zero at blaster ranges, which is the faceplant -- opened the range
// past the activate threshold and relit.
test("the commander cuts its drive far enough out to coast into its orbit", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const rangeMeters = first.engagementRangeMeters;
    const overrides = () => controllers.get(first.fcEntityID).behaviorOverrides;

    assert.ok(
      overrides().chasePropulsionDeactivateDistanceMeters >=
        rangeMeters + fcFleet.REPOSITION_PROP_DEACTIVATE_MARGIN_METERS,
      "the drive is out a long way before the hull reaches its orbit",
    );
    assert.ok(
      overrides().chasePropulsionActivateDistanceMeters >
        overrides().chasePropulsionDeactivateDistanceMeters +
          fcFleet.REPOSITION_PROP_DEACTIVATE_MARGIN_METERS - 1,
      "and the band is wide enough that a closing fleet cannot chatter across it",
    );

    // The cut has to scale with the drive, because a battleship on a 500MN
    // carries far more of the gap after it goes out than a frigate on a 5MN.
    const slowCut = overrides().chasePropulsionDeactivateDistanceMeters;
    const fc = scene.getEntityByID(first.fcEntityID);
    fc.maxVelocity = 2_000;
    fcFleet.__testing.superviseDuel(Date.now());

    assert.ok(
      overrides().chasePropulsionDeactivateDistanceMeters > slowCut,
      "a commander that got faster cuts its drive further out",
    );
    assert.equal(
      overrides().chasePropulsionDeactivateDistanceMeters,
      rangeMeters + 2_000 * fcFleet.REPOSITION_COAST_SECONDS,
      "six seconds of its own boosted pace",
    );
  });
});

test("the commander flies as its slowest member, and crawls for stragglers", () => {
  withStubbedWorld(({ scene }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const fc = scene.getEntityByID(first.fcEntityID);
    assert.equal(
      fc.maxVelocity,
      Math.min(LINE_SPEED, FC_SPEED),
      "in tow, the FC flies at the slower of its own and its slowest member's pace",
    );

    // Drag one member out past tow range: the FC slows to let it catch up.
    const straggler = scene.getEntityByID(first.memberEntityIDs[0]);
    straggler.position = {
      x: fc.position.x + fcFleet.TOW_RANGE_METERS + 5_000,
      y: fc.position.y,
      z: fc.position.z,
    };
    fcFleet.__testing.superviseDuel(Date.now());
    assert.ok(
      fc.maxVelocity < Math.min(LINE_SPEED, FC_SPEED) * 0.5,
      `a straggling fleet's FC crawls (got ${fc.maxVelocity})`,
    );
  });
});

// The clamp used to write the unboosted hull speed straight onto the entity
// every pass, which was fine only while the commander had no prop mod. Once it
// got a microwarpdrive, every pass overwrote the boost and the FC flew at hull
// speed with its drive lit -- and the whole fleet, anchored on it, with it.
test("the commander's speed clamp scales its microwarpdrive rather than erasing it", () => {
  withStubbedWorld(({ scene }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    const fc = scene.getEntityByID(first.fcEntityID);
    assert.equal(fc.maxVelocity, Math.min(LINE_SPEED, FC_SPEED));

    // The engine rebuilds maxVelocity from the fit whenever dogma refreshes,
    // and lighting the microwarpdrive is exactly that.
    const boosted = FC_SPEED * 6.1;
    fc.maxVelocity = boosted;
    fcFleet.__testing.superviseDuel(Date.now());
    assert.equal(
      fc.maxVelocity,
      boosted,
      "in tow with the line no slower than it, the FC keeps its whole boost",
    );

    // And the crawl is still a crawl -- a fraction of the boosted speed, not a
    // fraction of the hull's own.
    const straggler = scene.getEntityByID(first.memberEntityIDs[0]);
    straggler.position = {
      x: fc.position.x + fcFleet.TOW_RANGE_METERS + 5_000,
      y: fc.position.y,
      z: fc.position.z,
    };
    fcFleet.__testing.superviseDuel(Date.now());
    assert.ok(fc.maxVelocity < boosted * 0.5, `still crawls (got ${fc.maxVelocity})`);

    // Repeated passes must not compound the factor against its own output.
    const crawling = fc.maxVelocity;
    fcFleet.__testing.superviseDuel(Date.now());
    assert.equal(fc.maxVelocity, crawling, "the clamp is not applied to itself");
  });
});

test("a scattered fleet breaks off and re-forms on its commander", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());
    assert.equal(first.phase, fcFleet.PHASE.ENGAGED);

    const fc = scene.getEntityByID(first.fcEntityID);
    const runaway = scene.getEntityByID(first.memberEntityIDs[0]);
    runaway.position = {
      x: fc.position.x + fcFleet.REGROUP_RANGE_METERS + 10_000,
      y: fc.position.y,
      z: fc.position.z,
    };
    fcFleet.__testing.superviseDuel(Date.now());

    assert.equal(first.phase, fcFleet.PHASE.FORMING);
    const controller = controllers.get(first.memberEntityIDs[0]);
    assert.equal(controller.manualOrder, null, "re-forming ships drop their attack orders");
    assert.equal(controller.behaviorOverrides.idleAnchorOrbit, true);
  });
});

// What made a surviving commander sit unshot for minutes: its killers broke
// off to re-form the moment their last target died, stopped shooting, and gave
// it the whole forming timeout back.
test("a fleet does not break off to re-form when one enemy commander is left", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    fcFleet.__testing.superviseDuel(Date.now());

    // Scatter our own fleet past the regroup range and wipe the enemy line in
    // the same pass -- the exact shape of a fight that has just been decided.
    const fc = scene.getEntityByID(first.fcEntityID);
    scene.getEntityByID(first.memberEntityIDs[0]).position = {
      x: fc.position.x + fcFleet.REGROUP_RANGE_METERS + 10_000,
      y: fc.position.y,
      z: fc.position.z,
    };
    for (const entityID of [...second.memberEntityIDs]) scene.kill(entityID);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.equal(first.phase, fcFleet.PHASE.ENGAGED, "the mop-up is not a reason to re-form");
    assert.equal(first.targetEntityID, second.fcEntityID);
    for (const entityID of first.memberEntityIDs) {
      assert.equal(
        Number(controllers.get(entityID).manualOrder.targetID),
        second.fcEntityID,
        "every hull is on the last ship standing",
      );
    }
  });
});

test("a fleet still forming drops the formation to finish a lone commander", () => {
  withStubbedWorld(({ scene, controllers }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    // Deliberately not formed up: the line is scattered and would normally
    // wait out FORMING_TIMEOUT_MS before it was allowed to shoot anything.
    const fc = scene.getEntityByID(first.fcEntityID);
    scene.getEntityByID(first.memberEntityIDs[0]).position = {
      x: fc.position.x + fcFleet.TOW_RANGE_METERS + 20_000,
      y: fc.position.y,
      z: fc.position.z,
    };
    assert.equal(first.phase, fcFleet.PHASE.FORMING);
    assert.equal(fcFleet.__testing.isFormed(scene, first), false);

    for (const entityID of [...second.memberEntityIDs]) scene.kill(entityID);
    fcFleet.__testing.superviseDuel(Date.now());

    assert.equal(first.phase, fcFleet.PHASE.ENGAGED);
    assert.equal(first.targetEntityID, second.fcEntityID);
    assert.equal(
      Number(controllers.get(first.fcEntityID).manualOrder.targetID),
      second.fcEntityID,
    );
  });
});

test("a decided duel names its winner and clears the field after the wrap-up", () => {
  withStubbedWorld(({ scene }) => {
    spawnDuel();
    const [first, second] = duelFleets();
    formUp(scene, first);
    formUp(scene, second);
    const startMs = Date.now();
    fcFleet.__testing.superviseDuel(startMs);

    for (const entityID of [second.fcEntityID, ...second.memberEntityIDs]) {
      scene.kill(entityID);
    }
    fcFleet.__testing.superviseDuel(startMs + 1_000);

    const duel = fcFleet.__testing.getLiveDuel();
    assert.equal(duel.winnerKey, first.allianceKey);
    assert.ok(duel.endedAtMs > 0);
    assert.equal(first.phase, fcFleet.PHASE.FORMING, "the winners anchor back up");

    // The wrap-up timer, driven by the caller's clock rather than a sleep.
    fcFleet.__testing.superviseDuel(startMs + 1_000 + 61_000);
    assert.equal(fcFleet.__testing.getLiveDuel(), null, "the duel leaves the grid");
    assert.equal(fcFleet.describeFcDuel(), null);
  });
});

test("pressing the button again clears the last duel first", () => {
  withStubbedWorld(({ calls }) => {
    const first = spawnDuel();
    assert.equal(first.cleared, 0);
    const second = spawnDuel();
    const hullsPerDuel = 2 * (1 + fcFleet.FC_FLEET_LINE_SIZE);
    assert.equal(second.cleared, hullsPerDuel);
    assert.equal(calls.destroyed.length, hullsPerDuel);
  });
});

test("a refused second fleet takes the first one back with it", () => {
  withStubbedWorld(({ calls }) => {
    const realSpawn = npcService.spawnNpcBatchInSystem;
    let spawnIndex = 0;
    npcService.spawnNpcBatchInSystem = (systemID, options) => {
      spawnIndex += 1;
      // The third batch is the second fleet's FC.
      return realSpawn(systemID, spawnIndex === 3 ? { ...options, __refuse: true } : options);
    };

    const result = spawnDuel();
    assert.equal(result.success, false);
    assert.equal(
      calls.destroyed.length,
      1 + fcFleet.FC_FLEET_LINE_SIZE,
      "the first fleet does not stay on grid with nothing to fight",
    );
    assert.equal(fcFleet.__testing.getLiveDuel(), null);
  });
});

// The alliance war is off by default, so a duel with no war behind it is the
// ordinary case. Both sides still fly their authored FC doctrine; the only
// thing the war was contributing is registry ownership.
test("an FC duel stages with no war running at all", () => {
  withStubbedWorld(({ calls }) => {
    const result = fcFleet.spawnFcDuel(null, {
      systemID: 30000196,
      position: OBSERVER,
    });
    assert.equal(result.success, true, result.errorMsg);
    assert.equal(result.duel.fleets.length, 2);
    assert.notEqual(
      result.duel.fleets[0].allianceKey,
      result.duel.fleets[1].allianceKey,
      "one alliance on both sides would put the whole duel on one combat team",
    );
    for (const spawn of calls.spawns) {
      assert.equal(spawn.options.allianceIDOverride, 0);
      assert.equal(spawn.options.corporationIDOverride, 0);
    }
  });
});

test("no position, no duel", () => {
  withStubbedWorld(({ calls }) => {
    const result = fcFleet.spawnFcDuel(bootstrappedState(), { systemID: 30000196 });
    assert.equal(result.success, false);
    assert.equal(calls.spawns.length, 0);
  });
});

// The mixed-doctrine duel: Amarr against Caldari, and one fleet per class and
// role rather than one fleet per side. Each fleet gets a commander of its own
// class, lays its own line at its own range, and prefers the enemy fleet of its
// own class when it calls a target.

function spawnMixed(options = {}) {
  return fcFleet.spawnMixedDuel({
    systemID: 30000196,
    position: OBSERVER,
    ...options,
  });
}

function fleetsOnSide(sideIndex) {
  return fcFleet.__testing.getLiveDuel().fleets
    .filter((fleet) => fleet.sideIndex === sideIndex);
}

test("a mixed duel refuses a class or role it has no doctrine for, and spawns nothing (issue 639)", () => {
  withStubbedWorld(({ calls }) => {
    const unknownClass = spawnMixed({ sides: [{ battleship: { sniper: 2 } }, { dreadnought: { brawler: 5 }, battleship: { sniper: 2 } }] });
    assert.equal(unknownClass.success, false);
    assert.match(unknownClass.errorMsg, /dreadnought/);
    const unknownRole = spawnMixed({ sides: [{ battleship: { sniper: 2, hacker: 3 } }, { battleship: { sniper: 2 } }] });
    assert.equal(unknownRole.success, false);
    assert.match(unknownRole.errorMsg, /hacker/);
    assert.equal(calls.spawns.length, 0);
    // sibling: a zero amount for an unknown name is not an order, and a known order still works
    const zeroOnly = spawnMixed({ sides: [{ battleship: { sniper: 2, hacker: 0 } }, { battleship: { sniper: 2 } }] });
    assert.equal(zeroOnly.success, true);
  });
});

test("a mixed duel raises one fleet per class and role, each with its own FC", () => {
  withStubbedWorld(({ calls }) => {
    const result = spawnMixed({ shipClass: "battleship", lineHullsPerSide: 5 });
    assert.equal(result.success, true);
    // Two batches a side, and each batch is now an FC plus its line: four
    // spawn calls a side rather than three.
    assert.equal(calls.spawns.length, 8);
    const spawns = calls.spawns.map((entry) => entry.options);
    assert.deepEqual(
      spawns.map((options) => [options.profileID, options.amount]),
      [
        ["alliance_war_mixed_amarr_bs_fc", 1],
        ["alliance_war_mixed_amarr_bs_sniper", 3],
        ["alliance_war_mixed_amarr_bs_fc", 1],
        ["alliance_war_mixed_amarr_bs_brawler", 2],
        ["alliance_war_fc_rokh", 1],
        ["alliance_war_mixed_caldari_bs_sniper", 3],
        ["alliance_war_fc_rokh", 1],
        ["alliance_war_mixed_caldari_bs_brawler", 2],
      ],
      "a commander of its own class in front of every line",
    );

    const duel = fcFleet.__testing.getLiveDuel();
    assert.equal(duel.fleets.length, 4, "two fleets a side");
    assert.deepEqual(
      duel.fleets.map((fleet) => [fleet.sideIndex, fleet.shipClass, fleet.role]),
      [
        [0, "battleship", "sniper"],
        [0, "battleship", "brawler"],
        [1, "battleship", "sniper"],
        [1, "battleship", "brawler"],
      ],
    );
    assert.notEqual(
      fleetsOnSide(0)[0].allianceKey,
      fleetsOnSide(1)[0].allianceKey,
      "two sides on one team would shoot their own wingmen",
    );
    assert.equal(duel.kind, "Mixed doctrine duel");
  });
});

test("the cruiser doctrine flies the cruiser hulls and a cruiser commander", () => {
  withStubbedWorld(({ calls }) => {
    const result = spawnMixed({ shipClass: "cruiser", lineHullsPerSide: 2 });
    assert.equal(result.success, true);
    const spawns = calls.spawns.map((entry) => entry.options);
    assert.deepEqual(
      spawns.slice(0, 4).map((options) => [options.profileID, options.amount]),
      [
        ["alliance_war_mixed_amarr_cru_fc", 1],
        ["alliance_war_mixed_amarr_cru_sniper", 1],
        ["alliance_war_mixed_amarr_cru_fc", 1],
        ["alliance_war_mixed_amarr_cru_brawler", 1],
      ],
    );
  });
});

// The panel builds both sides by hand, so the two orders of battle are
// independent and a side can mix classes. The old symmetric hullsPerSide form
// above still works; these are the per-role counts.

test("each side flies the order of battle it was given, one fleet per batch", () => {
  withStubbedWorld(({ calls }) => {
    const result = spawnMixed({
      sides: [
        {
          battleship: { sniper: 5, brawler: 10 },
          cruiser: { sniper: 5, brawler: 0 },
        },
        {
          battleship: { sniper: 5, brawler: 0 },
          cruiser: { sniper: 0, brawler: 15 },
        },
      ],
    });
    assert.equal(result.success, true);

    const spawns = calls.spawns.map((entry) => entry.options);
    // Amarr brought three batches, so three fleets and three commanders --
    // every sniper batch before every brawler batch, heaviest class first.
    assert.deepEqual(
      spawns.slice(0, 6).map((options) => [options.profileID, options.amount]),
      [
        ["alliance_war_mixed_amarr_bs_fc", 1],
        ["alliance_war_mixed_amarr_bs_sniper", 5],
        ["alliance_war_mixed_amarr_cru_fc", 1],
        ["alliance_war_mixed_amarr_cru_sniper", 5],
        ["alliance_war_mixed_amarr_bs_fc", 1],
        ["alliance_war_mixed_amarr_bs_brawler", 10],
      ],
    );
    // Caldari brought no battleship brawlers, so that fleet is absent rather
    // than raised empty.
    assert.deepEqual(
      spawns.slice(6).map((options) => [options.profileID, options.amount]),
      [
        ["alliance_war_fc_rokh", 1],
        ["alliance_war_mixed_caldari_bs_sniper", 5],
        ["alliance_war_fc_moa", 1],
        ["alliance_war_mixed_caldari_cru_brawler", 15],
      ],
    );

    assert.equal(fleetsOnSide(0).length, 3);
    assert.equal(fleetsOnSide(1).length, 2);
    // Twenty hulls a side, still -- the cap counts line hulls, and they are
    // spread across the fleets rather than pooled in one.
    for (const sideIndex of [0, 1]) {
      const hulls = fleetsOnSide(sideIndex)
        .reduce((total, fleet) => total + fleet.memberEntityIDs.length, 0);
      assert.equal(hulls, 20, `side ${sideIndex} fielded 20 line hulls`);
    }
    assert.deepEqual(
      fleetsOnSide(1).map((fleet) => fleet.compositionText),
      ["5 battleship snipers", "15 cruiser brawlers"],
    );
  });
});

// Each fleet's seeds are dealt over its own size rather than the whole side's.
// Under one fleet a side the orbit-plane spread was a spherical-Fibonacci deal
// across every hull the side brought, which spread four separate formations'
// planes as though they were one formation.
test("a fleet's doctrine seeds are dealt over its own hull count", () => {
  withStubbedWorld(() => {
    const result = spawnMixed({
      sides: [
        { battleship: { sniper: 3, brawler: 7 } },
        { battleship: { sniper: 3, brawler: 7 } },
      ],
    });
    assert.equal(result.success, true);

    for (const fleet of fcFleet.__testing.getLiveDuel().fleets) {
      const seeds = Object.values(fleet.doctrineSeeds);
      assert.equal(seeds.length, fleet.memberEntityIDs.length);
      for (const seed of seeds) {
        assert.equal(
          seed.batchTotal,
          fleet.memberEntityIDs.length,
          `${fleet.label}: seeded over its own fleet, not the side`,
        );
      }
    }
  });
});

// "Targets their own ship class where possible": a fleet's opposite number is
// the enemy fleet most like it, and class beats role.
test("a fleet pairs off against the enemy fleet of its own class and role", () => {
  withStubbedWorld(({ scene }) => {
    spawnMixed({
      sides: [
        { battleship: { sniper: 2, brawler: 2 }, cruiser: { sniper: 2, brawler: 2 } },
        { battleship: { sniper: 2, brawler: 2 }, cruiser: { sniper: 2, brawler: 2 } },
      ],
    });
    const duel = fcFleet.__testing.getLiveDuel();
    assert.equal(duel.fleets.length, 8, "four fleets a side");

    for (const fleet of duel.fleets) {
      const enemy = fcFleet.__testing.resolveOpposingFleet(scene, duel, fleet);
      assert.ok(enemy, `${fleet.label} has an opposite number`);
      assert.notEqual(enemy.sideIndex, fleet.sideIndex, "and it is on the other side");
      assert.equal(enemy.shipClass, fleet.shipClass, "same class");
      assert.equal(enemy.role, fleet.role, "same role");
    }
  });
});

test("with its own class and role gone, a fleet takes its own class first", () => {
  withStubbedWorld(({ scene }) => {
    spawnMixed({
      sides: [
        { battleship: { sniper: 2 } },
        { battleship: { brawler: 2 }, cruiser: { sniper: 2 } },
      ],
    });
    const duel = fcFleet.__testing.getLiveDuel();
    const [ourSnipers] = fleetsOnSide(0);

    const enemy = fcFleet.__testing.resolveOpposingFleet(scene, duel, ourSnipers);
    assert.equal(
      enemy.shipClass,
      "battleship",
      "their battleship brawlers beat their cruiser snipers",
    );
    assert.equal(enemy.role, "brawler");
  });
});

test("a side is beaten only when every fleet on it is gone", () => {
  withStubbedWorld(({ scene }) => {
    spawnMixed({
      sides: [
        { battleship: { sniper: 2 }, cruiser: { brawler: 2 } },
        { battleship: { sniper: 2 } },
      ],
    });
    const duel = fcFleet.__testing.getLiveDuel();
    const [ourSnipers, ourBrawlers] = fleetsOnSide(0);

    // The first of our two fleets is wiped out. That is not a defeat.
    for (const entityID of [ourSnipers.fcEntityID, ...ourSnipers.memberEntityIDs]) {
      scene.kill(entityID);
    }
    fcFleet.__testing.superviseDuel(Date.now());
    assert.equal(duel.endedAtMs, 0, "one fleet down is not a side down");

    // The second one too, and now it is.
    for (const entityID of [ourBrawlers.fcEntityID, ...ourBrawlers.memberEntityIDs]) {
      scene.kill(entityID);
    }
    fcFleet.__testing.superviseDuel(Date.now());
    assert.ok(duel.endedAtMs > 0, "both fleets down ends it");
    assert.equal(duel.winnerKey, fleetsOnSide(1)[0].allianceKey);
  });
});

test("an empty side is refused before anything is spawned or cleared", () => {
  withStubbedWorld(({ calls }) => {
    // Something already on grid, so a refusal has a duel to protect.
    assert.equal(spawnMixed({ shipClass: "battleship", lineHullsPerSide: 2 }).success, true);
    const before = calls.spawns.length;

    const result = spawnMixed({
      sides: [{ battleship: { sniper: 3 } }, { cruiser: { brawler: 0 } }],
    });
    assert.equal(result.success, false);
    assert.match(result.errorMsg, /Caldari has no hulls/);
    assert.equal(calls.spawns.length, before, "a refused order spawns nothing");
    assert.equal(calls.destroyed.length, 0, "and does not clear the fight already up");
    assert.ok(fcFleet.__testing.getLiveDuel(), "the last duel is still live");
  });
});

test("a side is capped rather than trusted", () => {
  withStubbedWorld(({ calls }) => {
    const cap = fcFleet.MAX_MIXED_HULLS_PER_SIDE;
    const result = spawnMixed({
      sides: [
        { battleship: { sniper: cap + 50, brawler: 10 } },
        { battleship: { brawler: 1 } },
      ],
    });
    assert.equal(result.success, true);
    const line = calls.spawns
      .map((entry) => entry.options)
      .filter((options) => options.profileID.includes("amarr_bs"));
    // The snipers take the whole cap and the brawlers are cut to nothing.
    assert.deepEqual(line.map((options) => options.amount), [1, cap]);
    assert.equal(fcFleet.__testing.getLiveDuel().fleets[0].memberEntityIDs.length, cap);
  });
});

test("the mixed doctrine is only authored for battleships and cruisers", () => {
  withStubbedWorld(({ calls }) => {
    const result = spawnMixed({ shipClass: "dreadnought" });
    assert.equal(result.success, false);
    assert.equal(calls.spawns.length, 0);
  });
});

// The mixed duel is the demonstration the whole doctrine exists for: on one
// grid, a sniper fleet holding a line while a brawler fleet closes, each flying
// a different kind of order under a commander of its own.
//
// Stage the roles the way real fits would read: the fake hulls carry no guns, so
// the doctrine defaults every one of them to brawler.
function stageSplitDuel({ scene, controllers }, options = {}) {
  spawnMixed({ shipClass: "battleship", lineHullsPerSide: 4, ...options });
  const fleets = duelFleets();
  for (const fleet of fleets) {
    setLineRoles(controllers, fleet, fleet.role);
    formUp(scene, fleet);
  }
  return fleets;
}

test("a sniper fleet holds a line while the brawler fleet beside it closes", () => {
  withStubbedWorld((world) => {
    const { controllers } = world;
    const fleets = stageSplitDuel(world);
    const [ourSnipers, ourBrawlers, theirSnipers, theirBrawlers] = fleets;
    fcFleet.__testing.superviseDuel(Date.now());

    assert.equal(ourSnipers.role, "sniper");
    assert.equal(ourBrawlers.role, "brawler");
    assert.equal(ourSnipers.phase, fcFleet.PHASE.ENGAGED);

    // The sniper fleet holds slots in a line, guns on its own commander's call.
    for (const entityID of ourSnipers.memberEntityIDs) {
      const order = controllers.get(entityID).manualOrder;
      assert.equal(order.movementMode, "goto", "a sniper holds a slot in the line");
      assert.ok(order.gotoPoint);
      assert.equal(Number(order.targetID), ourSnipers.targetEntityID, "guns on the call");
      assert.ok(!order.movementAnchorID, "nothing holds station on the commander");
    }
    // Its call is the enemy's sniper fleet -- its own class and its own role.
    assert.ok(
      theirSnipers.memberEntityIDs.includes(ourSnipers.targetEntityID),
      "a sniper line calls the enemy's sniper line",
    );

    // The brawler fleet fights its own wing's pick out of the enemy's brawlers.
    for (const entityID of ourBrawlers.memberEntityIDs) {
      const order = controllers.get(entityID).manualOrder;
      assert.ok(
        theirBrawlers.memberEntityIDs.includes(Number(order.targetID)),
        "a brawler shoots what its wing chose from its own opposite number",
      );
      assert.ok(!order.movementAnchorID, "nothing holds station on the commander");
    }
  });
});

test("each fleet lays its own line at its own range", () => {
  withStubbedWorld((world) => {
    const fleets = stageSplitDuel(world);
    // Snipers reach four times as far as brawlers, so the two fleets on one
    // side must not end up sharing a separation.
    fcFleet.__testing.setEquipmentResolver(() => ({
      getNpcWeaponModules: (entity) => [{ itemID: entity.itemID }],
      buildNpcWeaponModuleSnapshot: (entity) => ({
        optimalRange: entity.slimName && String(entity.slimName).includes("Sniper")
          ? 60_000
          : 15_000,
      }),
      estimateNpcWeaponEffectiveRange: () => 60_000,
    }));
    fcFleet.__testing.superviseDuel(Date.now());

    for (const fleet of fleets) {
      assert.ok(fleet.line, `${fleet.label} laid a line of its own`);
      assert.ok(fleet.engagementRangeMeters > 0, `${fleet.label} measured its own range`);
    }
    const [ourSnipers, ourBrawlers] = fleets;
    assert.notDeepEqual(
      ourSnipers.line.lineCenter,
      ourBrawlers.line.lineCenter,
      "two fleets on one side are two addresses",
    );
  });
});

// ---------------------------------------------------------------------------
// Heavy brawlers
// ---------------------------------------------------------------------------
//
// Battleship brawlers were the part of the demonstration that did not work: an
// Abaddon told to orbit a Raven flew down one wire with seven others, arrived
// nose-on and ground there. For one revision they held a second battle line -- a
// "van" -- instead. That is gone: the two real causes were the engine's
// straight-line close, which the fanned approach fixes, and a hull arriving
// still boosted, which is what the agility-scaled prop-mod cut below fixes. So a
// battleship brawls like every other brawler.

const GROUP_BATTLESHIP = 27;

// A battleship brawler fleet against a battleship brawler fleet, so every hull
// on grid is heavy and nothing here can pass by accident on a light one.
function stagedHeavyBrawl({ scene, controllers }, options = {}) {
  spawnMixed({
    sides: [
      { battleship: { brawler: 4 } },
      { battleship: { brawler: 4 } },
    ],
    ...options,
  });
  const fleets = duelFleets();
  for (const fleet of fleets) {
    setLineRoles(controllers, fleet, "brawler");
    for (const entityID of fleet.memberEntityIDs) {
      scene.getEntityByID(entityID).groupID = GROUP_BATTLESHIP;
    }
    formUp(scene, fleet);
  }
  // Ranges are read off live guns and these hulls have none. Give both sides a
  // readable fit at roughly a battleship blaster's reach.
  fcFleet.__testing.setEquipmentResolver(() => ({
    getNpcWeaponModules: (entity) => [{ itemID: entity.itemID }],
    buildNpcWeaponModuleSnapshot: () => ({ optimalRange: 12_000 }),
    estimateNpcWeaponEffectiveRange: () => 12_000,
  }));
  fcFleet.__testing.superviseDuel(Date.now());
  return fleets;
}

test("a heavy brawler orbits its wing's target rather than holding a slot", () => {
  withStubbedWorld((world) => {
    const { controllers } = world;
    const [ours, theirs] = stagedHeavyBrawl(world);

    assert.equal(ours.roster.brawlerIDs.length, 4, "every hull is a brawler");
    assert.equal(ours.roster.sniperIDs.length, 0, "and none of them holds the line");
    assert.ok(ours.roster.wings.length > 0, "they are cut into wings");
    assert.equal(ours.van, undefined, "there is no van to hold");

    for (const entityID of ours.roster.brawlerIDs) {
      const order = controllers.get(entityID).manualOrder;
      assert.ok(
        theirs.memberEntityIDs.includes(Number(order.targetID)),
        "shooting what its wing chose, not the fleet's call",
      );
      assert.ok(
        ours.roster.wingIndexByEntityID[entityID] !== undefined,
        "every brawler belongs to a wing",
      );
    }
  });
});

// The cut that makes the orbit survivable. A hull coasts `speed x tau` metres
// after its drive goes out, so the drive has to be out that far from the
// station -- and tau is the hull's own, which is what separates a battleship
// from a frigate. The old fixed 8 km floor was most of a battleship's coast
// short, which is how one arrived at four times orbital speed.
test("the prop-mod cut scales with the hull's own agility", () => {
  const { repositionPropRanges } = fcFleet.__testing;
  const rangeMeters = 8_000;
  const boosted = 1_200;

  const frigate = repositionPropRanges(rangeMeters, boosted, 3);
  const battleship = repositionPropRanges(rangeMeters, boosted, 10);

  assert.ok(
    battleship.deactivateMeters > frigate.deactivateMeters,
    `a heavier hull cuts earlier (${battleship.deactivateMeters} vs ` +
    `${frigate.deactivateMeters})`,
  );
  assert.equal(
    battleship.deactivateMeters,
    rangeMeters + (boosted * 10),
    "and the cut is exactly its own coasting distance",
  );
  // The frigate's coast is shorter than the fixed floor, so the floor holds it.
  // That is the floor doing its job rather than the agility being ignored.
  assert.equal(
    frigate.deactivateMeters,
    rangeMeters + fcFleet.REPOSITION_PROP_DEACTIVATE_MARGIN_METERS,
    "a light hull never cuts closer than the floor",
  );
  // The band never collapses, however fast the hull.
  assert.ok(
    battleship.activateMeters >= battleship.deactivateMeters +
      fcFleet.REPOSITION_PROP_DEACTIVATE_MARGIN_METERS,
    "the drive cannot chatter across a single threshold",
  );
  // No agility on the entity falls back to the flat coast rather than to zero.
  assert.equal(
    repositionPropRanges(rangeMeters, 2_000, 0).deactivateMeters,
    rangeMeters + (2_000 * fcFleet.REPOSITION_COAST_SECONDS),
    "an unreadable hull still coasts",
  );
});

// The reason the cut used to be wrong in practice even though the formula was
// right: orders go out before anything has lit a drive, so the first pass reads
// the unboosted speed and the floor wins. Nothing rewrote it afterwards.
test("a brawler's thresholds are rewritten once its drive is lit", () => {
  withStubbedWorld((world) => {
    const { scene, controllers } = world;
    const [first] = stagedHeavyBrawl(world);
    const brawler = first.roster.brawlerIDs[0];

    const before = controllers.get(brawler).behaviorOverrides
      .chasePropulsionDeactivateDistanceMeters;

    // The drive comes up: dogma refreshes, and a battleship on a 500MN goes
    // from about 90 m/s to about 1,200. Its coast is 12 km at that speed, well
    // past the 8 km floor the first pass wrote.
    const entity = scene.getEntityByID(brawler);
    entity.agilitySeconds = 10;
    entity.maxVelocity = 1_200;
    fcFleet.__testing.superviseDuel(Date.now());

    const after = controllers.get(brawler).behaviorOverrides
      .chasePropulsionDeactivateDistanceMeters;
    assert.ok(
      after > before,
      `the cut moved out with the drive (${before} -> ${after})`,
    );
  });
});

// The cruise is a triangle wave whose period is 4 x leg / speed, so two fleets
// that each feed it their own slowest hull run different periods and slide out
// of phase within a leg -- which is what stopped the two lines looking
// parallel. Both supervisors have to compute the same number.
test("both fleets sail at the same speed even when their hulls differ", () => {
  withStubbedWorld((world) => {
    const { scene } = world;
    // Sniper fleets, because the cruise is the battle line's and a pure brawler
    // fleet has no line to sail.
    const fleets = stageSplitDuel(world);
    fcFleet.__testing.superviseDuel(Date.now());
    const [ourSnipers, , theirSnipers] = fleets;
    assert.ok(ourSnipers.roster.sniperIDs.length > 0, "there is a line to sail");

    // Make one fleet's line genuinely slower than the other's.
    for (const entityID of ourSnipers.roster.sniperIDs) {
      ourSnipers.baseSpeeds[entityID] = 80;
    }
    for (const entityID of theirSnipers.roster.sniperIDs) {
      theirSnipers.baseSpeeds[entityID] = 140;
    }

    const ours = fcFleet.__testing.lineCruiseSpeedMetersPerSecond(
      scene,
      ourSnipers,
      theirSnipers,
    );
    const theirs = fcFleet.__testing.lineCruiseSpeedMetersPerSecond(
      scene,
      theirSnipers,
      ourSnipers,
    );
    assert.equal(ours, theirs, "one grid, one cruise speed");
    assert.ok(ours > 0, "and it is a speed, not a standstill");
  });
});

// ---------------------------------------------------------------------------
// Effort 2: tackle and logi wired into the supervisor
// ---------------------------------------------------------------------------
//
// The pure parts are unit tested on their own -- fleetTackleClaims,
// fleetLogiTargeting, fleetLeadership. What those cannot show is that the
// supervisor actually reads them: a claim nobody posts as an order is a claim
// no ship flies, and a rep target that never reaches the order channel leaves
// logi doing exactly what they did before.

function stageRoleDuel(world, sides) {
  const { scene, controllers } = world;
  spawnMixed({ sides });
  const fleets = duelFleets();
  for (const fleet of fleets) {
    // No fake `fleetRole` here on purpose. These fleets read their roles the
    // way a live one does -- off the profile each hull spawned from, through
    // the catalog's declared intent -- which is the wiring under test.
    formUp(scene, fleet);
  }
  return { fleets, controllers, scene };
}

test("a tackle fleet spreads its hulls across the enemy rather than piling on the call", () => {
  withStubbedWorld((world) => {
    const { fleets, controllers } = stageRoleDuel(world, [
      { frigate: { tackle: 3 } },
      { battleship: { sniper: 4 } },
    ]);
    fcFleet.__testing.superviseDuel(Date.now());

    const tacklers = fleets.find((fleet) => fleet.role === "tackle");
    assert.ok(tacklers, "a tackle fleet was raised");
    assert.deepEqual(
      tacklers.memberEntityIDs.map((entityID) => fcFleet.__testing.rosterStation(tacklers, entityID)),
      ["tackle", "tackle", "tackle"],
      "every hull of it reads as tackle off its own doctrine",
    );

    const claimed = tacklers.memberEntityIDs
      .map((entityID) => controllers.get(entityID).manualOrder.targetID);
    assert.equal(new Set(claimed).size, 3, `three tacklers on ${claimed.join(", ")}`);
    // One of them holds the fleet's own call -- the primary is covered first --
    // and none of them is holding the enemy commander, which is protected until
    // it is the last hull standing.
    assert.ok(claimed.includes(tacklers.targetEntityID), "the primary is pinned");
    const enemy = fleets.find((fleet) => fleet.sideIndex !== tacklers.sideIndex);
    assert.ok(!claimed.includes(enemy.fcEntityID), "the enemy commander is not tackled early");
  });
});

test("logi are told to rep the friendly the enemy is shooting", () => {
  withStubbedWorld((world) => {
    const { fleets, controllers, scene } = stageRoleDuel(world, [
      { cruiser: { logi: 2, sniper: 2 } },
      { battleship: { sniper: 4 } },
    ]);
    fcFleet.__testing.superviseDuel(Date.now());

    const logi = fleets.find((fleet) => fleet.role === "logi");
    const enemy = fleets.find((fleet) => fleet.sideIndex !== logi.sideIndex);
    assert.ok(logi && enemy, "a logi fleet and something shooting at it");

    // Hurt the hull the enemy called, and hurt somebody else worse. The
    // grid-wide need sweep would pick the second one; reading the call picks
    // the first, which is the whole change.
    const shot = scene.getEntityByID(enemy.targetEntityID);
    assert.ok(shot, "the enemy is calling one of ours");
    shot.conditionState = { shieldCharge: 0.6 };
    const bystander = logi.memberEntityIDs.find((entityID) => entityID !== enemy.targetEntityID);
    scene.getEntityByID(bystander).conditionState = { shieldCharge: 0.1 };

    fcFleet.__testing.superviseDuel(Date.now());

    for (const entityID of logi.memberEntityIDs) {
      assert.equal(
        controllers.get(entityID).manualOrder.assistTargetID,
        enemy.targetEntityID,
        "reps follow the enemy's primary, not the worst health bar on the grid",
      );
    }
  });
});

// What the first fight with all four roles in it showed, and what was changed
// because of it. Three separate defects, all of them the same shape: a role that
// had nothing to compare hulls with spent itself on whatever geometry put in
// front of it.

test("tacklers point the enemy's line, not the enemy's tacklers", () => {
  withStubbedWorld((world) => {
    const { fleets, controllers } = stageRoleDuel(world, [
      { frigate: { tackle: 3 } },
      { battleship: { sniper: 3 }, frigate: { tackle: 3 } },
    ]);
    fcFleet.__testing.superviseDuel(Date.now());

    const tacklers = fleets.find((fleet) => fleet.sideIndex === 0);
    const theirSnipers = fleets.find(
      (fleet) => fleet.sideIndex === 1 && fleet.role === "sniper",
    );
    const theirTackle = fleets.find(
      (fleet) => fleet.sideIndex === 1 && fleet.role === "tackle",
    );

    const claimed = tacklers.memberEntityIDs
      .map((entityID) => Number(controllers.get(entityID).manualOrder.targetID));
    for (const entityID of claimed) {
      assert.ok(
        theirSnipers.memberEntityIDs.includes(entityID),
        `${entityID} is one of their snipers`,
      );
      assert.ok(
        !theirTackle.memberEntityIDs.includes(entityID),
        "no point is spent on an enemy frigate",
      );
    }
    assert.equal(new Set(claimed).size, 3, `still spread: ${claimed.join(", ")}`);
  });
});

test("a tackle fleet flies at the enemy's logi before the enemy's line", () => {
  withStubbedWorld((world) => {
    const { scene, fleets } = stageRoleDuel(world, [
      { frigate: { tackle: 2 } },
      { battleship: { sniper: 3 }, cruiser: { logi: 2 } },
    ]);
    const duel = fcFleet.__testing.getLiveDuel();
    const tacklers = fleets.find((fleet) => fleet.sideIndex === 0);

    const enemy = fcFleet.__testing.resolveOpposingFleet(scene, duel, tacklers);
    assert.equal(enemy.role, "logi", "their rep wing is what points are worth spending on");
  });
});

test("nobody's opposite number is the enemy's tackle while anything else stands", () => {
  withStubbedWorld((world) => {
    const { scene, fleets } = stageRoleDuel(world, [
      { battleship: { sniper: 2 } },
      { battleship: { sniper: 2 }, frigate: { tackle: 2 } },
    ]);
    const duel = fcFleet.__testing.getLiveDuel();
    const ourSnipers = fleets.find((fleet) => fleet.sideIndex === 0);
    const theirTackle = fleets.find(
      (fleet) => fleet.sideIndex === 1 && fleet.role === "tackle",
    );

    assert.notEqual(
      fcFleet.__testing.resolveOpposingFleet(scene, duel, ourSnipers),
      theirTackle,
      "a battleship line does not spend the fight shooting frigates",
    );

    // Their tackle is all that is left, so it is fought like anything else --
    // otherwise a side could not be finished off.
    for (const entityID of fleets.find(
      (fleet) => fleet.sideIndex === 1 && fleet.role === "sniper",
    ).memberEntityIDs) {
      scene.kill(entityID);
    }
    scene.kill(fleets.find(
      (fleet) => fleet.sideIndex === 1 && fleet.role === "sniper",
    ).fcEntityID);
    assert.equal(
      fcFleet.__testing.resolveOpposingFleet(scene, duel, ourSnipers),
      theirTackle,
    );
  });
});

// #9: an enemy tackle fleet used to take no fire at all until every other fleet of its side was dead -- twenty
// frigates flew free through an eight-minute fight. Now exactly one friendly line fleet hunts each of them.
const aliveEnemyTackle = (scene, fleets, sideIndex) => fleets.filter((fleet) => fleet.sideIndex === sideIndex &&
  fleet.role === "tackle");

test("one friendly line fleet hunts the enemy's tackle while the rest keep the main fight", () => {
  withStubbedWorld((world) => {
    const { scene, fleets } = stageRoleDuel(world, [
      { battleship: { sniper: 2 }, cruiser: { brawler: 2 } },
      { battleship: { sniper: 2 }, frigate: { tackle: 2 } },
    ]);
    const duel = fcFleet.__testing.getLiveDuel();
    const [theirTackle] = aliveEnemyTackle(scene, fleets, 1);
    const ourSnipers = fleets.find((fleet) => fleet.sideIndex === 0 && fleet.role === "sniper");
    const ourBrawlers = fleets.find((fleet) => fleet.sideIndex === 0 && fleet.role === "brawler");

    assert.equal(fcFleet.__testing.resolveOpposingFleet(scene, duel, ourBrawlers), theirTackle,
      "the lightest line fleet is the hunter");
    assert.notEqual(fcFleet.__testing.resolveOpposingFleet(scene, duel, ourSnipers), theirTackle,
      "the heavy line keeps the main fight");
    // Same answer on every pass: nothing about distance or order of asking moves the hunter.
    for (let pass = 0; pass < 3; pass += 1) {
      assert.equal(fcFleet.__testing.resolveOpposingFleet(scene, duel, ourBrawlers), theirTackle);
    }
  });
});

test("a side with a single line fleet never sends it after the tackle, and the hunt ends with the tackle", () => {
  withStubbedWorld((world) => {
    const { scene, fleets } = stageRoleDuel(world, [
      { battleship: { sniper: 2 } },
      { battleship: { sniper: 2 }, frigate: { tackle: 2 } },
    ]);
    const duel = fcFleet.__testing.getLiveDuel();
    const [theirTackle] = aliveEnemyTackle(scene, fleets, 1);
    const [onlyLine] = fleets.filter((fleet) => fleet.sideIndex === 0);
    assert.notEqual(fcFleet.__testing.resolveOpposingFleet(scene, duel, onlyLine), theirTackle,
      "the only line fleet of a side stays on the main fight");
  });
  withStubbedWorld((world) => {
    const { scene, fleets } = stageRoleDuel(world, [
      { battleship: { sniper: 2 }, cruiser: { brawler: 2 } },
      { battleship: { sniper: 2 }, frigate: { tackle: 2 } },
    ]);
    const duel = fcFleet.__testing.getLiveDuel();
    const [theirTackle] = aliveEnemyTackle(scene, fleets, 1);
    const ourBrawlers = fleets.find((fleet) => fleet.sideIndex === 0 && fleet.role === "brawler");
    assert.equal(fcFleet.__testing.resolveOpposingFleet(scene, duel, ourBrawlers), theirTackle);
    for (const entityID of theirTackle.memberEntityIDs) scene.kill(entityID);
    scene.kill(theirTackle.fcEntityID);
    assert.notEqual(fcFleet.__testing.resolveOpposingFleet(scene, duel, ourBrawlers), theirTackle,
      "a dead tackle fleet is nobody's opposite number");
    assert.ok(fcFleet.__testing.resolveOpposingFleet(scene, duel, ourBrawlers), "the hunter has its normal opposite number again");
  });
});

test("the line the logi stand behind is never the one sent after the tackle", () => {
  withStubbedWorld((world) => {
    const { scene, fleets } = stageRoleDuel(world, [
      { battleship: { brawler: 2 }, cruiser: { sniper: 2 } },
      { battleship: { sniper: 2 }, frigate: { tackle: 2 } },
    ]);
    const duel = fcFleet.__testing.getLiveDuel();
    const [theirTackle] = aliveEnemyTackle(scene, fleets, 1);
    const heavyBrawlers = fleets.find((fleet) => fleet.sideIndex === 0 && fleet.shipClass === "battleship");
    const lightSnipers = fleets.find((fleet) => fleet.sideIndex === 0 && fleet.role === "sniper");
    assert.equal(fcFleet.__testing.resolveOpposingFleet(scene, duel, heavyBrawlers), theirTackle);
    assert.notEqual(fcFleet.__testing.resolveOpposingFleet(scene, duel, lightSnipers), theirTackle,
      "the only sniper line is the logi's anchor and stays on the main fight");
  });
});

test("each enemy tackle fleet gets its own hunter and one line fleet is always left on the main fight", () => {
  withStubbedWorld((world) => {
    const { scene, fleets } = stageRoleDuel(world, [
      { battleship: { sniper: 2, brawler: 2 }, cruiser: { brawler: 2 } },
      { battleship: { sniper: 2 }, frigate: { tackle: 2 } },
    ]);
    const duel = fcFleet.__testing.getLiveDuel();
    // The catalog stages tackle as frigates only, so the second tackle fleet is a copy of the first on the same hulls.
    duel.fleets.push({ ...aliveEnemyTackle(scene, fleets, 1)[0], label: "second tackle" });
    const tackles = aliveEnemyTackle(scene, duel.fleets, 1);
    assert.equal(tackles.length, 2);
    const ours = fleets.filter((fleet) => fleet.sideIndex === 0);
    const hunting = ours.filter((fleet) => tackles.includes(fcFleet.__testing.resolveOpposingFleet(scene, duel, fleet)));
    assert.equal(hunting.length, 2, "two tackle fleets, two hunters");
    assert.equal(new Set(hunting.map((fleet) => fcFleet.__testing.resolveOpposingFleet(scene, duel, fleet))).size, 2,
      "and not the same one twice");
    assert.ok(ours.length - hunting.length >= 1, "a line fleet is left on the main fight");
  });
});

test("the reps go to the hull worth most, not the hull furthest down", () => {
  withStubbedWorld((world) => {
    const { fleets, controllers, scene } = stageRoleDuel(world, [
      { battleship: { sniper: 3 }, cruiser: { logi: 2 }, frigate: { tackle: 2 } },
      { battleship: { sniper: 3 } },
    ]);
    fcFleet.__testing.superviseDuel(Date.now());

    const logi = fleets.find((fleet) => fleet.sideIndex === 0 && fleet.role === "logi");
    const ourSnipers = fleets.find(
      (fleet) => fleet.sideIndex === 0 && fleet.role === "sniper",
    );
    const ourTackle = fleets.find(
      (fleet) => fleet.sideIndex === 0 && fleet.role === "tackle",
    );

    // A tackle frigate two thirds gone, and a battleship of the line a third
    // gone. The old sweep repped the frigate; the frigate is worth a third of
    // the battleship.
    const frigate = ourTackle.memberEntityIDs[0];
    const battleship = ourSnipers.memberEntityIDs[0];
    scene.getEntityByID(frigate).conditionState = { shieldCharge: 0.35 };
    scene.getEntityByID(battleship).conditionState = { shieldCharge: 0.65 };

    fcFleet.__testing.superviseDuel(Date.now());

    for (const entityID of logi.memberEntityIDs) {
      assert.equal(
        Number(controllers.get(entityID).manualOrder.assistTargetID),
        battleship,
        "the line is held up before the frigate that flew off to point something",
      );
    }
  });
});

test("a logi fleet stands behind its own sniper line, not opposite the enemy's logi", () => {
  withStubbedWorld((world) => {
    const { fleets, controllers, scene } = stageRoleDuel(world, [
      { battleship: { sniper: 4 }, cruiser: { logi: 2 } },
      { battleship: { sniper: 4 }, cruiser: { logi: 2 } },
    ]);
    fcFleet.__testing.superviseDuel(Date.now());

    const ourSnipers = fleets.find(
      (fleet) => fleet.sideIndex === 0 && fleet.role === "sniper",
    );
    const ourLogi = fleets.find((fleet) => fleet.sideIndex === 0 && fleet.role === "logi");
    const theirLogi = fleets.find((fleet) => fleet.sideIndex === 1 && fleet.role === "logi");

    assert.equal(fcFleet.__testing.isSupportFleet(ourLogi), true, "a fleet with no line of its own");
    assert.equal(
      fcFleet.__testing.resolveLineAnchor(scene, fcFleet.__testing.getLiveDuel(), ourLogi),
      ourSnipers,
      "and the line it stands behind is its own side's",
    );
    assert.deepEqual(
      ourLogi.line.lineCenter,
      ourSnipers.line.lineCenter,
      "it holds the sniper line's address rather than one of its own",
    );

    // Every rep hull, and the rep fleet's commander, sit further from the enemy
    // than the line they follow -- which is the whole request: behind the
    // snipers, not out in front of them trading positions with the enemy's logi.
    const enemyCenter = ourSnipers.line.enemyCenter;
    const frontRank = Math.min(...ourSnipers.memberEntityIDs.map((entityID) => (
      pointGap(controllers.get(entityID).manualOrder.gotoPoint, enemyCenter)
    )));
    for (const entityID of [...ourLogi.memberEntityIDs, ourLogi.fcEntityID]) {
      const point = controllers.get(entityID).manualOrder.gotoPoint;
      assert.ok(point, "a rep hull flies to a station");
      assert.ok(
        pointGap(point, enemyCenter) > frontRank,
        "behind the sniper line it holds up",
      );
    }

    // And the two rep wings are not standing off against each other: ours is on
    // our side of the field, theirs on theirs.
    assert.ok(
      pointGap(ourLogi.line.lineCenter, theirLogi.line.lineCenter) > 1_000,
      "two rep wings, two addresses",
    );
  });
});

// The order of battle LU-Monitor's "Stage a fleet battle on my grid" button
// sends on a first press, restated from FLEET_CLASSES/fleetOrders in
// tools/lu-monitor/panel.html. Restated rather than imported because the panel is
// inline script in an HTML file with nothing to require.
//
// This is the regression guard on the whole reason effort 2 had never been flown.
// The panel offered snipers and brawlers only, its bridge silently deleted any
// other role on the way out, and so the one live 65 v 65 anybody watched carried
// no logi and no tackle: the remote-rep lane had nothing to rep with and the
// claim spread had nobody to spread. If this default ever loses a role again,
// the next live fight tests half of what it looks like it tests.
const PANEL_DEFAULT_SIDE = Object.freeze({
  battleship: { sniper: 3, brawler: 2 },
  cruiser: { sniper: 0, brawler: 0, logi: 2 },
  frigate: { tackle: 2 },
});

test("the panel's default order of battle raises logi and tackle on both sides", () => {
  withStubbedWorld(() => {
    spawnMixed({ sides: [PANEL_DEFAULT_SIDE, PANEL_DEFAULT_SIDE] });

    for (const sideIndex of [0, 1]) {
      const roles = fleetsOnSide(sideIndex).map((fleet) => fleet.role).sort();
      assert.deepEqual(
        roles,
        ["brawler", "logi", "sniper", "tackle"],
        `side ${sideIndex} brought all four roles`,
      );
    }
  });
});

test("a doctrine that authors an engagement range gets that range, not its guns'", () => {
  withStubbedWorld((world) => {
    const { controllers } = world;
    const fleets = stageSplitDuel(world);
    const [ourSnipers] = fleets;

    // What the guns say, before anybody overrides anything.
    const derived = fcFleet.__testing.resolveEngagementRangeMeters(world.scene, ourSnipers);
    assert.ok(derived > 0);

    // Now say the doctrine asked for something else. The loadout snapshot is
    // where an authored `engagementRange` lands on a spawned hull.
    ourSnipers.engagementRangeMeters = 0;
    for (const entityID of ourSnipers.memberEntityIDs) {
      controllers.get(entityID).definitionSnapshot = {
        loadout: { governance: { engagementRangeMeters: 42_000 } },
      };
    }

    assert.equal(
      fcFleet.__testing.resolveEngagementRangeMeters(world.scene, ourSnipers),
      42_000,
      "effort 1 speced this override and never built it -- this is the promise paid",
    );
  });
});

// ---------------------------------------------------------------------------
// The fleet state line
// ---------------------------------------------------------------------------
//
// The formatting is pinned in fleetTelemetry.test.js against a plain snapshot.
// What that cannot show is that the supervisor puts real fleet state into it:
// a line that reports `call=none` for a fleet that has called a primary is a
// line that answers the wayfinder tickets wrongly, and every unit test of the
// formatter passes either way.

const logger = require(path.join(repoRoot, "server/src/utils/logger"));
const telemetry = require(modulePath("fleetTelemetry"));
const repairLedger = require(path.join(repoRoot, "server/src/space/combat/repairLedger"));

// Capture what reaches the log without turning the level up on the whole lane.
function captureInfo(run) {
  const lines = [];
  const original = logger.info;
  logger.info = (line) => { lines.push(String(line)); };
  try {
    return run(lines);
  } finally {
    logger.info = original;
  }
}

const stateLines = (lines) => lines.filter((line) => line.startsWith("[FleetState]"));

test("every live fleet says what it decided, once the duel is supervised", () => {
  withStubbedWorld((world) => {
    const { fleets } = stageRoleDuel(world, [
      { battleship: { sniper: 3 }, cruiser: { logi: 2 } },
      { battleship: { sniper: 3 } },
    ]);

    const lines = captureInfo((captured) => {
      fcFleet.__testing.superviseDuel(Date.now());
      return stateLines(captured);
    });

    assert.equal(lines.length, fleets.length, "one line per fleet on the grid");
    for (const fleet of fleets) {
      const line = lines.find((candidate) => candidate.includes(`fc=${fleet.fcEntityID}`));
      assert.ok(line, `fleet ${fleet.label} named its commander`);
      // The call is the field ticket 002 is cross-referenced on, so a fleet
      // that has picked a primary must not report `none`.
      assert.ok(
        line.includes(`call=${fleet.targetEntityID}`),
        `${line} carries this fleet's own call`,
      );
      assert.ok(line.includes(`side=${fleet.sideIndex}`));
    }
  });
});

test("the line is throttled to one per fleet per interval", () => {
  withStubbedWorld((world) => {
    const { fleets } = stageRoleDuel(world, [
      { battleship: { sniper: 2 } },
      { battleship: { sniper: 2 } },
    ]);
    const startedMs = Date.now();

    const counts = captureInfo((captured) => {
      fcFleet.__testing.superviseDuel(startedMs);
      const first = stateLines(captured).length;
      // A second pass 1.5 s later -- the supervisor's own pulse -- must not
      // print again, or a fleet fight becomes 40 lines a minute per fleet.
      fcFleet.__testing.superviseDuel(startedMs + 1_500);
      const afterPulse = stateLines(captured).length;
      fcFleet.__testing.superviseDuel(startedMs + telemetry.FLEET_STATE_INTERVAL_MS);
      return { first, afterPulse, afterInterval: stateLines(captured).length };
    });

    assert.equal(counts.first, fleets.length);
    assert.equal(counts.afterPulse, fleets.length, "the supervisor's pulse is not the log's");
    assert.equal(counts.afterInterval, fleets.length * 2, "a full interval prints again");
  });
});

test("a logi fleet reports the hull it is repping and what actually landed", () => {
  withStubbedWorld((world) => {
    const { fleets, scene } = stageRoleDuel(world, [
      { cruiser: { logi: 2, sniper: 2 } },
      { battleship: { sniper: 3 } },
    ]);
    const logi = fleets.find((fleet) => fleet.role === "logi");
    const enemy = fleets.find((fleet) => fleet.sideIndex !== logi.sideIndex);
    assert.ok(logi && enemy);

    // A pass to settle the calls: nobody has a target until the supervisor has
    // run once, so damaging "the hull the enemy called" has to come after it.
    fcFleet.__testing.superviseDuel(Date.now());
    const shot = scene.getEntityByID(enemy.targetEntityID);
    assert.ok(shot, "the enemy is calling one of ours");
    shot.conditionState = { shieldCharge: 0.4 };

    const line = captureInfo((captured) => {
      // A second pass to point the logi at it, then reps landing between
      // passes -- which is what the space runtime does through noteRepair.
      fcFleet.__testing.superviseDuel(Date.now());
      captured.length = 0;
      for (const entityID of logi.roster.logiIDs) {
        repairLedger.noteRepair({
          sourceEntityID: entityID,
          targetEntityID: logi.logiTargetID,
          amount: 250,
          nowMs: Date.now(),
        });
      }
      fcFleet.__testing.superviseDuel(Date.now() + telemetry.FLEET_STATE_INTERVAL_MS);
      return stateLines(captured).find((candidate) => candidate.includes("role=logi"));
    });

    assert.ok(line, "the logi fleet printed a line");
    assert.ok(line.includes(`rep=${logi.logiTargetID}`), `${line} names the rep target`);
    // Two logi at 250 each. This is the number two full log readings could not
    // produce and the whole reason the ledger exists.
    assert.ok(
      line.includes(`repApplied=${250 * logi.roster.logiIDs.length}`),
      `${line} carries what landed`,
    );
    assert.ok(line.includes(`repHulls=${logi.roster.logiIDs.length}`));
  });
});

test("a fleet with no logi and no tackle carries neither set of fields", () => {
  withStubbedWorld((world) => {
    stageRoleDuel(world, [
      { battleship: { sniper: 2 } },
      { battleship: { sniper: 2 } },
    ]);

    const lines = captureInfo((captured) => {
      fcFleet.__testing.superviseDuel(Date.now());
      return stateLines(captured);
    });

    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.ok(!line.includes("rep="), `${line} has no rep fields`);
      assert.ok(!line.includes("claims="), `${line} has no claim fields`);
    }
  });
});

test("a tackle fleet reports how many claims it is holding", () => {
  withStubbedWorld((world) => {
    const { fleets } = stageRoleDuel(world, [
      { frigate: { tackle: 3 } },
      { battleship: { sniper: 4 } },
    ]);

    const line = captureInfo((captured) => {
      fcFleet.__testing.superviseDuel(Date.now());
      return stateLines(captured).find((candidate) => candidate.includes("role=tackle"));
    });

    assert.ok(line, "the tackle fleet printed a line");
    const tacklers = fleets.find((fleet) => fleet.role === "tackle");
    assert.ok(line.includes(`tacklers=${tacklers.roster.tackleIDs.length}`));
    assert.ok(
      line.includes(`claims=${Object.keys(tacklers.tackleClaims).length}`),
      `${line} counts the live claims`,
    );
  });
});
