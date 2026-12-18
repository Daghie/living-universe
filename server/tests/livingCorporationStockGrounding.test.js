"use strict";

// What happens after a corporation says no.
//
// `livingCorporationStockRuntime.test.js` proves the refusal is real: a
// corporation with an empty shelf refuses the draw and the shortfall is
// receipted. This file is about the consequence, which until now there was not
// one of -- the hull was issued anyway and the pilot flew an imaginary ship.
//
// The gate is `livingUniverseCorporationStockGroundUnsuppliedPilots` and it
// defaults to **off**, so the first test here is that nothing changed for an
// operator who has not turned it on. Everything after it sets the flag.
//
// These need the static universe, because the population plan walks the real
// route table. World lane; they skip in the fast one.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));

// An instance of its own rather than the process singleton, built on first use so a skipped run
// still does not load the runtime. The corporation stock ledger hangs off the runtime, so on the
// singleton the shelf this file empties was the shelf every later file read.
let runtimeApi = null;
function runtime() {
  if (!runtimeApi) {
    runtimeApi = require(path.join(
      repoRoot,
      "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
    )).createLivingUniverseRuntime();
  }
  return runtimeApi;
}

const { emptyShelf, deliverFit } = require("./helpers/deploymentStock");
const T1 = 1_700_000_000_000;
const GATE = "livingUniverseCorporationStockGroundUnsuppliedPilots";

function stockedPopulation(size = 40) {
  const api = runtime();
  const state = api.plan.buildPopulationPlan(size, T1);
  api._testing.setRuntimeStateForTest(state, T1);
  const ledger = api.machines.getCorporationStockLedger();
  ledger.clear();
  api.machines.ensureCorporationStockGenesis(state, T1);
  return { api, state, ledger };
}

function anyActor(state, family = "miner") {
  return Object.values(state.actors).find((actor) => (
    state.flights[actor.flightID]?.family === family && Number(actor.corporationID) > 0 && Number(actor.shipTypeID) > 0
  ));
}

// Take everything off the shelf for one hull, leaving only what pilots already
// hold, so the next loss cannot be replaced.
function emptyShelfFor(ledger, actor) {
  const corporationID = Number(actor.corporationID);
  const shipTypeID = Number(actor.shipTypeID);
  emptyShelf(ledger, actor);
  assert.equal(ledger.getStock(corporationID, shipTypeID).onHand, 0);
  return { corporationID, shipTypeID };
}

// The gate is read off live config on every call, so setting the key and
// restoring it afterwards is enough and no module needs reloading.
//
// Both directions are pinned explicitly. Inheriting the "off" side from the
// operator's own config/xeve.json meant this file went red the moment somebody
// turned the gate on for their world, which is the one thing the gate is for.
function withGrounding(value, body) {
  const had = Object.prototype.hasOwnProperty.call(config, GATE);
  const previous = config[GATE];
  config[GATE] = value;
  try {
    return body();
  } finally {
    if (had) {
      config[GATE] = previous;
    } else {
      delete config[GATE];
    }
  }
}

const withGroundingOn = (body) => withGrounding(true, body);
const withGroundingOff = (body) => withGrounding(false, body);

test("the obsolete deficit setting cannot create a ship", { skip }, () => {
  withGroundingOff(() => {
    const { api, state, ledger } = stockedPopulation();
    const actor = anyActor(state);
    emptyShelfFor(ledger, actor);

    assert.equal(api.machines.issueReplacementHull(actor, Number(actor.shipTypeID), T1), "grounded");
    assert.equal(actor.stockDrawn, false);
    assert.ok(Number(actor.awaitingStockShipTypeID));
    assert.ok(!Number(state.metrics.stockDeficits));
    assert.equal(Number(state.metrics.stockGroundedPilots), 1);
  });
});

test("with the gate on, an unsuppliable loss grounds the pilot instead", { skip }, () => {
  withGroundingOn(() => {
    const { api, state, ledger } = stockedPopulation();
    const actor = anyActor(state);
    const { shipTypeID } = emptyShelfFor(ledger, actor);

    assert.equal(api.machines.issueReplacementHull(actor, shipTypeID, T1), "grounded");

    // No hull, no deficit receipt, and the ledger is not pretending otherwise.
    assert.equal(actor.stockDrawn, false);
    assert.equal(Number(actor.awaitingStockShipTypeID), shipTypeID);
    assert.equal(Number(actor.awaitingStockSinceMs), T1);
    assert.equal(Number(state.metrics.stockGroundedPilots), 1);
    assert.ok(!Number(state.metrics.stockDeficits));
    assert.equal(ledger.getSummary().deficits, 0);
  });
});

