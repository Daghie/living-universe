"use strict";

// The test-fight button, below the HTTP that presses it.
//
// What is worth pinning here is the part that is easy to get wrong and silent
// when you do: the two wings must be different alliances (or `tagCombatTeam`
// puts them on one side and nothing shoots), they must be pointed at each other
// in both directions (or one wing waits for autoAggro to notice), a half-staged
// skirmish must not be left on someone's grid, and pressing the button twice
// must not leave the first pair behind.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const modulePath = (name) =>
  path.join(repoRoot, "server/src/_secondary/allianceAi", name);

const state = require(modulePath("allianceState"));
const catalog = require(modulePath("allianceCatalog"));
const skirmish = require(modulePath("allianceSkirmish"));
const npcService = require(path.join(repoRoot, "server/src/space/npc/npcService"));

// The alliance modules reach npcService through require() rather than through
// an injected dependency, so the module object is the seam. Every method the
// skirmish path touches is replaced and restored around each test.
function withStubbedNpcService(run) {
  const original = {};
  const calls = { spawns: [], destroyed: [], overrides: [] };
  const controllers = new Map();
  let nextEntityID = 9_100_000;

  const stubs = {
    spawnNpcBatchInSystem(systemID, options) {
      calls.spawns.push({ systemID, options });
      if (options.__refuse === true) return { success: false, errorMsg: "SPAWN_REFUSED" };
      const spawnedEntityIDs = [];
      for (let index = 0; index < options.amount; index += 1) {
        nextEntityID += 1;
        spawnedEntityIDs.push(nextEntityID);
        controllers.set(nextEntityID, { behaviorOverrides: {} });
      }
      return { success: true, data: { spawnedEntityIDs } };
    },
    destroyNpcControllerByEntityID(entityID) {
      calls.destroyed.push(entityID);
      controllers.delete(entityID);
    },
    getControllerByEntityID: (entityID) => controllers.get(entityID) || null,
    setBehaviorOverrides(entityID, overrides) {
      calls.overrides.push({ entityID, overrides });
    },
    wakeNpcController() {},
  };

  for (const [name, implementation] of Object.entries(stubs)) {
    original[name] = npcService[name];
    npcService[name] = implementation;
  }
  try {
    return run(calls, controllers);
  } finally {
    for (const [name, implementation] of Object.entries(original)) {
      npcService[name] = implementation;
    }
    skirmish.__testing.reset();
  }
}

// A bootstrapped POC state: both alliances with the registry IDs the real
// bootstrap fills in.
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

const OBSERVER = { x: 1_000, y: 2_000, z: 3_000 };

test("a skirmish is two different alliances, not one alliance twice", () => {
  withStubbedNpcService((calls) => {
    const result = skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196,
      position: OBSERVER,
    });
    assert.equal(result.success, true);
    assert.equal(calls.spawns.length, 2);

    const [raid, defence] = calls.spawns;
    assert.equal(raid.options.profileID, catalog.ALLIANCES[0].raidProfileID);
    assert.equal(defence.options.profileID, catalog.ALLIANCES[1].defenceProfileID);
    assert.notEqual(
      raid.options.allianceIDOverride,
      defence.options.allianceIDOverride,
      "one alliance on both sides would tag both wings the same team",
    );
    assert.equal(result.skirmish.raid.allianceKey, catalog.ALLIANCES[0].key);
    assert.equal(result.skirmish.defence.allianceKey, catalog.ALLIANCES[1].key);
  });
});

// The alliance war is off by default, so this is the ordinary case rather than
// the edge one: a server that never started a war still stages the fight, off
// the same two catalog doctrines, with the registry ownership simply absent.
test("a skirmish stages with no war running at all", () => {
  withStubbedNpcService((calls) => {
    const result = skirmish.spawnSkirmish(null, {
      systemID: 30000196,
      position: OBSERVER,
    });
    assert.equal(result.success, true, result.errorMsg);
    assert.equal(calls.spawns.length, 2);

    const [raid, defence] = calls.spawns;
    assert.equal(raid.options.profileID, catalog.ALLIANCES[0].raidProfileID);
    assert.equal(defence.options.profileID, catalog.ALLIANCES[1].defenceProfileID);
    assert.equal(raid.options.allianceIDOverride, 0, "there is no registry alliance to own it");
    assert.equal(defence.options.corporationIDOverride, 0);
    // Which is the one thing that must still differ, because the combat team
    // tags key on it and two wings on one team never fight.
    assert.notEqual(raid.options.operatorID, defence.options.operatorID);
  });
});

test("both wings land on the observer's grid, apart and off to one side", () => {
  withStubbedNpcService((calls) => {
    skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196,
      position: OBSERVER,
    });
    const [raid, defence] = calls.spawns.map((entry) => entry.options.position);
    assert.equal(raid.z, defence.z, "both wings stand off the observer by the same margin");
    assert.notEqual(raid.z, OBSERVER.z, "neither wing spawns on top of the observer");
    const separation = Math.abs(raid.x - defence.x);
    assert.equal(
      separation,
      skirmish.DEFAULT_SEPARATION_METERS,
      "10 km apart by default, inside aggression range on arrival",
    );
    assert.equal(calls.spawns[0].systemID, 30000196);
    assert.equal(calls.spawns[1].systemID, 30000196);
  });
});

