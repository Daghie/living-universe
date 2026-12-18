"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { hunterIntel, __testing: behavior } = require("../src/space/npc/npcBehaviorLoop");
const world = require("./helpers/livingWorld");

const SYSTEMS = [31_000_005, 31_000_006, 31_000_007];
const NOW = 1_800_000_000_000;

function fixture() {
  const entity = { itemID: 7001, kind: "ship", systemID: SYSTEMS[1],
    position: { x: 0, y: 0, z: 0 }, livingUniverseFlightID: "hunting-flight",
    npcEngagementPosture: "predator", npcRole: "highsec_pirate", warFactionID: 500010,
    activeModuleEffects: new Map(), lockedTargets: new Map() };
  const controller = {};
  const gate = { itemID: 90, kind: "stargate", position: { x: 0, y: 0, z: 0 },
    destinationSolarSystemID: SYSTEMS[0] };
  const scene = { systemID: SYSTEMS[1], staticEntities: [gate],
    dynamicEntities: new Map([[7001, entity]]),
    getEntityByID: id => scene.dynamicEntities.get(id) || null };
  // Reading sessions is a test failure, even when the prey jumped elsewhere.
  Object.defineProperty(scene, "sessions", { configurable: true, get() { throw Error("hidden player session"); } });
  const space = { scenes: new Map([[SYSTEMS[1], scene]]) };
  const universe = createLivingUniverseRuntime({ spaceRuntime: space,
    npcService: { getControllerByEntityID: () => controller,
      destroyNpcControllerByEntityID: id => scene.dynamicEntities.delete(id) } });
  const actor = world.actor("prey-hunter", { role: "highsec_pirate", factionID: 500010,
    currentSystemID: SYSTEMS[1], liveEntityID: 7001 });
  const flight = world.flight("hunting-flight", [actor], { family: "pirate", materialized: true,
    homeFactionID: 500010, entityIDs: [7001], currentSystemID: SYSTEMS[1], currentNodeIndex: 1, direction: 1,
    phase: universe.PHASE.GATE_DWELL });
  world.installUniverse({ runtime: universe, actors: [actor], flights: [flight], nowMs: NOW });
  const route = { kind: "network", routeID: "test-route", systemIDs: SYSTEMS };
  const report = { source: "sighting", observerID: 7001, targetID: 8001,
    targetCharacterID: 123, systemID: SYSTEMS[1], observedAtMs: NOW,
    expiresAtMs: NOW + 60_000, location: { kind: "sighting", position: { x: 1000, y: 0, z: 0 } } };
  controller.hunterReports = [report];
  const refresh = now => universe.machines.refreshFlightHunt(space, flight, now);
  const pursue = now => universe.machines.tryFlightHuntPursuit(space, route, flight, now);
  return { universe, flight, controller, scene, entity, gate, report, route, refresh, pursue };
}

test("a flight searches its last observed system without reading player sessions", () => {
  const f = fixture();
  f.refresh(NOW);
  assert.equal(f.pursue(NOW), true);
  assert.equal(f.flight.currentSystemID, SYSTEMS[1]);
  assert.equal(f.flight.nextTransitionAtMs, NOW + 5000);
  assert.equal(f.flight.lastTransitionReason, "searching-last-sighting");
});

test("own-faction NPC sightings and saved gate reports cannot authorize hunter pursuit", () => {
  const f = fixture();
  const state = f.universe._testing.getRuntimeStateForTest();
  f.flight.homeCorporationID = 1000127;
  state.actors["prey-hunter"].corporationID = 1000127;
  state.actors.prey = world.actor("prey", { corporationID: 1000141 });
  f.report.targetActorID = "prey";
  f.refresh(NOW);
  assert.equal(f.flight.huntReport, undefined);
  assert.equal(f.controller.hunterReports.length, 0);
  f.flight.huntReport = { ...f.report, source: "gate",
    location: { gateID: 90, exitSystemID: SYSTEMS[0] } };
  assert.equal(f.pursue(NOW), false);
  assert.equal(f.flight.huntReport, null);
  assert.equal(f.flight.currentSystemID, SYSTEMS[1]);
  assert.equal(f.flight.materialized, true);
});

test("re-reading a report neither renews its deadline nor rewrites its snapshot", () => {
  const f = fixture();
  f.refresh(NOW);
  const snapshot = f.flight.huntReport;
  f.refresh(NOW + 1000);
  assert.equal(f.flight.huntReport, snapshot);
  assert.equal(f.flight.huntUntilMs, NOW + 60_000);
  f.refresh(NOW + 60_000);
  assert.equal(f.pursue(NOW + 60_000), false);
  assert.equal(f.flight.huntReport, null);
});

test("a gate event supersedes a sighting from the same simulation tick", () => {
  const f = fixture();
  f.refresh(NOW);
  f.controller.hunterReports = [{ ...f.report, source: "gate",
    location: { kind: "gate", gateID: 90, exitSystemID: SYSTEMS[0] } }];
  f.refresh(NOW);
  assert.equal(f.flight.huntReport.source, "gate");
  assert.equal(f.pursue(NOW), true);
  assert.equal(f.flight.currentSystemID, SYSTEMS[0]);
});

