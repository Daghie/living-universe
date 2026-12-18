"use strict";

// A drone hull in living traffic fights with its drones out.
//
// Dhaginator's 2026-09-03 gate camp: a tackled Gila "never released drones". The launcher was
// never the problem -- `droneRuntime.spawnTransientNpcDroneWing` is Living Universe's own
// addition and works, but its only callers were conflict-encounter sides and hired escort
// wings. A traffic flight is neither, so a Gila hauling through PF-QHK could never reach it and
// died with a full bay.
//
// `syncFlightDroneEngagement` is the third call site: a sweep over materialized traffic that
// launches for hulls the hostility machinery has promoted to combat, and clears up after them
// when the fight ends.
//
// The drone runtime is injected rather than stubbed into the module cache, because
// createLivingUniverseRuntime already names it as a seam -- the real module reaches the space
// runtime and costs more to load than this whole file costs to run.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createLivingUniverseRuntime } = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const world = require("./helpers/livingWorld");
const npcPhysicalBudget = require(path.join(
  repoRoot,
  "server/src/space/npc/npcPhysicalBudget",
));
const pirateHuntOrders = require(path.join(
  repoRoot,
  "server/src/space/npc/pirateHuntOrders",
));

const SYSTEM_ID = 30_000_142;
const GILA_ENTITY_ID = 7_101;
const PLAYER_ENTITY_ID = 9_500;
const NOW_MS = 1_800_000_000_000;

// Two Hammerheads and three Hobgoblins, the shape spawnTransientNpcDroneWing is fed everywhere
// else it is called: entries of a type and a count, not a flat list.
const DRONE_BAY = [
  { typeID: 2_185, quantity: 2 },
  { typeID: 2_454, quantity: 3 },
];

function buildDroneRuntime() {
  const launches = [];
  let nextDroneEntityID = 60_000;
  return {
    launches,
    spawnTransientNpcDroneWing(scene, controllerEntity, targetEntity, entries, options) {
      const droneEntityIDs = (Array.isArray(entries) ? entries : []).flatMap((entry) =>
        Array.from({ length: entry.quantity }, () => {
          nextDroneEntityID += 1;
          scene.addStubEntity({
            itemID: nextDroneEntityID,
            kind: "drone",
            typeID: entry.typeID,
            controllerID: controllerEntity.itemID,
          });
          return nextDroneEntityID;
        }));
      launches.push({
        controllerID: controllerEntity.itemID,
        targetID: targetEntity && targetEntity.itemID,
        entries,
        nowMs: options && options.nowMs,
        droneEntityIDs,
      });
      return { success: true, droneEntityIDs };
    },
  };
}

// Controllers are the only thing the sweep asks the NPC service for, so a table of them is the
// whole of the seam. The real registry is process-global and this file describes several
// different fights.
function buildNpcService(controllersByEntityID = new Map()) {
  return {
    controllersByEntityID,
    getControllerByEntityID(entityID) {
      return controllersByEntityID.get(Number(entityID) || 0) || null;
    },
    setBehaviorOverrides() {},
    wakeNpcController() {},
    destroyNpcControllerByEntityID(entityID) {
      controllersByEntityID.delete(Number(entityID) || 0);
      return { success: true };
    },
  };
}

function buildScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  const removed = [];
  return {
    systemID: SYSTEM_ID,
    removed,
    sessions: new Map(),
    getEntityByID: (itemID) => byID.get(Number(itemID) || 0) || null,
    getDynamicEntities: () => [...byID.values()],
    addStubEntity(entity) {
      byID.set(entity.itemID, entity);
    },
    removeDynamicEntity(entityID) {
      removed.push(Number(entityID) || 0);
      byID.delete(Number(entityID) || 0);
      return { success: true };
    },
  };
}

function buildHull(overrides = {}) {
  return {
    itemID: GILA_ENTITY_ID,
    kind: "ship",
    nativeNpc: true,
    systemID: SYSTEM_ID,
    livingUniverseFlightID: "flight-under-test",
    ...overrides,
  };
}

function buildPlayerShip() {
  return { itemID: PLAYER_ENTITY_ID, kind: "ship", ownerID: 4_242 };
}

