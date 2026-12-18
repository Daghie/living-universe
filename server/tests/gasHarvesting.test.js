"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createGasHarvesting } = require("../src/_secondary/gasHarvesting");
const { createKnownSpaceIceExpeditions } = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");
const typeID = 30370;
function fixture(count = 1) {
  const state = { flights: {} }, events = [], held = new Set();
  for (let i = 0; i < count; i++) state.flights[`wing-${i}`] = { flightID: `wing-${i}`, family: "miner",
    currentSystemID: 1, homeCorporationID: 10, homeFactionID: 20, homeStationID: 30,
    phase: "docked", holdUnits: 0, actorIDs: [`miner-${i}`, `support-${i}`] };
  const site = { instanceID: 40, siteID: 50, generation: 2, systemID: 2,
    position: { x: 1, y: 2, z: 3 }, defendersPresent: false,
    clouds: [{ cloudID: 60, typeID, remainingQuantity: 10000, unitVolumeM3: 1 }] };
  const sites = [site];
  let demands = [], checkpoint = true;
  const journeys = {
    assign(id, spec) { state.flights[id].missionJourney = { ...spec, status: "traveling" }; return { success: true }; },
    divert(id, ownerID, destination) { state.flights[id].missionJourney = { ownerID, destination, status: "traveling" };
      return { success: true }; },
    returnHome(id, ownerID) { state.flights[id].missionJourney = { ownerID, destination: { systemID: 1, anchorID: 30 },
      status: "traveling" }; return { success: true }; },
  };
  const ports = { journeys, enabled: () => true, checkpoint: () => checkpoint,
    mark: () => {}, holdUnits: flight => flight.holdUnits,
    listFleets: () => Object.values(state.flights).filter(flight => !flight.gasExpedition && !flight.missionJourney)
      .map(flight => ({ ...flight, corporationID: 10, factionID: 20 })),
    qualifyFlight: () => ({ success: true }), rankSystem: () => ({ success: true,
      pathSystemIDs: [1, 2], jumpCount: 1, systemCostMs: 10 }),
    rankField: (_summary, field) => field.defendersPresent ? { success: false, errorMsg: "GAS_SITE_DEFENDERS_ACTIVE" }
      : { success: true, withinSystemCostMs: 10 },
    destinationStation: () => ({ stationID: 30, systemID: 1 }),
    refitWing(flight, family) { events.push(["refit", family, ...flight.actorIDs]); return { success: true }; },
    workDurationMs: () => 100,
    finishMining: () => true,
    beginMining: flight => { flight.miningManifest = { cycleID: "finite-trip" }; },
    mine(flight, _route, _now, done) { if (!done) return false;
      flight.holdUnits = Math.min(5, site.clouds[0].remainingQuantity);
      site.clouds[0].remainingQuantity -= flight.holdUnits; events.push(["mine", flight.holdUnits]); return true; },
    deposit(flight) { flight.miningManifest.depositID = "custody-trip";
      flight.miningManifest.deliveredUnits = flight.holdUnits; return true; },
    clearCargo: flight => { flight.holdUnits = 0; },
  };
  const service = createGasHarvesting({ state: () => state, createExpeditions: createKnownSpaceIceExpeditions,
    systems: () => [2], sites: { findGasSites: () => sites }, shortfalls: () => demands,
    volume: () => 1, held: id => held.has(id), enabled: () => true,
    finished: flight => events.push(["refit", "ore", ...flight.actorIDs]),
    ports: { ...ports, isTaskHeld: id => held.has(id) } });
  const request = (owner = "gas-task", units = 5) => ({ missionID: owner, factionID: 20, corporationID: 10,
    stationID: 30, typeID, requestedUnits: units, nowMs: 1000 });
  const select = req => { const selected = service.plan(req);
    assert.equal(selected.success, true, JSON.stringify(selected));
    return { ...req, gasPlan: selected.data, gasClaim: selected.data.claim }; };
  return { state, site, sites, service, events, held, request, select, setDemand: rows => { demands = rows; },
    failCheckpoint: () => { checkpoint = false; }, ports };
}
function arrive(flight, systemID, anchorID) {
  flight.currentSystemID = systemID;
  Object.assign(flight.missionJourney, { status: "arrived", destination: { systemID, anchorID } });
}
test("a whole wing refits, travels to a no-probe site, transfers finite cargo, settles and returns to ore", () => {
  const f = fixture(), req = f.select(f.request());
  assert.equal(f.service.claim(req).success, true);
  const flight = f.state.flights[req.gasPlan.flightID];
  assert.deepEqual(f.events[0], ["refit", "gas", "miner-0", "support-0"]);
  assert.equal(flight.missionJourney.kind, "known_space_gas");
  f.service.tick(1001); assert.equal(f.events.some(row => row[0] === "mine"), false);
  arrive(flight, 2, 50); f.service.tick(1002); f.service.tick(1102);
  assert.equal(f.site.clouds[0].remainingQuantity, 9995);
  assert.equal(flight.gasExpedition.status, "delivering");
  arrive(flight, 1, 30); f.service.tick(1103);
  assert.equal(flight.gasExpedition.status, "settling"); assert.equal(flight.holdUnits, 0);
  flight.miningManifest.depositStatus = "credited"; f.service.tick(1104);
  assert.equal(flight.gasExpedition.deliveredUnits, 5);
  delete flight.missionJourney; flight.lastMissionJourney = { ownerID: "gas-task", status: "returned" };
  f.service.tick(1105); assert.equal(flight.gasExpedition, undefined);
  assert.deepEqual(f.events.at(-1), ["refit", "ore", "miner-0", "support-0"]);
});
test("claim rechecks finite supply, rotation and defenders before spending a fit", () => {
  for (const [mutate, error] of [
    [site => { site.clouds[0].remainingQuantity = 0; }, "GAS_FIELD_SUPPLY_CHANGED"],
    [site => { site.generation++; }, "GAS_FIELD_GENERATION_CHANGED"],
    [site => { site.expiresAtMs = 999; }, "GAS_FIELD_GENERATION_CHANGED"],
    [site => { site.defendersPresent = true; }, "GAS_SITE_DEFENDERS_ACTIVE"],
  ]) {
    const f = fixture(), req = f.select(f.request()); mutate(f.site);
    assert.equal(f.service.claim(req).errorMsg, error); assert.deepEqual(f.events, []);
  }
});
test("defenders appearing after departure prevent extraction and trigger the real return path", () => {
  const f = fixture(), req = f.select(f.request()); f.service.claim(req);
  const flight = f.state.flights[req.gasPlan.flightID]; arrive(flight, 2, 50);
  f.site.defendersPresent = true; f.service.tick(1002);
  assert.equal(flight.gasExpedition.status, "returning");
  assert.equal(f.events.some(row => row[0] === "mine"), false);
});
test("a capsuleer task hold blocks new claims and keeps the current trip from harvesting", () => {
  const f = fixture(), req = f.select(f.request());
  f.held.add("gas:gas-task");
  assert.equal(f.service.claim(req).errorMsg, "CAPSULEER_TASK_ONE_HOUR_HOLD");
  f.held.clear(); assert.equal(f.service.claim(req).success, true);
  const flight = f.state.flights[req.gasPlan.flightID]; arrive(flight, 2, 50);
  f.held.add("gas:gas-task"); f.service.tick(3601000);
  assert.equal(flight.gasExpedition.status, "outbound");
  f.held.clear(); f.service.tick(3601001); assert.equal(flight.gasExpedition.status, "mining");
});
test("empty actual recipe demand does not probe the gas interface or scan wings every tick", () => {
  let scanned = 0;
  const state = { flights: new Proxy({}, { ownKeys() { scanned++; return []; } }) };
  const service = createGasHarvesting({ state: () => state, createExpeditions: createKnownSpaceIceExpeditions,
    shortfalls: () => [], systems: () => { throw Error("unneeded site lookup"); }, sites: {},
    ports: { listFleets: () => [], rankSystem: () => ({ success: false }), rankField: () => ({ success: false }) } });
  for (let now = 1000; now < 100000; now += 1000) service.tick(now);
  assert.equal(scanned, 1);
});
test("more than thirty switched wings can claim separate sites; an occupied site cannot take another wing", () => {
  const f = fixture(41);
  // Owner decision B replaces quantity sharing with one wing per whole site.
  f.site.clouds[0].remainingQuantity = 5;
  for (let i = 1; i < 40; i++) f.sites.push({ ...f.site, instanceID: 40 + i, siteID: 50 + i,
    clouds: [{ ...f.site.clouds[0], cloudID: 60 + i }] });
  for (let i = 0; i < 40; i++) assert.equal(f.service.claim(f.select(f.request(`task-${i}`))).success, true);
  assert.equal(Object.values(f.state.flights).filter(flight => flight.gasExpedition).length, 40);
  assert.equal(f.events.length, 40);
  const refused = f.service.plan(f.request("fully-booked"));
  assert.equal(refused.success, false);
  assert.equal(refused.data.diagnostics.largestFreeUnits, 0);
  assert.equal(f.events.length, 40, "fully booked supply spends no equipment");
});
test("claim rechecks competing reservations made after planning, before refitting another wing", () => {
  const f = fixture(2);
  f.site.clouds[0].remainingQuantity = 5;
  const first = f.select(f.request("first")), stale = f.select(f.request("second"));
  stale.gasPlan.flightID = "wing-1";
  assert.equal(f.service.claim(first).success, true);
  assert.equal(f.service.claim(stale).errorMsg, "GAS_FIELD_SUPPLY_CHANGED");
  assert.equal(f.events.length, 1);
});
test("harvested cargo still holds its whole gas site until the wing leaves", () => {
  const f = fixture(2);
  f.site.clouds[0].remainingQuantity = 10;
  const first = f.select(f.request("first"));
  f.service.claim(first);
  const flight = f.state.flights[first.gasPlan.flightID];
  flight.holdUnits = 5; f.site.clouds[0].remainingQuantity = 5;
  assert.equal(f.service.plan(f.request("second")).success, false);
  flight.gasExpedition.status = "delivering";
  flight.currentSystemID = 2;
  assert.equal(f.service.plan(f.request("second")).success, false);
  flight.currentSystemID = 1;
  flight.gasExpedition.claim.status = "released";
  assert.equal(f.service.plan(f.request("second")).success, true);
});
test("a failed assignment checkpoint still keeps the operation in the active recovery index", () => {
  const f = fixture(), req = f.select(f.request()); f.failCheckpoint();
  assert.equal(f.service.claim(req).success, false);
  assert.ok(f.state.flights[req.gasPlan.flightID].gasExpedition);
  f.service.tick(1002);
  assert.ok(f.state.flights[req.gasPlan.flightID].gasExpedition.pendingDurabilityBoundary);
});

