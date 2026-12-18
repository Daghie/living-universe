"use strict";

const populationCensus = require("./livingPopulationCensus");
const { simNow } = require("./livingSimClock");

// The Living Universe's operator read model: pure projections over a population
// state and a route index. Two halves -- the routes and who is flying them, and
// the pilots themselves.
//
// WHY THIS IS ITS OWN FILE
//
// The same read model over the same population was built three times -- once
// here in the runtime, once in the LU Monitor service on top of it, and once
// again in tools/lu-monitor against the persisted rows, because the panel is a
// different process with no access to memory. Nothing asserted the copies
// agreed, and the drift has already cost a live duel.
//
// Everything here takes its state as an argument. No module state, no store, no
// config, no SDE. Systems and stations stay as IDs for the same reason
// `listPilots` leaves hull groups to its caller: naming them means the SDE,
// which this layer has no dependency on and every caller does.
//
// livingUniverseRuntime.js keeps the population, the scheduler and the
// persistence, and delegates this half here -- so the route projection can be
// asserted from a state literal in the fast lane instead of only against a
// generated world.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

/**
 * Add one to a tally, creating the bucket on first sight.
 *
 * The status read builds eleven of these histograms over two loops. Written out
 * longhand it was eleven copies of the same `||  0) + 1` and one of them could
 * have said `+ 1` on the wrong key without anything noticing.
 */
function bump(tally, key, amount = 1) {
  tally[key] = (tally[key] || 0) + amount;
  return tally;
}

/**
 * A dependency this layer cannot default, taken loudly rather than quietly.
 *
 * `dockedPhase` gets a default because a wrong phase string produces a visibly
 * empty bucket. These three do not: a missing `resolveFlightAssignment` that
 * fell back to "idle" would report every pilot in the cluster as unassigned,
 * and a missing `shouldHoldReplacementFlight` returning false would report a
 * fleet that is grounded for want of ammunition as flying normally. Both read
 * as a quiet world rather than as a broken call.
 */
function requireFunction(candidate, name) {
  if (typeof candidate !== "function") {
    throw new TypeError(`livingUniverseInspector: ${name} must be a function`);
  }
  return candidate;
}

/**
 * The station a route touches at one of its ends, or 0 in the middle.
 *
 * A duty route has one station and sits on it; a network route has two, one at
 * each end of `systemIDs`. Anywhere else along the way there is no station to
 * name, which is 0 rather than null because every caller here counts IDs.
 */
function getEndpointStationID(route, nodeIndex) {
  if (route.kind === "duty") {
    return route.stationID;
  }
  if (nodeIndex === 0) {
    return route.endpointStationIDs[0];
  }
  if (nodeIndex === route.systemIDs.length - 1) {
    return route.endpointStationIDs[1];
  }
  return 0;
}

/**
 * Where one flight is heading, given the route index it is flying inside.
 *
 * `routesByID` is a Map of routeID to route definition -- the runtime's
 * `routeDefinitionsByID`. Passed rather than reached for, because that is the
 * whole difference between a projection and a module read.
 *
 * Returns null for a flight on no route this index describes: a roamer, or a
 * flight between assignments. Folding those into a route they are not on would
 * be the one number here that lies.
 */
function resolveFlightDestination(flight, routesByID) {
  if (flight && flight.missionJourney) {
    const j = flight.missionJourney;
    return { systemID: j.destination.systemID, stationID: null,
      arrived: j.status === "arrived", systemIDs: [...j.systemIDs],
      missionOwnerID: j.ownerID, missionStatus: j.status, nextGateIndex: j.cursor };
  }
  const route = flight && routesByID ? routesByID.get(flight.routeID) || null : null;
  if (!route || !Array.isArray(route.systemIDs) || route.systemIDs.length <= 0) return null;
  const backwards = Number(flight.direction) < 0;
  const nodeIndex = backwards ? 0 : route.systemIDs.length - 1;
  const systemID = toPositiveInt(route.systemIDs[nodeIndex], 0);
  if (!systemID) return null;
  const ordered = route.systemIDs
    .map((entry) => toPositiveInt(entry, 0))
    .filter((entry) => entry > 0);
  return {
    systemID,
    stationID: toPositiveInt(getEndpointStationID(route, nodeIndex), 0) || null,
    arrived: toPositiveInt(flight.currentSystemID, 0) === systemID,
    // Travel order; currentNodeIndex still indexes the original route. For a
    // backwards run, mirror that index as systemIDs.length - 1 - currentNodeIndex.
    // ordered is a fresh copy, so reverse() leaves the route definition intact.
    systemIDs: backwards ? ordered.reverse() : ordered,
  };
}

/**
 * The route network, and who is flying it.
 *
 * `resolveFlightDestination` answers this for one flight. A page that wants to
 * know where the *cluster* is going cannot ask it five thousand times and then
 * tally the answers, because the route a flight is on is the thing worth
 * counting and the flight only carries its ID. So the tally happens here, where
 * the route definitions already are.
 *
 * Three separate questions, and they are separate on purpose:
 *
 *   - `topology` is what exists. It does not move, and it is the half that
 *     survives an empty population -- a world that has not spawned yet still
 *     has its routes, and reporting them as zero would read as a broken
 *     network rather than an unbuilt one.
 *   - `traffic` is who is on each route right now.
 *   - `destinations` is where they are heading, which is not the same as where
 *     they are: a hauler two jumps out of Jita is counted in Jita's inbound
 *     column, and that is the number a player is actually asking for.
 *
 * `dockedPhase` is the runtime's `PHASE.DOCKED`. Passed in rather than
 * redeclared, because a fourth copy of a phase string is exactly the kind of
 * drift this file exists to end.
 *
 * One pass over the flights, plus one over the route definitions. At the
 * shipped 2,789 flights and ~50 routes that is well under a millisecond, but it
 * is emphatically not tick work: call it from an operator tool on a cache, the
 * way `getStatus` is called.
 */
function summarizeRoutes(state, routesByID, nowMs = simNow(), dockedPhase = "docked") {
  const routes = routesByID || new Map();
  const routeSystems = new Set();
  const routeStations = new Set();
  const gateLegs = new Set();
  const byRiskBand = {};
  const traffic = new Map();
  let networkRoutes = 0;
  let dutyRoutes = 0;

  for (const route of routes.values()) {
    const kind = String(route.kind || "");
    if (kind === "duty") dutyRoutes += 1; else networkRoutes += 1;
    for (const systemID of route.systemIDs || []) {
      const resolved = toPositiveInt(systemID, 0);
      if (resolved) routeSystems.add(resolved);
    }
    for (const stationID of route.endpointStationIDs || []) {
      const resolved = toPositiveInt(stationID, 0);
      if (resolved) routeStations.add(resolved);
    }
    if (route.stationID) routeStations.add(toPositiveInt(route.stationID, 0));
    for (const edge of route.edges || []) {
      // Keyed on the pair rather than the direction, because a two-way leg
      // flown both ways is one piece of network and counting it twice would
      // double every trunk route in the total.
      const pair = [
        toPositiveInt(edge.sourceSystemID, 0),
        toPositiveInt(edge.destinationSystemID, 0),
      ].sort((left, right) => left - right).join(":");
      gateLegs.add(pair);
    }
    const riskBand = String(route.riskBand || "unknown");
    byRiskBand[riskBand] = (byRiskBand[riskBand] || 0) + 1;
    traffic.set(route.routeID, {
      routeID: route.routeID,
      kind: kind || "network",
      routeClass: route.routeClass || (kind === "duty" ? route.resourceFamily || "duty" : null),
      riskBand,
      systemIDs: [...(route.systemIDs || [])].map((systemID) => toPositiveInt(systemID, 0)),
      jumps: Math.max(0, (route.systemIDs || []).length - 1),
      flights: 0,
      pilots: 0,
      materialized: 0,
      docked: 0,
    });
  }

  const destinations = new Map();
  const unrouted = { flights: 0, pilots: 0 };
  let flightsOnRoutes = 0;
  let pilotsOnRoutes = 0;

  const flights = (state && state.flights) || {};
  for (const flightID in flights) {
    const flight = flights[flightID];
    const pilots = Array.isArray(flight && flight.actorIDs) ? flight.actorIDs.length : 0;
    const row = traffic.get(String(flight && flight.routeID || ""));
    if (!row) {
      // A roamer, or a flight between assignments. It is flying, it is just not
      // flying anything this network describes, and folding it into a route it
      // is not on would be the one number here that lies.
      unrouted.flights += 1;
      unrouted.pilots += pilots;
      continue;
    }
    row.flights += 1;
    row.pilots += pilots;
    flightsOnRoutes += 1;
    pilotsOnRoutes += pilots;
    if (flight.materialized === true) row.materialized += pilots;
    if (String(flight.phase || "") === dockedPhase) row.docked += pilots;

    const destination = resolveFlightDestination(flight, routes);
    if (!destination) continue;
    const entry = destinations.get(destination.systemID) ||
      { systemID: destination.systemID, flights: 0, pilots: 0, arrived: 0 };
    entry.flights += 1;
    entry.pilots += pilots;
    // A flight sitting on its own endpoint has arrived rather than being on the
    // way, and a destination card that could not tell the two apart would show
    // a hub as permanently inbound.
    if (destination.arrived === true) entry.arrived += pilots;
    destinations.set(destination.systemID, entry);
  }

  return {
    generatedAtMs: toPositiveInt(nowMs, simNow()),
    topology: {
      routes: routes.size,
      networkRoutes,
      dutyRoutes,
      systems: routeSystems.size,
      stations: routeStations.size,
      gateLegs: gateLegs.size,
      byRiskBand,
    },
    traffic: [...traffic.values()].sort(
      (left, right) => right.pilots - left.pilots ||
        left.routeID.localeCompare(right.routeID),
    ),
    destinations: [...destinations.values()].sort(
      (left, right) => right.pilots - left.pilots || left.systemID - right.systemID,
    ),
    flightsOnRoutes,
    pilotsOnRoutes,
    unrouted,
  };
}

// ---- the status read -------------------------------------------------------
//
// `getStatus` used to live in livingUniverseRuntime.js and open the state store
// as a side effect of being asked. Nothing about the arithmetic below needed
// that; the store-open was one lazy block at the top of the function, and the
// "five sibling runtimes" the function appeared to depend on turned out to be
// five *values* it was handed the results of. What is left here is a join over
// a state literal, which is why it can be asserted without a database.
//
// The runtime keeps the store-open, the memoizing coverage cache, and every
// figure that is not a read over living-universe state -- the scheduler queues,
// the physical budget, the persistence counters. Those are computed there and
// passed in, the way `stockCacheStatus` is on the economy side: an adapter with
// no scheduler to describe passes what it has, and the panel draws the offline
// bar it already has.