// A flight of one Gila carrying a drone bay, materialized in the scene, with its controller in
// whatever posture the case is about.
function installGilaFlight(universe, {
  controllers = new Map(),
  runtimeKind = "nativeCombat",
  droneBay = DRONE_BAY,
} = {}) {
  const actor = world.actor("living_actor_gila", {
    role: "hauler",
    currentSystemID: SYSTEM_ID,
    liveEntityID: GILA_ENTITY_ID,
    droneBay,
  });
  const { flight } = world.installUniverse({
    actors: [actor],
    flights: [world.flight("flight-under-test", [actor], {
      family: "freight",
      currentSystemID: SYSTEM_ID,
      phase: "gate_dwell",
      materialized: true,
      entityIDs: [GILA_ENTITY_ID],
      leadEntityID: GILA_ENTITY_ID,
    })],
    runtime: universe,
  });
  controllers.set(GILA_ENTITY_ID, {
    entityID: GILA_ENTITY_ID,
    runtimeKind,
    currentTargetID: runtimeKind === "nativeCombat" ? PLAYER_ENTITY_ID : 0,
    preferredTargetID: runtimeKind === "nativeCombat" ? PLAYER_ENTITY_ID : 0,
  });
  return { actor, flight, controllers };
}

test("a promoted drone hull launches the drones in its bay at what it is shooting", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({
    droneRuntime,
    npcService: buildNpcService(controllers),
  });
  const { actor } = installGilaFlight(universe, { controllers });
  const spaceRuntime = {
    scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildPlayerShip()])]]),
  };

  universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);

  assert.equal(droneRuntime.launches.length, 1, "the hull that is in a fight launches once");
  assert.equal(droneRuntime.launches[0].controllerID, GILA_ENTITY_ID);
  assert.equal(
    droneRuntime.launches[0].targetID,
    PLAYER_ENTITY_ID,
    "drones are sent at the ship the hull is already fighting",
  );
  assert.deepEqual(droneRuntime.launches[0].entries, DRONE_BAY);
  assert.equal(
    actor.liveDroneEntityIDs.length,
    5,
    "the wing is recorded on the actor, which is what the despawn teardown reads",
  );
});

test("stalking pirates do not launch drones against a previous combat target", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  const { flight } = installGilaFlight(universe, { controllers });
  // A REAL STALKING ORDER, NOT AN ABSENT ONE.
  //
  // This used to point the hull at a flight ID nothing had ever registered, so
  // `pirateHuntOrders.get` fell through to its default and answered `staging` --
  // and staging refused every target, which is the bug this file's sibling
  // change is about. Naming the scout is what actually makes a hull stalking.
  pirateHuntOrders.set(flight, { mode: "stalking", scoutIDs: [GILA_ENTITY_ID] });
  try {
    const hull = buildHull({ livingUniversePirate: true });
    universe.machines.syncFlightDroneEngagement({
      scenes: new Map([[SYSTEM_ID, buildScene([hull, buildPlayerShip()])]]),
    }, NOW_MS);
    assert.equal(droneRuntime.launches.length, 0);
  } finally {
    pirateHuntOrders.set(flight, null);
  }
});

// The same sweep, with the order the overwhelming majority of living pirates
// actually carry. `pirateHuntOrders.get` answers `staging` for any pirate whose
// flight has no hunt on, and the sweep used to read that as "recall the wing" --
// so a gang fighting on its own grid fought without drones, and one that had
// been shot launched, then lost them again the moment its 60-second threat
// memory expired. That is the launch-and-recall loop.
test("a staging pirate fighting on its own grid launches its wing", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  installGilaFlight(universe, { controllers });
  const hull = buildHull({ livingUniversePirate: true });

  universe.machines.syncFlightDroneEngagement({
    scenes: new Map([[SYSTEM_ID, buildScene([hull, buildPlayerShip()])]]),
  }, NOW_MS);

  assert.equal(droneRuntime.launches.length, 1);
  assert.equal(droneRuntime.launches[0].targetID, PLAYER_ENTITY_ID);
});

// The other half of the loop, and the cheaper half to trip: the recall used to
// be evaluated before the "has it picked a target yet" check, so the one tick
// between two targets tore the wing down and the next tick respawned it.
test("a hull between targets keeps the wing it already has out", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  installGilaFlight(universe, { controllers });
  const scene = buildScene([buildHull(), buildPlayerShip()]);
  const spaceRuntime = { scenes: new Map([[SYSTEM_ID, scene]]) };

  universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);
  assert.equal(droneRuntime.launches.length, 1);

  // The target died. The controller has nothing yet and will pick again next think.
  for (const controller of controllers.values()) {
    controller.currentTargetID = 0;
    controller.preferredTargetID = 0;
  }
  universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS + 1_000);

  assert.equal(scene.removed.length, 0, "the wing is left in space rather than recalled");
  assert.equal(droneRuntime.launches.length, 1, "and nothing is respawned on top of it");
});

