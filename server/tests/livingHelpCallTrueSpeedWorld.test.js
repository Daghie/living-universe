"use strict";
// b26 help-call true speed, C3 + R5 (SPEC-b23-A6; livingHelpCallTrueSpeedEnabled, ON by default since the 16 Nov owner ruling (it was OFF in code at first)):
// with the switch ON a raid response off the lowsec road is priced by the real-clock helper over the road its journey flies,
// and that ONE ETA feeds the 'in time?' check, the Local 'Response ETA' (arrivesAtMs) and the raid's end. With the switch OFF
// the response is b25's exactly (nominal clock). Fixture: livingEmpireLowsecResponseWorld.test.js setup(), moved to a highsec raid.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function setup(t, { trueSpeed } = {}) {
  const world = require("./helpers/livingWorld");
  const data = require("../src/space/worldData");
  const affiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
  const space = require("../src/space/runtime");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const npc = require("../src/space/npc/npcData");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
    const now = 1_800_000_000_000;
  const clock = { now };
  t.mock.method(Date, "now", () => clock.now);
  const navyBaseSystem = id => {
    const s = data.getSolarSystemByID(id);
    return Number(s?.factionID) === 500001 && Number(s.security) >= 0.45 &&
      data.getStationsForSystem(id).some(st => Number(affiliations.getStationFactionID(st)) === 500001);
  };
  // b26: a HIGHSEC raid one jump from a Navy base, so the response takes the non-lowsec branch (the nominal clock before b26).
  const target = data.getSolarSystems().find(s => Number(s.factionID) === 500001 &&
    Number(s.security) >= 0.45 && data.getStationsForSystem(s.solarSystemID).length &&
    data.getStargatesForSystem(s.solarSystemID).some(g => Number(g.destinationSolarSystemID) !== Number(s.solarSystemID) &&
      navyBaseSystem(g.destinationSolarSystemID)));
  assert.ok(target, "a real Caldari highsec system next to a Navy base");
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
  const config = { livingConflictEnabled: true, livingConflictOffGridResponseEnabled: true,
    ...(trueSpeed === undefined ? {} : { livingHelpCallTrueSpeedEnabled: trueSpeed }),
    livingUniverseVirtualTransitSeconds: 5, livingUniverseVirtualSystemDwellSeconds: 5,
    livingUniverseOffGridActivityTimeMultiplier: 1 };
  const decisions = [], logger = require("../src/utils/logger");
  const log = new Proxy(logger, { get: (target, key) => key !== "info" ? target[key] : message => {
    if (String(message).startsWith("[LivingConflict] response decision")) decisions.push(String(message));
    return target.info(message);
  } });
  // The protection factory's ports, kept: d.estimatePath is the help-call pick ETA's helper (R5 parity).
  const protectionRuntime = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
  const createProtection = protectionRuntime.createProtectionRuntime;
  let protectionPorts = null;
  t.mock.method(protectionRuntime, "createProtectionRuntime", ports => { protectionPorts = ports; return createProtection(ports); });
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
  {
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
  {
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
  return { runtime, state, protectionPorts, homeID, now, config, encounter: state.encounters[encounterID], clock, space, local, decisions,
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


// The nominal (pre-b26) clock for one jump with this fixture's 5 s transit and 5 s crossing: max(30 s, 1 x 5 + 2 x 5 s).
const NOMINAL_MS = 30_000;

test("C3 R4 RED-FIRST: switch ON, the announced arrival is the real mover's arrival (within one tick)", { skip }, t => {
  const f = setup(t, { trueSpeed: true });
  assert.equal(f.protectionPorts.callTrueSpeed(), true);
  f.dispatch();
  assert.equal(f.encounter.response?.status, "enroute", f.encounter.response?.reason);
  assert.equal(f.encounter.response.flightID, "navy");
  const predicted = f.encounter.response.arrivesAtMs;
  assert.notEqual(predicted - f.now, NOMINAL_MS, "not the nominal clock");
  f.arrive();
  const actual = f.guard.missionJourney.arrivedAtMs;
  assert.ok(Math.abs(actual - predicted) <= 1000, `actual=${actual} predicted=${predicted}`);
  // ruling A: the raid end reads the same ETA (at least ETA + 2 min).
  assert.ok(f.encounter.endsAtMs >= predicted + 120_000);
});

test("C3 R5 parity: the raid response ETA == the help-call pick helper's estimate for the same wing and road", { skip }, t => {
  const f = setup(t, { trueSpeed: true });
  const road = f.runtime.journeys.pathTo(f.homeID, f.targetID, f.guard, "security_response");
  assert.ok(road, "the response road");
  const destination = { systemID: f.targetID, anchorID: f.encounter.targetAnchorID };
  const pick = f.protectionPorts.estimatePath(f.guard, road, destination, f.now, 0);
  f.dispatch();
  assert.equal(f.encounter.response?.status, "enroute", f.encounter.response?.reason);
  assert.equal(f.encounter.response.arrivesAtMs - f.now, pick);
});

for (const [label, trueSpeed] of [["switch OFF", false], ["key absent (hand-built config)", undefined]]) {
  test(`C3 control (${label}): b25 exactly - the same wing answers, ETA on the nominal clock`, { skip }, t => {
    const f = setup(t, { trueSpeed });
    f.dispatch();
    assert.equal(f.encounter.response?.status, "enroute", f.encounter.response?.reason);
    assert.equal(f.encounter.response.flightID, "navy", "who responds is unchanged");
    assert.equal(f.encounter.response.arrivesAtMs - f.now, NOMINAL_MS);
    assert.equal(f.protectionPorts.callTrueSpeed(), false);
  });
}

// ── review LOW notes (VERDICT-b26-help-call-true-speed-20261116 L1-L3) ──────────────────────────────────────────────────
// The raid response adapter the conflict engine gets, without running the engine (pattern of livingConflictDraftWiring).
function responseAdapter(t, f) {
  const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
  let adapters = null;
  const tick = t.mock.method(conflict, "tick", (s, now, a) => { adapters = a; return { changed: false, active: 0 }; });
  f.dispatch();
  tick.mock.restore();
  assert.ok(adapters?.dispatchResponse, "the conflict engine gets a response adapter");
  return adapters.dispatchResponse;
}
const realTrip = f => {
  const road = f.runtime.journeys.pathTo(f.homeID, f.targetID, f.guard, "security_response");
  assert.ok(road, "the response road");
  return f.protectionPorts.estimatePath(f.guard, road, { systemID: f.targetID, anchorID: f.encounter.targetAnchorID }, f.now, 0);
};

for (const trueSpeed of [true, false]) {
  test(`C3 L2: the 'in time?' answer flips on the real ETA with the switch ON, not with it OFF (${trueSpeed ? "ON" : "OFF"})`, { skip }, t => {
    const f = setup(t, { trueSpeed });
    const real = realTrip(f);
    assert.ok(real > NOMINAL_MS + 2_000, `the real trip (${real} ms) is longer than the nominal ${NOMINAL_MS} ms`);
    const dispatch = responseAdapter(t, f);
    // the limit sits between the nominal guess and the real trip
    const result = dispatch(f.encounter, f.now, { virtual: true, latestArrivalAtMs: f.now + Math.round((NOMINAL_MS + real) / 2) });
    if (trueSpeed) {
      assert.equal(result.success, false, "ON: too far on the real clock");
      assert.equal(result.reason, "offgrid-too-far");
      assert.equal(f.guard.missionJourney, undefined, "no journey was claimed");
    } else {
      assert.equal(result.success, true, "OFF: in time on the nominal clock, as in b25");
      assert.equal(result.flightID, "navy");
      assert.equal(result.arrivesAtMs - f.now, NOMINAL_MS);
    }
  });
}

test("C3 L1: a seen (materialized) raid prints the real ETA in Local, and the wing lands on it", { skip }, t => {
  const f = setup(t, { trueSpeed: true });
  const scene = f.space.ensureScene(f.targetID);
  const observerID = 980443998;
  scene.sessions.set(observerID, { characterID: observerID, socket: { destroyed: false },
    _space: { systemID: f.targetID, shipID: 0 } });
  t.after(() => scene.sessions.delete(observerID));
  f.dispatch();
  assert.equal(f.encounter.materialized, true, f.encounter.lastError);
  // a witnessed raid answers its distress call: run passes until the response is out (bounded)
  for (let i = 0; i < 10 && f.encounter.response?.status !== "enroute"; i++) f.dispatch(f.clock.now + 1_000);
  const r = f.encounter.response;
  assert.equal(r?.status, "enroute", r?.reason);
  assert.equal(r.virtual, false, "dispatched on the seen path");
  const eta = Math.max(1, Math.ceil((r.arrivesAtMs - r.dispatchedAtMs) / 1_000));
  const said = f.local.map(args => JSON.stringify(args).match(/Response ETA approximately (\d+)s/)).filter(Boolean).map(m => Number(m[1]));
  assert.deepEqual(said, [eta], "one Local line, with the ETA the response carries");
  assert.notEqual(eta * 1_000, NOMINAL_MS, "not the nominal clock");
  scene.sessions.delete(observerID);
  f.arrive();
  const landed = f.guard.missionJourney.arrivedAtMs;
  assert.ok(Math.abs(landed - r.arrivesAtMs) <= 1_000, `landed=${landed} said=${r.arrivesAtMs}`);
});

test("C2 L3: a help-call pick ETA from the runtime's REAL helper (real road, real anchors, real hulls)", { skip }, t => {
  const { createCallEngine } = require("../src/_secondary/livingCombatPilots/callEngine");
  const f = setup(t, { trueSpeed: true });
  const ports = f.protectionPorts, lines = [];
  // The engine with the runtime's own journeys, anchors, gates and helper; protection.reserve keeps every near wing it is offered.
  const engine = createCallEngine({ state: ports.state, journeys: f.runtime.journeys,
    protection: { reserve: (client, destination, evidence, required, ownerID, kind, at, limit, options) =>
      (options.roster || []).filter(g => options.acceptCandidate(g)).slice(0, limit), power: () => 1 },
    combat: { attackersPresent: () => [], clear() {}, engageAttackers() {} }, itemType: () => ({ mass: 4e6 }),
    hullClass: () => null, highestClass: list => list.filter(Boolean)[0] || null, live: () => [], scene: () => null,
    entity: () => null, guardsOf: () => [f.guard], fleetOf: () => 0, flightsInSystem: () => [], neighbors: ports.neighbors,
    staticAnchors: ports.staticAnchors, now: () => f.clock.now, log: { info: line => lines.push(line) },
    sessions: { findSessionByCharacterID: () => null }, securityBands: { isLawfulSpace: () => false },
    weaponsTimer: { weaponsTimerUntil: () => 0 }, trueSpeed: ports.callTrueSpeed, estimatePath: ports.estimatePath });
  engine.manager.report({ factionID: 500001, victimFlightID: "hauler", victimRole: "hauler", attackerCharacterID: 990001,
    attackerShipTypeID: 587, systemID: f.targetID, attackerEntityID: 5001 });
  const call = engine.manager.list()[0];
  assert.ok(call, lines.join("\n"));
  const wing = call.wings.get("navy");
  assert.ok(wing, `the Navy wing is near on the real clock:\n${lines.join("\n")}`);
  const road = f.runtime.journeys.pathTo(f.homeID, Number(wing.dest.systemID), f.guard, "security_response");
  const real = ports.estimatePath(f.guard, road, wing.dest, f.now, 0);
  assert.ok(Number.isFinite(real) && real > 0, `a real trip, not Infinity (${real})`);
  assert.equal(wing.etaAtMs - f.now, real, "the pick ETA is the real helper's trip (a docked idle wing leaves now)");
  assert.notEqual(real, 5_000 + 2 * 5_000, "not the flat clock (this fixture: 5 s transit, 5 s crossing, one jump)");
  engine.shutdown();
});