/**
 * Where one actor is, and whether a player could see them in Local.
 *
 * Moved out of the runtime because it is the same shape as `summarizeRoutes` --
 * a read over the population plus the route index -- and because both the
 * status histogram and the pilot directory classify presence with it. Two
 * copies of this would be two answers to "how many pilots are available", and
 * the directory's copy is the one a player sees.
 *
 * `state` may be null: a world that has not spawned has no flights, and every
 * actor in it is `offline` rather than an error.
 *
 * The four states are not four flavours of the same thing. `offline` is an
 * actor with no flight at all; `docked_offline` is a real person sitting in a
 * real station, the pool `availablePilots` counts. Owner order (28 Oct 2026):
 * a docked pilot is in Local and in that station's guest list, like a docked
 * player, so `localVisible` is true for them too; the state keeps its name
 * because the counts above read it. `in_space_virtual` and
 * `in_space_materialized` differ only in whether a ship exists on a grid, and
 * a player can see both.
 */
function resolveActorPresence(state, actor, deps = {}) {
  const fetching = actor?.fetch?.mover;
  if (fetching) return { solarSystemID: Number(fetching.currentSystemID), stationID: null,
    state: fetching.materialized ? "in_space_materialized" : "in_space_virtual",
    localVisible: true, assignment: actor.fetch.phase === "outbound" ? "fetching_ship" : "returning_with_ship" };
  const individual = actor && (actor.capsuleerRecovery || actor.capsuleerDetached);
  if (individual) {
    const stationID = toPositiveInt(individual.currentStationID || individual.stationID, 0);
    const travelling = actor.capsuleerRecovery && !stationID;
    return { solarSystemID: toPositiveInt(individual.currentSystemID || individual.systemID, 0),
      stationID: stationID || null,
      state: travelling ? individual.materialized ? "in_space_materialized" : "in_space_virtual" : "docked_offline",
      // A shipless pilot waiting in a station is docked like any other (owner, 28 Oct 2026).
      localVisible: Boolean(travelling || stationID),
      assignment: travelling ? "capsuleer_return" : actor.capsuleerRecovery ? "recovering" : "unassigned" };
  }
  const routesByID = deps.routesByID || null;
  const dockedPhase = deps.dockedPhase === undefined ? "docked" : deps.dockedPhase;
  const resolveFlightAssignment = requireFunction(
    deps.resolveFlightAssignment,
    "resolveFlightAssignment",
  );
  const flights = (state && state.flights) || null;
  const flight = actor && flights ? flights[actor.flightID] || null : null;
  const solarSystemID = toPositiveInt(
    flight && flight.currentSystemID,
    toPositiveInt(actor && actor.currentSystemID, 0),
  );
  if (!flight) {
    return {
      solarSystemID,
      stationID: null,
      state: "offline",
      localVisible: false,
      assignment: "unassigned",
    };
  }
  const route = (routesByID && routesByID.get(flight.routeID)) || null;
  const docked = String(flight.phase || "") === dockedPhase && flight.materialized !== true;
  // A miner berths at its own base, not at the station the economy anchored
  // its system's belt route to -- those are the same place only when the
  // corporation happens to own the anchor.
  const berthedAtHome = route && route.kind === "duty" &&
    toPositiveInt(flight.homeSystemID, 0) === toPositiveInt(route.systemID, 0);
  const stationID = docked
    ? toPositiveInt(
        berthedAtHome ? toPositiveInt(flight.homeStationID, 0)
          : route ? getEndpointStationID(route, flight.currentNodeIndex) : 0,
        toPositiveInt(flight.homeStationID, toPositiveInt(actor && actor.homeStationID, 0)),
      )
    : 0;
  return {
    solarSystemID,
    stationID: stationID || null,
    state: docked
      ? "docked_offline"
      : (flight.materialized ? "in_space_materialized" : "in_space_virtual"),
    // Docked flights waiting for work or their next shift are real people with
    // a real station location. Owner order (28 Oct 2026): they stay in Local
    // and are that station's guests, like a docked player. This was `!docked`.
    localVisible: true,
    assignment: docked ? "available" : resolveFlightAssignment(flight),
  };
}

/**
 * How many ships the living universe currently has on a grid, and where.
 *
 * Counted from `entityIDs` rather than from `actorIDs`, because those are two
 * different questions: a flight of four pilots that has materialized two hulls
 * has put two ships in space, and the shared NPC budget this figure is compared
 * against is spent in hulls.
 *
 * The per-system tally is a Map keyed by the raw system ID, left un-named for
 * the same reason the rest of this file leaves IDs alone.
 */
function countMaterialized(state) {
  const perSystem = new Map();
  let global = 0;
  for (const flight of Object.values((state && state.flights) || {})) {
    if (flight.materialized !== true) {
      continue;
    }
    const count = Array.isArray(flight.entityIDs) ? flight.entityIDs.length : 0;
    global += count;
    perSystem.set(flight.currentSystemID, (perSystem.get(flight.currentSystemID) || 0) + count);
  }
  return { global, perSystem };
}

/**
 * Who the cluster's population is, in one pass over the actors.
 *
 * Seven histograms and two derived counts, all from the same loop, because the
 * alternative is seven passes over what is 2,789 flights' worth of pilots on
 * the shipped world.
 *
 * `capableWorkforce` prefers an actor's stored `capabilities` and falls back to
 * deriving them from the role. The fallback is not defensive padding: actors
 * persisted before capabilities were stored have none, and a world upgraded
 * from such a save would otherwise report a workforce of zero for every
 * capability while the pilots themselves worked normally.
 *
 * `localPilotCount` and `availablePilots` are derived here rather than by the
 * caller because they are the two figures a reader is most likely to compute
 * from the histogram by hand and get wrong -- the available pool is the
 * *docked* pilots, who are precisely the ones not visible in Local.
 */
function summarizeActors(state, deps = {}) {
  const buildCapabilities = requireFunction(deps.buildCapabilities, "buildCapabilities");
  const actors = (state && state.actors) || {};
  let actorCount = 0;
  const roles = {};
  const factions = {};
  const corporations = {};
  const homeStations = {};
  const systems = {};
  const pilotPresence = {};
  const capableWorkforce = {};
  for (const actorID in actors) {
    const actor = actors[actorID];
    actorCount += 1;
    bump(roles, String(actor && actor.role || "unknown"));
    bump(factions, String(actor && actor.factionName || "unknown"));
    bump(corporations, String(actor && actor.corporationName || "unknown"));
    bump(homeStations, String(actor && actor.homeStationID || "unknown"));
    bump(systems, String(actor && actor.currentSystemID || "unknown"));
    bump(pilotPresence, resolveActorPresence(state, actor, deps).state);
    for (const capability of Array.isArray(actor && actor.capabilities)
      ? actor.capabilities
      : buildCapabilities(actor && actor.role)) {
      bump(capableWorkforce, capability);
    }
  }
  return {
    actorCount,
    roles,
    factions,
    corporations,
    homeStations,
    systems,
    pilotPresence,
    capableWorkforce,
    localPilotCount: (pilotPresence.in_space_materialized || 0) +
      (pilotPresence.in_space_virtual || 0),
    availablePilots: pilotPresence.docked_offline || 0,
  };
}

/**
 * What the cluster's flights are doing, in one pass over them.
 *
 * `nextTransitionAtMs` comes back as `Infinity` for an empty world rather than
 * as zero, so the caller can tell "no flight is due" from "a flight is due
 * now"; `nextTransitionInSeconds` is the display form and is 0 when there are
 * no flights at all.
 *
 * `campaignCounts` is a Map of campaignID to `{ flights, actors }` and is
 * deliberately not joined against the campaign catalog here -- the catalog is
 * the caller's, and a campaign with nobody flying it still has to appear in the
 * status with zeros. `summarizeCampaigns` does that join.
 */
function summarizeFlights(state, nowMs = simNow(), deps = {}) {
  const shouldHoldReplacementFlight = requireFunction(
    deps.shouldHoldReplacementFlight,
    "shouldHoldReplacementFlight",
  );
  const flights = (state && state.flights) || {};
  let flightCount = 0;
  let replacementHoldFlights = 0;
  let nextTransitionAtMs = Number.POSITIVE_INFINITY;
  const phases = {};
  const campaignCounts = new Map();
  for (const flightID in flights) {
    const flight = flights[flightID];
    flightCount += 1;
    bump(phases, String(flight && flight.phase || "unknown"));
    if (shouldHoldReplacementFlight(flight)) {
      replacementHoldFlights += 1;
    }
    nextTransitionAtMs = Math.min(
      nextTransitionAtMs,
      toFiniteNumber(flight && flight.nextTransitionAtMs, nowMs),
    );
    if (flight && flight.campaignID) {
      const campaignID = String(flight.campaignID);
      const counts = campaignCounts.get(campaignID) || { flights: 0, actors: 0 };
      counts.flights += 1;
      counts.actors += Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0;
      campaignCounts.set(campaignID, counts);
    }
  }
  return {
    flightCount,
    phases,
    replacementHoldFlights,
    nextTransitionAtMs,
    campaignCounts,
    nextTransitionInSeconds: flightCount > 0
      ? Math.max(0, Math.ceil((nextTransitionAtMs - nowMs) / 1_000))
      : 0,
  };
}

/**
 * Every campaign the catalog declares, with how much of the cluster is flying
 * it.
 *
 * Driven from the catalog rather than from the counts, so a declared campaign
 * nobody is flying reports zero instead of vanishing from the list. A campaign
 * that disappears when it goes quiet reads as a campaign that was never
 * declared, and the operator's question is usually why it is quiet.
 */
function summarizeCampaigns(campaigns, campaignCounts) {
  const counts = campaignCounts || new Map();
  return (campaigns || []).map((campaign) => {
    const tally = counts.get(campaign.campaignID) || { flights: 0, actors: 0 };
    return {
      campaignID: campaign.campaignID,
      name: campaign.name,
      theater: campaign.theater,
      intensity: campaign.intensity,
      flightCount: tally.flights,
      actorCount: tally.actors,
    };
  });
}

/**
 * The roaming half of the conflict status.
 *
 * Two shapes, and the asymmetry between them is load-bearing rather than
 * sloppy. A state with no `roamingConflict` block reports `enabled: false`
 * **whatever the config says**, and reports no group or camp limits at all --
 * because a world that has not built its roaming state cannot roam yet, and
 * showing the configured limits beside zero groups would read as a system that
 * is on and idle rather than one that has not started.
 *
 * `getRoamingStatus` is `livingRoamingKernel.getStatus`, injected rather than
 * required so this file keeps its no-dependency contract.
 */
