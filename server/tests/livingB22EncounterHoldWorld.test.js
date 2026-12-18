"use strict";
// b22 B1 #269 H3 (R3): a threatened defender waits in the target system until the attackers land. Real world data
// (real systems and gates), the real scheduler (runScheduledFlights) and the real territory/route pass; the hauler
// is virtual (no hulls), so this is the route logic only. Single world file: EVEJS_TEST_WORLD=1, no server boot.
//   RED today: the defender's route advances during staging, it leaves, and the fight is called off as defender-left.
//   Controls: after call-off it resumes its route from the same node (its own next step runs); held 10 minutes -> no refusal/stall fields set.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function setup(t, { tracked = false } = {}) {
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
  const route = { routeID: "b22-hold-route", kind: "network", systemIDs: [UTOPIA, LITOM],
    endpointStationIDs: [data.getStationsForSystem(UTOPIA)[0].itemID, data.getStationsForSystem(LITOM)[0].itemID],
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
    phase: "virtual_transit", materialized: false, entityIDs: [], nextTransitionAtMs: NOW + 1_000, encounterID: "LUC-1" });
  const encounter = { encounterID: "LUC-1", phase: "staging", defendersKeepWorking: true, wingsTravel: true,
    targetSystemID: UTOPIA, attackerFlightID: "none", defenderFlightID: "client",
    attackerFlightIDs: [], defenderFlightIDs: ["client"], participantSnapshots: {} };
  const { state } = world.installUniverse({ nowMs: NOW, actors: [pilot], flights: [client], encounters: { "LUC-1": encounter },
    corporateTerritories: { rules: { empireTerritoryRevision: 1 }, corporations: [{ corporationID: ARCHANGELS,
      bases: [{ stationID: pilot.homeStationID, systemID: archangelsStation.solarSystemID, operatingSystemIDs: [UTOPIA, LITOM] }] }] } });
  runtime._testing.setRouteDefinitionsForTest([route]);
  const space = { scenes: new Map() };
  return { runtime, state, client, encounter, space, NOW, UTOPIA, LITOM,
    run(at) { simNow = at; runtime.machines.rebuildFlightSchedule(at); runtime.machines.runScheduledFlights(space, at); } };
}

test("R3: a threatened hauler mid-route stays in the target system for the whole staging window", { skip }, (t) => {
  const f = setup(t);
  for (let at = f.NOW + 2_000; at <= f.NOW + 600_000; at += 5_000) f.run(at);    // 10 minutes held
  assert.equal(f.client.currentSystemID, f.UTOPIA, "it did not leave");
  assert.equal(f.client.currentNodeIndex, 0);
  assert.equal(f.client.phase, "virtual_transit", "no dock, no warp: it is still where the threat found it");
  assert.equal(f.client.encounterID, "LUC-1");
  assert.equal(f.client.lastError, undefined, "held time raises no stall or refusal");
  assert.equal(f.client.territoryRefusals, undefined);
});

test("R3 control: after call-off the hauler resumes its trip from the same node", { skip }, (t) => {
  const f = setup(t);
  for (let at = f.NOW + 2_000; at <= f.NOW + 60_000; at += 5_000) f.run(at);
  assert.equal(f.client.currentNodeIndex, 0);
  f.encounter.phase = "resolved"; f.client.encounterID = null;      // the conflict tick's call-off release
  for (let at = f.NOW + 65_000; at <= f.NOW + 120_000; at += 5_000) f.run(at);
  assert.equal(f.client.routeID, "b22-hold-route", "the same route");
  assert.equal(f.client.currentNodeIndex, 0, "from the same node");
  assert.notEqual(f.client.phase, "virtual_transit", "its own next step ran (it docked at the node it was held at)");
});
