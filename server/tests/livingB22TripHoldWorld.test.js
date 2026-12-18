"use strict";
// b22 B1 #285 (T2) + TRIP-3/6/7: a tracked work trip is HELD while its flight is in an encounter and resumes at its
// cursor afterwards. Real world data, the real runtime (journeys, scheduler, conflict pass); the hauler is virtual.
//   hold      the journey does not advance while encounterID is set (and nothing new is saved: derived hold)
//   TRIP-6    save while held + reload -> still held; encounterID with no encounter -> released within ONE conflict tick
//   resolve   a resolved fight lets the trip go with the SAME journey record (no return-home, no restart)
// Single world file: EVEJS_TEST_WORLD=1, no server boot.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function setup(t, { encounter: withEncounter = true, phase = "active" } = {}) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const data = require("../src/space/worldData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const npcData = require("../src/space/npc/npcData");
  const NOW = 1_800_000_000_000, UTOPIA = 30001045, LITOM = 30001048;
  const ARCHANGELS = 1000124, ANGELS = 500011;
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const gateBetween = (a, b) => data.getStargatesForSystem(a).find(g => g.destinationSolarSystemID === b);
  const archangelsStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === ARCHANGELS);
  const stationA = data.getStationsForSystem(UTOPIA)[0], stationB = data.getStationsForSystem(LITOM)[0];
  const route = { routeID: "b22-trip-route", kind: "network", systemIDs: [UTOPIA, LITOM],
    endpointStationIDs: [stationA.itemID || stationA.stationID, stationB.itemID || stationB.stationID],
    edges: [{ sourceSystemID: UTOPIA, destinationSystemID: LITOM,
      sourceGateID: gateBetween(UTOPIA, LITOM).itemID, destinationGateID: gateBetween(LITOM, UTOPIA).itemID }] };
  const profileID = catalog.getLivingProfileID("jita_hauler_standard_tayra_v1");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const pilot = world.actor("hauler", { ...governance, actorID: "hauler", flightID: "client", profileID,
    shipTypeID: profile.shipTypeID, corporationID: ARCHANGELS, factionID: ANGELS,
    homeStationID: archangelsStation.stationID || archangelsStation.itemID, currentSystemID: UTOPIA, skillTier: "specialist" });
  const client = world.flight("client", [pilot], { family: "hauler", routeID: route.routeID,
    homeCorporationID: ARCHANGELS, operationalBaseStationID: pilot.homeStationID,
    homeSystemID: archangelsStation.solarSystemID, currentSystemID: UTOPIA, currentNodeIndex: 0, direction: 1,
    phase: "docked", materialized: false, entityIDs: [], nextTransitionAtMs: NOW + 1_000 });
  const encounter = { encounterID: "LUC-1", phase, defendersKeepWorking: true, wingsTravel: true,
    targetSystemID: UTOPIA, attackerFlightID: "none", defenderFlightID: "client",
    attackerFlightIDs: [], defenderFlightIDs: ["client"], participantSnapshots: {},
    startsAtMs: NOW, startedAtMs: NOW, endsAtMs: NOW + 500_000, scheduledAtMs: NOW };
  const { state } = world.installUniverse({ nowMs: NOW, actors: [pilot], flights: [client],
    ...(withEncounter ? { encounters: { "LUC-1": encounter } } : {}),
    corporateTerritories: { rules: { empireTerritoryRevision: 1 }, corporations: [{ corporationID: ARCHANGELS,
      bases: [{ stationID: pilot.homeStationID, systemID: archangelsStation.solarSystemID, operatingSystemIDs: [UTOPIA, LITOM] }] }] } });
  runtime._testing.setRouteDefinitionsForTest([route]);
  const assigned = runtime.journeys.assign("client", { ownerID: "trip-1", kind: "freight",
    destination: { systemID: LITOM, anchorID: stationB.itemID || stationB.stationID } }, NOW);
  assert.equal(assigned.success, true, assigned.errorMsg);
  client.encounterID = "LUC-1";
  const space = { scenes: new Map() };
  const run = (at) => { simNow = at; runtime.machines.rebuildFlightSchedule(at); runtime.machines.runScheduledFlights(space, at); };
  const conflictTick = (at) => { simNow = at; return runtime.pass.dispatchConflict(space, at); };
  return { runtime, state, client, encounter: state.encounters["LUC-1"], space, NOW, UTOPIA, LITOM, run, conflictTick, journey: client.missionJourney };
}

const moved = (f) => f.journey.cursor > 0 || f.journey.stage === "holding" || f.journey.status === "arrived";

test("the trip is held while encounterID is set (10 minutes), then nothing is stuck", { skip }, (t) => {
  const f = setup(t);
  for (let at = f.NOW + 2_000; at <= f.NOW + 600_000; at += 5_000) f.run(at);
  assert.equal(moved(f), false, "no leg completed");
  assert.equal(f.client.currentSystemID, f.UTOPIA);
  assert.equal(f.client.missionJourney, f.journey, "same record");
  assert.equal(f.journey.status, "outbound");
  assert.equal(f.journey.ownerID, "trip-1");
});

test("TRIP-6: saved while held and reloaded, it is still held and resumes after the fight", { skip }, (t) => {
  const f = setup(t);
  for (let at = f.NOW + 2_000; at <= f.NOW + 200_000; at += 5_000) f.run(at);
  const saved = JSON.parse(JSON.stringify({ flight: f.client, encounter: f.state.encounters["LUC-1"] }));
  f.state.flights.client = saved.flight; f.state.encounters["LUC-1"] = saved.encounter;     // the reload
  const journey = saved.flight.missionJourney;
  for (let at = f.NOW + 201_000; at <= f.NOW + 450_000; at += 5_000) f.run(at);
  assert.equal(journey.cursor, 0, "still held after the reload");
  f.conflictTick(f.NOW + 510_000);                                                         // endsAtMs passed: resolves
  assert.equal(saved.encounter.phase, "resolved");
  assert.equal(saved.flight.encounterID, null);
  assert.equal(saved.flight.missionJourney, journey, "the same journey, not returned and not restarted");
  assert.notEqual(journey.status, "returning");
  for (let at = f.NOW + 511_000; at <= f.NOW + 900_000 && journey.cursor === 0 && journey.status === "outbound"; at += 5_000) f.run(at);
  assert.ok(journey.cursor > 0 || journey.stage === "holding" || journey.status === "arrived", "it resumed");
});

test("TRIP-6/7: encounterID set but the encounter no longer exists -> released within ONE conflict tick, then the trip runs", { skip }, (t) => {
  const f = setup(t, { encounter: false });
  assert.equal(f.client.encounterID, "LUC-1");
  for (let at = f.NOW + 2_000; at <= f.NOW + 20_000; at += 5_000) f.run(at);
  assert.equal(moved(f), false, "held while the dangling id stands");
  f.conflictTick(f.NOW + 21_000);
  assert.equal(f.client.encounterID, null, "one conflict tick");
  for (let at = f.NOW + 22_000; at <= f.NOW + 400_000 && !moved(f); at += 5_000) f.run(at);
  assert.equal(moved(f), true, "no stuck hold");
});