test("an observed backward exit reverses direction and uses the existing transit", () => {
  const f = fixture();
  f.report.source = "gate";
  f.report.location = { kind: "gate", gateID: 90, exitSystemID: SYSTEMS[0] };
  f.refresh(NOW);
  assert.equal(f.pursue(NOW), true);
  assert.equal(f.flight.direction, -1);
  assert.equal(f.flight.currentNodeIndex, 0);
  assert.equal(f.flight.currentSystemID, SYSTEMS[0]);
  assert.equal(f.flight.materialized, false);
  assert.equal(f.flight.phase, f.universe.PHASE.VIRTUAL_TRANSIT);
  assert.equal(f.flight.huntReport.observedAtMs, NOW, "virtualization preserves the original evidence");
});

test("forward exits follow, but unobserved route changes and remote gates do not", () => {
  const f = fixture();
  f.report.source = "gate";
  f.report.location = { kind: "gate", gateID: 90, exitSystemID: SYSTEMS[2] };
  f.entity.position.x = 1e9;
  f.refresh(NOW);
  assert.equal(f.pursue(NOW), false, "the recipient must first travel to the reported gate");
  f.entity.position.x = 0;
  assert.equal(f.pursue(NOW), true);
  assert.equal(f.flight.direction, 1);
  assert.equal(f.flight.currentSystemID, SYSTEMS[2]);
  assert.equal(f.pursue(NOW + 1000), true, "search only the reported exit system");
  assert.equal(f.flight.currentSystemID, SYSTEMS[2]);
});

test("highsec exits and expired legacy stamps end the hunt", () => {
  const f = fixture();
  f.report.source = "gate";
  f.report.location = { kind: "gate", gateID: 90, exitSystemID: 30_000_142 };
  f.refresh(NOW);
  assert.equal(f.pursue(NOW), false);
  assert.equal(f.flight.huntReport, null);
  assert.equal(f.flight.huntCharacterID, 0);
  f.flight.huntCharacterID = 123;
  f.flight.huntUntilMs = NOW + 60_000;
  assert.equal(f.pursue(NOW), false, "legacy character-only memory is not evidence");
});

test("a materialized NPC gate departure delivers the same report as player departure", () => {
  const f = fixture();
  const watcher = { itemID: 9001, kind: "ship", corporationID: 2, npcEntityType: "npc",
    npcEngagementPosture: "predator",
    systemID: SYSTEMS[1], position: { x: 10_000, y: 0, z: 0 } };
  const watcherController = {};
  f.scene.dynamicEntities.set(watcher.itemID, watcher);
  f.entity.corporationID = 3;
  f.entity.npcEntityType = "npc";
  hunterIntel.register(f.scene, watcher, watcherController, NOW - 1);
  assert.equal(hunterIntel.canSee(watcher, f.entity, NOW), true);
  // The real tick's ordinary gate branch owns the departure notification.
  Object.defineProperty(f.scene, "sessions", { value: new Map([[1, {}]]), configurable: true });
  // Keep the flight's canonical raider role and faction; its family alone no
  // longer authorizes pirate hunt reporting.
  f.controller.hunterReports = [];
  f.flight.direction = -1;
  f.flight.nextTransitionAtMs = NOW;
  f.universe.machines.tickPhysical({ scenes: new Map([[SYSTEMS[1], f.scene]]) }, f.route, f.flight, NOW);
  assert.equal(hunterIntel.latest(watcherController, NOW).source, "gate");
  assert.equal(hunterIntel.latest(watcherController, NOW).location.exitSystemID, SYSTEMS[0]);
});

test("the behavior loop requests a private intercept only after probing and still respects tackle", () => {
  const f = fixture();
  f.entity.npcEngagementPosture = "predator";
  f.entity.npcEntityType = "npc";
  f.entity.corporationID = 10;
  f.entity.mode = "STOP";
  f.scene.clearTargets = () => {};
  const target = { itemID: 8001, kind: "ship", npcEntityType: "npc", corporationID: 20,
    position: { x: 2e11, y: 0, z: 0 }, signatureRadius: 100 };
  f.scene.dynamicEntities.set(target.itemID, target);
  const npcRuntime = require("../src/space/npc/npcRuntime");
  const originalWarp = npcRuntime.warpToPoint;
  const warps = [];
  npcRuntime.warpToPoint = (id, point, options) => {
    assert.equal(options.forceImmediateStart, false, "an intercept must align under power");
    warps.push({ id, point });
    return { success: true };
  };
  try {
    hunterIntel.update(f.scene, f.entity, f.controller, NOW);
    hunterIntel.update(f.scene, f.entity, f.controller, NOW + 10_000);
    assert.equal(behavior.tryNpcPredatorPursuit(f.scene, f.entity, f.controller, NOW + 10_000).handled, false);
    assert.equal(warps.length, 0);
    hunterIntel.update(f.scene, f.entity, f.controller, NOW + 40_000);
    f.entity.passiveDerivedState = { attributes: { 104: 2 } };
    assert.equal(behavior.tryNpcPredatorPursuit(f.scene, f.entity, f.controller, NOW + 40_000).handled, false);
    assert.equal(warps.length, 0);
    f.entity.passiveDerivedState.attributes[104] = 0;
    assert.equal(behavior.tryNpcPredatorPursuit(f.scene, f.entity, f.controller, NOW + 40_001).success, true);
    assert.equal(warps.length, 1);
    assert.equal(warps[0].id, f.entity.itemID);
    assert.equal(warps[0].point.x, target.position.x);
    assert.ok(Math.hypot(warps[0].point.x - target.position.x,
      warps[0].point.y - target.position.y, warps[0].point.z - target.position.z) <= 5_000,
    "the reserved arrival point stays within the target's local grid");
  } finally {
    npcRuntime.warpToPoint = originalWarp;
  }
});