function summarizeRoamingConflict(state, nowMs = simNow(), deps = {}) {
  const workBudgetMs = deps.workBudgetMs;
  if (!state || !state.roamingConflict) {
    return {
      enabled: false,
      groups: 0,
      activeCamps: 0,
      nextDeadlineInMs: 0,
      workBudgetMs,
      pendingContacts: 0,
    };
  }
  const getRoamingStatus = requireFunction(deps.getRoamingStatus, "getRoamingStatus");
  return {
    ...getRoamingStatus(state.roamingConflict, nowMs),
    enabled: deps.enabled === true,
    groupLimit: deps.groupLimit,
    campLimit: deps.campLimit,
    workBudgetMs,
    pendingContacts: Array.isArray(state.pendingRoamingContacts)
      ? state.pendingRoamingContacts.length
      : 0,
  };
}

/**
 * The whole living-universe status, as an operator tool asks for it.
 *
 * This is the payload `livingUniverseRuntime.getStatus` returns, the LU Monitor
 * universe tab draws, and `formatStatus` renders into one line of chat. It is
 * assembled here so all three read the same numbers -- the drift between three
 * copies of a read model is what the route half of this file exists to end, and
 * this is the larger half.
 *
 * `deps` splits cleanly in two, and the split is the point:
 *
 *   - **Reads over `state`**, done here: the actor histograms, the flight
 *     tallies, materialized hulls, the metrics bag, the roaming block, and the
 *     conflict status (which `livingConflictRuntime.getStatus` already computes
 *     from a state it is handed).
 *   - **Values computed elsewhere**, passed in: `physicalBudget`, `scheduler`,
 *     `persistence`, `economy`, `hostility`, `killCredit`,
 *     `replacementCoverage`, and the config-derived numbers. None of these is a
 *     read over living-universe state -- they describe the runtime's own
 *     scheduler, cache and budget -- so a reader that has no runtime passes
 *     what it has and the panel shows the rest.
 *
 * `state` may be null throughout. A stopped world with nothing persisted
 * reports zeros and an empty `metrics`, which is what a stopped world is, and
 * is why this function no longer has to open a store to answer.
 */
// A caller that asks for a retirement summary (`retirementTop`) gets the
// allocation block with the census's truncated list and the true count, instead
// of every retirement record (b22 A1b). Without it the block is passed as is.
function trimAllocationRetirements(allocation, top, census) {
  if (!allocation || !(top > 0) || !Array.isArray(allocation.retirements)) return allocation || null;
  const kept = census && census.migration && Array.isArray(census.migration.retirements)
    ? census.migration.retirements : allocation.retirements.slice(0, top);
  return {
    ...allocation,
    retirementCount: allocation.retirements.length,
    retirements: kept,
  };
}

function getUniverseStatus(deps = {}, nowMs = simNow()) {
  const state = deps.state || null;
  const now = toFiniteNumber(nowMs, simNow());
  const census = populationCensus.summarizePopulation({
    state,
    populationTarget: deps.populationTarget,
    populationAllocation: deps.populationAllocation,
    workforce: deps.economy && deps.economy.industry && deps.economy.industry.workforce,
    roleWorkEvidence: deps.roleWorkEvidence,
    memo: deps.statusMemo,
    memoFull: deps.statusMemoFull === true,
    memoUnbounded: deps.statusMemoUnbounded === true,
    memoDrainMs: Number(deps.statusMemoDrainMs) || 0,
    retirementTop: deps.retirementTop,
    nowMs: now,
    resolveActorPresence: (actor) => resolveActorPresence(state, actor, deps),
    buildCapabilities: deps.buildCapabilities,
    shouldHoldReplacementFlight: deps.shouldHoldReplacementFlight,
  });
  // The census owns the operation-scoped actor/flight indexes. Keep the
  // fallbacks for callers that inject a legacy census stub, but do not make
  // the normal status path rescan the world after the census has read it.
  const readModel = census.readModel || {};
  const actors = readModel.actors || summarizeActors(state, deps);
  const flights = readModel.flights || summarizeFlights(state, now, deps);
  const physical = flights.physical || countMaterialized(state);
  const conflict = requireFunction(deps.getConflictStatus, "getConflictStatus")(state, now);
  conflict.roaming = summarizeRoamingConflict(state, now, deps.roaming || {});
  return {
    enabled: deps.enabled === true,
    populationTarget: deps.populationTarget,
    populationAllocation: trimAllocationRetirements(deps.populationAllocation, deps.retirementTop, census),
    // The public population count is authoritative people. The raw actor-row
    // count remains available for storage diagnostics; an industry projection
    // is never added to either number.
    actorCount: census.actualUniquePeople,
    actorRowCount: census.actual.actorRows,
    flightCount: flights.flightCount,
    materializedShips: physical.global,
    materializedSystems: Object.fromEntries(physical.perSystem),
    physicalBudget: deps.physicalBudget,
    roles: census.actual.roles,
    factions: census.actual.factionsByName,
    corporations: census.actual.corporationsByName,
    homeStations: actors.homeStations,
    phases: flights.phases,
    systems: actors.systems,
    pilotPresence: actors.pilotPresence,
    localPilotCount: actors.localPilotCount,
    availablePilots: actors.availablePilots,
    capableWorkforce: actors.capableWorkforce,
    populationCensus: census,
    replacementHolds: {
      activeFlights: flights.replacementHoldFlights,
    },
    replacementCoverage: deps.replacementCoverage,
    campaigns: summarizeCampaigns(deps.campaigns, flights.campaignCounts),
    metrics: state ? { ...state.metrics } : {},
    hostility: deps.hostility,
    killCredit: deps.killCredit,
    offGridAcceleration: deps.offGridAcceleration,
    scheduler: deps.scheduler,
    persistenceIntervalMs: deps.persistenceIntervalMs,
    persistence: deps.persistence,
    nextTransitionInSeconds: flights.nextTransitionInSeconds,
    economy: deps.economy,
    conflict,
  };
}

/**
 * Everyone flying in one encounter, counted once.
 *
 * Attackers, defenders and any dispatched security response, de-duplicated
 * because a responder who is also a defender is one ship, and a ship count that
 * double-counted them would report a four-ship skirmish as a five-ship one.
 */
function getConflictActorIDs(encounter) {
  return [...new Set([
    ...(encounter && encounter.attackerActorIDs || []),
    ...(encounter && encounter.defenderActorIDs || []),
    ...(encounter && encounter.response && encounter.response.actorIDs || []),
  ].filter(Boolean).map(String))]; // #79: drop falsy ids (0, "", null) BEFORE stringifying; "0" is not an id
}

/**
 * The active encounters, as records rather than as a sentence.
 *
 * The chat line and the operator map want the same six facts about a fight --
 * where it is, what phase it is in, what kind it is, how many ships are in it,
 * whether anybody is watching, and when it ends. Those facts were assembled
 * inside `formatConflictStatus`'s template, which meant a second caller either
 * parsed a string or re-derived the ship count and the countdown, and a ship
 * count derived twice is a ship count that can disagree with itself. So the
 * derivation lives here and the sentence is built from it.
 *
 * `endsInSeconds` is clamped at zero rather than allowed to go negative: an
 * encounter whose end time has passed but whose tick has not run yet is a fight
 * ending now, not a fight that ended minus four seconds ago.
 *
 * `systemID` rather than `targetSystemID`, because from the outside this is
 * simply the system the fight is in -- "target" is the scheduler's word for it
 * and means nothing to a map.
 */
function listConflicts(status, nowMs = simNow()) {
  const now = toFiniteNumber(nowMs, simNow());
  const conflict = (status && status.conflict) || {};
  return (conflict.activeEncounters || []).map((encounter) => ({
    encounterID: String(encounter.encounterID || ""),
    systemID: toPositiveInt(encounter.targetSystemID, 0),
    phase: String(encounter.phase || ""),
    kind: String(encounter.kind || ""),
    battleClass: String(encounter.battleClass || "skirmish"),
    shipCount: toPositiveInt(
      encounter.plannedShipCount,
      getConflictActorIDs(encounter).length,
    ),
    observed: encounter.observed === true,
    distressBeaconActive: encounter.distressBeaconActive === true,
    response: encounter.response || null,
    endsAtMs: toFiniteNumber(encounter.endsAtMs, 0),
    endsInSeconds: Math.max(0, Math.ceil((toFiniteNumber(encounter.endsAtMs, now) - now) / 1_000)),
  }));
}

// ---- the loss log ----------------------------------------------------------
//
// What the runtime knew at the moment a hull died, kept. Before this the
// runtime counted losses eleven ways -- by type, by role, by faction, conflict
// against physical, player-credited against not -- and threw the event away, so
// "which Bestower, where, to what" could not be asked of a running world at all.
// The build log already answers the same question for the other end of the
// chain, on the same terms: a bounded ring, newest first, 500 entries for 30
// days. The two are read side by side on the Industry tab, so they keep the
// same bounds.
//
// It is a ring on the state rather than an event stream because the reader is a
// five-second poll. Sizing it to what a page can show keeps the meta row it is
// persisted in bounded regardless of how busy the cluster gets.
const SHIP_LOSS_LOG_LIMIT = 500;
const SHIP_LOSS_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * Append one loss to `state.shipLossLog` and prune what is past its bounds.
 *
 * The entry is written from the actor *before* the fallback swap, which is why
 * the caller passes the hull rather than this reading `actor.shipTypeID` --
 * by the time the log is written the actor may already be in the cheaper ship
 * the ledger handed it. Pilot names are captured here because the actor is the
 * only thing that knows them and a reconciled population forgets it.
 */
function recordShipLoss(state, entry, nowMs = simNow(), options = {}) {
  if (!state || typeof state !== "object") return null;
  const now = toFiniteNumber(nowMs, simNow());
  const limit = Math.max(1, toPositiveInt(options.limit, SHIP_LOSS_LOG_LIMIT));
  const retentionMs = Math.max(0, toFiniteNumber(options.retentionMs, SHIP_LOSS_LOG_RETENTION_MS));
  const source = entry && typeof entry === "object" ? entry : {};
  const row = {
    lostAtMs: now,
    actorID: String(source.actorID || ""),
    pilotName: source.pilotName ? String(source.pilotName) : null,
    pilotCharacterID: toPositiveInt(source.pilotCharacterID, 0),
    role: source.role ? String(source.role) : null,
    shipTypeID: toPositiveInt(source.shipTypeID, 0),
    shipName: source.shipName ? String(source.shipName) : null,
    profileLabel: source.profileLabel ? String(source.profileLabel) : null,
    corporationID: toPositiveInt(source.corporationID, 0),
    corporationName: source.corporationName ? String(source.corporationName) : null,
    factionID: toPositiveInt(source.factionID, 0),
    factionName: source.factionName ? String(source.factionName) : null,
    homeStationID: toPositiveInt(source.homeStationID, 0),
    systemID: toPositiveInt(source.systemID, 0),
    // "conflict" is an off-grid encounter the scheduler resolved; "physical" is
    // a hull that stopped existing on a real grid. The two are the runtime's
    // own split and every counter it keeps already uses it.
    cause: String(source.cause || "unknown"),
    encounterID: source.encounterID ? String(source.encounterID) : null,
    encounterKind: source.encounterKind ? String(source.encounterKind) : null,
    campaignName: source.campaignName ? String(source.campaignName) : null,
    // Who was on the other side, as the runtime can name them: the opposing
    // flight's corporation or faction. Null for a physical loss, which is a
    // hull that vanished rather than a fight that was scheduled.
    opponentName: source.opponentName ? String(source.opponentName) : null,
    // The player who landed the final blow, when the kill-credit ledger had
    // one. Zero is "nobody we can name", not "nobody".
    killerCharacterID: toPositiveInt(source.killerCharacterID, 0),
  };
  const log = Array.isArray(state.shipLossLog) ? state.shipLossLog : [];
  log.unshift(row);
  const floorMs = retentionMs > 0 ? now - retentionMs : -Infinity;
  let keep = log.length;
  while (keep > 0 && (keep > limit || toFiniteNumber(log[keep - 1].lostAtMs, 0) < floorMs)) {
    keep -= 1;
  }
  if (keep < log.length) log.length = keep;
  state.shipLossLog = log;
  return row;
}