// b26 #371: the trip outcome line covers gas trips too (same trip owner, "[GasExpedition]", GAS_ codes).
test("#371 a delivered gas trip logs one outcome line; a timed-out one logs GAS_TRIP_TIMED_OUT once", () => {
  for (const timeout of [false, true]) {
    const f = fixture(), lines = [];
    const log = { info: line => lines.push(["info", line]), warn: line => lines.push(["warn", line]) };
    const service = createGasHarvesting({ state: () => f.state, createExpeditions: createKnownSpaceIceExpeditions,
      systems: () => [2], sites: { findGasSites: () => f.sites }, shortfalls: () => [], volume: () => 1,
      held: () => false, enabled: () => true, finished: () => {}, ports: { ...f.ports, log, isTaskHeld: () => false } });
    const req = { ...f.request(), gasPlan: null };
    const selected = service.plan(req);
    assert.equal(selected.success, true, JSON.stringify(selected));
    assert.equal(service.claim({ ...req, gasPlan: selected.data, gasClaim: selected.data.claim }).success, true);
    const flight = f.state.flights[selected.data.flightID];
    arrive(flight, 2, 50); service.tick(1002);
    if (timeout) {
      for (let n = 1; n <= 4; n++) service.tick(1000 + 6 * 60 * 60_000 + n);
      const timeouts = lines.filter(([, line]) => line.includes("GAS_TRIP_TIMED_OUT"));
      assert.equal(timeouts.length, 1, JSON.stringify(lines));
      assert.match(timeouts[0][1], /^\[GasExpedition\] gas op gas-task flight=wing-0 GAS_TRIP_TIMED_OUT/);
      continue;
    }
    service.tick(1102);
    arrive(flight, 1, 30); service.tick(1103);
    flight.miningManifest.depositStatus = "credited"; service.tick(1104);
    delete flight.missionJourney; flight.lastMissionJourney = { ownerID: "gas-task", status: "returned" };
    service.tick(1105); service.tick(1106);
    const outcomes = lines.filter(([, line]) => line.includes("outcome="));
    assert.equal(outcomes.length, 1, JSON.stringify(lines));
    assert.match(outcomes[0][1], /^\[GasExpedition\] gas op gas-task flight=wing-0 outcome=complete delivered=5/);
  }
});