test("the panel's separation sets how far apart the two wings land", () => {
  withStubbedNpcService((calls) => {
    skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196,
      position: OBSERVER,
      separationMeters: 30_000,
    });
    const [raid, defence] = calls.spawns.map((entry) => entry.options.position);
    assert.equal(Math.abs(raid.x - defence.x), 30_000);
  });
});

test("an absurd separation is clamped rather than refused", () => {
  withStubbedNpcService((calls) => {
    const result = skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196,
      position: OBSERVER,
      separationMeters: 9_000_000,
    });
    assert.equal(result.success, true);
    const [raid, defence] = calls.spawns.map((entry) => entry.options.position);
    assert.equal(Math.abs(raid.x - defence.x), skirmish.MAX_SEPARATION_METERS);
  });
});

test("every hull is pointed at the other side, both ways", () => {
  withStubbedNpcService((calls, controllers) => {
    const result = skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196,
      position: OBSERVER,
      hullsPerSide: 3,
    });
    assert.equal(result.engaged, 6, "three hulls a side, engaged in both directions");

    const teams = new Set();
    for (const controller of controllers.values()) {
      assert.ok(controller.currentTargetID > 0, "a hull with no target never fires");
      teams.add(controller.combatTeamID);
    }
    assert.equal(teams.size, 2, "exactly two sides");
  });
});

test("a hull is never aimed at a wingman", () => {
  withStubbedNpcService((_calls, controllers) => {
    skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196,
      position: OBSERVER,
      hullsPerSide: 4,
    });
    const teamOf = new Map();
    for (const [entityID, controller] of controllers) {
      teamOf.set(entityID, controller.combatTeamID);
    }
    for (const [entityID, controller] of controllers) {
      assert.notEqual(
        teamOf.get(controller.currentTargetID),
        teamOf.get(entityID),
        `hull ${entityID} is shooting its own side`,
      );
    }
  });
});

test("pressing it again clears the last pair first", () => {
  withStubbedNpcService((calls) => {
    const runtimeState = bootstrappedState();
    const first = skirmish.spawnSkirmish(runtimeState, {
      systemID: 30000196, position: OBSERVER, hullsPerSide: 2,
    });
    assert.equal(first.cleared, 0);

    const second = skirmish.spawnSkirmish(runtimeState, {
      systemID: 30000196, position: OBSERVER, hullsPerSide: 2,
    });
    assert.equal(second.cleared, 4, "both wings of the first skirmish are removed");
    assert.equal(calls.destroyed.length, 4);
    assert.equal(calls.spawns.length, 4, "two spawns each time");
  });
});

test("a refused second wing takes the first one back with it", () => {
  withStubbedNpcService((calls) => {
    const runtimeState = bootstrappedState();
    // Refuse only the defence wing: the raid wing has already spawned by then.
    const realSpawn = npcService.spawnNpcBatchInSystem;
    let spawnIndex = 0;
    npcService.spawnNpcBatchInSystem = (systemID, options) => {
      spawnIndex += 1;
      return realSpawn(systemID, spawnIndex === 2 ? { ...options, __refuse: true } : options);
    };

    const result = skirmish.spawnSkirmish(runtimeState, {
      systemID: 30000196, position: OBSERVER, hullsPerSide: 3,
    });
    assert.equal(result.success, false);
    assert.match(result.errorMsg, /defence wing/);
    assert.equal(
      calls.destroyed.length,
      3,
      "the raid wing does not stay on the grid with nothing to shoot",
    );
    assert.equal(skirmish.describeSkirmish(), null);
  });
});

test("the hull count is floored but otherwise not capped", () => {
  withStubbedNpcService((calls) => {
    const runtimeState = bootstrappedState();
    skirmish.spawnSkirmish(runtimeState, {
      systemID: 30000196, position: OBSERVER, hullsPerSide: 30,
    });
    assert.equal(calls.spawns[0].options.amount, 30);
  });
});

test("a ship class picks that class's line hulls on both sides", () => {
  withStubbedNpcService((calls) => {
    const result = skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196, position: OBSERVER, hullsPerSide: 2, shipClass: "frigate",
    });
    assert.equal(result.success, true);
    assert.equal(result.shipClass, "frigate");
    const [raid, defence] = calls.spawns;
    assert.equal(raid.options.profileID, "alliance_war_line_merlin");
    assert.equal(defence.options.profileID, "alliance_war_line_incursus");
  });
});

test("an unknown ship class falls back to the battleship doctrine", () => {
  withStubbedNpcService((calls) => {
    const result = skirmish.spawnSkirmish(bootstrappedState(), {
      systemID: 30000196, position: OBSERVER, hullsPerSide: 2, shipClass: "titan",
    });
    assert.equal(result.success, true);
    assert.equal(result.shipClass, "battleship");
    assert.equal(calls.spawns[0].options.profileID, catalog.ALLIANCES[0].raidProfileID);
  });
});

test("no position, no fight", () => {
  withStubbedNpcService((calls) => {
    const result = skirmish.spawnSkirmish(bootstrappedState(), { systemID: 30000196 });
    assert.equal(result.success, false);
    assert.equal(calls.spawns.length, 0);
  });
});
