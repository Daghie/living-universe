"use strict";

process.env.EVEJS_SKIP_NPC_STARTUP = "1";
process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
// The deadline fixture tests scheduling, without issuing a complete corporation inventory.
process.env.EVEJS_LIVING_UNIVERSE_CORPORATION_STOCK_ENABLED = "false";
process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";

const assert = require("assert/strict");

const spaceRuntime = require("../src/space/runtime");
const npcData = require("../src/space/npc/npcData");
const nativeNpcService = require("../src/space/npc/nativeNpcService");
const nativeNpcStore = require("../src/space/npc/nativeNpcStore");
const npcService = require("../src/space/npc/npcService");
const {
  validateGovernedNpcDefinition,
} = require("../src/space/npc/governance/npcDoctrineGovernance");
const {
  LIVING_UNIVERSE_GROUPS,
} = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
const livingUniverseRuntime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const livingUniversePilotDirectory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
const livingAffiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
const livingFactionPlacementPolicy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
const droneRuntime = require("../src/services/drone/droneRuntime");
const {
  findItemById,
} = require("../src/services/inventory/itemStore");
const worldData = require("../src/space/worldData");

const SYSTEM_ID = 30000142;

function countBy(records, field) {
  const counts = {};
  for (const record of records) {
    const key = String(record && record[field] || "unknown");
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function verifyPlan() {
  const nowMs = 1_700_000_000_000;
  const state = livingUniverseRuntime.plan.buildPopulationPlan(1000, nowMs);
  const actors = Object.values(state.actors);
  const flights = Object.values(state.flights);
  assert.ok(actors.length > 0 && actors.length <= 1000);
  // Fresh plans give the former shuttle and courier places to hauler crews.
  const roleCounts = countBy(actors, "role");
  const expected = require("../src/_secondary/shuttleHaulerPopulation").allocationForState(
    livingFactionPlacementPolicy.populationFactionRoleTargets(1000), state);
  assert.equal(state.shuttleHaulersVersion, 1, "fresh plans give travel places to haulers");
  assert.equal(roleCounts.shuttle, undefined);
  assert.equal(roleCounts.courier, undefined);
  assert.equal(roleCounts.hauler, expected.roles.hauler,
    "the former travel budget must materialize as hauler crews");
  assert.ok(
    flights.every((flight) => flight.actorIDs.length > 0),
    "every planned flight must contain at least one pilot",
  );
  const pirateMiners = flights.filter(f => f.pirateMining);
  assert.ok(pirateMiners.length >= 5, "each pirate faction needs mining work");
  assert.equal(
    new Set(pirateMiners.map((flight) => Number(flight.homeFactionID))).size,
    5,
    "pirate mining must cover all five active pirate factions",
  );
  assert.equal(
    new Set(
      pirateMiners
        .filter((flight) => flight.pirateMining.resource === "moon")
        .map((flight) => Number(flight.homeFactionID)),
    ).size,
    5,
    "moon mining must cover all five active pirate factions",
  );
  assert.ok(pirateMiners.every(f => [3, 4].includes(f.rung)));
  const coverage = require("../src/space/npc/ambientTraffic/livingUniverseCoverage").auditCoverage(state);
  assert.equal(coverage.complete, true, "every flight must have a legal local base and route");
  assert.ok(
    flights.every((flight) => flight.actorIDs.length > 0),
    "every flight must own at least one stable actor",
  );
  assert.equal(
    new Set(flights.flatMap((flight) => flight.actorIDs)).size,
    actors.length,
    "actors must belong to exactly one flight",
  );
  // Coverage proves that every flight has a legal same-faction base and route.
  // Role-specific work suitability remains unknown until issue #244 defines the
  // contract between each role and the routes on which it can operate.
  const homeStationCounts = countBy(actors, "homeStationID");
  const factionCounts = countBy(actors, "factionName");
  assert.ok(
    Object.keys(homeStationCounts).length >= 10,
    "the population must be based from at least ten different stations",
  );
  assert.ok(
    Number(homeStationCounts[60003760] || 0) < actors.length * 0.3,
    "Jita IV-4 still owns too much of the starting population",
  );
  assert.ok(
    Object.keys(factionCounts).length >= 3,
    "home locations and hostile roles must produce multiple factions",
  );
  assert.ok(
    actors.every((actor) => (
      actor.homeStationID > 0 && actor.homeSystemID > 0 &&
      actor.corporationID > 0 && actor.factionID > 0 && actor.raceID > 0
    )),
    "every actor must have a complete home and affiliation",
  );
  assert.ok(
    flights.every((flight) => flight.actorIDs.every((actorID) => {
      const actor = state.actors[actorID];
      return actor.homeStationID === flight.homeStationID &&
        actor.homeSystemID === flight.homeSystemID &&
        actor.corporationID === flight.homeCorporationID &&
        actor.factionID === flight.homeFactionID;
    })),
    "every member of a flight must share its origin and affiliation",
  );
  assert.ok(
    actors.filter((actor) => ["miner", "mining_support"].includes(actor.role)).every((actor) => (
      require("../src/services/corporation/empireEmployers").getEmployer(actor.corporationID)?.specialty === "mining" ||
      livingAffiliations.INDUSTRIAL_CORPORATION_IDS.includes(actor.corporationID) ||
      actor.corporationID === actor.homeStationCorporationID
    )),
    "miners and support hulls must work for an industrial or local station corporation",
  );
  const pirateActors = actors.filter((actor) => actor.role === "highsec_pirate");
  assert.deepEqual(
    [...new Set(pirateActors.map((actor) => actor.factionID))].sort((a, b) => a - b),
    [...livingFactionPlacementPolicy.PIRATE_FACTION_IDS].sort((a, b) => a - b),
    "raider formations must cover every pirate faction and no empire",
  );
  assert.ok(pirateActors.length > 0, "a legal pirate stronghold must deploy pilots");
  const combatQuotas = livingFactionPlacementPolicy.factionCombatQuotas(1000);
  for (const factionID of livingFactionPlacementPolicy.PIRATE_FACTION_IDS) {
    assert.equal(
      pirateActors.filter((actor) => actor.factionID === factionID).length,
      combatQuotas[factionID].highsec_pirate,
      `pirate faction ${factionID} must keep its raider quota`,
    );
  }
  const empireFactionIDs = livingFactionPlacementPolicy.EMPIRE_FACTION_IDS;
  assert.ok(
    flights.every((flight) => flight.family !== "pirate" || !empireFactionIDs.includes(flight.homeFactionID)),
    "no empire flight may have the pirate family",
  );
  for (const factionID of empireFactionIDs) {
    const gangs = flights.filter((flight) => flight.homeFactionID === factionID &&
      flight.coverageRole === "police" && flight.actorIDs.length === 4);
    assert.equal(
      gangs.length,
      combatQuotas[factionID].formations.police.find((entry) => entry.size === 4).count,
      `empire ${factionID} must field its four-ship police gangs`,
    );
    assert.ok(gangs.every((flight) => flight.family === "police" &&
      String(flight.routeID).startsWith("empire_patrol_") &&
      flight.actorIDs.every((actorID) => state.actors[actorID].role === "police")),
    `empire ${factionID} four-ship police must be police patrols on empire_patrol_* routes`);
  }
  assert.ok(
    actors.every((actor) => {
      const station = worldData.getStationByID(actor.homeStationID);
      return station && Number(station.solarSystemID) === Number(actor.homeSystemID);
    }),
    "every home station must belong to the actor's home system",
  );
  const minmatarActors = actors.filter((actor) => actor.factionID === 500002);
  assert.ok(minmatarActors.length > 0, "Republic space must seed Minmatar pilots");
  assert.ok(
    new Set(minmatarActors.map((actor) => actor.homeSystemID)).size >= 2,
    "Minmatar pilots must be distributed across more than one home system",
  );
  const sampleMiner = actors.find((actor) => actor.role === "miner");
  const sampleMinerProfile = npcData.getNpcProfile(sampleMiner.profileID);
  const sampleIdentity = livingUniversePilotDirectory._testing.buildStablePilotIdentity(
    sampleMiner,
    1,
    sampleMinerProfile,
  );
  assert.equal(sampleIdentity.corporationID, sampleMiner.corporationID);
  assert.equal(sampleIdentity.factionID, sampleMiner.factionID);
  assert.equal(sampleIdentity.raceID, sampleMiner.raceID);
  assert.ok(flights.every(flight => flight.phase === "docked" &&
    flight.currentSystemID === flight.homeSystemID && !flight.virtualTravel));
  assert.ok(flights.every(flight => flight.actorIDs.every(id =>
    state.actors[id].currentSystemID === flight.currentSystemID)));
  assert.ok(flights.every(flight => flight.nextTransitionAtMs > nowMs));
  const haulerFlights = flights.filter((flight) => (
    flight.actorIDs.length > 0 &&
    flight.actorIDs.every((actorID) => state.actors[actorID]?.role === "hauler")
  ));
  const convoyFlights = flights.filter((flight) => flight.family === "convoy");
  const employers = require("../src/services/corporation/empireEmployers");
  const corporations = require("../src/services/corporation/corporationState");
  const CorpMgrService = require("../src/services/corporation/corpmgrService");
  const manager = new CorpMgrService();
  for (const employer of employers.EMPLOYERS) {
    const info = corporations.getCorporationPublicInfo(employer.corporationID);
    assert.equal(info.corporationName, employer.corporationName);
    assert.equal(info.factionID, employer.factionID);
    assert.equal(info.isNPC, true);
    assert.equal(info.warFactionID, null);
    const reply = Object.fromEntries(manager.Handle_GetPublicInfo([employer.corporationID], {}).args.entries);
    // EveJS 261028 sends corporation names as wstring wire values so the client keeps Unicode.
    const replyName = reply.corporationName && reply.corporationName.type === "wstring"
      ? reply.corporationName.value
      : reply.corporationName;
    assert.equal(replyName, employer.corporationName);
    assert.equal(reply.factionID, employer.factionID);
    assert.equal(reply.warFactionID, null);
    assert.equal(reply.isNPC, true);
    assert.equal(corporations.getOwnerLookupRecord(employer.corporationID).ownerName, employer.corporationName);
  }
  for (const flight of flights) {
    const employer = employers.getEmployer(flight.homeCorporationID);
    if (!employer) continue;
    assert.ok(employer.families.includes(flight.family), "a specialized corporation cannot perform another employer's job");
    if (employer.reserve) {
      assert.equal(flight.phase, "docked");
      assert.equal(flight.currentSystemID, flight.homeSystemID);
    }
  }
  assert.ok(haulerFlights.length > 0, "freight fleets remain available");
  // Frontier convoys are candidates, not a quota: no legal local route means
  // no deployment. Every fleet that is placed must have the correct roles.
  assert.ok(haulerFlights.every(f => {
    const members = f.actorIDs.map(id => state.actors[id]);
    return members.length > 0 && members.every(a => a.role === "hauler");
  }), "each freight flight must contain hauler pilots");
  assert.ok(
    convoyFlights.every((flight) => {
      const members = flight.actorIDs.map((actorID) => state.actors[actorID]);
      return members.length === 3 && members.every((actor) => actor.role === "escort");
      }),
    "escort patrols must contain three escort pilots",
  );
  assert.equal(
    flights.filter((flight) => [
      LIVING_UNIVERSE_GROUPS.convoyStandard,
      LIVING_UNIVERSE_GROUPS.convoyVeteran,
    ].includes(flight.spawnGroupID)).length,
    0,
    "the obsolete convoy bands are not planned",
  );
  // Equipment bands are candidates, not a promise of a suitable local base.
  // The shared route checks above validate any emitted trunk transport.
  for (const flight of flights.filter(row => row.spawnGroupID === LIVING_UNIVERSE_GROUPS.minerIce)) {
    assert.equal(flight.resourceFamily, "ice");
    assert.equal(livingUniverseRuntime.plan.getRouteDefinition(flight.routeID).resourceFamily, "ice");
  }
  assert.ok(
    flights.filter((flight) => flight.spawnGroupID === LIVING_UNIVERSE_GROUPS.minerLowsec)
      .every((flight) => flight.riskBand !== "highsec"),
    "frontier miners must operate outside high security space",
  );
  const repeat = livingUniverseRuntime.plan.buildPopulationPlan(1000, nowMs);
  assert.deepEqual(
    Object.values(repeat.flights).map((flight) => [
      flight.routeID,
      flight.homeStationID,
      flight.homeFactionID,
      flight.currentSystemID,
      flight.phase,
      flight.nextTransitionAtMs,
    ]),
    flights.map((flight) => [
      flight.routeID,
      flight.homeStationID,
      flight.homeFactionID,
      flight.currentSystemID,
      flight.phase,
      flight.nextTransitionAtMs,
    ]),
    "the same reset seed must reproduce the same distribution",
  );
  // This used to assert the opposite: that a later clock gave a different
  // distribution. That was the defect, not the contract. Route, home station and
  // affiliation are facts about the pilot and are seeded from WORLD_GENESIS_SEED,
  // so re-planning an hour later must not re-employ anybody.
  const nextReset = livingUniverseRuntime.plan.buildPopulationPlan(1000, nowMs + 3_600_000);
  assert.deepEqual(
    Object.values(nextReset.flights).map((flight) => [
      flight.routeID,
      flight.homeStationID,
      flight.homeFactionID,
      flight.homeCorporationID,
    ]),
    flights.map((flight) => [
      flight.routeID,
      flight.homeStationID,
      flight.homeFactionID,
      flight.homeCorporationID,
    ]),
    "a later plan must give every flight the same route, home station and employer",
  );
  // Where a flight starts on that route is a departure time rather than an
  // identity, so it does still move with the clock.
  assert.notDeepEqual(
    Object.values(nextReset.flights).map((flight) => flight.nextTransitionAtMs),
    flights.map((flight) => flight.nextTransitionAtMs),
    "a later plan must still stagger the flights it mints",
  );
  return state;
}

function verifyRouteGraph() {
  const routes = livingUniverseRuntime.plan.buildRouteDefinitions();
  assert.ok(routes.size >= 90, "the route graph must include the regional mining duty network");
  for (const route of routes.values()) {
    if (route.kind === "network") {
      assert.equal(route.edges.length, route.systemIDs.length - 1);
      for (const edge of route.edges) {
        assert.ok(edge.sourceGateID > 0);
        assert.ok(edge.destinationGateID > 0);
      }
    } else {
      assert.ok(route.station);
      assert.ok(route.dutyAnchor);
    }
  }
  return routes;
}

function verifyDeadlineScheduler(sourceState) {
  const nowMs = 1_700_000_500_000;
  const state = JSON.parse(JSON.stringify(sourceState));
  const flights = Object.values(state.flights);
  for (const flight of flights) {
    flight.materialized = false;
    flight.entityIDs = [];
    flight.phase = livingUniverseRuntime.PHASE.DOCKED;
    flight.nextTransitionAtMs = nowMs + 60_000;
  }
  const target = flights.find((flight) => flight.family === "hauler");
  target.nextTransitionAtMs = nowMs;
  livingUniverseRuntime._testing.setRuntimeStateForTest(state, nowMs);
  const initialScheduler = livingUniverseRuntime.getSchedulerStatus(nowMs);
  assert.equal(
    initialScheduler.queueSize,
    flights.length,
    "every virtual flight must have exactly one deadline entry",
  );
  assert.equal(initialScheduler.metrics.queueRebuilds, 1);
  assert.equal(initialScheduler.metrics.queueRebuildsByReason.test_state, 1);
  target.nextTransitionAtMs = nowMs + 30_000;
  livingUniverseRuntime.machines.rescheduleChangedFlight(target, nowMs);
  const incrementalScheduler = livingUniverseRuntime.getSchedulerStatus(nowMs);
  assert.equal(incrementalScheduler.queueSize, flights.length);
  assert.equal(
    incrementalScheduler.metrics.queueRebuilds,
    initialScheduler.metrics.queueRebuilds,
    "one changed flight must not rebuild the complete deadline queue",
  );
  assert.equal(incrementalScheduler.metrics.incrementalFlightReschedules, 1);
  assert.equal(
    livingUniverseRuntime.machines.runScheduledFlights(
      { scenes: new Map() },
      nowMs,
      0,
    ).dueProcessed,
    0,
    "an incrementally delayed flight must keep its new deadline",
  );
  target.nextTransitionAtMs = nowMs;
  livingUniverseRuntime.machines.rescheduleChangedFlight(target, nowMs - 1_000);
  const beforeDue = livingUniverseRuntime.machines.runScheduledFlights(
    { scenes: new Map() },
    nowMs - 1,
    0,
  );
  assert.equal(beforeDue.dueProcessed, 0, "a flight must sleep until its deadline");
  const atDue = livingUniverseRuntime.machines.runScheduledFlights(
    { scenes: new Map() },
    nowMs,
    0,
  );
  assert.equal(atDue.dueProcessed, 1, "only the due flight should advance");
  // A due flight may correctly stay docked while finite supplies are missing.
  // The scheduler owes it one wake and a new deadline, not a free departure.
  assert.ok(target.nextTransitionAtMs > nowMs, "a processed flight must schedule its next wake");
  assert.equal(livingUniverseRuntime.getSchedulerStatus(nowMs).queueSize, flights.length);

  const observedState = JSON.parse(JSON.stringify(sourceState));
  const observedFlights = Object.values(observedState.flights);
  for (const flight of observedFlights) {
    flight.materialized = false;
    flight.entityIDs = [];
    flight.phase = livingUniverseRuntime.PHASE.DOCKED;
    flight.nextTransitionAtMs = nowMs + 60_000;
  }
  const observedSystemID = observedFlights[0].currentSystemID;
  const expectedObserved = observedFlights.filter(
    (flight) => flight.currentSystemID === observedSystemID,
  ).length;
  livingUniverseRuntime._testing.setRuntimeStateForTest(observedState, nowMs);
  const observedRuntime = {
    scenes: new Map([[
      observedSystemID,
      { systemID: observedSystemID, sessions: new Map([[1, {}]]) },
    ]]),
  };
  const observed = livingUniverseRuntime.machines.runScheduledFlights(observedRuntime, nowMs);
  assert.equal(
    observed.observedProcessed,
    0,
    "docked flights with future deadlines must sleep even in an occupied system",
  );
  assert.equal(
    livingUniverseRuntime.getSchedulerStatus(nowMs).metrics.lastObservedFlightsSkipped,
    expectedObserved,
    "the observed lane must account for every sleeping flight in the occupied system",
  );
  assert.equal(observed.dueProcessed, 0);
  const wakingFlight = observedFlights[0];
  wakingFlight.nextTransitionAtMs = nowMs;
  livingUniverseRuntime.machines.rescheduleChangedFlight(wakingFlight, nowMs);
  const waking = livingUniverseRuntime.machines.runScheduledFlights(observedRuntime, nowMs);
  assert.equal(waking.observedProcessed, 1, "an observed flight must wake at its deadline");
  assert.equal(waking.dueProcessed, 0, "the due lane must not tick the observed flight twice");
  assert.ok(wakingFlight.nextTransitionAtMs > nowMs, "an observed wake must schedule its next deadline");
  return {
    queued: flights.length,
    dueProcessed: atDue.dueProcessed,
    observedProcessed: observed.observedProcessed,
    observedSleeping: expectedObserved,
    observedWaking: waking.observedProcessed,
    fullRebuilds: incrementalScheduler.metrics.queueRebuilds,
    incrementalReschedules: incrementalScheduler.metrics.incrementalFlightReschedules,
  };
}

function verifyCatalogAndNativeCreation() {
  const scene = spaceRuntime.ensureScene(SYSTEM_ID);
  assert.ok(scene, "Jita scene must load");
  for (const controller of nativeNpcStore.listNativeControllersForSystem(SYSTEM_ID)) {
    if (String(controller && controller.operatorKind || "") === "livingUniverseVerifier") {
      nativeNpcStore.removeNativeEntityCascade(controller.entityID);
    }
  }
  const profileIDs = new Set();
  for (const spawnGroupID of Object.values(LIVING_UNIVERSE_GROUPS)) {
    const group = npcData.getNpcSpawnGroup(spawnGroupID);
    assert.ok(group, `${spawnGroupID} must resolve`);
    for (const entry of group.entries) {
      profileIDs.add(entry.profileID);
    }
  }
  const created = [];
  const createdByDoctrine = new Map();
  // Catalog samples are spread out; the combat pair must be within the
  // escort's drone control range without weakening that production gate.
  const combatPositions = {
    jita_police_standard_moa_drone_v4: { x: 2_000_000, y: 0, z: 0 },
    jita_pirate_standard_cormorant_v1: { x: 2_005_000, y: 0, z: 0 },
  };
  let index = 0;
  for (const profileID of profileIDs) {
    const definition = npcData.buildNpcDefinition(profileID);
    assert.ok(definition, `${profileID} definition must resolve`);
    const governance = validateGovernedNpcDefinition(definition);
    assert.equal(
      governance.success,
      true,
      `${profileID} governance failed: ${governance.errorMsg || "unknown"}`,
    );
    assert.equal(governance.data.governed, true);
    const position = combatPositions[definition.loadout.governance.doctrineID] ||
      { x: 1_000_000 + (index * 20_000), y: 0, z: 0 };
    const expectedOwnerID = 2_120_061_000 + index;
    const expectedAllianceID = 99_000_061;
    const expectedWarFactionID =
      index % 2 === 0 ? 0 : 500002;
    const result = nativeNpcService.spawnNativeNpcEntityInContext(
      {
        systemID: SYSTEM_ID,
        scene,
        anchorKind: "coordinates",
        anchorLabel: "Living universe verifier",
        anchorEntity: {
          kind: "coordinates",
          itemID: 0,
          itemName: "Living universe verifier",
          position,
          direction: { x: 1, y: 0, z: 0 },
          radius: 0,
        },
      },
      definition,
      {
        transient: true,
        materializeRuntime: true,
        broadcast: false,
        skipInitialBehaviorTick: true,
        runtimeKind: "nativeAmbient",
        operatorKind: "livingUniverseVerifier",
        ownerIDOverride: expectedOwnerID,
        corporationIDOverride: 1000061,
        allianceIDOverride: expectedAllianceID,
        warFactionIDOverride: expectedWarFactionID,
        loadoutSeed: `living-verifier:${profileID}`,
        spawnStateOverride: {
          position,
          velocity: { x: 0, y: 0, z: 0 },
          direction: { x: 1, y: 0, z: 0 },
          targetPoint: position,
          mode: "STOP",
          speedFraction: 0,
        },
      },
    );
    assert.equal(
      result.success,
      true,
      `${profileID} native creation failed: ${result.errorMsg || "unknown"}`,
    );
    assert.ok(result.data.entity);
    assert.equal(result.data.entityRecord.ownerID, expectedOwnerID);
    assert.equal(result.data.entityRecord.corporationID, 1000061);
    assert.equal(
      result.data.entityRecord.allianceID,
      expectedAllianceID,
    );
    assert.equal(
      result.data.entityRecord.warFactionID,
      expectedWarFactionID,
      "an explicit zero war-faction override must clear the authored faction",
    );
    assert.equal(result.data.entity.ownerID, expectedOwnerID);
    assert.equal(result.data.entity.corporationID, 1000061);
    assert.equal(
      result.data.entity.allianceID,
      expectedAllianceID,
    );
    assert.equal(
      result.data.entity.warFactionID,
      expectedWarFactionID,
    );
    assert.equal(result.data.entity.characterID, 0);
    assert.equal(result.data.entity.pilotCharacterID, 0);
    assert.equal(result.data.entity.nativeNpc, true);
    assert.equal(result.data.entity.nativeNpcOccupied, true);
    created.push(result.data.entity.itemID);
    createdByDoctrine.set(definition.loadout.governance.doctrineID, {
      definition,
      entity: result.data.entity,
      entityRecord: result.data.entityRecord,
    });
    assert.equal(result.data.entityRecord.loadoutGoverned, true);
    index += 1;
  }
  const bustard = createdByDoctrine.get("jita_hauler_secure_bustard_v3");
  assert.ok(bustard, "the frontier Bustard doctrine must materialize");
  assert.equal(bustard.entity.skillMap.get(19719).effectiveSkillLevel, 5);
  assert.equal(bustard.entity.skillMap.get(3419).effectiveSkillLevel, 5);
  assert.ok(bustard.entity.shieldCapacity > 0, "the skilled Bustard must have a live shield tank");

  // Drone cover moved with the escorts: guards are patrol hulls reserved per
  // shipment now, so the drone boat that matters is the police one.
  const droneEscort = createdByDoctrine.get("jita_police_standard_moa_drone_v4");
  const droneTarget = createdByDoctrine.get("jita_pirate_standard_cormorant_v1");
  assert.ok(droneEscort && droneTarget, "the drone escort and a combat target must materialize");
  const droneLaunch = droneRuntime.spawnTransientNpcDroneWing(
    scene,
    droneEscort.entity,
    droneTarget.entity,
    droneEscort.definition.loadout.governance.droneBay,
    { nowMs: Date.now() },
  );
  assert.equal(
    droneLaunch.success,
    true,
    `frontier escort drone launch failed: ${droneLaunch.errorMsg || JSON.stringify(droneLaunch)}`,
  );
  assert.equal(droneLaunch.droneEntityIDs.length, 3);
  const persistenceProbe = scene.getEntityByID(droneLaunch.droneEntityIDs[0]);
  assert.ok(persistenceProbe, "the transient persistence probe drone must exist");
  assert.equal(
    findItemById(persistenceProbe.itemID),
    null,
    "transient NPC drones must not have durable inventory records",
  );
  assert.equal(
    droneRuntime._testing.persistDroneEntityState(persistenceProbe),
    true,
    "transient NPC drone persistence must be an intentional no-op",
  );
  assert.equal(
    findItemById(persistenceProbe.itemID),
    null,
    "the persistence no-op must not create a durable inventory record",
  );
  assert.equal(
    droneRuntime._testing.persistDroneEntityState({
      ...persistenceProbe,
      itemID: -1,
      transientNpcDrone: false,
    }),
    false,
    "ordinary drones must continue through the durable persistence path",
  );
  const droneCombatTickAtMs = Date.now();
  droneRuntime.tickScene(scene, droneCombatTickAtMs);
  for (const droneID of droneLaunch.droneEntityIDs) {
    const drone = scene.getEntityByID(droneID);
    assert.ok(drone && drone.kind === "drone");
    assert.equal(drone.controllerID, droneEscort.entity.itemID);
    assert.equal(drone.droneCommand, droneRuntime.DRONE_COMMAND_ENGAGE);
    assert.equal(
      drone.targetID,
      droneTarget.entity.itemID,
      "governed transient NPC drones must remain engaged after a combat tick",
    );
    assert.equal(
      findItemById(droneID),
      null,
      "combat ticks must not persist transient NPC drones",
    );
    scene.removeDynamicEntity(droneID, { broadcast: false, persistSpaceState: false });
  }
  for (const entityID of created) {
    const result = npcService.destroyNpcControllerByEntityID(entityID, {
      removeContents: true,
    });
    assert.equal(result.success, true, `failed to clean native verifier entity ${entityID}`);
  }
  const residue = nativeNpcStore.listNativeControllersForSystem(SYSTEM_ID).filter(
    (controller) => String(controller && controller.operatorKind || "") === "livingUniverseVerifier",
  );
  assert.equal(residue.length, 0, "living-universe verifier must leave no native controllers");
  return profileIDs.size;
}

function runVerification() {
  const state = verifyPlan();
  const routes = verifyRouteGraph();
  const scheduler = verifyDeadlineScheduler(state);
  const nativeProfiles = verifyCatalogAndNativeCreation();
  return {
    success: true,
    actors: Object.keys(state.actors).length,
    flights: Object.keys(state.flights).length,
    roles: countBy(Object.values(state.actors), "role"),
    resetPhases: countBy(Object.values(state.flights), "phase"),
    homeStations: countBy(Object.values(state.actors), "homeStationName"),
    factions: countBy(Object.values(state.actors), "factionName"),
    corporations: countBy(Object.values(state.actors), "corporationName"),
    routes: routes.size,
    scheduler,
    nativeProfiles,
  };
}

if (require.main === module) {
  console.log(JSON.stringify(runVerification(), null, 2));
}

module.exports = {
  runVerification,
};
