"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Production adapters, real static systems/gates, issued fits, and the real
// journey mover. The restart input is a serialized synthetic fixture, never a
// copied world or market database.
function setup(t, { enabled = true, saved = null } = {}) {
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
    registerSalvageOpportunity() {}, recordActorLoss() {} };
  const config = { livingConflictEnabled: true, livingConflictOffGridResponseEnabled: enabled,
    livingUniverseVirtualTransitSeconds: 5, livingUniverseVirtualSystemDwellSeconds: 5,
    livingUniverseOffGridActivityTimeMultiplier: 1 };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config, chatRuntime: { broadcastSyntheticLocalMessage: (...args) => { local.push(args); return true; } },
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
  const encounterID = "offgrid-runtime-285";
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
  const calls = t.mock.method(runtime.protection, "response");
  t.after(() => {
    for (const f of Object.values(state.flights)) runtime.machines.cleanupPhysicalFlight(f);
    runtime.protection.shutdownCalls();
  });
  return { runtime, state, encounter: state.encounters[encounterID], clock, space, local,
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

test("R1/R7 production adapters dispatch silently off grid and resume an en-route response after reload", { skip }, t => {
  const f = setup(t);
  f.dispatch();
  assert.equal(f.encounter.response?.status, "enroute");
  assert.equal(f.guard.encounterID, f.encounter.encounterID);
  assert.deepEqual(f.local, [], "B7 no dispatch Local message without a player");
  assert.equal(f.calls.mock.callCount(), 1);
  const restarted = setup(t, { saved: JSON.stringify(f.state) });
  assert.equal(restarted.guard.missionJourney.ownerID, f.encounter.encounterID);
  restarted.arrive(); restarted.dispatch();
  assert.equal(restarted.encounter.response.status, "arrived");
  assert.equal(restarted.calls.mock.callCount(), 0);
  assert.deepEqual(restarted.local, [], "B7 virtual arrival is silent too");
});

test("R9 real raider hulls contribute positive distress strength with their declared highsec_pirate role", { skip }, t => {
  const f = setup(t);
  assert.equal(f.state.actors["raider-0"].role, "highsec_pirate");
  f.dispatch();
  assert.ok(f.state.flights.hauler.securityReports?.[0]?.strength > 0);
  assert.equal(f.encounter.response?.status, "enroute");
});

test("R9b watched real raiders also generate positive distress and a normal police response", { skip }, t => {
  const f = setup(t, { enabled: false });
  const scene = f.space.ensureScene(f.targetID);
  const observerID = 980285998;
  scene.sessions.set(observerID, { characterID: observerID, socket: { destroyed: false },
    _space: { systemID: f.targetID, shipID: 0 } });
  t.after(() => scene.sessions.delete(observerID));
  f.dispatch();
  assert.equal(f.encounter.materialized, true, f.encounter.lastError);
  assert.ok(f.state.flights.hauler.securityReports?.[0]?.strength > 0);
  assert.equal(f.encounter.response?.status, "enroute");
  assert.equal(f.encounter.response.virtual, false);
  assert.ok(f.local.length > 0, "the same Local hook records a watched distress/dispatch");
});

test("R9c a real highsec_pirate remains excluded from guard power and the response roster", { skip }, t => {
  const f = setup(t);
  assert.equal(f.runtime.protection.power(f.state.flights.raider), 0);
  assert.equal(Boolean(f.runtime.protection.guardsFor(f.state.flights.raider, "security_response")), false);
});

test("R5 typed empire corporations keep their existing highsec-only response route rule", { skip }, t => {
  const f = setup(t);
  const navy = f.state.corporateTerritories.corporations.find(c => c.corporationID === 98190103);
  Object.assign(navy, { specialty: "defence", factionID: 500001 });
  assert.equal(f.runtime.journeys.pathTo(f.guard.currentSystemID, f.targetID,
    f.guard, "security_response"), null);
  f.dispatch();
  assert.equal(f.encounter.response?.status, "unavailable");
  assert.equal(f.guard.missionJourney, undefined);
});

test("R6 a player entering mid-response sees its native hulls arrive with exactly one reservation", { skip }, t => {
  const f = setup(t);
  f.dispatch();
  assert.equal(f.encounter.response?.status, "enroute");
  f.arrive();
  const scene = f.space.ensureScene(f.targetID);
  const observerID = 980285999;
  scene.sessions.set(observerID, { characterID: observerID, socket: { destroyed: false },
    _space: { systemID: f.targetID, shipID: 0 } });
  t.after(() => scene.sessions.delete(observerID));
  f.dispatch();
  assert.equal(f.encounter.materialized, true, f.encounter.lastError);
  assert.equal(f.encounter.response.status, "arrived", f.encounter.lastError);
  assert.equal(f.guard.materialized, true);
  assert.equal(f.guard.entityIDs.length, 3);
  assert.ok(f.guard.entityIDs.every(id => scene.getEntityByID(id)?.livingUniverseFlightID === "navy"));
  f.dispatch(f.clock.now + 1_000);
  assert.equal(f.calls.mock.callCount(), 1);
});

test("R8 the injected production kill switch disables only virtual dispatch", { skip }, t => {
  const f = setup(t, { enabled: false });
  f.dispatch();
  assert.equal(f.encounter.response, undefined);
  assert.equal(f.guard.missionJourney, undefined);
  assert.equal(f.calls.mock.callCount(), 0);
  assert.deepEqual(f.local, [], "switch OFF preserves dev's silent off-grid path");
});

test("R3 the real finalizer sends an unfinished response home and releases every encounter flight", { skip }, t => {
  const f = setup(t);
  const { deterministicUnit } = require("../src/space/npc/ambientTraffic/livingDeterminism");
  // Pick an ordinary no-casualty encounter to isolate the real finalizer's
  // journey release from unrelated hull-loss accounting.
  const id = Array.from({ length: 100 }, (_, i) => `offgrid-cleanup-${i}`)
    .find(id => deterministicUnit(id, "casualty") >= 0.62);
  assert.ok(id);
  delete f.state.encounters[f.encounter.encounterID];
  f.encounter.encounterID = id;
  f.state.encounters[id] = f.encounter;
  f.state.flights.raider.encounterID = f.state.flights.hauler.encounterID = id;
  f.dispatch();
  assert.equal(f.encounter.response?.status, "enroute");
  f.dispatch(f.encounter.endsAtMs);
  assert.equal(f.encounter.phase, "resolved");
  assert.deepEqual(f.encounter.victimActorIDs, []);
  assert.ok(f.guard.missionJourney.pending.returning);
  assert.ok(Object.values(f.state.flights).every(flight => !flight.encounterID));
});

test("P3 production dispatch and cold/cached ETA cost with the 5000-pilot population plan", { skip }, async t => {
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
  const profilePath = process.env.EVEJS_SPRINT_285_PROFILE_PATH;
  const nearWings = profilePath ? 9 : 8;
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
  // Empire routes are highsec-only in a typed plan. This controlled performance
  // burst stays inside that jurisdiction; lowsec is covered by the control above.
  const records = Array.from({ length: 20 }, (_, i) => ({ ...structuredClone(f.encounter),
    encounterID: `cost-raid-${i}`, scheduledAtMs: f.clock.now + i,
    targetSystemID: f.guard.currentSystemID, targetAnchorID: f.guard.homeStationID }));
  for (const id of ["raider", "hauler"]) {
    f.state.flights[id].currentSystemID = f.guard.currentSystemID;
    for (const actorID of f.state.flights[id].actorIDs) f.state.actors[actorID].currentSystemID = f.guard.currentSystemID;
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
  const response = f.runtime.protection.response;
  if (profilePath) {
    const inspector = require("node:inspector");
    const session = new inspector.Session();
    const post = (method, params = {}) => new Promise((resolve, reject) =>
      session.post(method, params, (error, result) => error ? reject(error) : resolve(result)));
    session.connect();
    try {
      await post("Profiler.enable");
      await post("Profiler.setSamplingInterval", { interval: 100 });
      await post("Profiler.start");
      const guard = response.call(f.runtime.protection,
        { ...records[0], encounterID: "profile-response" },
        { systemID: records[0].targetSystemID, anchorID: records[0].targetAnchorID },
        f.clock.now, { virtual: true });
      const { profile } = await post("Profiler.stop");
      assert.ok(guard, "the CPU profile covers one successful virtual response");
      require("node:fs").writeFileSync(profilePath, JSON.stringify(profile));
      const weights = new Map();
      for (let i = 0; i < profile.samples.length; i++) {
        const id = profile.samples[i];
        weights.set(id, (weights.get(id) || 0) + profile.timeDeltas[i]);
      }
      const byID = new Map(profile.nodes.map(node => [node.id, node]));
      t.diagnostic(JSON.stringify({ cpuProfile: profilePath, topSelfFrames: [...weights]
        .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id, us]) => ({
          functionName: byID.get(id).callFrame.functionName, url: byID.get(id).callFrame.url,
          line: byID.get(id).callFrame.lineNumber + 1, selfMs: us / 1000,
        })) }));
    } finally { session.disconnect(); }
  }
  const samples = [], cold = [], cached = [], seen = new Set(), estimators = new Set();
  const passes = [];
  let evaluated = 0;
  t.mock.method(f.runtime.protection, "response", function (e, destination, at, options) {
    estimators.add(options.estimateTravelMs);
    let candidates = 0;
    const start = performance.now();
    const result = response.call(this, e, destination, at, { ...options, acceptCandidate(guard) {
      candidates++;
      const key = `${guard.currentSystemID}:${e.targetSystemID}`;
      const begin = performance.now();
      const accepted = options.acceptCandidate(guard);
      const elapsed = performance.now() - begin;
      (seen.has(key) ? cached : cold).push(elapsed);
      seen.add(key);
      return accepted;
    } });
    samples.push(performance.now() - start);
    evaluated = Math.max(evaluated, candidates);
    return result;
  });
  function measuredPass() {
    const before = samples.length;
    const start = performance.now();
    f.dispatch(f.clock.now + 1_000);
    const costs = samples.slice(before);
    passes.push({ pass: passes.length + 1, attempts: samples.length - before,
      wholePassMs: performance.now() - start,
      responseTotalMs: costs.reduce((sum, ms) => sum + ms, 0),
      lastResponseMs: costs.at(-1), maxResponseMs: Math.max(...costs) });
  }
  measuredPass();
  const dispatchMs = passes[0].wholePassMs;
  const firstAttempts = samples.length;
  assert.ok(firstAttempts >= 1 && firstAttempts <= 8);
  assert.equal(f.state.metrics.responsesDispatchedOffGrid, firstAttempts,
    "the measured attempts reserve real supplied wings within the time/count budget");
  assert.ok(cold.length && cached.length);
  samples.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ targetPilots: 5000, actualActors: Object.keys(f.state.actors).length,
    flights: Object.keys(f.state.flights).length, attempts: samples.length,
    dispatched: f.state.metrics.responsesDispatchedOffGrid,
    wholeConflictPassMs: dispatchMs, responseTotalMs: samples.reduce((a, b) => a + b, 0),
    responseP50Ms: samples[Math.floor((firstAttempts - 1) / 2)], responseMaxMs: samples.at(-1), maxCandidatesEvaluated: evaluated,
    etaColdCalls: cold.length, etaColdMaxMs: Math.max(...cold),
    etaCachedCalls: cached.length, etaCachedMaxMs: Math.max(...cached),
    budgetMs: 5,
    note: "controlled highsec burst; time budget checked before attempts; ETA admission includes comparison; first measured pass" }));
  assert.equal(estimators.size, 1, "one estimator/cache is shared within a pass");
  seen.clear();
  measuredPass();
  assert.ok(samples.length > firstAttempts && samples.length <= firstAttempts + 8);
  assert.equal(estimators.size, 2, "a later pass owns a fresh estimator/cache");
  while (records.some(e => !e.response)) {
    const before = samples.length;
    measuredPass();
    assert.ok(samples.length > before && samples.length - before <= 8);
    assert.ok(passes.length <= 20, "every pass attempts at least one deferred raid");
  }
  assert.equal(samples.length, 20, "the whole burst drains without skipped or duplicate requests");
  assert.equal(estimators.size, passes.length);
  const warm = samples.slice(firstAttempts).sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ burstPasses: passes, totalPasses: passes.length,
    warmResponseP50Ms: warm[Math.floor((warm.length - 1) / 2)],
    encounterCount: records.length,
    peakConcurrentResponseJourneys: records.filter(e => e.response?.status === "enroute" &&
      f.state.flights[e.response.flightID]?.missionJourney?.kind === "security_response").length }));
});