/**
 * The loss log, filtered and bounded, newest first.
 *
 * `corporationID` narrows to one owner, which is how the Industry tab reads it;
 * `sinceMs` narrows to a window, which is how a "last 24 hours" badge does.
 * `totals` is over the filtered set *before* the limit, so a page of 50 still
 * says it is 50 of 212.
 */
function listShipLosses(state, options = {}, nowMs = simNow()) {
  const now = toFiniteNumber(nowMs, simNow());
  const corporationID = toPositiveInt(options.corporationID, 0);
  const sinceMs = toFiniteNumber(options.sinceMs, 0);
  const limit = Math.max(1, Math.min(SHIP_LOSS_LOG_LIMIT, toPositiveInt(options.limit, 200)));
  const log = Array.isArray(state && state.shipLossLog) ? state.shipLossLog : [];
  const dayAgoMs = now - (24 * 60 * 60 * 1_000);
  const matched = [];
  let lastDay = 0;
  let playerCredited = 0;
  for (const row of log) {
    if (!row || typeof row !== "object") continue;
    if (corporationID > 0 && toPositiveInt(row.corporationID, 0) !== corporationID) continue;
    if (sinceMs > 0 && toFiniteNumber(row.lostAtMs, 0) < sinceMs) continue;
    matched.push(row);
    if (toFiniteNumber(row.lostAtMs, 0) >= dayAgoMs) lastDay += 1;
    if (toPositiveInt(row.killerCharacterID, 0) > 0) playerCredited += 1;
  }
  matched.sort((left, right) => toFiniteNumber(right.lostAtMs, 0) - toFiniteNumber(left.lostAtMs, 0));
  return {
    losses: matched.slice(0, limit).map((row) => ({ ...row })),
    total: matched.length,
    lastDay,
    playerCredited,
    // The ring's own bounds, so a reader can say "the runtime keeps 500 for 30
    // days" from the payload rather than from a constant it copied.
    limit: SHIP_LOSS_LOG_LIMIT,
    retentionMs: SHIP_LOSS_LOG_RETENTION_MS,
  };
}

// ---- territorial activity --------------------------------------------------
//
// WHAT THIS IS FOR, and the line it must not cross.
//
// Two different questions get asked of the same population, and answering them
// with one number is what made the old panel useless for the first:
//
//   1. "Where is it worth going?" -- answered from activity that ALREADY
//      HAPPENED and is written down: the loss log, the sightings a hunter
//      relayed, the threat reports a hauler is carrying. Every one of those has
//      a timestamp, and the answer stays true after the ship that caused it has
//      moved on, which is the whole point. This is `areas`.
//
//   2. "Where is that specific ship, right now?" -- answered from live flight
//      positions, exact, and worth nothing five seconds later. This is
//      `diagnostics`, it is kept in its own block, and it is labelled as an
//      operator read rather than as intelligence, because a pilot who flies at
//      one of these is chasing the marker this item exists to stop them chasing.
//
// THE ONE RULE. Nothing here writes. Not a field, not a cache, not a prune.
// Every NPC decision in the hunt and protection layers runs off evidence those
// layers gathered for themselves -- `hunterIntel`'s reports, `protection.threat`
// -- and an operator read that mutated any of it would be feeding the panel's
// omniscience back into NPC sensing through the side door. Rows are copied on
// the way out for the same reason: a caller that edits what it was handed must
// not be editing a live flight row. `server/tests/livingTerritorialActivity.test.js`
// asserts the whole state is untouched after a call.
//
// Ageing is a half-life rather than a cutoff. A cutoff makes a system that was
// dangerous 61 minutes ago indistinguishable from one that has never seen a
// fight, and the operator's real question -- "which of these two is warmer" --
// has no answer at all. The half-life is published on the payload so a reader
// can say what the weight means instead of inventing a story for it.
const TERRITORIAL_WINDOW_MS = 6 * 60 * 60 * 1_000;
const TERRITORIAL_HALF_LIFE_MS = 60 * 60 * 1_000;

// What one recorded event is worth before ageing. A destroyed hull is the
// strongest evidence a place is dangerous -- it is the outcome, not a guess at
// one -- so it outweighs a sighting, which is somebody reporting a ship they
// could see. A hunt that was declared on a system says a pirate corporation
// thought it was worth going to, which is weaker still: it is an intention.
const TERRITORIAL_EVENT_WEIGHTS = Object.freeze({
  loss: 3,
  sighting: 2,
  threat: 2,
  hunt: 1,
});

// Which counter on an area row each event kind increments. Spelled out rather
// than derived from the kind, because "threat" pluralises to `threatReports`
// and a derived name would have silently created a second bucket.
const TERRITORIAL_AREA_COUNTERS = Object.freeze({
  loss: "losses",
  sighting: "sightings",
  threat: "threatReports",
  hunt: "hunts",
});

function decayedWeight(kind, atMs, nowMs, halfLifeMs) {
  const base = TERRITORIAL_EVENT_WEIGHTS[kind] || 1;
  const ageMs = Math.max(0, nowMs - toFiniteNumber(atMs, nowMs));
  return base * Math.pow(0.5, ageMs / Math.max(1, halfLifeMs));
}

/**
 * One sighting, flattened out of whatever slot on a flight was holding it.
 *
 * `expired` is computed against the report's own `expiresAtMs` rather than
 * being dropped, because a report the NPCs can no longer act on is still the
 * best answer an operator has to "where was it last seen". After a restart
 * every persisted report is expired by construction -- the lifetime is 60
 * seconds and the world was down for longer -- so dropping them would empty
 * this list on exactly the read that most wants it.
 *
 * `location` is reduced to its kind and, for a witnessed gate transition, the
 * exit system. The precise coordinates inside it are the hunter's own working
 * data; an operator choosing where to fly needs the system, and publishing the
 * warp-in position would be handing out the thing #105 spent its whole scope
 * making NPCs earn.
 */
function describeSighting(report, holderFlightID, slot, nowMs) {
  if (!report || typeof report !== "object") return null;
  const observedAtMs = toFiniteNumber(report.observedAtMs, 0);
  const expiresAtMs = toFiniteNumber(report.expiresAtMs, 0);
  const location = report.location && typeof report.location === "object" ? report.location : null;
  return {
    heldByFlightID: String(holderFlightID || ""),
    slot: String(slot || ""),
    source: String(report.source || "unknown"),
    certainty: String(report.certainty || "unknown"),
    systemID: toPositiveInt(report.systemID, 0),
    exitSystemID: location && location.kind === "gate"
      ? toPositiveInt(location.exitSystemID, 0) : 0,
    locationKind: location ? String(location.kind || "unknown") : "none",
    targetID: report.targetID ? String(report.targetID) : null,
    targetCharacterID: toPositiveInt(report.targetCharacterID, 0),
    observerFlightID: report.observerFlightID ? String(report.observerFlightID) : null,
    observerCorporationID: toPositiveInt(report.observerCorporationID, 0),
    shipTypeID: toPositiveInt(report.typeID, 0),
    observedAtMs,
    expiresAtMs,
    ageMs: Math.max(0, nowMs - observedAtMs),
    expired: expiresAtMs > 0 ? expiresAtMs <= nowMs : true,
  };
}

/**
 * One hunt, live or finished, with the reasons it took each step.
 *
 * `trace` is the coordinator's own note ledger, capped at 24 entries by the
 * coordinator itself, and it is what answers "why did that pirate wing turn
 * round". Every entry is one of the reason strings the coordinator writes --
 * `outmatched-disengage`, `loss-budget-exhausted`, `support-declined-or-home-defense`
 * -- so the panel prints the runtime's own words rather than a second vocabulary
 * that can drift from them.
 *
 * A finished hunt lives at `lastPirateHunt` and keeps its trace, which is why an
 * abandoned hunt is explicable at all after the fact.
 */
function describeHunt(flight, hunt, status, nowMs) {
  const startedAtMs = toFiniteNumber(hunt.startedAtMs, 0);
  const changedAtMs = toFiniteNumber(hunt.changedAtMs, startedAtMs);
  const value = hunt.value && typeof hunt.value === "object" ? hunt.value : {};
  const trace = (Array.isArray(hunt.trace) ? hunt.trace : []).map((entry) => ({
    atMs: toFiniteNumber(entry && entry.atMs, 0),
    phase: String((entry && entry.phase) || ""),
    reason: String((entry && entry.reason) || ""),
    ageMs: Math.max(0, nowMs - toFiniteNumber(entry && entry.atMs, nowMs)),
  }));
  const journey = flight.missionJourney && typeof flight.missionJourney === "object"
    ? flight.missionJourney : null;
  const travel = flight.huntTravel && typeof flight.huntTravel === "object"
    ? flight.huntTravel : null;
  return {
    huntID: String(hunt.id || ""),
    leaderFlightID: String(flight.flightID || ""),
    corporationID: toPositiveInt(flight.homeCorporationID, 0),
    status,
    phase: String(hunt.phase || ""),
    // The reason the hunt is in the phase it is in. For a finished hunt this is
    // the terminal reason, which is the sentence the operator came for.
    reason: String(hunt.reason || ""),
    startedAtMs,
    changedAtMs,
    untilMs: toFiniteNumber(hunt.untilMs, 0),
    ageMs: Math.max(0, nowMs - (status === "active" ? startedAtMs : changedAtMs)),
    // Where the hunt was declared, and where it is being flown. Both are
    // systems rather than positions: see the block comment above.
    homeSystemID: toPositiveInt(hunt.homeSystemID, 0),
    contactSystemID: toPositiveInt(hunt.report && hunt.report.systemID, 0),
    supportFlightIDs: (Array.isArray(hunt.supportIDs) ? hunt.supportIDs : []).map(String),
    supportCount: Array.isArray(hunt.supportIDs) ? hunt.supportIDs.length : 0,
    retries: toPositiveInt(hunt.retries, 0),
    initialHulls: toPositiveInt(hunt.initialHulls, 0),
    // Why this target was judged worth chasing: the policy's own estimate of
    // what it could bring and what it would cost. Estimated off the reported
    // hull type -- never off cargo or fits, which #106 forbids reading.
    estimate: {
      strength: toFiniteNumber(value.strength, 0),
      reward: toFiniteNumber(value.reward, 0),
      score: toFiniteNumber(value.score, 0),
    },
    contact: describeSighting(hunt.report, flight.flightID, "hunt", nowMs),
    // The projection the wing declared for itself, not an observation of it:
    // where it said it was going and when it expects to be there.
    journey: journey ? {
      kind: String(journey.kind || ""),
      status: String(journey.status || ""),
      stage: String(journey.stage || ""),
      originSystemID: toPositiveInt(journey.origin && journey.origin.systemID, 0),
      destinationSystemID: toPositiveInt(journey.destination && journey.destination.systemID, 0),
      dueAtMs: toFiniteNumber(journey.dueAtMs, 0),
      etaMs: Math.max(0, toFiniteNumber(journey.dueAtMs, nowMs) - nowMs),
      jumpsRemaining: Math.max(0,
        (Array.isArray(journey.systemIDs) ? journey.systemIDs.length : 0)
        - toPositiveInt(journey.cursor, 0) - 1),
    } : null,
    pursuit: travel ? {
      jumps: toPositiveInt(travel.jumps, 0),
      untilMs: toFiniteNumber(travel.untilMs, 0),
      lastEvidenceAtMs: toFiniteNumber(travel.observedAtMs, 0),
    } : null,
    trace,
  };
}

