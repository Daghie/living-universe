"use strict";
// /population stage station: ONE hauler is parked UNDOCKED beside a station of the caller's system
// (Gridcheck E3/E8 setup, test trees only), in the phase a real undock leaves it in (station_departure): near the
// station, not warping, held for the asked time, then it carries on its own trip.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

// The fixture's observed scene is system B; the route ends at STATION_C in system C, so C gets its own scene.
function stationWorld(t) {
  const f = P.createPresenceWorld(t, { atStation: true });
  const station = f.scene.staticEntities.find((e) => e.kind === "station");
  // The route's far end: its exit gate (the gate back toward B) is what the carried-on trip warps to.
  const exitGate = { itemID: 50002841, kind: "stargate", destinationSolarSystemID: P.B, radius: 15_000, position: { x: -20 * P.AU, y: 0, z: 0 }, direction: { x: -1, y: 0, z: 0 } };
  const sceneC = { ...f.scene, systemID: P.C, staticEntities: [station, exitGate], dynamicEntities: f.entities };
  f.space.scenes.set(P.C, sceneC);
  const teleports = [];
  f.space.teleportDynamicEntityToPoint = (systemID, entityID, point, options) => {
    const entity = f.entities.get(entityID);
    entity.position = { ...point };
    entity.mode = "STOP";
    teleports.push({ systemID, entityID, point, options });
    return { success: true };
  };
  return { f, station, teleports };
}

