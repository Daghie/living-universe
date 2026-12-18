"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("native raid orders stop admitting a convoy or expedition escort whose employer joins the raider's faction", { skip }, t => {
  const { stageCamp, atStage } = require("./helpers/npcHuntScenarios");
  const f = atStage(t, stageCamp, "materialized-continuity");
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const hunts = require("../src/space/npc/ambientTraffic/livingPirateHunts");
  const space = require("../src/space/runtime");
  const source = f.first;
  // Journey arrival puts the raiders at their rendezvous, away from the prey's
  // gate. Target admission needs a visible, stationary pair on the same grid.
  source.mode = "STOP";
  f.prey.position = { ...source.position, x: source.position.x + 1000 };
  f.prey.bubbleID = source.bubbleID;
  f.prey.livingUniverseFlightID = "prey";
  f.prey.livingUniverseActorID = "prey";
  assert.equal(f.leader.pirateHunt.phase, "committed");
  assert.equal(behavior.__testing.isValidCombatTarget(source, f.prey), true);
  // Another corporation in Guristas, with deliberately stale faction labels.
  f.prey.corporationID = 1000141;
  f.state.actors.prey.corporationID = 1000141;
  f.state.flights.prey.homeCorporationID = 1000141;
  for (const role of ["hauler", "escort", "police", "miner"]) {
    f.prey.npcRole = role;
    assert.equal(behavior.__testing.isValidCombatTarget(source, f.prey), false, role);
  }
  const before = f.state.metrics.shipLosses;
  hunts.tick({ runtime: space, nowMs: f.leader.pirateHunt.changedAtMs + 1000, pass: new Map([["livingState", f.state]]) });
  assert.equal(f.leader.pirateHunt.phase, "returning");
  assert.equal(f.leader.pirateHunt.reason, "own-faction-or-unresolved-target");
  assert.equal(f.state.metrics.shipLosses, before);
  assert.equal(runtime._testing.getRuntimeStateForTest(), f.state);
});

test("native hunts admit foreign hired crews outside the LU actor table and stop when their employer becomes friendly", { skip }, t => {
  const { stageCamp, atStage } = require("./helpers/npcHuntScenarios");
  const f = atStage(t, stageCamp, "materialized-continuity");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const hunts = require("../src/space/npc/ambientTraffic/livingPirateHunts");
  const space = require("../src/space/runtime");
  const source = f.first, scene = space.scenes.get(f.leader.currentSystemID);
  const controller = require("../src/space/npc/npcRegistry").getControllerByEntityID(source.itemID);
  const now = f.leader.pirateHunt.changedAtMs + 1000;
  source.mode = "STOP";
  f.prey.position = { ...source.position, x: source.position.x + 1000 };
  f.prey.bubbleID = source.bubbleID;
  f.prey.livingUniverseFlightID = null;
  f.prey.livingUniverseActorID = "external-hired-crew";
  assert.equal(f.state.actors["external-hired-crew"], undefined);
  assert.equal(behavior.__testing.isValidCombatTarget(source, f.prey), true);
  behavior.hunterIntel.clear(controller, now - 1);
  const report = behavior.hunterIntel.sight(scene, source, controller, f.prey, now);
  assert.ok(report, "the actual NPC sensor must admit foreign hired prey");
  assert.equal(report.targetNpcCorporationID, f.prey.corporationID);
  f.leader.huntReport = report;
  f.leader.pirateHunt.report = report;
  const pass = new Map([["livingState", f.state]]);
  hunts.tick({ runtime: space, nowMs: now, pass });
  assert.equal(f.leader.pirateHunt.phase, "committed");
  f.prey.corporationID = 1000141;
  assert.equal(behavior.__testing.isValidCombatTarget(source, f.prey), false);
  const before = f.state.metrics.shipLosses;
  hunts.tick({ runtime: space, nowMs: now + 1000, pass });
  assert.equal(f.leader.pirateHunt.phase, "returning");
  assert.equal(f.leader.pirateHunt.reason, "own-faction-or-unresolved-target");
  assert.equal(f.state.metrics.shipLosses, before);
});