/**
 * A flight the protection layer is tracking that has no escort on station:
 * the same two tests the territorial read makes (`hasSecurity` in
 * listTerritorialActivity, `covered` in describeProtection), so the Pilots
 * filter matches exactly the rows the protection list marks uncovered. A flight
 * that never asked for cover is not "uncovered"; it is simply not in the
 * question, and counting it would make nearly every pilot in the cluster match.
 */
function isUncoveredFlight(flight) {
  if (!flight) return false;
  const call = callOfVictim(flight);
  const tracked = Boolean(flight.securityAssignment) || Boolean(flight.securityStatus) || Boolean(call)
    || (Array.isArray(flight.securityReports) && flight.securityReports.length > 0);
  const covered = Boolean(call) ? call.onStation
    : Boolean(flight.securityAssignment) && flight.securityStatus === "protection-on-station";
  return tracked && !covered;
}

// combat-w3: a victim an attacker's help call answers (memory only, nothing on the saved row) reads like an escort order:
// "protection-enroute" until a wing of the call is on station, then "protection-on-station", with the call's wings as its guards.
function callOfVictim(flight) {
  try {
    const pilots = require("../../../modApi").livingCombatPilots;
    return (pilots && pilots.calls.callOfVictim(String(flight && flight.flightID || ""))) || null;
  } catch (_) { return null; }
}

/**
 * One protected -- or unprotected -- operation, and why it is in that state.
 *
 * The unanswered distress call is the case this exists for. A hauler that asked
 * for cover and did not get it carries `waiting-for-capable-protection`, and a
 * hauler whose attacker could not be measured carries
 * `waiting-for-threat-assessment`; those are two different failures and the
 * operator has to be able to tell them apart. `securityStatus` is the runtime's
 * own field, so the panel never invents a third word for either.
 */
function describeProtection(flight, nowMs) {
  const call = callOfVictim(flight);
  const assignment = flight.securityAssignment && typeof flight.securityAssignment === "object"
    ? flight.securityAssignment : null;
  const reports = (Array.isArray(flight.securityReports) ? flight.securityReports : [])
    .map((report) => ({
      id: String((report && report.id) || ""),
      source: String((report && report.source) || "unknown"),
      systemID: toPositiveInt(report && report.systemID, 0),
      routeID: (report && report.routeID) ? String(report.routeID) : null,
      corporationID: toPositiveInt(report && report.corporationID, 0),
      observedAtMs: toFiniteNumber(report && report.observedAtMs, 0),
      expiresAtMs: toFiniteNumber(report && report.expiresAtMs, 0),
      ageMs: Math.max(0, nowMs - toFiniteNumber(report && report.observedAtMs, nowMs)),
      expired: toFiniteNumber(report && report.expiresAtMs, 0) <= nowMs,
      // Null strength is preserved rather than zeroed. "We saw an attack and
      // could not measure it" is why a call goes unanswered, and a zero would
      // read as "we measured it and it was nothing".
      strength: report && report.strength == null ? null : toFiniteNumber(report && report.strength, 0),
    }));
  const journey = flight.missionJourney && typeof flight.missionJourney === "object"
    ? flight.missionJourney : null;
  return {
    flightID: String(flight.flightID || ""),
    corporationID: toPositiveInt(flight.homeCorporationID, 0),
    systemID: toPositiveInt(flight.currentSystemID, 0),
    status: call ? (call.onStation ? "protection-on-station" : "protection-enroute")
      : flight.securityStatus ? String(flight.securityStatus) : null,
    covered: call ? call.onStation : Boolean(assignment) && flight.securityStatus === "protection-on-station",
    assigned: Boolean(assignment) || Boolean(call),
    ...(call ? { callID: call.id } : {}),
    guardFlightIDs: call ? call.wings.map(String) : assignment && Array.isArray(assignment.flightIDs)
      ? assignment.flightIDs.map(String) : [],
    preventive: Boolean(assignment && assignment.preventive),
    startedAtMs: toFiniteNumber(assignment && assignment.startedAtMs, 0),
    // The ETA on the backup is the guards' own journey, not this flight's, so
    // the collector joins it; what this row can say on its own is when the
    // escort was ordered and what it is escorting.
    escortKind: call ? "security_response" : assignment ? String(assignment.kind || "traffic_escort") : journey ? String(journey.kind || "") : null,
    reports,
    threatReportCount: reports.length,
    unknownThreat: reports.some((report) => report.strength === null),
  };
}

/**
 * The territorial read: what happened, where, who is doing something about it.
 *
 * Pure over `state`. `options.windowMs` bounds how far back `areas` counts;
 * `options.halfLifeMs` is how fast an event stops mattering. Systems and
 * corporations stay as IDs, following every other projection in this file.
 *
 * LU JOB M4d (20 Nov 2026): the read is a generator, so a caller can run the walk of every flight in time slices (it pauses every
 * TERRITORY_WALK_SLICE flights, before the sorts, and every 200 flights of the faction summary's own walk; A-leg 10k: one
 * /territory answer up to 373 ms).
 * `listTerritorialActivity` drains it and returns what it always returned. The flight IDs are listed at the start; a flight that
 * is gone when the walk reaches it is skipped, one that changed is read as it is then.
 */
const TERRITORY_WALK_SLICE = 200;

function listTerritorialActivity(state, options = {}, nowMs = simNow()) {
  const steps = listTerritorialActivitySteps(state, options, nowMs);
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
}

