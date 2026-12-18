"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createPirateHunts } = require("../src/space/npc/ambientTraffic/livingPirateHunts");
const deployments = require("../src/space/npc/ambientTraffic/livingLowsecDeployments");
const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
const FACTION = 500010, CORP = 1000127, NOW = 1_000_000;

// Natural discovery, coordinator custody and the real home permission; only external world/stock/transport seams are fakes.
function fixture(systems) {
  const ids = [101, 102, 103, 104], regionID = corridors.policy.corridors.find(c => c.pirateFactionKey === "guristas").homeRegionIDs[0];
  const world = {
    getSolarSystems: () => ids.map(solarSystemID => ({ solarSystemID, regionID, security: -0.2 })),
    getStargatesForSystem: id => ids.filter(x => x !== id).map(x => ({ itemID: id * 100 + x, destinationSolarSystemID: x })),
    getStations: () => [], getStationByID: () => ({ solarSystemID: 101 }),
    getStaticSceneForSystem: id => [{ itemID: id * 100, kind: "stargate", position: { x: 0, y: 0, z: 0 } }],
  };
  const state = { actors: {}, flights: {}, metrics: {} }, logs = [];
  systems.forEach((systemID, i) => {
    const id = "scout" + i;
    state.actors[id] = { actorID: id, role: "highsec_pirate", corporationID: CORP, homeStationID: 1,
      shipTypeID: 603, stockReservationID: id };
    state.flights[id] = { flightID: id, family: "pirate", pirateRole: "scout", actorIDs: [id], entityIDs: [],
      homeCorporationID: CORP, homeFactionID: FACTION, currentSystemID: systemID, phase: "gate_dwell",
      doctrineFactionKey: "guristas", dynamicRouteSpec: { lowsecPolicyRevision: 1 },
      huntReport: { source: "sighting", observerFlightID: id, observerCorporationID: CORP,
        targetCharacterID: 900 + i, targetID: 9000 + i, typeID: 603, systemID,
        observedAtMs: NOW, expiresAtMs: NOW + 60_000, location: { kind: "sighting", position: { x: 1, y: 0, z: 0 } } } };
  });
  const runtime = {
    journeys: { pathTo: (from, to) => from === to ? [from] : [from, to], assign(id, spec) {
      const f = state.flights[id]; if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, home: { systemID: f.currentSystemID }, status: "outbound", casualties: [] };
      return { success: true };
    }, returnHome: () => ({ success: true }) },
    machines: { getCorporationStockLedger: () => ({ deployments: { getIssue: (_corp, token) => ({
      status: "issued", actorID: token, shipTypeID: 603, items: [] }) } }),
    isFlightAssignmentSupplied: () => true, isFlightPinnedByCombat: () => false },
    persistence: { markFlightDirty() {} }, plan: { getRouteDefinition: () => null },
  };
  const hunts = createPirateHunts({ runtime, world, deployments,
    getCorporationAffiliation: () => ({ factionID: FACTION }),
    policy: { isHuntingGround: id => corridors.forWorld(world).classify(id) === "nullsec" },
    hunterIntel: { fresh: () => [], canSee: () => false, clear() {} }, registry: { getControllerByEntityID: () => null },
    equipment: { points: () => [], isPoint: () => false }, npcEquipment: { resolveNpcHostileModuleDefinition: () => null },
    type: () => ({ mass: 997000 }), sites: { listLowsecMiningSites: () => [] }, transition: { promote() {} },
    orders: { enable() {}, reset() {}, set() {} }, log: { info: line => logs.push(line), warn() {} },
  });
  return { state, logs, hunts, tick() { hunts.tick({ runtime: { scenes: new Map() }, nowMs: NOW,
    pass: new Map([["livingState", state]]) }); } };
}

test("HT2/HN4: own-null-home NATURAL hunt starts obey 3/faction/hour", () => {
  const f = fixture([101, 102, 103, 104]); f.tick();
  assert.equal(Object.values(f.state.flights).filter(flight => flight.pirateHunt).length, 3);
  assert.ok(f.logs.some(line => /refused rate-guard faction/.test(line)), f.logs.join("\n"));
});

test("HT2/HN4: own-null-home NATURAL hunt refuses a second start in the system within 30 min", () => {
  const f = fixture([101, 101]); f.tick();
  assert.equal(Object.values(f.state.flights).filter(flight => flight.pirateHunt).length, 1);
  assert.ok(f.logs.some(line => /refused rate-guard system/.test(line)), f.logs.join("\n"));
});
