"use strict";
// E1 (combat-w4): hunters chase on paper. In a system with NO player a hunting raider gang goes virtual at once and the hunt goes on
// from flight.huntReport; with a player in the system nothing changes.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const world = require("./helpers/livingWorld");

const SYSTEMS = [31_000_005, 31_000_006, 31_000_007];
const NOW = 1_800_000_000_000;

function fixture({ player = false } = {}) {
  const entity = { itemID: 7001, kind: "ship", systemID: SYSTEMS[1], position: { x: 0, y: 0, z: 0 }, livingUniverseFlightID: "hunting-flight",
    npcEngagementPosture: "predator", npcRole: "highsec_pirate", warFactionID: 500010, typeID: 603,
    conditionState: { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 },
    activeModuleEffects: new Map(), lockedTargets: new Map() };
  const controller = {};
  const gate = { itemID: 90, kind: "stargate", position: { x: 0, y: 0, z: 0 }, destinationSolarSystemID: SYSTEMS[0] };
  const wreck = { itemID: 7777, kind: "wreck", position: { x: 5, y: 0, z: 0 } };
  const scene = { systemID: SYSTEMS[1], staticEntities: [gate], sessions: new Map(player ? [[1, {}]] : []),
    dynamicEntities: new Map([[7001, entity], [7777, wreck]]), getEntityByID: id => scene.dynamicEntities.get(id) || null };
  const space = { scenes: new Map([[SYSTEMS[1], scene]]) };
  const universe = createLivingUniverseRuntime({ spaceRuntime: space,
    npcService: { getControllerByEntityID: () => controller, destroyNpcControllerByEntityID: id => scene.dynamicEntities.delete(id) } });
  const actor = world.actor("prey-hunter", { role: "highsec_pirate", factionID: 500010, currentSystemID: SYSTEMS[1], liveEntityID: 7001 });
  const flight = world.flight("hunting-flight", [actor], { family: "pirate", materialized: true, homeFactionID: 500010, entityIDs: [7001],
    currentSystemID: SYSTEMS[1], currentNodeIndex: 1, direction: 1, phase: universe.PHASE.GATE_DWELL });
  world.installUniverse({ runtime: universe, actors: [actor], flights: [flight], nowMs: NOW });
  const route = { kind: "network", routeID: "test-route", systemIDs: SYSTEMS };
  const report = { source: "sighting", observerID: 7001, targetID: 8001, targetCharacterID: 123, systemID: SYSTEMS[1], observedAtMs: NOW,
    expiresAtMs: NOW + 60_000, location: { kind: "sighting", position: { x: 1000, y: 0, z: 0 } } };
  controller.hunterReports = [report];
  const lines = [];
  const logger = require("../src/utils/logger");
  const realInfo = logger.info;
  logger.info = (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); };
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  const tick = now => universe.machines.tickPhysical(space, route, flight, now);
  const refresh = now => universe.machines.refreshFlightHunt(space, flight, now);
  return { universe, flight, controller, scene, entity, gate, report, route, tick, refresh, lines, wreck, actor,
    done: () => { logger.info = realInfo; } };
}
const gateReport = (f, exit) => { f.report.source = "gate"; f.report.location = { kind: "gate", gateID: 90, exitSystemID: exit }; };

test("E1: the mark jumps out of a hunted system with nobody else there: no live hull by the next tick, the report is kept", () => {
  const f = fixture();
  try {
    gateReport(f, SYSTEMS[2]); f.entity.position.x = 1e9;       // (far from the gate: the real pursuit would have had to walk)
    f.refresh(NOW);
    f.tick(NOW);
    assert.equal(f.scene.dynamicEntities.has(7001), false, "the gang's hull is gone");
    assert.equal(f.flight.materialized, false);
    assert.ok(f.flight.huntReport, "flight.huntReport is the only hunt state and it is kept");
    assert.equal(f.flight.huntReport.observedAtMs, NOW);
    assert.equal(f.flight.currentSystemID, SYSTEMS[2], "it follows through the exit gate on virtual travel");
    assert.ok(f.scene.dynamicEntities.has(7777), "a wreck / loot is never touched");
    assert.ok(f.lines.some(l => l.includes("[LivingPilot]") && l.includes("flight=hunting-flight") && l.includes("state=hunt->virtual") && l.includes("reason=no-player")),
      `logged:\n${f.lines.filter(l => l.includes("LivingPilot")).join("\n")}`);
  } finally { f.done(); }
});

test("E1: a backward exit also goes virtual at once and turns the gang round", () => {
  const f = fixture();
  try {
    gateReport(f, SYSTEMS[0]); f.refresh(NOW); f.tick(NOW);
    assert.equal(f.scene.dynamicEntities.has(7001), false);
    assert.equal(f.flight.direction, -1);
    assert.equal(f.flight.currentSystemID, SYSTEMS[0]);
    assert.equal(f.flight.huntReport.observedAtMs, NOW);
  } finally { f.done(); }
});

