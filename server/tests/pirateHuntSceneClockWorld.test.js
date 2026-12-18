"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { stageHunt, atStage } = require("./helpers/npcHuntScenarios");

// Stop before discovery so the first report is written on the offset scene clock.
function world(t, offsetMs) {
  const f = atStage(t, t => stageHunt(t, { dedicatedScout: true }), "retaliation");
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const state = runtime.pass.open(f.now).livingState;
  const flight = state.flights.scout;
  let luNow = f.now, sceneNow = luNow - offsetMs;
  t.mock.method(f.scene, "getCurrentSimTimeMs", () => sceneNow);
  const visibility = [];
  const orderWrites = [];
  const intel = f.behavior.hunterIntel;
  Object.assign(f.controller, { lastAggressorID: 0, lastAggressedAtMs: 0,
    lastAggressorOwnerID: 0, preferredTargetID: 0 });
  require("../src/space/npc/npcThreatMemory").clear(f.controller);
  t.mock.method(require("../src/space/npc/ambientTraffic/livingSimClock"), "simNow", () => luNow);
  const hunts = require("../src/space/npc/ambientTraffic/livingPirateHunts").createPirateHunts({
    orders: { ...f.orders, set(flight, order) {
      orderWrites.push({ flightID: flight.flightID, order });
      f.orders.set(flight, order);
    } },
    hunterIntel: { ...intel, canSee(observer, target, now) {
      const visible = intel.canSee(observer, target, now);
      visibility.push({ now, visible });
      return visible;
    } },
  });
  t.after(() => hunts.disable(luNow));
  // The timestamp is authoritative even when the protection flag has not been cleared yet.
  f.prey.undockInvulnerabilityActive = true;
  f.prey.undockInvulnerabilityUntilMs = sceneNow - 1;
  f.prey.timedInvulnerabilityUntilMs = sceneNow - 1;
  const report = intel.sight(f.scene, f.scout, f.controller, f.prey, sceneNow);
  assert.ok(report, "the real hull sensor sees the player on its scene clock");
  return { ...f, runtime, space, state, flight, intel, hunts, visibility, orderWrites, report,
    get luNow() { return luNow; }, get sceneNow() { return sceneNow; },
    advance(elapsed) {
      luNow = f.now + elapsed;
      sceneNow = luNow - offsetMs;
    },
    tick(elapsed = 0) {
      this.advance(elapsed);
      hunts.tick({ runtime: space, nowMs: luNow, pass: new Map([["livingState", state]]) });
    },
  };
}