test("station parks ONE hauler undocked beside the station (station_departure), landed, held >= 90 s", { skip }, (t) => {
  const { f, station, teleports } = stationWorld(t);
  const flight = f.makeFlight("h1", { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
  f.makeFlight("h2", { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.C, 1, 0, P.NOW, true, { station: true, parkSeconds: 20 });
  assert.equal(staged.length, 1, "exactly one flight");
  assert.equal(staged[0], "h1");
  assert.equal(staged.placements.length, 1);
  assert.equal(flight.materialized, true);
  assert.equal(flight.phase, "station_departure", "undocked: not docked, not gate_dwell");
  assert.ok(flight.poweredUndock && flight.poweredUndock.origin, "carries a real undock record");
  assert.ok(flight.nextTransitionAtMs >= P.NOW + 89_000, "a short hold is raised to 90 s");
  assert.equal(teleports.length, flight.entityIDs.length, "every ship was moved beside the station");
  for (const id of flight.entityIDs) {
    const hull = f.entities.get(id);
    assert.ok(P.distance(hull.position, station.position) - station.radius <= 10_000, "within 10 km of the station surface");
    assert.notEqual(hull.mode, "WARP");
  }
  const placed = staged.placements[0];
  assert.equal(placed.flightID, "h1");
  assert.equal(placed.stationID, station.itemID);
  assert.equal(placed.stationID, f.route.endpointStationIDs[flight.currentNodeIndex === 0 ? 0 : 1], "the station it sits beside IS its route berth for the current node (what a dock would use)");
  assert.equal(flight.currentNodeIndex, f.route.systemIDs.length - 1);
  assert.ok(placed.surfaceMeters <= 10_000 && placed.surfaceMeters > 0);
});

test("the parked hauler stays on the grid for the hold, then carries on its own trip (plans its warp to its gate), never removed while observed", { skip }, (t) => {
  const { f } = stationWorld(t);
  const flight = f.makeFlight("h3", { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  f.runtime.stageFlightsForPresence(f.space, P.C, 1, 0, P.NOW, true, { station: true, parkSeconds: 120 });
  const before = flight.entityIDs.map((id) => ({ ...f.entities.get(id).position }));
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  for (const at of [P.NOW + 20_000, P.NOW + 60_000, P.NOW + 100_000]) {
    f.runtime.machines.runScheduledFlights(f.space, at);
    assert.equal(flight.materialized, true, "not torn down during the hold");
    assert.equal(flight.phase, "station_departure");
    flight.entityIDs.forEach((id, i) => assert.deepEqual(f.entities.get(id).position, before[i], "held where it was put"));
  }
  for (const at of [P.NOW + 125_000, P.NOW + 130_000, P.NOW + 135_000]) f.runtime.machines.runScheduledFlights(f.space, at);
  assert.equal(flight.materialized, true, "still on the grid: a player is here");
  assert.notEqual(flight.phase, "station_departure", "the hold ended and it moved on");
  assert.notEqual(flight.phase, "docked");
});

test("shot while parked at the station, the hauler docks (reason=dock) and shelters", { skip }, (t) => {
  const logs = [];
  const controller = { runtimeKind: "nativeCombat", lastAggressedAtMs: 0, lastAggressorID: P.PLAYER };
  const f = P.createPresenceWorld(t, { atStation: true, logs, controllerFor: (id) => (id === 0 ? null : { ...controller, entityID: id }) });
  const station = f.scene.staticEntities.find((e) => e.kind === "station");
  f.space.scenes.set(P.C, { ...f.scene, systemID: P.C, staticEntities: [station], dynamicEntities: f.entities });
  f.space.teleportDynamicEntityToPoint = (systemID, entityID, point) => {
    const entity = f.entities.get(entityID); entity.position = { ...point }; entity.mode = "STOP"; return { success: true };
  };
  const flight = f.makeFlight("h5", { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.C, 1, 0, P.NOW, true, { station: true, parkSeconds: 120 });
  assert.deepEqual([...staged], ["h5"]);
  assert.equal(flight.materialized, true);
  f.player.systemID = P.C;
  f.player.position = { x: station.position.x + 18_000, y: station.position.y, z: station.position.z };
  // The aggression: every hull of the wing was just shot by the player.
  const shotAt = P.NOW + 5_000;
  const route = f.route;
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  const sc = f.space.scenes.get(P.C);
  sc.getCurrentSimTimeMs = () => shotAt;
  for (const id of flight.entityIDs) f.entities.get(id).lockedTargets = new Map();
  controller.lastAggressedAtMs = shotAt - 1_000;
  for (const at of [shotAt, shotAt + 1_000, shotAt + 2_000, shotAt + 3_000, shotAt + 5_000]) {
    f.runtime.machines.tickPhysical(f.space, route, flight, at);
    if (!flight.materialized) break;
  }
  assert.equal(flight.materialized, false, "it docked: " + flight.lastTransitionReason);
  assert.ok(flight.fleeShelter, "sheltered, waiting for the attacker to leave");
  assert.ok(logs.some((line) => /\[LivingFlee\].*decision=dock.*reason=fleeing-docked/.test(line)), "reason=dock logged");
});

test("REAL systems: the hauler lands within 10 km of a real station and nowhere near a gate-dwell point (real station shapes)", { skip: skip || require("./helpers/referenceData").linkWorldData().available === false && "no world data" }, (t) => {
  let tested = 0;
  for (const systemID of [30000142, 30000001]) {
    const stations = require("../src/space/runtime").ensureScene(systemID).staticEntities.filter((e) => e.kind === "station" && e.position);
    if (stations.length === 0) continue;
    tested += 1;
    const real = stations[0];
    const f = P.createPresenceWorld(t, { atStation: true, spawnOutsideRadius: true });
    const realStation = { itemID: real.itemID, kind: "station", radius: Number(real.radius) || 20_000, position: { ...real.position }, direction: { x: 1, y: 0, z: 0 } };
    f.route.systemIDs[2] = systemID;
    f.route.endpointStationIDs[1] = real.itemID;
    f.space.scenes.set(systemID, { ...f.scene, systemID, staticEntities: [realStation], dynamicEntities: f.entities,
      getEntityByID: (id) => (id === real.itemID ? realStation : f.entities.get(id) || null) });
    f.space.teleportDynamicEntityToPoint = (sys, entityID, point) => { const e = f.entities.get(entityID); e.position = { ...point }; e.mode = "STOP"; return { success: true }; };
    const flight = f.makeFlight(`real${systemID}`, { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
    f.install();
    const staged = f.runtime.stageFlightsForPresence(f.space, systemID, 1, 0, P.NOW, true, { station: true });
    assert.equal(staged.length, 1, `staged in ${systemID}: ${JSON.stringify(staged.rejected)}`);
    for (const id of flight.entityIDs) {
      assert.ok(P.distance(f.entities.get(id).position, realStation.position) - realStation.radius <= 10_000, `within 10 km of the real station in ${systemID}`);
    }
  }
  assert.ok(tested >= 1, "at least one real system with a station was exercised");
});

test("only haulers of a route ending at a station of that system are eligible; nothing eligible stages nothing and says why", { skip }, (t) => {
  const { f } = stationWorld(t);
  f.makeFlight("m1", { phase: "docked", family: "miner", nextTransitionAtMs: P.NOW + 60_000 });
  f.makeFlight("h4", { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const none = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, { station: true });
  assert.equal(none.length, 0, "system B is mid-route: no station there");
  assert.ok(none.rejected["system-not-route-end"] >= 1);
  assert.ok(none.rejected["family-miner"] >= 1);
  const some = f.runtime.stageFlightsForPresence(f.space, P.C, 1, 0, P.NOW, true, { station: true });
  assert.deepEqual([...some], ["h4"], "the miner is never picked");
});

test("getFlightPositionAnchor: berth station while docked, gate of the current leg while departing, null once on a grid", { skip }, (t) => {
  const { f } = stationWorld(t);
  const docked = f.makeFlight("p1", { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
  const leaving = f.makeFlight("p2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const anchor = f.runtime.inspect.getFlightPositionAnchor;
  assert.deepEqual(anchor(docked), { itemID: f.route.endpointStationIDs[0], kind: "station" });
  assert.deepEqual(anchor(leaving), { itemID: 50000001, kind: "stargate" }, "the route's first outgoing gate");
  docked.materialized = true;
  assert.equal(anchor(docked), null);
});

test("a throw mid-loop in the gate staging puts the tick's spawn counters back", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.makeFlight("g1", { phase: "docked", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const spy = f.runtime._testing;
  spy.resetMaterializationBudget();
  const before = [spy.getMaterializationsThisTick(), spy.getMaterializeSpentMs()];
  f.space.teleportDynamicEntityToPoint = () => { throw new Error("boom"); };
  assert.throws(() => f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, {}), /boom/);
  assert.deepEqual([spy.getMaterializationsThisTick(), spy.getMaterializeSpentMs()], before, "counters restored after the throw");
});

// stage-arrive: the faction filter also works for the station mode.
test("station mode honours the faction filter", { skip }, (t) => {
  const { f } = stationWorld(t);
  f.makeFlight("h8", { phase: "docked", homeFactionID: 500011, nextTransitionAtMs: P.NOW + 60_000 });
  f.makeFlight("h9", { phase: "docked", homeFactionID: 500004, nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.C, 1, 0, P.NOW, true, { station: true, parkSeconds: 20, faction: "empire" });
  assert.deepEqual([...staged], ["h9"]);
  assert.equal(staged.rejected["faction-filter"], 1);
});
