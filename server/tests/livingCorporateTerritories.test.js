"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createTerritories } = require("../src/space/npc/ambientTraffic/livingCorporateTerritories");

function fixture() {
  const systems = [1, 2, 3, 4, 5, 6, 7].map(solarSystemID => ({ solarSystemID, security: 0.2, factionID: 1 }));
  const stations = [1, 2, 3, 4, 5].map(stationID => ({ stationID, solarSystemID: stationID,
    corporationID: stationID === 5 ? 20 : 10, stationName: `Station ${stationID}` }));
  const routes = [1, 2, 3, 4].map(id => ({ routeID: `haul${id}`, kind: "network",
    systemIDs: Array.from({ length: id + 1 }, (_, i) => i + 1), endpointStationIDs: [1, id + 1] }));
  routes.push({ routeID: "mine", kind: "duty", stationID: 1, systemID: 1, systemIDs: [1] });
  return { corporations: [{ corporationID: 10, factionID: 1, families: ["miner", "hauler", "police"] },
    { corporationID: 20, factionID: 1, pirateFactionKey: "pirate", families: ["pirate"] },
    { corporationID: 30, factionID: 1, families: ["hauler"] }], routes,
    getRegionalFaction: (_station, system) => ({ factionID: system.factionID }), registeredHQ: () => 2,
    worldData: { getStations: () => stations, getSolarSystems: () => systems,
      getSolarSystemByID: id => systems.find(s => s.solarSystemID === id),
      getStargatesForSystem: id => [id - 1, id + 1].filter(n => n >= 1 && n <= 7)
        .map(destinationSolarSystemID => ({ destinationSolarSystemID })) } };
}

test("homes remain stable under reordered inputs and concentrate industry with guards", () => {
  const inputs = fixture();
  const first = createTerritories(inputs);
  const second = createTerritories({ ...inputs, corporations: [...inputs.corporations].reverse(), routes: [...inputs.routes].reverse() });
  assert.deepEqual(first.audit, second.audit);
  const corp = first.audit.corporations[0];
  assert.equal(corp.operationalHQStationID, 1);
  assert.equal(corp.registeredHQStationID, 2);
  assert.match(corp.headquartersReason, /scores higher/);
  assert.ok(corp.bases.length <= 3);
  assert.ok(corp.bases.slice(1).every(b => b.supportStationID === 1 && b.supportPath.length <= 7));
  for (const family of ["miner", "hauler", "police"]) assert.ok(first.choices(family, inputs.routes, 10).length);
});

test("shared faction is not hosting permission; explicit permission names the owner", () => {
  const inputs = fixture();
  assert.equal(createTerritories(inputs).audit.corporations[2].bases.length, 0);
  const policy = { hosting: [{ corporationID: 30, stationID: 1, ownerCorporationID: 10, reason: "Supply treaty" }] };
  const hosted = createTerritories({ ...inputs, policy }).audit.corporations[2];
  assert.equal(hosted.bases[0].permission, "explicit-allied-hosting");
  policy.hosting[0].ownerCorporationID = 99;
  assert.equal(createTerritories({ ...inputs, policy }).audit.corporations[2].bases.length, 0);
});

test("pirates need no police counterpart and cannot operate through high security", () => {
  const inputs = fixture();
  assert.ok(createTerritories(inputs).choices("pirate", inputs.routes, 20).length);
  inputs.worldData.getSolarSystemByID(3).security = 0.48;
  const choices = createTerritories(inputs).choices("pirate", inputs.routes, 20);
  assert.ok(choices.length, "safe patrols on this side of the high-security border remain usable");
  assert.ok(choices.every(c => c.route.systemIDs.every(id => id > 3)));
});

test("authored HQ preferences keep ownership and real-route requirements", () => {
  const inputs = fixture();
  const policy = { exceptions: [
    { corporationID: 10, stationID: 2, operationalHQ: true, reason: "Authored regional headquarters" },
    { corporationID: 30, stationID: 1, operationalHQ: true, reason: "No hosting permission" },
  ] };
  const audit = createTerritories({ ...inputs, policy }).audit;
  assert.equal(audit.corporations[0].operationalHQStationID, 2);
  assert.match(audit.corporations[0].headquartersReason, /Authored HQ preference/);
  assert.equal(audit.corporations[2].bases.length, 0);
});

