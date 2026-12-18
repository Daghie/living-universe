"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });

// Freight and mission assignment rewrite a flight's routeID to a runtime route
// (living_faction_*, living_dynamic_*) over the same base, employer and crew.
// Two things used to treat that as a different flight: reconcile keyed a saved
// flight on its current routeID, so every such flight looked like excess and was
// retired with its pilots, and the legality audit required a mission flight's
// routeID to be one of its base's planned routes, which failed the coverage audit
// and forced a reconcile after any restart with a mission escort in flight.
// Measured on a copy of a played 5,000-pilot world: 59 of 1,659 flights.

const test = require("node:test");
const assert = require("node:assert/strict");
const { finishPendingSave } = require("./helpers/finishPending");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const NOW = 1700000000000;
const AT = "../src/space/npc/ambientTraffic/";
const runtime = () => require(AT + "livingUniverseRuntime");
const population = () => require(AT + "livingTerritorialPopulation");
const territories = () => require(AT + "livingTerritories");

let cachedPlan = null;
const freshPlan = () => {
  cachedPlan ||= JSON.stringify(runtime().plan.buildPopulationPlan(1000, NOW));
  return JSON.parse(cachedPlan);
};

async function reopenWith(saved, nowMs) {
  const store = require(AT + "livingUniverseState");
  const reopened = runtime().createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseEnabled: true,
      livingUniversePopulationSize: 1000, livingUniverseCorporationStockEnabled: false,
      livingEconomyEnabled: false, xEveEnabled: false, livingConflictEnabled: false },
    livingStateStore: { ...store, readState: () => saved },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
    },
  });
  return finishPendingSave(() => reopened.pass.open(nowMs), {
    pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"],
  });
}

// What assignFreightRoute does: a new runtime route id and spec over the same
// base and crew. The spec keeps the systems the flight already flew, so it stays
// legal for the employer.
function driftOntoRuntimeRoute(flight, tag) {
  const routeID = `living_faction_${flight.homeFactionID}_${tag}`;
  flight.routeID = routeID;
  flight.dynamicRouteSpec = { ...flight.dynamicRouteSpec, routeID };
  delete flight.dynamicRouteSpec.territorialPatrol;
  return routeID;
}

function empireFlights(state, family, routePrefix) {
  return Object.values(state.flights).filter(f => f.family === family &&
    String(f.routeID).startsWith(routePrefix) && f.dynamicRouteSpec)
    .sort((a, b) => a.flightID.localeCompare(b.flightID));
}

test("flights moved onto freight routes are not excess: reconcile retires none and the next restart adopts", { skip }, async () => {
  const saved = freshPlan();
  const drifted = [
    ...empireFlights(saved, "hauler", "empire_transport_").slice(0, 6),
    ...empireFlights(saved, "convoy", "empire_patrol_").slice(0, 2),
  ];
  assert.equal(drifted.length, 8);
  const routes = new Map(drifted.map((f, i) => [f.flightID, driftOntoRuntimeRoute(f, `drift_${i}`)]));
  // A save from before the roster receipt reconciles on the next start.
  delete saved.populationMigration.employerRosterMigration;
  assert.equal(population().driftedRouteFlightIDs(saved).size, 8);
  const flightIDs = Object.keys(saved.flights).sort();
  const actorIDs = Object.keys(saved.actors).sort();

  const first = (await reopenWith(saved, NOW + 3_600_000)).livingState;
  assert.ok(first !== saved, "the save needed a reconcile");
  assert.deepEqual(Object.keys(first.retirements || {}), [], "no flight on a freight route is excess");
  assert.deepEqual(Object.keys(first.flights).sort(), flightIDs);
  assert.deepEqual(Object.keys(first.actors).sort(), actorIDs, "every pilot keeps their flight");
  for (const [flightID, routeID] of routes) {
    assert.equal(first.flights[flightID].routeID, routeID, "the runtime route in flight is kept");
    assert.equal(first.flights[flightID].dynamicRouteSpec.routeID, routeID);
  }
  assert.equal(first.populationMigration.employerRosterMigration.status, "complete");

  const second = (await reopenWith(first, NOW + 7_200_000)).livingState;
  assert.ok(second === first, "the second restart adopts the saved population");
});