function* listTerritorialActivitySteps(state, options = {}, nowMs = simNow()) {
  const now = toFiniteNumber(nowMs, simNow());
  const windowMs = Math.max(0, toFiniteNumber(options.windowMs, TERRITORIAL_WINDOW_MS));
  const halfLifeMs = Math.max(1, toFiniteNumber(options.halfLifeMs, TERRITORIAL_HALF_LIFE_MS));
  const limit = Math.max(1, toPositiveInt(options.limit, 100));
  const corporationFilter = toPositiveInt(options.corporationID, 0);
  const floorMs = windowMs > 0 ? now - windowMs : -Infinity;
  const flights = (state && state.flights) || {};
  const actors = (state && state.actors) || {};

  const areas = new Map();
  function recordArea(systemID, kind, atMs, corporationID) {
    const id = toPositiveInt(systemID, 0);
    const at = toFiniteNumber(atMs, 0);
    if (id <= 0 || at < floorMs) return;
    let area = areas.get(id);
    if (!area) {
      area = {
        systemID: id, weight: 0, losses: 0, sightings: 0, threatReports: 0, hunts: 0,
        lastActivityAtMs: 0, ageMs: 0, corporationIDs: [],
      };
      areas.set(id, area);
    }
    area.weight += decayedWeight(kind, at, now, halfLifeMs);
    area[TERRITORIAL_AREA_COUNTERS[kind]] += 1;
    if (at > area.lastActivityAtMs) area.lastActivityAtMs = at;
    const owner = toPositiveInt(corporationID, 0);
    if (owner > 0 && !area.corporationIDs.includes(owner)) area.corporationIDs.push(owner);
  }

  // Losses first, because they are the only evidence here that is already a
  // bounded, timestamped log rather than something living on a flight row.
  for (const row of Array.isArray(state && state.shipLossLog) ? state.shipLossLog : []) {
    if (!row || typeof row !== "object") continue;
    recordArea(row.systemID, "loss", row.lostAtMs, row.corporationID);
  }

  const hunts = [];
  const protection = [];
  const sightings = [];
  const diagnostics = [];
  const forces = { available: 0, committed: 0, grounded: 0, total: 0 };
  const forcesByCorporation = new Map();

  let walked = 0;
  for (const flightID of Object.keys(flights)) {
    if (++walked % TERRITORY_WALK_SLICE === 0) yield "territory-walk";
    const flight = flights[flightID];
    if (!flight || typeof flight !== "object") continue;
    const corporationID = toPositiveInt(flight.homeCorporationID, 0);
    if (corporationFilter > 0 && corporationID !== corporationFilter) continue;

    const activeHunt = flight.pirateHunt && typeof flight.pirateHunt === "object"
      ? flight.pirateHunt : null;
    const endedHunt = flight.lastPirateHunt && typeof flight.lastPirateHunt === "object"
      ? flight.lastPirateHunt : null;
    if (activeHunt) {
      hunts.push(describeHunt(flight, activeHunt, "active", now));
      recordArea(activeHunt.report && activeHunt.report.systemID, "hunt",
        activeHunt.startedAtMs, corporationID);
    }
    // A finished hunt is reported alongside a live one when the wing has since
    // started another. Both rows are wanted: the live hunt is what is happening
    // and the finished one is the explanation for the wing being where it is.
    if (endedHunt) {
      hunts.push(describeHunt(flight, endedHunt, "ended", now));
    }

    for (const [slot, report] of [["hunt", flight.huntReport], ["received", flight.receivedHuntReport]]) {
      const sighting = describeSighting(report, flightID, slot, now);
      if (!sighting) continue;
      sightings.push(sighting);
      recordArea(sighting.systemID, "sighting", sighting.observedAtMs, corporationID);
    }

    const hasSecurity = Boolean(flight.securityAssignment) || Boolean(callOfVictim(flight))
      || Boolean(flight.securityStatus)
      || (Array.isArray(flight.securityReports) && flight.securityReports.length > 0);
    if (hasSecurity) {
      const row = describeProtection(flight, now);
      protection.push(row);
      for (const report of row.reports) {
        recordArea(report.systemID, "threat", report.observedAtMs, report.corporationID);
      }
    }

    // Forces. A flight is grounded when the supply layer will not let it leave
    // -- an actor still waiting on a hull it has no stock for -- committed when
    // a journey, a hunt or an escort already owns it, and available otherwise.
    // The three are exclusive and in that order, because a grounded flight that
    // also holds a journey is grounded as far as anyone waiting on it is
    // concerned.
    const flightActors = (Array.isArray(flight.actorIDs) ? flight.actorIDs : [])
      .map((actorID) => actors[actorID]).filter(Boolean);
    const grounded = flight.protectionSupplyHold === true || flightActors.some((actor) => toPositiveInt(actor.awaitingStockShipTypeID, 0) > 0);
    const committed = Boolean(flight.missionJourney) || Boolean(activeHunt)
      || Boolean(flight.huntLeaderID) || Boolean(flight.securityAssignment);
    const bucket = grounded ? "grounded" : committed ? "committed" : "available";
    forces[bucket] += 1;
    forces.total += 1;
    if (corporationID > 0) {
      let entry = forcesByCorporation.get(corporationID);
      if (!entry) {
        entry = { corporationID, available: 0, committed: 0, grounded: 0, total: 0 };
        forcesByCorporation.set(corporationID, entry);
      }
      entry[bucket] += 1;
      entry.total += 1;
    }

    // The diagnostics block. Exact, live, and worthless the moment it is read --
    // which is exactly why it is not folded into `areas` above.
    if (activeHunt || flight.huntLeaderID || flight.securityAssignment || flight.missionJourney) {
      diagnostics.push({
        flightID: String(flightID),
        corporationID,
        systemID: toPositiveInt(flight.currentSystemID, 0),
        phase: String(flight.phase || ""),
        materialized: flight.materialized === true,
        role: flight.missionJourney ? String(flight.missionJourney.kind) : activeHunt ? "hunt-leader"
          : flight.huntLeaderID ? "hunt-support" : "escort",
        huntID: activeHunt ? String(activeHunt.id || "") : null,
        lastTransitionReason: flight.lastTransitionReason
          ? String(flight.lastTransitionReason) : null,
        lastError: flight.lastError ? String(flight.lastError) : null,
      });
    }
  }

  yield "territory-sort";
  for (const area of areas.values()) {
    area.ageMs = Math.max(0, now - area.lastActivityAtMs);
    area.corporationIDs.sort((left, right) => left - right);
  }

  const rankedAreas = [...areas.values()]
    .sort((left, right) => right.weight - left.weight
      || right.lastActivityAtMs - left.lastActivityAtMs
      || left.systemID - right.systemID);

  hunts.sort((left, right) => {
    if (left.status !== right.status) return left.status === "active" ? -1 : 1;
    return right.changedAtMs - left.changedAtMs || left.huntID.localeCompare(right.huntID);
  });
  // An unanswered call sorts above an answered one: the operator opened this
  // list because something did not happen, not to admire the escorts that did.
  protection.sort((left, right) => Number(left.covered) - Number(right.covered)
    || right.threatReportCount - left.threatReportCount
    || left.flightID.localeCompare(right.flightID));
  sightings.sort((left, right) => right.observedAtMs - left.observedAtMs);
  yield "territory-factions";
  const factions = yield* require("./livingFactionCooperationView").summarizeSteps(state);
  yield "territory-answer";

  return {
    serverTime: now,
    windowMs,
    halfLifeMs,
    eventWeights: { ...TERRITORIAL_EVENT_WEIGHTS },
    areas: rankedAreas.slice(0, limit),
    areaCount: rankedAreas.length,
    hunts: hunts.slice(0, limit),
    huntCount: hunts.length,
    activeHuntCount: hunts.filter((hunt) => hunt.status === "active").length,
    protection: protection.slice(0, limit),
    protectionCount: protection.length,
    // The two counts an operator reads before anything else: how many
    // operations are asking for cover and not getting it, and how many threat
    // reports nobody could put a number on.
    uncoveredCount: protection.filter((row) => !row.covered).length,
    unknownThreatCount: protection.filter((row) => row.unknownThreat).length,
    sightings: sightings.slice(0, limit),
    sightingCount: sightings.length,
    liveSightingCount: sightings.filter((sighting) => !sighting.expired).length,
    diagnostics: diagnostics.slice(0, limit),
    diagnosticCount: diagnostics.length,
    forces,
    factions,
    forcesByCorporation: [...forcesByCorporation.values()]
      .sort((left, right) => right.total - left.total || left.corporationID - right.corporationID),
  };
}

// ---- the chat formatters ---------------------------------------------------
//
// These are the two lines a slash command prints, and they were the last thing
// in the runtime that read the status. They are pure over the status payload
// plus one name lookup, so they moved here with the read -- which means the
// strings a player actually sees can be asserted, and they never could before.
//
// The one thing they want that this layer has no business owning is a system's
// name, which means the SDE. So it arrives as `describeSolarSystem`, following
// `listPilots`'s `describeHullGroup`: absent rather than wrong. Without it the
// lines print raw system IDs, which is what the runtime already printed for a
// system `worldData` did not know.

function nameSolarSystem(systemID, describeSolarSystem) {
  if (typeof describeSolarSystem !== "function") return null;
  const resolved = describeSolarSystem(Number(systemID));
  return resolved === null || resolved === undefined ? null : resolved;
}

/**
 * The living universe in one line of chat.
 *
 * Ordered the way somebody diagnosing a quiet world reads it: is the thing on
 * at all, then who exists, then how many of them are physically in space, then
 * whether the scheduler is keeping up, then what has actually happened.
 */
function formatUniverseStatus(status, deps = {}) {
  const describeSolarSystem = deps.describeSolarSystem;
  const roles = Object.entries(status.roles)
    .sort((left, right) => right[1] - left[1])
    .map(([role, count]) => `${role} ${count}`)
    .join(", ");
  const activeSystems = Object.entries(status.materializedSystems)
    .map(([systemID, count]) => {
      const name = nameSolarSystem(systemID, describeSolarSystem);
      return `${name === null ? systemID : name} ${count}`;
    })
    .join(", ");
  const affiliations = Object.entries(status.factions)
    .sort((left, right) => right[1] - left[1])
    .map(([faction, count]) => `${faction} ${count}`)
    .join(", ");
  return [
    `Living universe is ${status.enabled ? "enabled" : "disabled"}: ${status.actorCount}/${status.populationTarget} persistent actors in ${status.flightCount} flights.`,
    `Roles: ${roles || "none"}.`,
    `Origins: ${Object.keys(status.homeStations).length} home stations; affiliations ${affiliations || "none"}.`,
    `Living-universe physical now: ${status.materializedShips} ships${activeSystems ? ` (${activeSystems})` : ""}; shared NPC budget ${status.physicalBudget.reservedShips}/${status.physicalBudget.limits.global}.`,
    `Deadline scheduler ${status.scheduler.queueSize} queued flights, last pass ${status.scheduler.metrics.lastPassDurationMs.toFixed(2)} ms, average ${status.scheduler.metrics.averagePassDurationMs.toFixed(2)} ms.`,
    `Trips ${status.metrics.completedTrips || 0}, physical jumps ${status.metrics.physicalGateJumps || 0}, losses ${status.metrics.shipLosses || 0}, materializations ${status.metrics.materializations || 0}.`,
    `Conflicts ${status.conflict.active} active, ${status.conflict.metrics.encountersResolved || 0} resolved (${status.conflict.metrics.encountersObserved || 0} witnessed), ${status.conflict.pendingEvidence} unresolved wreck-evidence site(s); roaming ${status.conflict.roaming.groups || 0} groups with ${status.conflict.roaming.activeCamps || 0} active camps.`,
    `Economy jobs ${status.economy.activeJobs || 0}, delivered ${status.economy.metrics.jobsDelivered || 0}, freight units moved ${(status.economy.metrics.unitsDelivered || 0).toLocaleString("en-US")}.`,
  ].join(" ");
}

/**
 * The conflict half, in one line of chat, taking the whole status rather than
 * just its `conflict` branch.
 *
 * The runtime's version took `getStatus(nowMs).conflict` and then asked the
 * scheduler for its p95 dispatch time *a second time*, so the two figures on
 * one line came from two traversals microseconds apart and a tick landing
 * between them would have made them disagree. Taking the whole status reads the
 * p95 off `status.scheduler`, which is the same traversal that produced
 * everything else on the line.
 *
 * The last sentence has three forms and the distinction matters: an active
 * contact is listed, no contact with roaming *on* says so plainly, and no
 * contact with roaming *off* reports the next scheduling window instead --
 * because "nothing is happening" and "nothing can happen" are different
 * answers to the same question.
 */
function formatConflictStatus(status, nowMs = simNow(), deps = {}) {
  const now = toFiniteNumber(nowMs, simNow());
  const describeSolarSystem = deps.describeSolarSystem;
  const conflict = status.conflict;
  const roaming = conflict.roaming || {};
  const active = listConflicts(status, now).map((encounter) => {
    const name = nameSolarSystem(encounter.systemID, describeSolarSystem);
    const response = encounter.response
      ? `, ${encounter.response.providerName || "security"} ${encounter.response.status}`
      : "";
    const distress = encounter.distressBeaconActive ? ", distress signal warpable" : "";
    return `${encounter.encounterID} ${encounter.phase} in ${name === null ? encounter.systemID : name}, ${encounter.battleClass} ${encounter.shipCount}-ship ${encounter.kind}, ends in ${encounter.endsInSeconds}s${encounter.observed ? ", witnessed" : ""}${distress}${response}`;
  });
  return [
    `Living conflict is ${conflict.enabled ? "enabled" : "disabled"}: ${conflict.active} active encounter(s), ${conflict.metrics.encountersResolved || 0} resolved, ${conflict.metrics.encountersObserved || 0} witnessed, ${conflict.metrics.encountersResolvedOffGrid || 0} resolved off-grid.`,
    `Roaming operations ${roaming.groups || 0}, temporary camps ${roaming.activeCamps || 0}, next operation deadline in about ${Math.ceil((roaming.nextDeadlineInMs || 0) / 1_000)}s; recent scheduler p95 ${(status.scheduler.metrics.roamingRecentP95DispatchMs || 0).toFixed(2)} ms against a ${roaming.workBudgetMs || 0} ms budget.`,
    `Distress signals ${conflict.metrics.distressSignalsActivated || 0}; responses ${conflict.metrics.responsesDispatched || 0} dispatched, ${conflict.metrics.responsesArrived || 0} arrived, ${conflict.metrics.responsesUnavailable || 0} unavailable.`,
    `${conflict.metrics.wreckEvidenceMaterialized || 0} delayed wreck(s) materialized; ${conflict.pendingEvidence} evidence site(s) still waiting for a visitor.`,
    active.length > 0
      ? active.join("; ")
      : roaming.enabled
        ? "No route contact is active at this instant."
        : `Next encounter scheduling window in about ${conflict.nextEncounterInSeconds}s.`,
  ].join(" ");
}

