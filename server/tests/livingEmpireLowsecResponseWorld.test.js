"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Production adapters, real static systems/gates, issued fits, and the real
// journey mover. The restart input is a serialized synthetic fixture, never a
// copied world or market database.
function setup(t, { enabled = true, saved = null, maximum = 5 } = {}) {
  const world = require("./helpers/livingWorld");
  const data = require("../src/space/worldData");
  const affiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
  const space = require("../src/space/runtime");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const npc = require("../src/space/npc/npcData");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const now = 1_800_000_000_000;
  const clock = { now };
  t.mock.method(Date, "now", () => clock.now);
  const navyBaseSystem = id => {
    const s = data.getSolarSystemByID(id);
    return Number(s?.factionID) === 500001 && Number(s.security) >= 0.45 &&
      data.getStationsForSystem(id).some(st => Number(affiliations.getStationFactionID(st)) === 500001);
  };
  const target = data.getSolarSystems().find(s => Number(s.factionID) === 500001 &&
    Number(s.security) < 0.45 && data.getStationsForSystem(s.solarSystemID).length &&
    require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(data).corridorsFor(s.solarSystemID)
      .some(c => c.entries.some(e => e.factionID === 500001)) &&
    data.getStargatesForSystem(s.solarSystemID).some(g => navyBaseSystem(g.destinationSolarSystemID)));
  assert.ok(target, "a real Caldari lowsec system with a reachable Navy base");
  const targetID = Number(target.solarSystemID);
  const gate = data.getStargatesForSystem(targetID).find(g => navyBaseSystem(g.destinationSolarSystemID));
  const homeID = Number(gate.destinationSolarSystemID);
  const homeStation = data.getStationsForSystem(homeID).find(st => Number(affiliations.getStationFactionID(st)) === 500001);
  const targetStation = data.getStationsForSystem(targetID)[0];
  const homeGate = data.getStargatesForSystem(homeID).find(g => Number(g.destinationSolarSystemID) === targetID);
  const route = { routeID: "offgrid-response-route", kind: "network", systemIDs: [homeID, targetID],
    endpointStationIDs: [homeStation.itemID, targetStation.itemID], edges: [{
      sourceSystemID: homeID, destinationSystemID: targetID,
      sourceGateID: homeGate.itemID, destinationGateID: gate.itemID,
    }] };
  const local = [];
  const economy = { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, actorCarriesFreight: () => false, getFlightCargo: () => [],
    isFlightCargoHull: () => false, getFlightFreightRisk: () => null, getActorCargo: () => [],
    registerReplacementLoss: () => [], notifyCapsuleerCargoLoss: () => true,
    registerSalvageOpportunity() {}, recordActorLoss() {},
    auditReplacementActor: () => null, foldReplacementCoverage: () => ({}), getStatus: () => ({}) };
  const config = { livingConflictEnabled: true, livingConflictOffGridResponseEnabled: enabled,
    livingConflictEmpireLowsecResponseMaxJumps: maximum,
    livingUniverseVirtualTransitSeconds: 5, livingUniverseVirtualSystemDwellSeconds: 5,
    livingUniverseOffGridActivityTimeMultiplier: 1 };
  const decisions = [], arrivals = [], logger = require("../src/utils/logger");
  const log = new Proxy(logger, { get: (target, key) => key !== "info" ? target[key] : message => {
    if (String(message).startsWith("[LivingConflict] response decision")) decisions.push(String(message));
    if (String(message).startsWith("[LivingConflict] response arrived")) arrivals.push(String(message));
    return target.info(message);
  } });
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config, log, chatRuntime: { broadcastSyntheticLocalMessage: (...args) => { local.push(args); return true; } },
    stationGuestLists: {} });
  const actors = [], flights = [];
  function add(id, family, role, profileName, corporationID, factionID, systemID, count = 1) {
    const profileID = catalog.getLivingProfileID(profileName);
    const profile = npc.getNpcProfile(profileID);
    assert.ok(profile, profileName);
    const governance = npc.getNpcLoadout(profile.loadoutID).governance;
    const berth = family === "pirate" ? data.getStations().find(st =>
      Number(st.corporationID || st.ownerID) === corporationID) : homeStation;
    assert.ok(berth, "the crew has a lawful home berth");
    const crew = Array.from({ length: count }, (_, i) => world.actor(`${id}-${i}`, {
      ...governance, profileID, shipTypeID: profile.shipTypeID,
      role, flightID: id, corporationID, factionID, homeStationID: berth.itemID,
      currentSystemID: systemID, skillTier: "specialist",
      pilot: { characterID: 980285000 + actors.length + i, characterName: `${id}-${i}` },
    }));
    const loadout = npc.getNpcLoadout(profile.loadoutID);
    const validation = require("../src/space/npc/governance/npcDoctrineGovernance").validateDoctrine({
      ...governance, ...loadout, shipTypeID: profile.shipTypeID, role,
    });
    assert.equal(validation.success, true, JSON.stringify(validation));
    const group = npc.listNpcSpawnGroups().find(g => !/concord/i.test(g.spawnGroupID) && Array.isArray(g.entries) &&
      g.entries.every(e => npc.getNpcProfile(e.profileID)) &&
      g.entries.reduce((sum, e) => sum + Math.max(1, Number(e.count) || 1), 0) === count);
    assert.ok(group, `real ${count}-hull spawn roster`);
    const f = world.flight(id, crew, { family, homeCorporationID: corporationID, homeFactionID: factionID,
      homeStationID: berth.itemID, operationalBaseStationID: berth.itemID,
      homeSystemID: berth.solarSystemID, currentSystemID: systemID, phase: "docked", direction: 1,
      routeID: route.routeID, currentNodeIndex: systemID === homeID ? 0 : 1,
      nextTransitionAtMs: now, materialized: false, entityIDs: [], spawnGroupID: group.spawnGroupID });
    actors.push(...crew); flights.push(f);
    return f;
  }
  add("raider", "pirate", "highsec_pirate", "jita_pirate_standard_cormorant_v1", 1000134, 500012, targetID);
  add("hauler", "hauler", "hauler", "jita_hauler_standard_tayra_v1", 98190102, 500001, targetID);
  add("navy", "police", "police", "jita_police_standard_caracal_v1", 98190103, 500001, homeID, 3);
  add("z-cover", "police", "police", "jita_police_standard_caracal_v1", 98190103, 500001, homeID, 3);
  const encounterID = "lowsec-runtime-443";
  const encounter = { encounterID, phase: "active", targetSystemID: targetID,
    targetAnchorID: gate.itemID, attackerFlightID: "raider", defenderFlightID: "hauler",
    attackerFlightIDs: ["raider"], defenderFlightIDs: ["hauler"],
    attackerActorIDs: ["raider-0"], defenderActorIDs: ["hauler-0"],
    startsAtMs: now, endsAtMs: now + 60_000, materialized: false, observed: false,
    participantSnapshots: {}, victimActorIDs: [], battleClass: "skirmish" };
  let state;
  if (saved) {
    state = store._testing.normalizeState(JSON.parse(saved));
    runtime._testing.setRuntimeStateForTest(state, now);
  } else {
    ({ state } = world.installUniverse({ runtime, actors, flights, nowMs: now,
      encounters: { [encounterID]: encounter }, nextConflictAtMs: Number.MAX_SAFE_INTEGER,
      corporateTerritories: { rules: { empireTerritoryRevision: 1,
        hosting: [98190102, 98190103].map(corporationID => ({ corporationID,
          stationID: homeStation.itemID, ownerCorporationID: Number(homeStation.corporationID || homeStation.ownerID),
          reason: "test fixture hosted headquarters" })) },
        corporations: [98190102, 98190103, 1000134].map(corporationID => ({ corporationID,
          bases: [{ stationID: flights.find(f => f.homeCorporationID === corporationID).homeStationID,
            systemID: flights.find(f => f.homeCorporationID === corporationID).homeSystemID,
            kind: "headquarters", operatingSystemIDs: [homeID, targetID] }] })) } }));
    state.flights.raider.encounterID = state.flights.hauler.encounterID = encounterID;
    const stock = runtime.machines.getCorporationStockLedger();
    stock.clear(); stock.factionAccess.configure(state);
    assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, actors.length);
  }
  runtime._testing.setRouteDefinitionsForTest([route]);
  const navy = state.corporateTerritories.corporations.find(c => c.corporationID === 98190103);
  Object.assign(navy, { specialty: "security", factionID: 500001 });
  if (!saved) {
    state.flights.hauler.encounterID = null;
    const claimed = runtime.journeys.assign("hauler", { ownerID: "delivery", kind: "freight",
      destination: { systemID: homeID, anchorID: homeStation.itemID } }, now);
    assert.equal(claimed.success, true, claimed.errorMsg);
    state.flights.hauler.encounterID = encounterID;
  }

  const calls = t.mock.method(runtime.protection, "response");
  t.after(() => {
    for (const f of Object.values(state.flights)) runtime.machines.cleanupPhysicalFlight(f);
    runtime.protection.shutdownCalls();
  });
  return { runtime, state, encounter: state.encounters[encounterID], clock, space, local, decisions, arrivals,
    guard: state.flights.navy, targetID, calls, route,
    dispatch(at = clock.now) { clock.now = at; return runtime.pass.dispatchConflict(space, at); },
    arrive() {
      for (let i = 0; i < 100 && state.flights.navy.missionJourney?.status !== "arrived"; i++) {
        clock.now = Math.max(clock.now + 1_000, state.flights.navy.nextTransitionAtMs);
        runtime.journeys.tick(space, state.flights.navy, clock.now);
      }
      assert.equal(state.flights.navy.missionJourney?.status, "arrived", "real mover reached the raid");
    },
  };
}