test("impossible station endpoints and disconnected gate paths cannot provide origins", () => {
  const inputs = fixture();
  inputs.routes = [{ routeID: "bad", kind: "network", systemIDs: [2, 7], endpointStationIDs: [1, 5] }];
  const territories = createTerritories(inputs);
  assert.ok(territories.audit.corporations.filter(c => !c.pirateFactionKey).every(c => c.bases.length === 0));
  assert.ok(territories.choices("pirate", inputs.routes).every(c => c.route.routeID !== "bad"));
  assert.equal(territories.audit.rejectedRoutes.length, 1);
});

function piratePopulation(target) {
  const inputs = fixture();
  inputs.corporations = inputs.corporations.slice(0, 2).map(c => ({ ...c,
    pirateFactionKey: `pirate${c.corporationID}`, families: ["pirate"] }));
  const { createTerritorialPopulation } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const routes = new Map(inputs.routes.map(r => [r.routeID, r]));
  const noop = () => {};
  const plan = createTerritorialPopulation({ worldData: inputs.worldData,
    livingCoverage: { listCoveredCorporations: () => inputs.corporations,
      getCoveredCorporation: id => inputs.corporations.find(c => c.corporationID === id),
      coverageApplies: () => true,
      buildCoverageFlights: () => inputs.corporations.map((c, i) => ({ corporationID: c.corporationID,
        family: "pirate", size: 4, coverageIndex: i, coverageTotal: 2 })) },
    livingAffiliations: { getRegionalFaction: inputs.getRegionalFaction },
    flightFamilies: { buildPopulationTemplates: remaining => [{ family: "pirate", size: 4, count: remaining / 4 }] },
    buildRouteDefinitions: () => routes, registerPatrolRoute: r => routes.set(r.routeID, r),
    buildPopulationRoutePool: () => [...routes.values()], expandGroupProfiles: () => [], chooseBandGroup: () => "pirate",
    chooseFlightTier: () => "",
    livingStateStore: { buildDefaultState: () => ({ actors: {}, flights: {} }) },
    mintPlannedFlight: (state, counters, spec) => {
      const flightID = `living_flight_${String(++counters.flightNumber).padStart(4, "0")}`;
      const actorIDs = Array.from({ length: spec.size }, () => `actor${++counters.actorNumber}`);
      const { base, corporation } = spec.territory;
      for (const id of actorIDs) state.actors[id] = { homeStationID: base.stationID,
        homeSystemID: base.systemID, corporationID: corporation.corporationID };
      state.flights[flightID] = { flightID, actorIDs, family: spec.family, pirateRole: spec.pirateRole,
        homeCorporationID: corporation.corporationID, homeStationID: base.stationID,
        homeSystemID: base.systemID, operationalBaseStationID: base.stationID,
        routeID: spec.chooseRouteSpec().routeID, dynamicRouteSpec: spec.chooseRouteSpec() };
    }, applyPopulationSkillTiers: noop, applyTierHullLadder: noop, applyFallbackPilotSkills: noop,
    initializeRoamingConflictState: noop, POPULATION_REVISION: 18, WORLD_GENESIS_SEED: 1,
  });
  return plan(target, 1, { territoryPolicy: {} });
}

test("combat allocation shares the fixed budget between factions before route choices", () => {
  const state = piratePopulation(40);
  assert.equal(Object.keys(state.actors).length, 28);
  for (const corporation of state.corporateTerritories.corporations) {
    assert.equal(corporation.combatDeployment.plannedFlights, 3);
    const scouts = Object.values(state.flights).filter(f => f.homeCorporationID === corporation.corporationID && f.pirateRole === "scout");
    assert.equal(scouts.length, 2);
    assert.ok(scouts.every(f => f.actorIDs.length === 1));
    assert.ok(corporation.combatDeployment.selectedRouteIDs.length > 1);
    assert.equal(new Set(Object.values(state.flights).filter(f => f.homeCorporationID === corporation.corporationID)
      .flatMap(f => f.dynamicRouteSpec.systemIDs)).size,
      new Set(corporation.bases.flatMap(b => b.operatingSystemIDs)).size);
  }
});

test("the territory inspection places each flight under its own base, and only there", () => {
  const { inspectTerritories } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const state = piratePopulation(40);
  const persisted = JSON.stringify(state.corporateTerritories);
  const audit = inspectTerritories(state);
  const flights = Object.values(state.flights);
  let placed = 0;
  for (const corporation of audit.corporations) {
    for (const base of corporation.bases) {
      assert.deepEqual(base.deploymentFlightIDs, flights.filter(f => f.homeCorporationID === corporation.corporationID &&
        f.operationalBaseStationID === base.stationID).map(f => f.flightID));
      placed += base.deploymentFlightIDs.length;
    }
    const own = flights.filter(f => f.homeCorporationID === corporation.corporationID &&
      f.family === "pirate" && f.pirateRole !== "scout");
    if (corporation.pirateFactionKey) assert.equal(corporation.combatDeployment.plannedFlights, own.length);
  }
  assert.ok(placed > 0, "the fixture stations flights at bases");
  assert.equal(JSON.stringify(state.corporateTerritories), persisted, "the persisted plan is not written by a read");
});

