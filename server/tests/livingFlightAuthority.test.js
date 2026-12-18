"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFlightAuthorities } = require("../src/space/npc/ambientTraffic/livingFlightAuthority");
const { missionAuthority } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { testOwner: manufacturerAuthority } = require("./helpers/testFlightOwner");

const registry = () => createFlightAuthorities([missionAuthority, manufacturerAuthority]);
const missionFlight = (journey = {}) => ({ flightID: "m",
  missionJourney: { status: "outbound", stage: "travel", ownerID: "owner", ...journey } });
const manufacturerFlight = (extra = {}) => ({ flightID: "r",
  workforceSource: "manufacturer_research", ...extra });

test("an unowned flight gets every ambient rule", () => {
  const authorities = registry();
  const flight = { flightID: "ambient", phase: "docked" };
  assert.equal(authorities.isOwned(flight), false);
  assert.equal(authorities.routable(flight), true);
  assert.equal(authorities.hidesFromPopulation(flight), false);
  assert.equal(authorities.suppliesOwnHulls(flight), false);
  assert.equal(authorities.handlesOwnConflictLoss(flight), false);
  assert.equal(authorities.needsObservedTick(flight), false);
  assert.equal(authorities.respectsWarpDisruption(flight), false);
  assert.equal(authorities.keepsCombatSync(flight), false);
  assert.equal(authorities.assignmentLabel(flight), null);
  assert.equal(authorities.holdDeparture(flight, 1000), false);
  assert.equal(authorities.preserveLossLocation(flight, 1000, {}), false);
  assert.equal(authorities.resumeLost(flight, 1000, () => true), false);
});

test("each owner answers only the questions its own lifecycle turns off", () => {
  const authorities = registry();
  const mission = missionFlight();
  assert.equal(authorities.routable(mission), false);
  assert.equal(authorities.respectsWarpDisruption(mission), true);
  assert.equal(authorities.needsObservedTick(mission), true);
  assert.equal(authorities.assignmentLabel(mission), "mission_outbound");
  // A mission flight is a borrowed ambient flight: it stays in the population
  // plan and keeps drawing from deployment supply.
  assert.equal(authorities.hidesFromPopulation(mission), false);
  assert.equal(authorities.suppliesOwnHulls(mission), false);

  const manufacturer = manufacturerFlight();
  assert.equal(authorities.hidesFromPopulation(manufacturer), true);
  assert.equal(authorities.suppliesOwnHulls(manufacturer), true);
  assert.equal(authorities.handlesOwnConflictLoss(manufacturer), true);
  // Nothing about a manufacturer journey changes how it warps or is ticked.
  assert.equal(authorities.respectsWarpDisruption(manufacturer), false);
  assert.equal(authorities.needsObservedTick(manufacturer), false);
});

test("a sortie keeps its combat sync until it arrives, then the conflict runtime has it", () => {
  const authorities = registry();
  assert.equal(authorities.keepsCombatSync(missionFlight({ status: "outbound" })), true);
  assert.equal(authorities.keepsCombatSync(missionFlight({ status: "returning" })), true);
  assert.equal(authorities.keepsCombatSync(missionFlight({ status: "arrived" })), false);
});

test("a flight held by two owners obeys the restriction either one imposes", () => {
  // Registration order must not decide this, so both orders are asserted.
  for (const order of [[missionAuthority, manufacturerAuthority],
    [manufacturerAuthority, missionAuthority]]) {
    const authorities = createFlightAuthorities(order);
    const both = { ...manufacturerFlight(), ...missionFlight() };
    assert.equal(authorities.ownersOf(both).length, 2);
    assert.equal(authorities.routable(both), false, "the mission reservation holds it");
    assert.equal(authorities.handlesOwnConflictLoss(both), true, "the manufacturer ledger settles it");
    assert.equal(authorities.hidesFromPopulation(both), true);
    assert.equal(authorities.respectsWarpDisruption(both), true);
  }
});

test("the population view drops only the owners that hide, and restoreState puts them back", () => {
  const authorities = registry();
  const state = {
    populationSize: 2,
    actors: {
      ambient: { actorID: "ambient", flightID: "ambient-flight" },
      research_actor_1: { actorID: "research_actor_1", flightID: "research_flight_1",
        workforceSource: "manufacturer_research" },
    },
    flights: {
      "ambient-flight": { flightID: "ambient-flight", actorIDs: ["ambient"], ...missionFlight() },
      research_flight_1: { flightID: "research_flight_1", actorIDs: ["research_actor_1"],
        workforceSource: "manufacturer_research" },
    },
    manufacturerJourneys: { "MRJ-1": { journeyID: "MRJ-1" } },
  };
  const view = authorities.populationView(state);
  // The mission flight is ambient and stays; only the manufacturer rows go.
  assert.deepEqual(Object.keys(view.actors), ["ambient"]);
  assert.deepEqual(Object.keys(view.flights), ["ambient-flight"]);
  assert.equal(view.populationSize, 2, "the view is the same state minus the hidden rows");

  const restored = authorities.restoreState(state,
    { actors: { ...view.actors }, flights: { ...view.flights } });
  assert.ok(restored.actors.research_actor_1);
  assert.ok(restored.flights.research_flight_1);
  assert.ok(restored.actors.ambient, "the planned rows survive the carry-back");
  assert.deepEqual(restored.manufacturerJourneys, { "MRJ-1": { journeyID: "MRJ-1" } });
});

test("a registry with no authorities hands back the state it was given", () => {
  const empty = createFlightAuthorities();
  const state = { actors: { a: {} }, flights: { f: {} } };
  assert.equal(empty.populationView(state), state);
  assert.equal(empty.isOwned({ missionJourney: {} }), false);
  assert.equal(empty.routable({ missionJourney: {} }), true);
});

test("only the first owner that takes a transition is asked to take it", () => {
  const taken = [];
  const record = (id, handled) => ({
    id, ownsFlight: () => true,
    holdDeparture: () => { taken.push(id); return handled; },
  });
  const authorities = createFlightAuthorities([record("first", false), record("second", true),
    record("third", true)]);
  assert.equal(authorities.holdDeparture({ flightID: "f" }, 1000), true);
  assert.deepEqual(taken, ["first", "second"]);
});
