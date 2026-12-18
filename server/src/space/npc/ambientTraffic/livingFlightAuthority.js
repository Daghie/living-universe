"use strict";

// Who owns a flight's lifecycle.
//
// Most flights belong to the ambient population manager: it plans them, routes
// them, resupplies them and settles their losses. Some do not. A mission journey
// borrows a flight from the ambient pool for the length of a sortie; a
// manufacturer journey mints its own flight, issues its own hull from the
// corporation ledger, and never enters the population plan at all.
//
// Both used to say so by being named in the runtime: `flight.missionJourney` at
// about thirty sites, `isResearchFlight(flight)` at eighteen more, each one a
// place the ambient rules had to be told to stand down. A third owner meant a
// third set. The runtime now asks this registry instead, and an owner answers
// for itself. The questions below are the complete vocabulary; an authority that
// does not answer one gets the ambient default, which is what an ordinary flight
// would have done.

// Every question, with the answer an unowned flight gives.
const DEFAULTS = Object.freeze({
  // Is this owner's population invisible to the ambient planner -- the reconcile
  // pass, the coverage floor, pilot-record sync and genesis resupply?
  hidesFromPopulation: false,
  // May ambient routing and roaming retask the flight out from under its owner?
  routable: true,
  // Does the owner issue and return its own hulls, so the deployment-supply
  // departure hold has no receipt to find and must not ground the flight?
  suppliesOwnHulls: false,
  // Does the owner settle its own combat losses rather than the generic
  // conflict-recovery ledger?
  handlesOwnConflictLoss: false,
  // Does the owner hold the actor on its issued hull, so fallback-fit recovery
  // must not swap it?
  pinsPrimaryFit: () => false,
  // What the operator panel calls this flight while the owner has it.
  assignmentLabel: () => null,
  // Does the flight need the observed (expensive) tick even when it is neither
  // materialized nor due a transition?
  needsObservedTick: () => false,
  // Does the flight obey warp disruption fields? Ambient traffic ignores them.
  respectsWarpDisruption: () => false,
  // Does the flight keep its drone and hostility sync while it holds an
  // encounter ID, rather than leaving both to the conflict runtime?
  keepsCombatSync: () => false,
  // Phase hooks. Each returns true when it has taken the transition, which tells
  // the caller to stop.
  onArrival: () => undefined,
  holdDeparture: () => false,
  preserveLossLocation: () => false,
  resumeLost: () => false,
  // Carry the owner's rows across a population reconcile, which rebuilds the
  // ambient ones from the plan and would otherwise drop these.
  restoreState: (previous, next) => next,
});

// Answered false unless an owner says otherwise, so an unowned flight and an
// owner that stays quiet both get the ambient rule.
const FLIGHT_PREDICATES = Object.freeze([
  "needsObservedTick", "respectsWarpDisruption", "keepsCombatSync",
]);
const FLIGHT_FLAGS = Object.freeze([
  "hidesFromPopulation", "suppliesOwnHulls", "handlesOwnConflictLoss",
]);

// Two owners can hold one flight -- a manufacturer collector that took a mission
// journey answers to both -- so an answer is combined across every owner rather
// than taken from whichever was registered first. A restriction wins: if either
// owner turns an ambient rule off, it is off. Registration order decides nothing
// except which owner gets first refusal on the action hooks, where only one can
// take the transition anyway.
function createFlightAuthorities(authorities = []) {
  const registered = authorities.map((authority) => ({ ...DEFAULTS, ...authority }));
  const owners = registered.filter((authority) => typeof authority.ownsFlight === "function");
  const actorOwners = registered.filter((authority) => typeof authority.ownsActor === "function");
  const hidden = registered.filter((authority) => authority.hidesFromPopulation === true);

  function ownersOf(flight) {
    return flight ? owners.filter((authority) => authority.ownsFlight(flight) === true) : [];
  }

  function forFlight(flight) {
    return ownersOf(flight)[0] || null;
  }

  function forActor(actor) {
    return actor ? actorOwners.find((authority) => authority.ownsActor(actor) === true) || null : null;
  }

  const api = {
    forFlight,
    forActor,
    ownersOf,
    // An owned flight is one the ambient rules should leave alone in some way.
    isOwned: (flight) => ownersOf(flight).length > 0,
    // Ambient routing and roaming may retask a flight only while every owner
    // that holds it is willing to let go.
    routable: (flight) => ownersOf(flight).every((authority) => authority.routable !== false),
    // The population as the ambient planner sees it: the hidden owners' rows
    // removed, so a reconcile counts and mints only what it is responsible for.
    populationView(state) {
      if (!state || !hidden.length) return state;
      const hiddenActor = (actor) => hidden.some((a) => a.ownsActor?.(actor) === true);
      const hiddenFlight = (flight) => hidden.some((a) => a.ownsFlight?.(flight) === true);
      return {
        ...state,
        actors: Object.fromEntries(
          Object.entries(state.actors || {}).filter(([, actor]) => !hiddenActor(actor)),
        ),
        flights: Object.fromEntries(
          Object.entries(state.flights || {}).filter(([, flight]) => !hiddenFlight(flight)),
        ),
      };
    },
    isActorHidden: (actor) => hidden.some((a) => a.ownsActor?.(actor) === true),
    isFlightHidden: (flight) => hidden.some((a) => a.ownsFlight?.(flight) === true),
    restoreState(previous, next) {
      let carried = next;
      for (const authority of registered) carried = authority.restoreState(previous, carried);
      return carried;
    },
    pinsPrimaryFit(actor, state) {
      const authority = forActor(actor);
      return authority ? authority.pinsPrimaryFit(actor, state) === true : false;
    },
    assignmentLabel(flight) {
      for (const authority of ownersOf(flight)) {
        const label = authority.assignmentLabel(flight);
        if (label) return label;
      }
      return null;
    },
    onArrival(flight) {
      for (const authority of ownersOf(flight)) authority.onArrival(flight);
    },
    holdDeparture(flight, nowMs) {
      return ownersOf(flight).some((a) => a.holdDeparture(flight, nowMs) === true);
    },
    preserveLossLocation(flight, nowMs, state) {
      return ownersOf(flight).some((a) => a.preserveLossLocation(flight, nowMs, state) === true);
    },
    resumeLost(flight, nowMs, retryStock) {
      return ownersOf(flight).some((a) => a.resumeLost(flight, nowMs, retryStock) === true);
    },
  };

  for (const question of FLIGHT_PREDICATES) {
    api[question] = (flight) => ownersOf(flight).some((a) => a[question](flight) === true);
  }
  for (const question of FLIGHT_FLAGS) {
    api[question] = (flight) => ownersOf(flight).some((a) => a[question] === true);
  }
  return api;
}

module.exports = { DEFAULTS, createFlightAuthorities };