test("a grounded pilot's flight holds at the station instead of departing", { skip }, () => {
  withGroundingOn(() => {
    const { api, state, ledger } = stockedPopulation();
    const actor = anyActor(state);
    const { shipTypeID } = emptyShelfFor(ledger, actor);
    api.machines.issueReplacementHull(actor, shipTypeID, T1);

    const flight = Object.values(state.flights)
      .find((entry) => (entry.actorIDs || []).includes(actor.actorID));
    assert.ok(flight, "the grounded pilot must be on a flight");

    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1), true);
  });
});

test("the flight leaves when its base receives the complete fit", { skip }, () => {
  withGroundingOn(() => {
    const { api, state, ledger } = stockedPopulation();
    const actor = anyActor(state);
    const { corporationID, shipTypeID } = emptyShelfFor(ledger, actor);
    api.machines.issueReplacementHull(actor, shipTypeID, T1);

    const flight = Object.values(state.flights)
      .find((entry) => (entry.actorIDs || []).includes(actor.actorID));
    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1), true);

    // What the economy fulfilling a replacement demand does.
    deliverFit(ledger, actor);

    // The retry happens inside the hold check, so the flight is released on the
    // pulse the stock arrives rather than on the one after it.
    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1 + 300_000), false);
    assert.equal(actor.stockDrawn, true);
    assert.ok(!Number(actor.awaitingStockShipTypeID));
    assert.equal(Number(state.metrics.stockGroundedPilotsReleased), 1);
  });
});

test("a grounded pilot asks again and is refused again, without a deficit", { skip }, () => {
  withGroundingOn(() => {
    const { api, state, ledger } = stockedPopulation();
    const actor = anyActor(state);
    const { shipTypeID } = emptyShelfFor(ledger, actor);
    api.machines.issueReplacementHull(actor, shipTypeID, T1);

    // Ten replacement intervals with nothing arriving. The pilot keeps waiting,
    // and none of the retries quietly takes the deficit the gate exists to stop.
    for (let index = 1; index <= 10; index += 1) {
      assert.equal(api.machines.retryGroundedStockDraw(actor, T1 + index * 300_000), false);
    }
    assert.equal(Number(actor.awaitingStockShipTypeID), shipTypeID);
    assert.equal(ledger.getSummary().deficits, 0);
    assert.ok(!Number(state.metrics.stockGroundedPilotsReleased));
  });
});

// The one that matters. Everything above calls the hold predicate directly; this
// drives the real `tickVirtual` on a docked flight, because "whether the callers
// tolerate a departure being declined" is the question this whole change turns
// on and the failure it guards against -- traffic silently stalling on a played
// world -- is not one a predicate test can see.
test("the real tick declines to undock a flight with a grounded pilot", { skip }, () => {
  withGroundingOn(() => {
    const { api, state, ledger } = stockedPopulation();
    // Exercise a generated patrol, including the pirate's fallback fit. Use
    // the restored route registry, which also contains persisted patrol paths.
    const actor = anyActor(state, "pirate");
    const { corporationID, shipTypeID } = emptyShelfFor(ledger, actor);
    const flight = Object.values(state.flights)
      .find((entry) => (entry.actorIDs || []).includes(actor.actorID));
    assert.ok(flight, "the grounded pilot must be on a flight");

    // Park it docked and due to leave, which is the only state the hold sits in.
    flight.phase = api.PHASE.DOCKED;
    flight.materialized = false;
    flight.encounterID = null;
    flight.nextTransitionAtMs = T1;
    api.machines.issueReplacementHull(actor, shipTypeID, T1);

    // No runtime, so no scene has players and nothing materializes -- the
    // virtual path is the one every flight takes when nobody is watching.
    api.machines.tickVirtual(null, api.plan.getRouteDefinition(flight.routeID), flight, T1);

    assert.equal(flight.phase, api.PHASE.DOCKED, "the flight undocked with no hull for its pilot");
    assert.equal(flight.lastTransitionReason, "waiting-for-corporation-hull-stock");
    assert.ok(
      flight.nextTransitionAtMs > T1,
      "a held flight must be scheduled to ask again, or it holds forever",
    );

    // And it leaves once the hull exists, through the same tick. Without this
    // half, a hold that never released would pass the assertions above.
    deliverFit(ledger, actor);
    const wakeAtMs = flight.nextTransitionAtMs;
    api.machines.tickVirtual(null, api.plan.getRouteDefinition(flight.routeID), flight, wakeAtMs);
    assert.notEqual(flight.phase, api.PHASE.DOCKED, "the flight stayed docked after the hull arrived");
    assert.equal(actor.stockDrawn, true);
  });
});

test("a flight with nobody grounded is never held", { skip }, () => {
  withGroundingOn(() => {
    const { api, state } = stockedPopulation();
    // The whole population is stocked and flying, so this is the ordinary case
    // and the gate being on must cost it nothing.
    const held = Object.values(state.flights)
      .filter((flight) => api.machines.shouldHoldFlightAwaitingStock(flight, T1));
    assert.deepEqual(held, []);
  });
});