test("R1/R8/R11 production lowsec response arrives on the real clock and survives reload", { skip }, t => {
  const f = setup(t);
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission");
  const priced = t.mock.method(permission, "estimateTravelMs");
  f.dispatch();
  assert.equal(f.encounter.response?.status, "enroute", f.encounter.response?.reason);
  assert.equal(priced.mock.callCount(), 1, "admission and recorded arrival reuse the exact guard ETA");
  // b25: the line gained diagnostic fields after the old text; the old part stays exact, one line per decision.
  assert.equal(f.decisions.length, 1, "CPL: one line per decision");
  assert.ok(f.decisions[0].startsWith(`[LivingConflict] response decision encounter=${f.encounter.encounterID} ` +
    `virtual=true result=dispatched reason=flight=${f.encounter.response.flightID} `), f.decisions[0]);
  assert.match(f.decisions[0], / detail=dispatched lowsec=true candidates=[1-9]\d* inTime=[1-9]\d* late=\d+$/);
  const guard = f.state.flights[f.encounter.response.flightID];
  const predicted = f.encounter.response.arrivesAtMs;
  const restarted = setup(t, { saved: JSON.stringify(f.state) });
  assert.equal(restarted.state.flights[guard.flightID].missionJourney.ownerID, f.encounter.encounterID);
  // The chosen wing is deterministic, but the helper follows the response ID.
  assert.equal(guard.flightID, "navy");
  restarted.arrive();
  assert.ok(Math.abs(restarted.guard.missionJourney.arrivedAtMs - predicted) <= 1000,
    `actual=${restarted.guard.missionJourney.arrivedAtMs} predicted=${predicted}`);
  restarted.dispatch();
  assert.equal(restarted.encounter.response.status, "arrived");
  assert.equal(restarted.runtime.getStatus().metrics.responsesEmpireLowsec.arrived, 1);
  // b25: the arrival is in the log too.
  assert.deepEqual(restarted.arrivals, [`[LivingConflict] response arrived encounter=${restarted.encounter.encounterID} ` +
    `flight=${guard.flightID} system=${restarted.encounter.targetSystemID} lowsec=true materialized=false`]);
});
test("R7 watched lowsec response materializes native police hulls and joins combat", { skip }, t => {
  const f = setup(t);
  const scene = f.space.ensureScene(f.targetID);
  const observerID = 980443998;
  scene.sessions.set(observerID, { characterID: observerID, socket: { destroyed: false },
    _space: { systemID: f.targetID, shipID: 0 } });
  t.after(() => scene.sessions.delete(observerID));
  f.dispatch();
  assert.equal(f.encounter.materialized, true, f.encounter.lastError);
  assert.equal(f.encounter.response?.status, "enroute", f.encounter.response?.reason);
  // Let virtual legs finish without depending on real-time scene animation;
  // arrival then uses the production scene/spawn/combat path.
  scene.sessions.delete(observerID);
  f.arrive();
  scene.sessions.set(observerID, { characterID: observerID, socket: { destroyed: false },
    _space: { systemID: f.targetID, shipID: 0 } });
  f.dispatch();
  assert.equal(f.encounter.response.status, "arrived", f.encounter.lastError);
  assert.equal(f.guard.materialized, true);
  assert.equal(f.guard.entityIDs.length, 3);
  assert.ok(f.guard.entityIDs.every(id => scene.getEntityByID(id)?.livingUniverseFlightID === "navy"));
});
test("R10 zero lowsec reach preserves production unavailability", { skip }, t => {
  const f = setup(t, { maximum: 0 });
  f.dispatch();
  assert.equal(f.encounter.response?.status, "unavailable");
  assert.equal(f.decisions.length, 1, "CPL: one line per decision");
  assert.ok(f.decisions[0].startsWith(`[LivingConflict] response decision encounter=${f.encounter.encounterID} ` +
    `virtual=true result=unavailable reason=${f.encounter.response.reason} `), f.decisions[0]);
  assert.match(f.decisions[0], / detail=no-legal-road-or-not-ready lowsec=true candidates=\d+ inTime=0 late=0$/,
    "b25: reach 0 = no legal road");
  assert.equal(f.guard.missionJourney, undefined);
});