test("an intercepted reinforcement can launch drones before reaching its assigned encounter", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  const { flight } = installGilaFlight(universe, { controllers });
  flight.encounterID = "distant-fight";
  flight.missionJourney = { status: "outbound" };
  universe.machines.syncFlightDroneEngagement({
    scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildPlayerShip()])]]),
  }, NOW_MS);
  assert.equal(droneRuntime.launches.length, 1);
});

test("drones are pulled back in when the hull is demoted out of the fight", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({
    droneRuntime,
    npcService: buildNpcService(controllers),
  });
  const { actor } = installGilaFlight(universe, { controllers });
  const scene = buildScene([buildHull(), buildPlayerShip()]);
  const spaceRuntime = { scenes: new Map([[SYSTEM_ID, scene]]) };

  universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);
  const launchedDroneIDs = [...actor.liveDroneEntityIDs];
  assert.equal(launchedDroneIDs.length, 5, "the fight starts with the bay out");

  // What the living runtime's posture sync does once no hostile player is left on grid. A
  // nativeAmbient controller is never ticked, so drones left behind here have nobody flying
  // them -- the same class of bug entityHasHotCombatState guards against for weapons.
  controllers.get(GILA_ENTITY_ID).runtimeKind = "nativeAmbient";
  universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS + 1_000);

  assert.deepEqual(
    scene.removed.sort(),
    launchedDroneIDs.sort(),
    "every drone it launched comes off the grid, and nothing else does",
  );
  assert.deepEqual(actor.liveDroneEntityIDs, [], "the actor stops claiming drones it no longer has");
});

// A drone is an entity on the grid with its own tick cost, and the per-system and global caps
// count hulls. A flight that brings five drones each costs six times what the budget thinks it
// does, so the wing has to be charged for or the caps stop meaning anything the moment traffic
// starts fighting.
test("a wing that will not fit the system's ship budget is not launched", () => {
  // Room for the Gila that is already flying and nothing else.
  npcPhysicalBudget._testing.resetForTests({ limits: { global: 1, perSystem: 1 } });
  try {
    const droneRuntime = buildDroneRuntime();
    const controllers = new Map();
    const universe = createLivingUniverseRuntime({
      droneRuntime,
      npcService: buildNpcService(controllers),
    });
    const { actor } = installGilaFlight(universe, { controllers });
    const spaceRuntime = {
      scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildPlayerShip()])]]),
    };

    universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);

    assert.equal(droneRuntime.launches.length, 0, "the launcher is never even asked");
    assert.deepEqual(actor.liveDroneEntityIDs || [], []);
  } finally {
    npcPhysicalBudget._testing.resetForTests();
  }
});

// THE FIRST DEAD DRONE USED TO WEDGE THE SWEEP FOR THE REST OF THE FLIGHT'S LIFE.
//
// The reservation is booked under a stable ID with the bay's ship count, and
// `npcPhysicalBudget` reads any change of count on a live ID as a conflict: it
// refuses, and it does not release. So the moment a drone died the bay was
// smaller than the booking, every later ask conflicted, the sweep `continue`d
// before it could reach the launcher again, and the original larger booking sat
// against the per-system and global caps until the flight was torn down.
test("losing part of a wing re-books what is left instead of wedging the reservation", () => {
  npcPhysicalBudget._testing.resetForTests({ limits: { global: 40, perSystem: 40 } });
  try {
    const droneRuntime = buildDroneRuntime();
    const controllers = new Map();
    const universe = createLivingUniverseRuntime({
      droneRuntime,
      npcService: buildNpcService(controllers),
    });
    installGilaFlight(universe, { controllers });
    const scene = buildScene([buildHull(), buildPlayerShip()]);
    const spaceRuntime = { scenes: new Map([[SYSTEM_ID, scene]]) };

    universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);
    assert.equal(npcPhysicalBudget.getStatus().reservedShips, 5);

    // Two of the five shot down, which is how a fight ordinarily shrinks a wing.
    for (const droneEntityID of droneRuntime.launches[0].droneEntityIDs.slice(0, 2)) {
      scene.removeDynamicEntity(droneEntityID);
    }
    scene.removed.length = 0;
    // The first sweep reconciles the bay down inside the launcher; the second is
    // the one that used to conflict and give up.
    universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS + 1_000);
    universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS + 2_000);

    assert.equal(
      npcPhysicalBudget.getStatus().reservedShips,
      3,
      "the budget holds the wing that is actually flying, not the one that died",
    );
    assert.equal(scene.removed.length, 0, "and the survivors are left in space");
  } finally {
    npcPhysicalBudget._testing.resetForTests();
  }
});