test("a tiny pilot budget reports an undeployed faction instead of inventing pilots", () => {
  const state = piratePopulation(4);
  assert.equal(Object.keys(state.actors).length, 4);
  const combat = state.corporateTerritories.corporations.map(c => c.combatDeployment);
  assert.deepEqual(combat.map(c => c.status), ["planned", "undeployed"]);
  assert.match(combat[1].reason, /budget/);
});

test("spare places never mint filler or a partial fleet", () => {
  for (const target of [1, 2, 3, 5, 7, 9, 41]) {
    const state = piratePopulation(target);
    assert.equal(Object.keys(state.flights).length, Math.floor(target / 4));
    assert.ok(Object.keys(state.actors).length <= target);
    assert.ok(Object.values(state.flights).every(f => f.family === "pirate" && f.actorIDs.length === (f.pirateRole === "scout" ? 1 : 4)));
    assert.equal(state.populationSize, target);
  }
});

// One corporation, three bases, a belt in each of their systems, and mining
// wings drawn from two hull groups -- which is the shape the world actually has
// and the shape that used to bunch. Each group keeps its own place in the route
// sequence, so both start at the same first choice and the same system collects
// the first wing of each.
function miningPopulation(wings) {
  const inputs = fixture();
  inputs.corporations = [{ corporationID: 10, factionID: 1, families: ["miner"] }];
  inputs.routes = inputs.routes.concat([2, 3, 4].map(id => ({
    routeID: `mine${id}`, kind: "duty", stationID: id, systemID: id, systemIDs: [id],
  })));
  const { createTerritorialPopulation } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const routes = new Map(inputs.routes.map(r => [r.routeID, r]));
  const noop = () => {};
  const minted = [];
  const plan = createTerritorialPopulation({ worldData: inputs.worldData,
    livingCoverage: { listCoveredCorporations: () => inputs.corporations,
      getCoveredCorporation: () => undefined, coverageApplies: () => false,
      buildCoverageFlights: () => [] },
    livingAffiliations: { getRegionalFaction: inputs.getRegionalFaction },
    flightFamilies: { LIVING_UNIVERSE_GROUPS: {},
      buildPopulationTemplates: () => [{ family: "miner", size: 4, count: wings }] },
    buildRouteDefinitions: () => routes, registerPatrolRoute: r => routes.set(r.routeID, r),
    buildPopulationRoutePool: () => [...routes.values()].filter(r => r.kind === "duty"),
    expandGroupProfiles: () => [],
    // Two hull groups alternating, each with its own route sequence.
    chooseBandGroup: (_family, index) => (index % 2 ? "minerBarge" : "minerStandard"),
    chooseFlightTier: (_family, index) => (index % 2 ? "competent" : "entry"),
    livingStateStore: { buildDefaultState: () => ({ actors: {}, flights: {} }) },
    mintPlannedFlight: (state, counters, spec) => {
      const flightID = `living_flight_${String(++counters.flightNumber).padStart(4, "0")}`;
      counters.actorNumber += spec.size;
      const { base, corporation } = spec.territory;
      const route = spec.chooseRouteSpec();
      minted.push({ flightID, systemID: route.systemID, tier: spec.tier });
      state.flights[flightID] = { flightID, actorIDs: [], family: spec.family,
        homeCorporationID: corporation.corporationID, homeStationID: base.stationID,
        homeSystemID: base.systemID, operationalBaseStationID: base.stationID, routeID: route.routeID };
    }, applyPopulationSkillTiers: noop, applyTierHullLadder: noop, applyFallbackPilotSkills: noop,
    initializeRoamingConflictState: noop, POPULATION_REVISION: 20, WORLD_GENESIS_SEED: 1,
  });
  plan(wings * 4, 1, { territoryPolicy: {} });
  return minted;
}

test("ore mining never places a second operation in an occupied system", () => {
  for (const requested of [3, 4, 8]) {
    const systems = miningPopulation(requested).map(row => row.systemID);
    assert.equal(systems.length, 3);
    assert.equal(new Set(systems).size, systems.length);
  }
});