test("a saved flight keeps its pilots when the plan no longer has its spawn group", { skip }, async () => {
  const saved = freshPlan();
  const [ordinary, alien] = empireFlights(saved, "hauler", "empire_transport_");
  driftOntoRuntimeRoute(ordinary, "ordinary");
  driftOntoRuntimeRoute(alien, "alien");
  // Owner no-reshuffle decision, merged in ba62eab9: an absent plan key is
  // not authority to retire a saved crew or replace its employer and role.
  alien.spawnGroupID = "living_role_not_in_the_plan";
  delete saved.populationMigration.employerRosterMigration;
  const flightIDs = Object.keys(saved.flights).sort(), actorIDs = Object.keys(saved.actors).sort();
  const identities = Object.fromEntries(Object.values(saved.actors).map(actor => [actor.actorID,
    [actor.corporationID, actor.factionID, actor.role, actor.flightID]]));

  const first = (await reopenWith(saved, NOW + 3_600_000)).livingState;
  const outgoing = Object.values(first.retirements || {}).map(row => row.outgoingFlightID);
  assert.deepEqual(outgoing, [], "neither valid saved crew is retired to match a changed plan");
  assert.deepEqual(Object.keys(first.flights).sort(), flightIDs);
  assert.deepEqual(Object.keys(first.actors).sort(), actorIDs);
  for (const actor of Object.values(first.actors))
    assert.deepEqual([actor.corporationID, actor.factionID, actor.role, actor.flightID], identities[actor.actorID]);
  assert.equal(first.flights[ordinary.flightID].routeID, `living_faction_${ordinary.homeFactionID}_ordinary`);
  assert.equal(first.flights[alien.flightID].routeID, `living_faction_${alien.homeFactionID}_alien`);
  const second = (await reopenWith(first, NOW + 7_200_000)).livingState;
  assert.deepEqual(Object.keys(second.retirements || {}), []);
  assert.deepEqual(Object.keys(second.flights).sort(), flightIDs);
  assert.deepEqual(Object.keys(second.actors).sort(), actorIDs);
  for (const actor of Object.values(second.actors))
    assert.deepEqual([actor.corporationID, actor.factionID, actor.role, actor.flightID], identities[actor.actorID]);
});

test("an escort on a mission over a runtime route is legally based", { skip }, () => {
  const saved = freshPlan();
  const plan = territories().forState(saved);
  const escort = empireFlights(saved, "convoy", "empire_patrol_").find(f =>
    plan.empireCorporation(f.homeCorporationID) && f.coverageRoles?.includes("escort"));
  assert.ok(escort);
  const routeID = driftOntoRuntimeRoute(escort, "mission_escort");
  escort.missionJourney = { kind: "mining_escort", ownerID: "route-drift-test",
    systemIDs: [...escort.dynamicRouteSpec.systemIDs] };
  const base = plan.base(escort.homeCorporationID, escort.operationalBaseStationID);
  assert.equal(base.routeIDs.includes(routeID), false, "the route is not one the base planned");

  for (const actorID of escort.actorIDs) {
    assert.equal(population().actorHasLegalOperatingBase(saved, saved.actors[actorID], escort, null, plan), true);
  }
  const audit = require(AT + "livingUniverseCoverage").auditCoverage(saved);
  assert.deepEqual(audit.missing, []);
  assert.equal(audit.complete, true);
});

test("legality stays strict for a flight on a runtime route", { skip }, t => {
  const legal = (state, flight) => flight.actorIDs.every(id =>
    population().actorHasLegalOperatingBase(state, state.actors[id], flight, null,
      territories().forState(state)) === true);
  const pick = state => {
    const flight = empireFlights(state, "hauler", "empire_transport_")[0];
    driftOntoRuntimeRoute(flight, "strict");
    return flight;
  };

  // The control: unchanged, the drifted flight is legal.
  const control = freshPlan();
  assert.equal(legal(control, pick(control)), true);

  // A runtime route that leaves the employer's operating area.
  const foreign = freshPlan();
  const flight = pick(foreign);
  const plan = territories().forState(foreign);
  const own = new Set(plan.base(flight.homeCorporationID, flight.operationalBaseStationID).operatingSystemIDs);
  const otherEmpire = plan.corporations().find(c => c.specialty && c.factionID !== flight.homeFactionID);
  const foreignSystemID = otherEmpire.bases.flatMap(b => b.operatingSystemIDs).find(id => !own.has(id));
  assert.ok(foreignSystemID);
  flight.dynamicRouteSpec.systemIDs = [...flight.dynamicRouteSpec.systemIDs, foreignSystemID];
  assert.equal(legal(foreign, flight), false, "a route into another faction's space is refused");

  // The same holds for a mission over that route.
  flight.missionJourney = { kind: "mining_escort", ownerID: "route-drift-test",
    systemIDs: [...flight.dynamicRouteSpec.systemIDs] };
  assert.equal(legal(foreign, flight), false, "and for a mission flying it");

  // The wrong employer.
  const wrong = freshPlan();
  const impostor = pick(wrong);
  wrong.actors[impostor.actorIDs[0]].corporationID = Number(impostor.homeCorporationID) + 1;
  assert.equal(legal(wrong, impostor), false, "a pilot from another employer is refused");

  // A hosted base whose hosting is revoked.
  const hosted = freshPlan();
  const rules = hosted.corporateTerritories.rules;
  const hostedFlight = (rules.hosting || []).map(h => Object.values(hosted.flights).find(f =>
    Number(f.homeCorporationID) === Number(h.corporationID) &&
    Number(f.operationalBaseStationID) === Number(h.stationID) &&
    f.family === "hauler" && f.dynamicRouteSpec)).find(Boolean);
  if (!hostedFlight) {
    t.diagnostic("this world has no hauler on a hosted base; the revocation case was not exercised");
    return;
  }
  driftOntoRuntimeRoute(hostedFlight, "hosted");
  assert.equal(legal(hosted, hostedFlight), true, "hosted, the flight is legal");
  rules.hosting = rules.hosting.filter(h => !(Number(h.corporationID) === Number(hostedFlight.homeCorporationID) &&
    Number(h.stationID) === Number(hostedFlight.operationalBaseStationID)));
  assert.equal(legal(hosted, hostedFlight), false, "with the hosting revoked, it is not");
});