test("a launched wing holds its own budget reservation, and gives it back on recall", () => {
  npcPhysicalBudget._testing.resetForTests({ limits: { global: 40, perSystem: 40 } });
  try {
    const droneRuntime = buildDroneRuntime();
    const controllers = new Map();
    const universe = createLivingUniverseRuntime({
      droneRuntime,
      npcService: buildNpcService(controllers),
    });
    installGilaFlight(universe, { controllers });
    const spaceRuntime = {
      scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildPlayerShip()])]]),
    };

    universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);
    assert.equal(
      npcPhysicalBudget.getStatus().reservedShips,
      5,
      "five drones are five more hulls on the grid as far as the cap is concerned",
    );

    controllers.get(GILA_ENTITY_ID).runtimeKind = "nativeAmbient";
    universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS + 1_000);
    assert.equal(
      npcPhysicalBudget.getStatus().reservedShips,
      0,
      "a fight that ends hands the room back, or one gate camp costs the system its budget",
    );
  } finally {
    npcPhysicalBudget._testing.resetForTests();
  }
});

// A fight does not always end with a demotion. The hull can die, or the flight can be
// dematerialized wholesale -- and cleanupPhysicalFlight is the one path both of those go
// through. It already removes the drone entities; the reservation is new and would otherwise be
// held by a flight that no longer exists, which is a leak the caps never recover from.
test("despawning the flight gives the wing's budget back too", () => {
  npcPhysicalBudget._testing.resetForTests({ limits: { global: 40, perSystem: 40 } });
  try {
    const droneRuntime = buildDroneRuntime();
    const controllers = new Map();
    const universe = createLivingUniverseRuntime({
      droneRuntime,
      npcService: buildNpcService(controllers),
      spaceRuntime: { scenes: new Map() },
    });
    const { flight } = installGilaFlight(universe, { controllers });
    const scene = buildScene([buildHull(), buildPlayerShip()]);
    const spaceRuntime = { scenes: new Map([[SYSTEM_ID, scene]]) };
    universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);
    assert.equal(npcPhysicalBudget.getStatus().reservedShips, 5);

    universe.machines.cleanupPhysicalFlight(flight);

    assert.equal(
      npcPhysicalBudget.getStatus().reservedShips,
      0,
      "a flight that is gone holds nothing",
    );
  } finally {
    npcPhysicalBudget._testing.resetForTests();
  }
});

// The launcher was built, worked, and was never pointed at traffic -- which is the whole of
// this bug. Driving the pass rather than the sweep is what says it is pointed at traffic now.
test("the population pass is what drives the sweep", () => {
  npcPhysicalBudget._testing.resetForTests({ limits: { global: 40, perSystem: 40 } });
  try {
    const droneRuntime = buildDroneRuntime();
    const controllers = new Map();
    const universe = createLivingUniverseRuntime({
      droneRuntime,
      npcService: buildNpcService(controllers),
    });
    installGilaFlight(universe, { controllers });
    const spaceRuntime = {
      scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildPlayerShip()])]]),
    };

    // paused: the flight scheduler is skipped, so nothing here depends on a route existing.
    universe.pass.runPopulation(spaceRuntime, NOW_MS, NOW_MS, true);

    assert.equal(droneRuntime.launches.length, 1);
  } finally {
    npcPhysicalBudget._testing.resetForTests();
  }
});

// Installer D1, 03 Nov 2026: Angel escorts sent their Warrior II at the miners they guarded. A
// follow order points currentTargetID at the followed hull and promotes the controller to
// nativeCombat, so the sweep saw a hull "in a fight" with its own client.
// Spec: internal-docs/reviewers/fights/SPEC-escort-drones-own-client-20261103.md.
const CLIENT_ENTITY_ID = 7_202;
const ANGEL_CORPORATION_ID = 1_000_136;
const CALDARI_CORPORATION_ID = 1_000_035;

function buildClientHull(overrides = {}) {
  return { itemID: CLIENT_ENTITY_ID, kind: "ship", nativeNpc: true, systemID: SYSTEM_ID,
    livingUniverseFlightID: "client-flight", ...overrides };
}