for (const offsetMs of [7_200_000, -7_200_000, 0]) {
  const label = `LU minus scene ${offsetMs / 3_600_000}h`;
  test(`${label}: on-grid sighting starts a hunt without pruning or rewriting hull evidence`, { skip }, t => {
    const f = world(t, offsetMs);
    const original = structuredClone(f.controller.hunterReports);
    f.tick();
    assert.deepEqual(f.controller.hunterReports, original, "reading for LU preserves scene-time evidence");
    assert.ok(f.flight.pirateHunt, "the native sighting reaches coordinator.start");
    assert.equal(f.flight.pirateHunt.reason, "scout-discovery");
    const report = f.flight.pirateHunt.report;
    assert.equal(report.observedAtMs, f.luNow);
    assert.equal(report.expiresAtMs, f.luNow + 60_000);
    assert.equal(report.preciseUntilMs, f.luNow + 10_000);
    assert.notEqual(report, f.controller.hunterReports[0]);
  });

  test(`${label}: rebasing preserves evidence age and expires it on the original deadline`, { skip }, t => {
    const f = world(t, offsetMs);
    f.tick(59_000);
    assert.equal(f.controller.hunterReports.length, 1);
    assert.ok(f.flight.pirateHunt);
    const report = f.flight.pirateHunt.report;
    assert.equal(report.observedAtMs, f.luNow - 59_000);
    assert.equal(report.expiresAtMs, f.luNow + 1000);
    assert.equal(report.preciseUntilMs, f.luNow - 49_000);
    f.tick(60_000);
    assert.deepEqual(f.controller.hunterReports, [], "scene expiry still removes genuinely stale evidence");
    assert.equal(f.flight.pirateHunt.phase, "returning");
    assert.equal(f.flight.pirateHunt.reason, "evidence-or-expedition-budget-exhausted");
  });

  test(`${label}: virtual flight evidence already uses LU time`, { skip }, t => {
    const f = world(t, offsetMs);
    f.flight.materialized = false;
    f.flight.entityIDs = [];
    f.flight.huntReport = { ...f.report, virtual: true, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: 0 };
    f.tick();
    assert.ok(f.flight.pirateHunt);
    assert.equal(f.flight.pirateHunt.report.observedAtMs, f.luNow);
    assert.equal(f.flight.pirateHunt.report.expiresAtMs, f.luNow + 60_000);
    assert.equal(f.flight.pirateHunt.report.preciseUntilMs, 0);
  });

  test(`${label}: virtual identity order is reissued on scene time after materialization`, { skip }, t => {
    const f = world(t, offsetMs);
    const systemID = f.flight.currentSystemID, entityIDs = f.flight.entityIDs;
    const scene = f.space.scenes.get(systemID);
    assert.equal(scene, f.scene);
    f.flight.materialized = false;
    f.flight.entityIDs = [];
    f.flight.huntReport = { ...f.report, virtual: true, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: 0 };
    const observedAtMs = f.flight.huntReport.observedAtMs;
    // With no receiving scene the first order must take the approved identity fallback.
    f.space.scenes.delete(systemID);
    try { f.tick(); } finally { f.space.scenes.set(systemID, scene); }
    assert.ok(f.flight.pirateHunt);
    const virtualOrder = f.orderWrites.filter(w => w.flightID === f.flight.flightID).at(-1).order;
    assert.equal(virtualOrder.untilMs, f.luNow + 60_000);
    assert.equal(virtualOrder.report.observedAtMs, observedAtMs);

    f.flight.materialized = true;
    f.flight.entityIDs = entityIDs;
    const writes = f.orderWrites.length;
    f.tick(1000);
    assert.ok(f.orderWrites.length > writes, "the first materialized hunt tick issues a new order");
    const nativeOrder = f.orderWrites.filter(w => w.flightID === f.flight.flightID).at(-1).order;
    assert.notEqual(nativeOrder, virtualOrder);
    assert.equal(nativeOrder.untilMs, virtualOrder.untilMs + f.sceneNow - f.luNow);
    assert.equal(nativeOrder.untilMs - f.sceneNow, 59_000, "reissue preserves the remaining lifetime");
    assert.equal(nativeOrder.report.observedAtMs, observedAtMs + f.sceneNow - f.luNow);
    assert.equal(f.orders.get(f.scout, f.sceneNow).untilMs, nativeOrder.untilMs);
    assert.equal(f.flight.pirateHunt.report.observedAtMs, observedAtMs,
      "the coordinator keeps its LU report while the native order changes clocks");
  });

  test(`${label}: near and tackle observe expired and active scene protection correctly`, { skip }, t => {
    const f = world(t, offsetMs);
    // A persisted LU report lets this independently exercise visibility even on the broken reader.
    f.flight.huntReport = { ...f.report, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: f.luNow + 10_000 };
    f.tick();
    assert.ok(f.flight.pirateHunt);
    f.flight.missionJourney.status = "arrived";
    f.flight.missionJourney.stage = "holding";
    const point = require("../src/space/npc/pirateHuntEquipment").points(f.scout)[0];
    assert.ok(point, "the native scout carries real fitted tackle");
    f.scout.activeModuleEffects.set(point.moduleItem.itemID, { targetID: f.prey.itemID });
    f.tick(1000);
    assert.ok(f.visibility.length >= 2, "both near and tackle consult the hull sensor");
    assert.ok(f.visibility.every(v => v.now === f.sceneNow && v.visible),
      "expired scene protection permits both proximity and tackle confirmation");
    assert.ok(f.flight.pirateHunt.supportIDs.includes("backup"),
      "the visible player lets the scout call its real supplied backup");
    assert.equal(f.flight.pirateHunt.phase, "committed", "visible prey and dispatched support permit commitment");
    assert.equal(f.flight.pirateHunt.attackReleased, true);
    assert.equal(f.flight.pirateHunt.rendezvous.observedAtMs, f.luNow,
      "the coordinator's tackle evidence stays on LU time");
    f.visibility.length = 0;
    f.prey.undockInvulnerabilityUntilMs = f.sceneNow + 30_000;
    f.tick(2000);
    assert.ok(f.visibility.length >= 2);
    assert.ok(f.visibility.every(v => v.now === f.sceneNow && !v.visible),
      "active scene protection prevents proximity and tackle confirmation");
  });

  test(`${label}: flight refresh copies native evidence onto LU time`, { skip }, t => {
    const f = world(t, offsetMs);
    const original = structuredClone(f.controller.hunterReports);
    f.runtime.machines.refreshFlightHunt(f.space, f.flight, f.luNow);
    assert.deepEqual(f.controller.hunterReports, original);
    assert.ok(f.flight.huntReport, "physical flight memory accepts the live report");
    assert.equal(f.flight.huntReport.observedAtMs, f.luNow);
    assert.equal(f.flight.huntUntilMs, f.luNow + 60_000);
    assert.equal(f.flight.huntReport.preciseUntilMs, f.luNow + 10_000);
  });

  test(`${label}: cancellation and LU relay delivery use scene time in the controller`, { skip }, t => {
    const f = world(t, offsetMs);
    f.flight.huntReport = { ...f.report, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: f.luNow + 10_000 };
    f.tick();
    assert.ok(f.flight.pirateHunt);
    f.hunts.disable(f.luNow);
    assert.equal(f.flight.huntCancelledAtMs, f.luNow);
    assert.equal(f.controller.huntCancelledAtMs, f.sceneNow);
    const relay = require("../src/space/npc/ambientTraffic/livingHunterIntel");
    f.flight.huntReport = { ...f.report, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: f.luNow + 10_000 };
    const deliver = () => relay.tick({ runtime: f.space, nowMs: f.luNow,
      pass: new Map([["livingState", f.state]]) });
    deliver();
    assert.deepEqual(f.controller.hunterReports, [], "a cancelled observation cannot return by radio");
    f.advance(2000);
    f.flight.huntReport = { ...f.flight.huntReport, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: 0 };
    const luReport = structuredClone(f.flight.huntReport);
    f.controller.nextThinkAtMs = f.sceneNow + 10_000;
    deliver();
    const received = f.intel.latest(f.controller, f.sceneNow);
    assert.ok(received, "new evidence after cancellation reaches the native controller");
    assert.equal(received.observedAtMs, f.sceneNow);
    assert.equal(received.expiresAtMs, f.sceneNow + 60_000);
    assert.equal(received.preciseUntilMs, 0, "no precise fix remains a zero sentinel");
    assert.equal(f.controller.nextThinkAtMs, f.sceneNow);
    assert.deepEqual(f.flight.huntReport, luReport, "delivering never rewrites the LU report");
  });

  test(`${label}: native gate witnesses cancel on LU time and retain scene evidence`, { skip }, t => {
    const f = world(t, offsetMs);
    f.flight.huntReport = { ...f.report, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: f.luNow + 10_000 };
    f.tick();
    assert.ok(f.flight.pirateHunt);
    f.advance(1000);
    const gate = { itemID: 999992, kind: "stargate", position: { ...f.prey.position },
      destinationSolarSystemID: 30000142 };
    f.intel.witnessGate(f.scene, f.prey, gate, f.sceneNow);
    assert.equal(f.flight.pirateHunt.phase, "returning");
    assert.equal(f.flight.pirateHunt.reason, "witnessed-highsec-exit");
    assert.equal(f.flight.pirateHunt.changedAtMs, f.luNow);
    assert.equal(f.flight.huntCancelledAtMs, f.luNow);
    assert.equal(f.controller.huntCancelledAtMs, f.sceneNow);
    // Cancellation may clear the publisher while publish is still delivering to its neighbours.
    assert.ok(f.controller.hunterReports.every(r => r.observedAtMs === f.sceneNow));
  });

  test(`${label}: LU writes hull orders on scene time before native reads`, { skip }, t => {
    const f = world(t, offsetMs);
    f.flight.huntReport = { ...f.report, observedAtMs: f.luNow,
      expiresAtMs: f.luNow + 60_000, preciseUntilMs: f.luNow + 10_000 };
    f.tick();
    assert.ok(f.flight.pirateHunt);
    f.flight.missionJourney.status = "arrived";
    f.flight.missionJourney.stage = "holding";
    const hunt = f.flight.pirateHunt;
    hunt.phase = "committed";
    hunt.rendezvous = { position: { ...f.scout.position }, observedAtMs: f.luNow };
    const originalReport = structuredClone(hunt.report), originalRendezvous = structuredClone(hunt.rendezvous);
    f.tick(1000);
    const stored = f.orderWrites.filter(w => w.flightID === f.flight.flightID).at(-1).order;
    assert.equal(stored.untilMs, f.sceneNow + 60_000, "the native store already owns a scene-time deadline");
    assert.equal(stored.report.observedAtMs, f.sceneNow - 1000);
    assert.equal(stored.report.preciseUntilMs, f.sceneNow + 9000);
    assert.equal(stored.rendezvous.observedAtMs, f.sceneNow - 1000);
    const order = f.orders.get(f.scout, f.sceneNow);
    assert.equal(order.mode, "committed", "a fresh LU deadline is live in the receiving scene");
    assert.equal(order.untilMs, f.sceneNow + 60_000);
    assert.equal(order.report.preciseUntilMs, f.sceneNow + 9000);
    assert.equal(order.rendezvous.observedAtMs, f.sceneNow - 1000);
    assert.deepEqual(hunt.report, originalReport, "the coordinator's report stays on LU time");
    assert.deepEqual(hunt.rendezvous, originalRendezvous, "the coordinator's tackle evidence stays on LU time");
    f.advance(61_000);
    assert.equal(f.orders.get(f.scout, f.sceneNow).mode, "returning", "order expiry retains its duration");
  });
}
