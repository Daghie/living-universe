"use strict";

// Living Universe and Living Economy state fixtures, built from the real schema.
//
//   const world = require("./helpers/livingWorld");
//   const flight = world.installUniverse({ actors: [world.actor("a-1")] });
//
// Require this AFTER `helpers/testEnv`, because it requires product modules.
//
// ## Why it exists
//
// The state builders were hand-rolled per file: `installState`
// (livingEconomyCustodyDelivery, livingEconomyMiningRefine), `installFlight` +
// `buildActor` (livingUniverseMinerHold), `buildActor` + `buildFlight`
// (livingUniverseInspect), `buildState` (livingUniversePopulationPasses) — five
// versions of one fixture.
//
// **One of them was already wrong.** `livingUniverseMinerHold.test.js` built its
// universe state as an object literal, so it silently omitted
// `populationRevision`, `roamingConflict` and `pendingRoamingContacts` — a
// fixture that had drifted from the schema it was meant to represent, in a test
// whose entire subject is a shape surviving a round trip.
//
// So every builder here starts from the module's own `buildDefaultState()` and
// overlays. A field added to the schema appears in every fixture without anyone
// remembering to add it, and a fixture cannot omit one.

const path = require("node:path");

const AMBIENT = path.join(
  __dirname, "..", "..", "src", "space", "npc", "ambientTraffic",
);

// Required lazily. These modules are in the space runtime's require graph, and a
// test that only wants `actor()` should not pay for the graph — nor should
// requiring this helper be a way to load product code before the gates are set.
function universeState() {
  return require(path.join(AMBIENT, "livingUniverseState"));
}

function economyState() {
  return require(path.join(AMBIENT, "livingEconomyState"));
}

function universeRuntime() {
  return require(path.join(AMBIENT, "livingUniverseRuntime"));
}

function economyRuntime() {
  return require(path.join(AMBIENT, "livingEconomyRuntime"));
}

const DEFAULT_SYSTEM_ID = 30_000_140;

/**
 * A universe state: the schema's own default, with actors and flights indexed.
 *
 * `actors` and `flights` are arrays; they are keyed by `actorID` / `flightID`
 * here, because every hand-rolled builder did that by hand and one of them
 * eventually will not.
 */
function buildUniverseState({ actors = [], flights = [], ...overrides } = {}) {
  const state = universeState().buildDefaultState();
  for (const actor of actors) state.actors[actor.actorID] = actor;
  for (const flight of flights) state.flights[flight.flightID] = flight;
  state.populationSize = Object.keys(state.actors).length;
  // createdAtMs 0 is the default and reads as "never", which several callers
  // treat as absent. A fixture exists, so it has a creation time.
  if (state.createdAtMs === 0) state.createdAtMs = 1;
  return Object.assign(state, overrides);
}

/**
 * An economy state: the schema's own default, with jobs and deposits indexed.
 */
function buildEconomyState({ jobs = [], deposits = [], ...overrides } = {}) {
  const state = economyState().buildDefaultState();
  for (const job of jobs) state.jobs[job.jobID] = job;
  for (const deposit of deposits) state.miningDeposits[deposit.depositID] = deposit;
  if (state.createdAtMs === 0) state.createdAtMs = 1;
  return Object.assign(state, overrides);
}

/** A pilot row, with the fields the runtime indexes on already present. */
function actor(actorID, overrides = {}) {
  return {
    actorID,
    role: "miner",
    profileID: "test_miner",
    currentSystemID: DEFAULT_SYSTEM_ID,
    liveEntityID: 0,
    tripsCompleted: 0,
    ...overrides,
  };
}

/**
 * A flight row over the given actors.
 *
 * A flight is the unit that has a job, so `actorIDs` is derived from the actors
 * rather than passed twice — the two disagreeing is a flight whose pilots are
 * not in it, which reads as an empty system.
 */
function flight(flightID, actors = [], overrides = {}) {
  return {
    flightID,
    family: "miner",
    actorIDs: actors.map((row) => row.actorID),
    currentSystemID: DEFAULT_SYSTEM_ID,
    miningManifest: null,
    ...overrides,
  };
}

/**
 * Build a universe state and install it as the runtime's live state.
 *
 * Returns `{ state, flight }` — `flight` being the first flight, which is what
 * every caller of the hand-rolled `installFlight` actually wanted.
 *
 * `runtime` chooses which runtime it lands in. Left out it is the module
 * singleton, which is what every existing caller means and what the module's own
 * exports read. Passed an instance from `createLivingUniverseRuntime(options)`,
 * the fixture goes there and nothing else in the process can see it — which is
 * how two tests in one file describe two different worlds without putting
 * anything back afterwards.
 */
function installUniverse({ actors = [], flights = null, nowMs = 1, runtime = null, ...rest } = {}) {
  const rows = flights || [flight("flight-under-test", actors)];
  const state = buildUniverseState({ actors, flights: rows, ...rest });
  (runtime || universeRuntime())._testing.setRuntimeStateForTest(state, nowMs);
  return { state, flight: rows[0] };
}

/** The same for the economy runtime, `runtime` included. */
function installEconomy({ jobs = [], deposits = [], nowMs = 1, runtime = null, ...rest } = {}) {
  const state = buildEconomyState({ jobs, deposits, ...rest });
  (runtime || economyRuntime())._testing.setRuntimeStateForTest(state, nowMs);
  return { state };
}

/**
 * Both runtimes, for the tests that need a hull and a job for it at once.
 *
 * Installed universe-first, because the economy credits stock against
 * corporations the universe's actors belong to and a job against a pilot that
 * does not exist yet is refused rather than queued.
 */
function installBoth(options = {}) {
  const universe = installUniverse(options.universe || {});
  const economy = installEconomy(options.economy || {});
  return { universe, economy };
}

module.exports = {
  DEFAULT_SYSTEM_ID,
  actor,
  buildEconomyState,
  buildUniverseState,
  flight,
  installBoth,
  installEconomy,
  installUniverse,
};