function followClient(controller) {
  controller.manualOrder = { type: "follow", targetID: CLIENT_ENTITY_ID, followRangeMeters: 6_000 };
  controller.currentTargetID = CLIENT_ENTITY_ID;
  controller.preferredTargetID = CLIENT_ENTITY_ID;
}

test("an escort following its client launches nothing at the hull it follows", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  installGilaFlight(universe, { controllers });
  followClient(controllers.get(GILA_ENTITY_ID));

  universe.machines.syncFlightDroneEngagement({
    scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildClientHull()])]]),
  }, NOW_MS);

  assert.equal(droneRuntime.launches.length, 0, "the followed client is not a drone target");
});

test("an escort's wing already out is recalled when its target goes back to the client", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  const { actor } = installGilaFlight(universe, { controllers });
  const scene = buildScene([buildHull(), buildClientHull(), buildPlayerShip()]);
  const spaceRuntime = { scenes: new Map([[SYSTEM_ID, scene]]) };
  universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS);
  const launched = [...actor.liveDroneEntityIDs];
  assert.equal(launched.length, 5, "the wing went out at the hostile");

  followClient(controllers.get(GILA_ENTITY_ID));
  universe.machines.syncFlightDroneEngagement(spaceRuntime, NOW_MS + 1_000);

  assert.deepEqual(scene.removed.sort(), launched.sort(), "the wing is called back");
  assert.equal(droneRuntime.launches.length, 1, "and nothing is sent at the client");
});

test("control: an escort still following its client launches at the hostile shooting it", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  installGilaFlight(universe, { controllers });
  const controller = controllers.get(GILA_ENTITY_ID);
  followClient(controller);
  // Retaliation points the controller at the attacker; the follow order stays as it was.
  controller.currentTargetID = PLAYER_ENTITY_ID;

  universe.machines.syncFlightDroneEngagement({
    scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildClientHull(), buildPlayerShip()])]]),
  }, NOW_MS);

  assert.equal(droneRuntime.launches.length, 1);
  assert.equal(droneRuntime.launches[0].targetID, PLAYER_ENTITY_ID);
});

test("hulls of its own flight, its escorted flight and a same-faction flight are never drone targets", () => {
  const cases = [
    ["its own flight", { livingUniverseFlightID: "flight-under-test" }, flight => flight],
    ["the flight it escorts", {}, flight => {
      flight.lowsecExpedition = { minerFlightID: "client-flight", escortFlightID: "flight-under-test" };
    }],
    ["a same-faction living flight", {}, (flight, universe) => {
      flight.homeCorporationID = ANGEL_CORPORATION_ID;
      universe._testing.getRuntimeStateForTest().flights["client-flight"] = world.flight("client-flight", [],
        { homeCorporationID: ANGEL_CORPORATION_ID, currentSystemID: SYSTEM_ID });
    }],
  ];
  for (const [label, clientOverrides, arrange] of cases) {
    const droneRuntime = buildDroneRuntime();
    const controllers = new Map();
    const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
    const { flight } = installGilaFlight(universe, { controllers });
    arrange(flight, universe);
    const controller = controllers.get(GILA_ENTITY_ID);
    controller.currentTargetID = CLIENT_ENTITY_ID;
    controller.preferredTargetID = CLIENT_ENTITY_ID;
    universe.machines.syncFlightDroneEngagement({
      scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildClientHull(clientOverrides)])]]),
    }, NOW_MS);
    assert.equal(droneRuntime.launches.length, 0, label);
  }
});

test("control: a living flight of an opposed faction is still a drone target", () => {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const universe = createLivingUniverseRuntime({ droneRuntime, npcService: buildNpcService(controllers) });
  const { flight } = installGilaFlight(universe, { controllers });
  flight.homeCorporationID = ANGEL_CORPORATION_ID;
  universe._testing.getRuntimeStateForTest().flights["client-flight"] = world.flight("client-flight", [],
    { homeCorporationID: CALDARI_CORPORATION_ID, currentSystemID: SYSTEM_ID });
  const controller = controllers.get(GILA_ENTITY_ID);
  controller.currentTargetID = CLIENT_ENTITY_ID;
  controller.preferredTargetID = CLIENT_ENTITY_ID;

  universe.machines.syncFlightDroneEngagement({
    scenes: new Map([[SYSTEM_ID, buildScene([buildHull(), buildClientHull()])]]),
  }, NOW_MS);

  assert.equal(droneRuntime.launches.length, 1);
  assert.equal(droneRuntime.launches[0].targetID, CLIENT_ENTITY_ID);
});