// b28 tidy (fleet-fixes review nit 1): the runtime glue decideConflictResponse -> protection.explainRefusals, end to
// end. A real miss with no permitted wing at all (the client is of a faction the Navy wings do not serve) must print
// candidates=0 and the refusal counts on the one decision line; the unit tests only cover the pieces.
test("a raid no wing may answer prints refused= with the rule that refused the wings", { skip }, t => {
  const f = setup(t);
  for (const actor of Object.values(f.state.actors)) if (actor.flightID === "hauler") actor.factionID = 500002;
  f.dispatch();
  assert.equal(f.encounter.response?.status, "unavailable");
  assert.equal(f.decisions.length, 1, "one line per decision");
  assert.match(f.decisions[0], / detail=no-permitted-wing lowsec=true candidates=0 inTime=0 late=0 refused=faction:2 wings=2$/, f.decisions[0]);
  assert.equal(f.guard.missionJourney, undefined);
});

test("Perf R6 a capped readiness search is named in the decision line and the conflict metric", { skip }, t => {
  const f = setup(t);
  f.calls.mock.mockImplementation((_encounter, _destination, _now, options) => { options.refusalCapped(); return null; });
  f.dispatch();
  assert.equal(f.encounter.response?.status, "unavailable");
  assert.equal(f.encounter.response.reason, "no-ready-wing-near");
  assert.deepEqual(f.decisions, [`[LivingConflict] response decision encounter=${f.encounter.encounterID} ` +
    "virtual=true result=unavailable reason=no-ready-wing-near detail=readiness-capped lowsec=true candidates=0 inTime=0 late=0"]);
  assert.equal(f.state.metrics.responsesNoReadyWingNear, 1);
});