/**
 * One pilot, or one flight, by id.
 *
 * Null for an id from an older generation of the population, which a resize
 * rebuilt -- not a throw. Every caller of these is a panel or a picker printing
 * "no pilot with that id", and a throw would turn a stale bookmark into a 500.
 */
function getActorByID(state, actorID) {
  const key = String(actorID || "");
  if (!key || !state || !state.actors) return null;
  return state.actors[key] || null;
}

function getFlightByID(state, flightID) {
  const key = String(flightID || "");
  if (!key || !state || !state.flights) return null;
  return state.flights[key] || null;
}

// The flight an actor is in, which is where its job, its cargo and its phase
// live. An actor whose flight has been reconciled away is not an error: it is a
// population resize that has not finished settling.
function getFlightForActor(state, actor) {
  return actor ? getFlightByID(state, actor.flightID) : null;
}

// Reduce the complete, sorted selection before returning a bounded page.
function reducePilotSelection(entries, options = {}) {
  const {
    hasCargo = false, carriesCargo = null, resolvePresence = null,
    includeSystems = false, offset = 0, limit = 100,
  } = options;
  const matches = hasCargo
    ? entries.filter(({ actor, flight }) => typeof carriesCargo === "function" && carriesCargo(actor, flight))
    : entries;
  const start = Math.max(0, toPositiveInt(offset, 0));
  const cap = Math.max(1, Math.min(1000, toPositiveInt(limit, 100)));
  const result = {
    selectionVersion: 2, pilots: matches.slice(start, start + cap),
    matched: matches.length, offset: start,
  };
  if (!includeSystems) return result;
  const bySystem = new Map();
  const byHome = new Map();
  let corporationID = 0;
  let matchedInSpace = 0;
  let matchedDocked = 0;
  let matchedMaterialized = 0;
  for (const { actor, flight, systemID } of matches) {
    let docked = null;
    // Undocked is not one state, and folding the two into a boolean is the one
    // thing a map drawn from these counts cannot recover: only a materialized
    // hull is on a grid, so only a materialized hull can be found or shot. A
    // caller that wants the coarse answer adds the two together; a caller that
    // starts from the coarse answer can never get the fine one back.
    let materialized = false;
    if (typeof resolvePresence === "function") {
      try {
        const state = String((resolvePresence(actor) || {}).state || "");
        if (state === "docked_offline") docked = true;
        else if (state.startsWith("in_space")) {
          docked = false;
          materialized = state === "in_space_materialized";
        }
      } catch (_error) { /* Unknown presence still contributes to the total. */ }
    }
    if (docked === true) matchedDocked += 1;
    else if (docked === false) matchedInSpace += 1;
    if (materialized) matchedMaterialized += 1;
    const where = toPositiveInt(systemID, 0);
    if (where) {
      const row = bySystem.get(where)
        || { systemID: where, pilots: 0, inSpace: 0, materialized: 0, docked: 0 };
      row.pilots += 1;
      if (docked === true) row.docked += 1;
      else if (docked === false) row.inSpace += 1;
      if (materialized) row.materialized += 1;
      bySystem.set(where, row);
    }
    const home = toPositiveInt((flight && flight.homeSystemID) || (actor && actor.homeSystemID), 0);
    if (home) byHome.set(home, (byHome.get(home) || 0) + 1);
    if (!corporationID) corporationID = toPositiveInt(
      (flight && flight.homeCorporationID) || (actor && actor.corporationID), 0);
  }
  return {
    ...result, corporationID,
    matchedInSpace: typeof resolvePresence === "function" ? matchedInSpace : null,
    matchedDocked: typeof resolvePresence === "function" ? matchedDocked : null,
    matchedMaterialized: typeof resolvePresence === "function" ? matchedMaterialized : null,
    systems: [...bySystem.values()].sort((a, b) => b.pilots - a.pilots),
    homeSystems: [...byHome].sort((a, b) => b[1] - a[1])
      .map(([systemID, pilots]) => ({ systemID, pilots })),
  };
}

/**
 * Pilots across the whole cluster, filtered and capped.
 *
 * One pass over the population rather than an index, because at the shipped
 * 5,000 actors that is a fraction of a millisecond and an index would be a
 * fourth thing to keep in step with spawning, replacement and resize.
 *
 * `text` matches case-insensitively on the pilot's name, the hull's *own* name,
 * the corporation-and-role label the client's overview shows, and the home
 * corporation and faction. The hull name has to be resolved rather than read:
 * an actor carries a `shipTypeID` and nothing else, which is why
 * `shipDisplayNameOf` returns "Sarum Constructions Hauler" and not "Badger".
 * Searching one without the other means either "hauler" or "Badger" finds
 * nothing, and both are what somebody types.
 *
 * `systemID` narrows to one system. `limit` is a hard cap: this feeds a picker,
 * and a picker that returns five thousand rows is a picker nobody scrolls.
 * `offset` pages through what the cap left behind, for the callers that want
 * the whole population a screen at a time rather than the best hundred rows.
 * Both are applied after the sort, so page two continues page one rather than
 * being a differently-ordered hundred.
 *
 * `role`, `corporation`, `hullGroup` and `presence` are the picker's own
 * filters, applied here rather than on what came back so that the cap falls on
 * the filtered set: a page that filtered its own hundred rows would report "no
 * miners" whenever the first hundred pilots happened to be haulers.
 *
 * `presence` is "real" for a materialized pilot and "virtual" for everyone
 * else, which is the distinction the fitting view already draws -- a real
 * pilot's fit is read off a ship, a virtual one's is its doctrine's.
 *
 * `hullGroup` is the one filter this file cannot resolve on its own: an actor
 * carries a `shipTypeID` and the group behind it ("Cruiser", "Battleship")
 * lives in the SDE, which is the caller's dependency and not the runtime's. So
 * the caller passes `describeHullGroup`, and without it the hull filter and its
 * facet are simply absent rather than wrong.
 *
 * `facets` are the values the picker's dropdowns offer. They come off the set
 * `text` and `systemID` matched, *before* the four filters -- computed after
 * them, choosing one corporation would leave that corporation as the only one
 * on offer, and there would be no way back.
 *
 * `activityOf(actor, flight)` is the caller's work classifier
 * (livingPilotActivity): a `{ key, rank }` per pilot. With it, `activity` filters
 * to one key, `sort: "activity"` orders the matched set by rank (`sortDir:
 * "desc"` reverses the rank, not the tie-break), and `facets.activities` lists
 * the keys present. All three run over the whole matched set *before* the page
 * is cut, so page two continues page one. Ties keep the default order -- real
 * ships, then in space, then docked, then actor id -- because the sort below is
 * stable, which is what makes an activity sort repeatable across requests.
 * The activity facet is taken after the other four filters and before
 * `activity` itself: it offers what the chosen role could be doing, and it only
 * has to classify the pilots that survived them.
 *
 * WHY `deps` IS A BAG AND NOT FOUR POSITIONAL PARAMETERS
 *
 * Three of the four are single-argument functions over an actor or a type id,
 * so positional order is the only thing telling them apart and swapping two of
 * them produces a list that is wrong in silence rather than an error. Named,
 * a caller that forgets one gets a hull with no name, which is the same
 * degradation `describeHullGroup` already has.
 *
 *   - `movementAttributesFor(typeID)` is the runtime's
 *     `worldData.getMovementAttributesForType`: the catalogue hull row, whose
 *     `typeName` is the hull's own name ("Badger"). The SDE, which is the one
 *     dependency this function could not shed.
 *   - `shipTypeIDOf(actor)` is the runtime's `getActorShipTypeID`. Not a field
 *     read: an actor with no `shipTypeID` of its own falls back to its NPC
 *     profile, which is a second store this layer has no reach into.
 *   - `shipDisplayNameOf(actor)` is the runtime's `getActorShipDisplayName`.
 *   - `dockedPhase` is the runtime's `PHASE.DOCKED`, passed in for the same
 *     reason `summarizeRoutes` takes it: a second copy of a phase string is
 *     exactly the drift this file exists to end.
 */
// LU JOB M4c (20 Nov 2026): the walk is a generator. Each `yield` is a point where it may pause (every PILOT_WALK_SLICE actors, before
// the sort, before the page is cut); `listPilots` drives it to the end (the exact answer it always gave), the Monitor drives it in
// time slices (_secondary/slicedRun.js) so a 10k walk never holds the game thread in one piece. The actor list is read once at the
// start; a pilot that changes while the walk is paused is listed as it was when the walk reached it.
const PILOT_WALK_SLICE = 200;

function listPilots(state, deps = {}, options = {}) {
  const steps = listPilotsSteps(state, deps, options);
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
}