test("E1: the mark docked in the hunted system: the gang goes virtual, holds on paper and keeps the report until it expires", () => {
  const f = fixture();
  try {
    f.refresh(NOW);
    f.tick(NOW);
    assert.equal(f.scene.dynamicEntities.has(7001), false, "no real hull while nobody is there");
    assert.equal(f.flight.currentSystemID, SYSTEMS[1], "held in the mark's last system");
    assert.ok(f.flight.huntReport);
    assert.equal(f.flight.lastTransitionReason, "searching-last-sighting");
    assert.equal(f.flight.nextTransitionAtMs, NOW + 5000, "the existing 5 s hold tick, no new timer");
    for (let t = 5000; t < 60_000; t += 5000) { f.tick(NOW + t); assert.equal(f.flight.currentSystemID, SYSTEMS[1]); assert.ok(f.flight.huntReport, `held at +${t}`); }
    f.tick(NOW + 60_000);
    assert.equal(f.flight.huntReport, null, "the report expired: the hunt is over");
    assert.equal(f.lines.filter(l => l.includes("state=hunt->virtual")).length, 1, "one transition line, not one per hold tick");
  } finally { f.done(); }
});

test("E1: with a second player still in the system nothing changes (the gang stays physical)", () => {
  const f = fixture({ player: true });
  try {
    gateReport(f, SYSTEMS[2]); f.entity.position.x = 1e9; f.refresh(NOW); f.tick(NOW);
    assert.equal(f.scene.dynamicEntities.has(7001), true, "hull stays");
    assert.equal(f.flight.materialized, true);
    assert.equal(f.flight.currentSystemID, SYSTEMS[1]);
    assert.ok(!f.lines.some(l => l.includes("state=hunt->virtual")));
  } finally { f.done(); }
});

test("E1: the hunt limits stop the paper chase: highsec exit, expired report", () => {
  const f = fixture();
  try {
    gateReport(f, 30_000_142); f.refresh(NOW); f.tick(NOW);
    assert.equal(f.flight.huntReport, null, "highsec: the hunt ends");
    assert.ok(!f.lines.some(l => l.includes("state=hunt->virtual reason=no-player")), "and it is not a paper chase");
  } finally { f.done(); }
  const g = fixture();
  try { g.refresh(NOW); g.tick(NOW + 61_000); assert.equal(g.flight.huntReport, null, "expired"); } finally { g.done(); }
});

test("E1: a stock-backed hull damaged before the mark left keeps its shield / armor / hull on the saved actor through the virtual hop", () => {
  const f = fixture();
  try {
    f.actor.stockReservationID = "reservation-1";               // every real LU hull is issued from corporation stock
    f.entity.conditionState = { damage: 0.4, armorDamage: 0.5, shieldCharge: 0.3, charge: 0.6 };
    gateReport(f, SYSTEMS[2]); f.refresh(NOW); f.tick(NOW);
    const saved = f.universe._testing.getRuntimeStateForTest().actors["prey-hunter"];
    assert.deepEqual(saved.shipCondition, { damage: 0.4, armorDamage: 0.5, shieldCharge: 0.3, charge: 0.6 },
      "written ONCE at the virtualise transition, in the existing actor field");
    const before = JSON.stringify(saved.shipCondition);
    for (let t = 1000; t < 30_000; t += 5000) f.tick(NOW + t);
    assert.equal(JSON.stringify(saved.shipCondition), before, "and not refreshed while virtual");
  } finally { f.done(); }
});

test("E1: the same damage record is written when the gang goes virtual to HOLD (mark docked)", () => {
  const f = fixture();
  try {
    f.actor.stockReservationID = "reservation-1";
    f.entity.conditionState = { damage: 0.2, armorDamage: 0.1, shieldCharge: 0.9, charge: 0.9 };
    f.refresh(NOW); f.tick(NOW);
    assert.deepEqual(f.universe._testing.getRuntimeStateForTest().actors["prey-hunter"].shipCondition,
      { damage: 0.2, armorDamage: 0.1, shieldCharge: 0.9, charge: 0.9 });
  } finally { f.done(); }
});

test("E1: work count: emptied-system hunters do zero scene work after the hop", () => {
  const f = fixture();
  try {
    f.refresh(NOW); f.tick(NOW);
    let reads = 0;
    const real = f.scene.getEntityByID;
    f.scene.getEntityByID = id => { reads += 1; return real(id); };
    for (let t = 5000; t < 55_000; t += 5000) f.tick(NOW + t);
    assert.equal(reads, 0, "ten hold ticks read nothing from the scene");
  } finally { f.done(); }
});