test("Perf permission work stays inside the budgeted production dispatch", { skip }, t => {
  const f = setup(t);
  const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission");
  const ids = Array.from({ length: 20 }, (_, i) => `budget443-${i}`);
  f.state.encounters = Object.fromEntries(ids.map((id, i) => [id,
    { ...structuredClone(f.encounter), encounterID: id, scheduledAtMs: i + 1 }]));
  const tick = conflict.tick, route = permission.route;
  let insideDispatch = false, insideTick = false, clock = 0, work = 0;
  t.mock.method(conflict, "tick", (state, now, adapters) => {
    insideTick = true;
    try { return tick(state, now, { ...adapters, responseDispatchNow: () => clock }); }
    finally { insideTick = false; }
  });
  t.mock.method(permission, "route", (...args) => {
    if (insideDispatch) {
      assert.equal(insideTick, true, "permission work must not run before the conflict budget owner");
      clock += 3; work++;
    }
    return route(...args);
  });
  insideDispatch = true;
  try { f.dispatch(); } finally { insideDispatch = false; }
  assert.ok(work > 0, "the real lowsec permission path ran");
  assert.equal(f.calls.mock.callCount(), 1, "permission cost consumes the first attempt's budget");
  assert.ok(ids.slice(1).every(id => !f.state.encounters[id].response), "deferred raids keep no unavailable record");
});