test("a mining wing carries the tier it was dealt into the mint", () => {
  assert.deepEqual(miningPopulation(4).map(row => row.tier),
    ["entry", "competent", "entry"]);
});

test("a belt route anchored on a neighbour's station is still local work", () => {
  // The economy keeps one station per system and anchors that system's mining
  // route to it, whoever owns it. Requiring the anchor to be the corporation's
  // own berth moved most of the empires out of their registered home systems
  // over a neighbour's name, so a duty route in the system counts for any
  // station in it -- and the miner is homed at its own base, not the anchor.
  const inputs = fixture();
  inputs.worldData.getStations().push({ stationID: 6, solarSystemID: 6, corporationID: 10,
    stationName: "Station 6" }, { stationID: 7, solarSystemID: 6, corporationID: 20,
    stationName: "Neighbour berth" });
  inputs.routes = [{ routeID: "mine6", kind: "duty", stationID: 7, systemID: 6, systemIDs: [6] }];
  inputs.registeredHQ = () => 6;
  const territories = createTerritories(inputs);
  const corp = territories.audit.corporations[0];
  assert.equal(corp.operationalHQStationID, 6, "the corporation kept its own registered berth");
  assert.equal(corp.headquartersReason, "Registered HQ supports local operations");
  const [choice] = territories.choices("miner", inputs.routes, 10);
  assert.ok(choice, "the belt is workable from the corporation's own station");
  assert.equal(choice.base.stationID, 6);
  assert.equal(choice.homeNodeIndex, 0);
  const { originForPlacement } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const origin = originForPlacement(choice, choice.route, "miner", "flight-1",
    { resolveAffiliation: () => ({}) },
    { getStationByID: () => ({}), getSolarSystemByID: () => ({}) });
  assert.equal(origin.homeStationID, 6);
  assert.equal(origin.homeSystemID, 6);
  // A freight berth is still a berth: a network route has to start where the
  // base is, and no relaxation reaches it.
  inputs.routes = [{ routeID: "haul67", kind: "network", systemIDs: [6, 7], endpointStationIDs: [7, 7] }];
  assert.equal(createTerritories(inputs).audit.corporations[0].bases.length, 0);
});

test("pre-territorial populations refuse automatic reset and keep their saved data", () => {
  const { prepareStartupPopulation } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const old = { populationRevision: 17, actors: { oldPilot: {} } };
  const current = { populationRevision: 18, corporateTerritories: { version: 1 }, actors: { newPilot: {} } };
  let resets = 0;
  const reset = input => { assert.equal(input, old); resets++; return current; };
  assert.throws(() => prepareStartupPopulation(old, 18, reset), /automatic reset refused/);
  assert.equal(prepareStartupPopulation(current, 18, reset), current);
  assert.equal(resets, 0);
  assert.deepEqual(old.actors, { oldPilot: {} });
});

test("later work stays within the assigned base's operating area", () => {
  const { allowsRoute } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const audit = createTerritories(fixture()).audit;
  const flight = { homeCorporationID: 10, operationalBaseStationID: 1 };
  const state = { corporateTerritories: audit };
  assert.equal(allowsRoute(state, flight, { systemIDs: [1, 2] }), true);
  assert.equal(allowsRoute(state, flight, { systemIDs: [1, 7] }), false);
});

test("pirate patrols cover gate-connected territory without needing a freight berth", () => {
  const inputs = fixture();
  inputs.routes = [];
  const territories = createTerritories(inputs);
  const choices = territories.choices("pirate", [], 20);
  assert.ok(choices.length >= 3, "a legal stronghold needs several patrol destinations even without freight routes");
  const covered = new Set(choices.flatMap(c => c.route.systemIDs));
  assert.ok(covered.has(7), "stationless hunting grounds are patrol destinations");
  for (const choice of choices) {
    assert.equal(choice.route.systemIDs[0], 5);
    assert.equal(choice.route.systemIDs.at(-1), 5, "patrol returns to its own supply berth");
    assert.deepEqual(choice.route.endpointStationIDs, [5, 5]);
  }
});

test("patrols reject one-way gates and unknown-security systems", () => {
  const inputs = fixture();
  const gates = inputs.worldData.getStargatesForSystem;
  inputs.worldData.getStargatesForSystem = id => id === 6 ? [] : gates(id);
  inputs.worldData.getSolarSystemByID(3).security = "unknown";
  const choices = createTerritories(inputs).choices("pirate", [], 20);
  assert.ok(choices.length);
  assert.ok(choices.every(c => c.route.systemIDs.every(id => id === 4 || id === 5)));
});