function* listPilotsSteps(state, deps = {}, options = {}) {
  const {
    movementAttributesFor = null,
    shipTypeIDOf = null,
    shipDisplayNameOf = null,
    dockedPhase = "docked",
    regionIDOf = null,
  } = deps;
  const {
    // A module name to look for in the pilot's fit ("Warp Scrambler" finds I and II), and the caller's reader for
    // the names a pilot's hull carries. Without the reader the filter matches nobody rather than everybody.
    module: moduleText = "",
    moduleNamesOf = null,
    text = "",
    systemID = 0,
    regionID = 0,
    uncovered = false,
    role = "",
    corporation = "",
    hullGroup = "",
    presence = "",
    describeHullGroup = null,
    activityOf = null,
    activity = "",
    sort = "",
    sortDir = "asc",
  } = options;
  const wantedActivity = String(activity || "").trim();
  const activityFacet = new Map();
  const needle = String(text || "").trim().toLowerCase();
  const wantedModule = String(moduleText || "").trim().toLowerCase();
  const wantedSystemID = toPositiveInt(systemID, 0);
  // One SDE lookup per system rather than per pilot, like the hull groups below.
  // With no resolver the filter matches nobody rather than everybody: a region
  // the runtime cannot place must not widen to the whole cluster.
  const wantedRegionID = toPositiveInt(regionID, 0);
  const regionCache = new Map();
  const regionOf = (id) => {
    if (typeof regionIDOf !== "function" || !id) return 0;
    if (!regionCache.has(id)) {
      let resolved = 0;
      try { resolved = toPositiveInt(regionIDOf(id), 0); } catch (_error) { resolved = 0; }
      regionCache.set(id, resolved);
    }
    return regionCache.get(id);
  };
  const wantedRole = String(role || "").trim();
  const wantedCorporation = String(corporation || "").trim();
  const wantedHullGroup = String(hullGroup || "").trim();
  const wantedPresence = String(presence || "").trim();
  const matches = [];
  let scanned = 0;

  const roleFacet = new Set();
  const corporationFacet = new Set();
  const hullGroupFacet = new Set();

  const shipTypeIDFor = (actor) => (typeof shipTypeIDOf === "function"
    ? toPositiveInt(shipTypeIDOf(actor), 0)
    : toPositiveInt(actor && actor.shipTypeID, 0));

  // One lookup per hull type rather than per pilot. Five thousand actors share
  // a couple of hundred hulls, and the resolver behind this reads the SDE.
  const hullGroupCache = new Map();
  const hullGroupOf = (shipTypeID) => {
    if (typeof describeHullGroup !== "function" || !shipTypeID) return null;
    if (!hullGroupCache.has(shipTypeID)) {
      let resolved = null;
      try {
        resolved = String(describeHullGroup(shipTypeID) || "").trim() || null;
      } catch (_error) {
        // An unknown type is a hull with no group, not a failed list.
        resolved = null;
      }
      hullGroupCache.set(shipTypeID, resolved);
    }
    return hullGroupCache.get(shipTypeID);
  };

  for (const actor of Object.values((state && state.actors) || {})) {
    scanned += 1;
    if (scanned % PILOT_WALK_SLICE === 0) yield "pilots-walk";
    const flight = getFlightForActor(state, actor);
    // Flight first, actor second -- the same order `resolveActorPresence` uses,
    // and for the same reason: the flight moves on a transition and the actor's
    // own copy follows, so reading the actor first puts a pilot in the system it
    // has already left.
    const actorSystemID = toPositiveInt(
      flight && flight.currentSystemID,
      toPositiveInt(actor && actor.currentSystemID, 0),
    );
    if (wantedSystemID && actorSystemID !== wantedSystemID) continue;
    if (wantedRegionID && regionOf(actorSystemID) !== wantedRegionID) continue;
    if (uncovered && !isUncoveredFlight(flight)) continue;
    if (needle) {
      const hull = typeof movementAttributesFor === "function"
        ? movementAttributesFor(shipTypeIDFor(actor))
        : null;
      const haystack = [
        actor && actor.pilot && actor.pilot.characterName,
        hull && hull.typeName,
        typeof shipDisplayNameOf === "function" ? shipDisplayNameOf(actor) : null,
        flight && flight.homeCorporationName,
        flight && flight.homeFactionName,
        // The two IDs an operator arrives holding: the Pilots table prints the
        // actor ID under every name, and a TickStall warning names the flight.
        // Without them, pasting an ID the panel itself printed matched nothing.
        actor && actor.actorID,
        flight && flight.flightID,
      ].filter(Boolean).join(" ").toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    // Like the text search, taken before the facets: the dropdowns offer what the module matched, and the other
    // filters (role, hull, corporation, presence, activity, cargo, region) then narrow that set further.
    if (wantedModule) {
      let names = [];
      if (typeof moduleNamesOf === "function") {
        try { names = moduleNamesOf(actor, flight) || []; } catch (_error) { names = []; }
      }
      if (!names.some((name) => String(name).toLowerCase().includes(wantedModule))) continue;
    }

    const actorRole = String((actor && actor.role) || "").trim();
    const actorCorporation = String((flight && flight.homeCorporationName) || "").trim();
    const actorHullGroup = hullGroupOf(shipTypeIDFor(actor));
    const actorPresence = flight && flight.materialized === true ? "real" : "virtual";
    if (actorRole) roleFacet.add(actorRole);
    if (actorCorporation) corporationFacet.add(actorCorporation);
    if (actorHullGroup) hullGroupFacet.add(actorHullGroup);

    if (wantedRole && actorRole !== wantedRole) continue;
    if (wantedCorporation && actorCorporation !== wantedCorporation) continue;
    if (wantedHullGroup && actorHullGroup !== wantedHullGroup) continue;
    if (wantedPresence && actorPresence !== wantedPresence) continue;

    let actorActivity = null;
    if (typeof activityOf === "function") {
      try {
        actorActivity = activityOf(actor, flight) || null;
      } catch (_error) {
        // A classifier that throws costs the row its activity, not the list.
        actorActivity = null;
      }
      if (actorActivity && actorActivity.key) activityFacet.set(actorActivity.key, Number(actorActivity.rank) || 0);
      if (wantedActivity && (!actorActivity || actorActivity.key !== wantedActivity)) continue;
    }

    matches.push({ actor, flight, systemID: actorSystemID, activity: actorActivity });
  }

  // Materialized first, then in-space, then docked: the pilots a player could
  // actually be looking at sort above the ones that are only bookkeeping.
  yield "pilots-sort";
  const rank = (entry) => {
    if (entry.flight && entry.flight.materialized === true) return 0;
    return String(entry.flight && entry.flight.phase || "") === dockedPhase ? 2 : 1;
  };
  matches.sort((left, right) => rank(left) - rank(right) ||
    String(left.actor.actorID).localeCompare(String(right.actor.actorID)));

  // A second, stable pass on top of the default order: equal activities keep the
  // order above, so the same request always returns the same rows in the same
  // sequence and a page boundary can never split a tie differently twice.
  const activitySorted = String(sort || "").trim() === "activity" &&
    typeof activityOf === "function";
  const direction = String(sortDir || "").trim().toLowerCase() === "desc" ? -1 : 1;
  if (activitySorted) {
    const rankOf = (entry) => (entry.activity && Number.isFinite(entry.activity.rank)
      ? entry.activity.rank : Number.MAX_SAFE_INTEGER);
    matches.sort((left, right) => {
      const a = rankOf(left);
      const b = rankOf(right);
      // Unranked rows (no classifier answer) stay last in both directions.
      if (a === b) return 0;
      if (a === Number.MAX_SAFE_INTEGER) return 1;
      if (b === Number.MAX_SAFE_INTEGER) return -1;
      return (a - b) * direction;
    });
  }

  yield "pilots-reduce";
  const sorted = (values) => [...values].sort((left, right) => left.localeCompare(right));
  const facets = {
    roles: sorted(roleFacet),
    corporations: sorted(corporationFacet),
    hullGroups: sorted(hullGroupFacet),
  };
  if (typeof activityOf === "function") facets.activities = [...activityFacet].sort((l, r) => l[1] - r[1] || l[0].localeCompare(r[0])).map(([key]) => key);
  return {
    ...reducePilotSelection(matches, options),
    scanned,
    activitySort: activitySorted ? { by: "activity", dir: direction < 0 ? "desc" : "asc" } : null,
    facets,
  };
}

// GET-time snapshot of the help manager's bounded records. No population walk,
// route planning, writes, or live Map/Set references cross this seam.
function listHelpCalls(manager, { all = false } = {}, nowMs = simNow()) {
  if (!manager || typeof manager.list !== "function") {
    return { available: false, calls: [] };
  }
  // Only LIVE calls are capped by the manager. Enumerate its shallow retained
  // list once, but bound deep copies/detail joins, prioritizing live calls.
  const live = [], ending = [];
  let callCount = 0;
  for (const call of manager.list()) {
    if (!all && call.kind !== "player") continue;
    callCount++;
    const bucket = call.state === "live" ? live : ending;
    if (bucket.length < 24) bucket.push(call);
  }
  const selected = live.concat(ending).slice(0, 24);
  const wingRow = (wing) => ({
    flightID: String(wing.flightID || ""), wave: toPositiveInt(wing.wave),
    role: String(wing.role || ""), state: String(wing.state || ""),
    failReason: wing.failReason ? String(wing.failReason) : null,
    arrived: Boolean(wing.arrived), engagedSystem: toPositiveInt(wing.engagedSystem),
    etaAtMs: toPositiveInt(wing.etaAtMs, null), pickedAtMs: toPositiveInt(wing.pickedAtMs),
    dest: wing.dest ? { systemID: toPositiveInt(wing.dest.systemID), anchorID: toPositiveInt(wing.dest.anchorID) } : null,
  });
  return {
    available: true, serverTime: nowMs, callCount, omittedCalls: callCount - selected.length,
    calls: selected.map(call => {
      const wings = Array.from(call.wings?.values() || []);
      const currentIDs = new Set(wings.map(wing => wing.flightID));
      const failed = Array.from(call.failedWings?.values() || []).filter(wing => !currentIDs.has(wing.flightID));
      return {
        id: String(call.id || ""), kind: String(call.kind || ""), label: String(call.label || ""),
        factionID: toPositiveInt(call.factionID),
        attackerFlightID: String(call.attackerFlightID || ""),
        attacker: { characterID: toPositiveInt(call.attacker?.characterID), systemID: toPositiveInt(call.attacker?.systemID) },
        members: Array.from(call.members || [], id => toPositiveInt(id)),
        firstVictim: String(call.firstVictim || ""),
        victims: Array.from(call.victims || [], ([flightID, role]) => ({ flightID: String(flightID), role: String(role || "") })),
        attackSystemID: toPositiveInt(call.attackSystemID), openedAtMs: toPositiveInt(call.openedAtMs),
        waveIndex: toPositiveInt(call.waveIndex), nextWaveAtMs: toPositiveInt(call.nextWaveAtMs),
        state: String(call.state || ""), endReason: String(call.endReason || ""), endedAtMs: toPositiveInt(call.endedAtMs),
        wings: wings.concat(failed).map(wingRow),
      };
    }),
  };
}

// Named mod-API read seams for the bridge. Domain imports stay in the owning
// read model, and neither helper runs while the public bridge is imported.
function listHelpCallFactions() {
  return Object.values(require("./livingUniverseAffiliations").FACTIONS)
    .map(({ factionID, factionName }) => ({ factionID, factionName }));
}
function readFactionHelpActivity(nowMs = simNow()) {
  return require("./hunterReportRelay").readFactionHelpActivity(nowMs);
}

module.exports = {
  SHIP_LOSS_LOG_LIMIT,
  SHIP_LOSS_LOG_RETENTION_MS,
  TERRITORIAL_EVENT_WEIGHTS,
  TERRITORIAL_HALF_LIFE_MS,
  TERRITORIAL_WINDOW_MS,
  bump,
  countMaterialized,
  formatConflictStatus,
  formatUniverseStatus,
  getActorByID,
  getConflictActorIDs,
  getEndpointStationID,
  getFlightByID,
  getFlightForActor,
  getUniverseStatus,
  listConflicts,
  listHelpCalls,
  listHelpCallFactions,
  listPilots,
  listShipLosses,
  listTerritorialActivity,
  listTerritorialActivitySteps,
  TERRITORY_WALK_SLICE,
  recordShipLoss,
  readFactionHelpActivity,
  reducePilotSelection,
  listPilotsSteps,
  resolveActorPresence,
  resolveFlightDestination,
  summarizeActors,
  summarizeCampaigns,
  summarizeFlights,
  summarizeRoamingConflict,
  summarizeRoutes,
  toFiniteNumber,
  toPositiveInt,
};