test("Perf 5000 production lowsec ports and twenty-raid burst cost", { skip }, t => {
  const f = setup(t);
  const planned = f.runtime.plan.buildPopulationPlan(5000, f.clock.now);
  Object.assign(f.state.actors, planned.actors);
  Object.assign(f.state.flights, planned.flights);
  const fixtureCorporations = f.state.corporateTerritories.corporations;
  const fixtureHosting = f.state.corporateTerritories.rules.hosting;
  f.state.corporateTerritories = planned.corporateTerritories;
  f.state.corporateTerritories.rules.hosting = [
    ...(f.state.corporateTerritories.rules.hosting || []), ...fixtureHosting,
  ];
  for (const corp of fixtureCorporations) {
    const existing = f.state.corporateTerritories.corporations.find(c => c.corporationID === corp.corporationID);
    if (existing) {
      for (const base of corp.bases) {
        const same = existing.bases.find(x => x.stationID === base.stationID);
        if (same) same.operatingSystemIDs = [...new Set([...same.operatingSystemIDs, ...base.operatingSystemIDs])];
        else existing.bases.push(base);
      }
    } else f.state.corporateTerritories.corporations.push(corp);
  }
  // Eight genuinely supplied near wings make the cap exercise successful
  // reservations, alongside the planner's full unrelated population.
  const nearWings = 8;
  for (let i = 1; i < nearWings; i++) {
    const id = `navy-cost-${i}`;
    const guard = structuredClone(f.guard);
    guard.flightID = id;
    guard.actorIDs = f.guard.actorIDs.map((old, n) => {
      const actorID = `${id}-${n}`;
      const actor = structuredClone(f.state.actors[old]);
      actor.actorID = actorID; actor.flightID = id;
      actor.pilot.characterID = 980286000 + i * 3 + n;
      actor.pilot.characterName = actorID;
      delete actor.stockReservationID;
      actor.stockDrawn = false;
      actor.stockGrantEligible = true;
      f.state.actors[actorID] = actor;
      return actorID;
    });
    f.state.flights[id] = guard;
  }
  // The tracked own-faction client remains at the real lowsec corridor target;
  // every measured route/fit/ETA uses the production ports.
  const records = Array.from({ length: 20 }, (_, i) => ({ ...structuredClone(f.encounter),
    encounterID: `cost-raid-${i}`, scheduledAtMs: f.clock.now + i,
    targetSystemID: f.targetID, targetAnchorID: f.encounter.targetAnchorID }));
  for (const id of ["raider", "hauler"]) {
    f.state.flights[id].currentSystemID = f.targetID;
    for (const actorID of f.state.flights[id].actorIDs) f.state.actors[actorID].currentSystemID = f.targetID;
  }
  f.state.encounters = Object.fromEntries(records.map(e => [e.encounterID, e]));
  f.state.flights.raider.encounterID = f.state.flights.hauler.encounterID = records[0].encounterID;
  f.runtime._testing.setRuntimeStateForTest(f.state, f.clock.now);
  const routes = new Map(Object.values(f.state.flights).map(flight =>
    [flight.routeID, f.runtime.plan.getRouteDefinition(flight.routeID)]));
  routes.set(f.route.routeID, f.route);
  f.runtime._testing.setRouteDefinitionsForTest([...routes.values()].filter(Boolean));
  f.runtime.machines.getCorporationStockLedger().factionAccess.configure(f.state);
  f.runtime.machines.ensureCorporationStockGenesis(f.state, f.clock.now);
  for (const id of ["navy", ...Array.from({ length: nearWings - 1 }, (_, i) => `navy-cost-${i + 1}`)]) {
    assert.equal(f.runtime.machines.isFlightAssignmentSupplied(f.state.flights[id]), true,
      `${id} has its own valid issued fit`);
  }


  const { performance } = require("node:perf_hooks");
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission");
  const response = f.runtime.protection.response, estimate = permission.estimateTravelMs;
  const calls = [], passes = [], etaMs = [];
  let activeCall = null;
  t.mock.method(permission, "estimateTravelMs", (wing, ids, destination, ports) => {
    const start = performance.now();
    const result = estimate(wing, ids, destination, ports);
    etaMs.push(performance.now() - start);
    if (activeCall) { activeCall.exactEstimates++; activeCall.maxLegs = Math.max(activeCall.maxLegs, ids.length); }
    return result;
  });
  t.mock.method(f.runtime.protection, "response", function (encounter, destination, at, options) {
    const record = { encounterID: encounter.encounterID, exactEstimates: 0, maxLegs: 0, candidates: 0 };
    activeCall = record;
    const start = performance.now();
    let result;
    try {
      result = response.call(this, encounter, destination, at, { ...options,
        admitCandidate: options.admitCandidate && (wing => { record.candidates++; return options.admitCandidate(wing); }),
      });
    } finally {
      record.responseMs = performance.now() - start;
      activeCall = null;
    }
    calls.push(record);
    assert.ok(record.candidates <= 10, "bounded lowsec candidate ETA work");
    assert.ok(record.exactEstimates <= 10);
    return result;
  });
  while (records.some(encounter => !encounter.response)) {
    const before = calls.length, start = performance.now();
    f.dispatch(f.clock.now + 1000);
    const totalMs = performance.now() - start, responses = calls.slice(before);
    const responseTotalMs = responses.reduce((sum, row) => sum + row.responseMs, 0);
    assert.ok(responses.length >= 1 && responses.length <= 8);
    assert.ok(responseTotalMs - responses.at(-1).responseMs <= 5.5,
      "preceding measured response work fits the 5ms budget before the last attempt");
    passes.push({ totalMs, responseTotalMs, outsideMeasuredResponseMs: totalMs - responseTotalMs,
      attempts: responses.length, maxResponseMs: Math.max(...responses.map(row => row.responseMs)) });
    assert.ok(passes.length <= 20);
  }
  assert.equal(calls.length, 20);
  assert.ok(records.some(encounter => encounter.response.status === "enroute"), "supplied wings answered own lowsec traffic");
  const warm = calls.slice(1).map(row => row.responseMs).sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ targetPilots: 5000, actualActors: Object.keys(f.state.actors).length,
    flights: Object.keys(f.state.flights).length, productionPorts: true,
    coldFirstResponseMs: calls[0].responseMs, warmP50Ms: warm[Math.floor((warm.length - 1) / 2)],
    warmMaxMs: Math.max(...warm), maxCandidates: Math.max(...calls.map(row => row.candidates)),
    maxLegsPerCandidate: Math.max(...calls.map(row => row.maxLegs)),
    exactEstimates: calls.reduce((sum, row) => sum + row.exactEstimates, 0),
    exactEstimateMaxMs: Math.max(...etaMs), drainPasses: passes.length,
    dispatched: records.filter(encounter => encounter.response.status === "enroute").length,
    calls, passes, note: "real static corridor/gates, movement profiles, stock supply and runtime ports; synthetic state; no saved-world copy" }));
});
