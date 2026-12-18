"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const { emptyShelf } = require("./helpers/deploymentStock");
const { WAIT, drive } = require("./helpers/shipFetchTravel");

// The real ledger, territories and routes. A pilot with no ship and an empty shelf
// at home goes to a station of its own faction that holds a complete fit, boards it
// there through the ordinary issue, and flies it home, for an empire pilot and for a
// pirate pilot. Nothing is created: the faction's stock falls by exactly the one fit
// the pilot takes, and the pilot's flight is held until the pilot is home.

const { scene, choose, totals, addSurplus, T, worldData } = require("./helpers/shipFetchWorld");
const root = "../src/space/npc/ambientTraffic/";

for (const wantPirate of [false, true]) {
  test(`a grounded ${wantPirate ? "pirate" : "empire"} pilot fetches a complete fit from its own faction and flies it home`, {
    skip: reference.available ? false : reference.reason, timeout: 170000,
  }, t => {
    const s = scene();
    const chosen = choose(s, wantPirate);
    assert.ok(chosen, "a pilot with a same-faction lender it can legally reach exists");
    const { pilot, flight, fit } = chosen;
    const { universe, ledger, pool, fetch, state } = s;

    // The pilot lost its ship and its station's shelf is empty.
    emptyShelf(ledger, pilot);
    pilot.stockDrawn = false; pilot.stockReservationID = null; pilot.stockGeneration = 1;
    pilot.awaitingStockShipTypeID = pilot.shipTypeID; pilot.awaitingStockSinceMs = T;
    assert.equal(universe.machines.shouldHoldFlightAwaitingStock(flight, T), true);
    const stockBefore = totals(pool, pilot.factionID, fit.items);

    const refused = fetch.wave(state, T + 500, { force: true });
    assert.equal(refused.dispatched, 0, "haulers have the first 45 minutes to supply home");
    assert.equal(pilot.fetchBlocked, undefined);
    addSurplus(ledger, chosen.lender, fit, "surplus-1");
    const stockBefore2 = totals(pool, pilot.factionID, fit.items);
    stockBefore.splice(0, stockBefore.length, ...stockBefore2);
    const summary = fetch.wave(state, T + WAIT, { force: true });
    assert.ok(summary.dispatched >= 1);
    assert.ok(pilot.fetch, "the pilot was dispatched");
    const trip = pilot.fetch;
    assert.notEqual(trip.sourceStationID, trip.originStationID);
    assert.ok(trip.jumps > 0, "the fixture crosses a gate");
    t.mock.method(require("../src/services/market/marketTopology"), "getShortestPath", () => {
      assert.fail("a fetch must use its saved legal route, never the unrestricted shortest path");
    });
    // The trip stays inside the space this pilot's corporation may travel.
    const plan = require(root + "livingTerritories").forState(state);
    assert.equal(require(root + "livingTerritorialPopulation").allowsRoute(state, flight, { systemIDs: trip.systemIDs }, worldData(), plan), true);
    if (!wantPirate) {
      const corporation = plan.empireCorporation(flight.homeCorporationID);
      assert.ok(corporation);
      assert.equal(require(root + "livingEmpireTerritory").forWorld(worldData()).allows(corporation.factionID, { systemIDs: trip.systemIDs }), true);
    }
    // Reserved at the station that holds it: out of the pool, not yet issued.
    assert.equal(ledger.deployments.getIssue(pilot.corporationID, trip.token).status, "reserved");
    assert.deepEqual(totals(pool, pilot.factionID, fit.items), stockBefore.map((units, index) => units - fit.items[index].quantity));
    assert.equal(universe.machines.shouldHoldFlightAwaitingStock(flight, T + 2000), true, "held while it travels");
    assert.equal(universe.machines.retryGroundedStockDraw(pilot, T + 2000), false, "no second supply while on the trip");

    // It arrives, boards through the ordinary issue, and is held while it flies home.
    fetch.wave(state, T + WAIT + 1000, { force: true });
    assert.equal(trip.mover.lastError, undefined, trip.mover.lastError);
    assert.deepEqual(trip.mover.missionJourney.systemIDs, trip.systemIDs, "native outbound keeps the approved path");
    const boardedAt = drive(s, pilot, "returning", T + WAIT + 1000);
    assert.equal(pilot.fetch.phase, "returning");
    const issued = ledger.deployments.getIssue(pilot.corporationID, trip.token);
    assert.equal(issued.status, "issued");
    assert.equal(Number(issued.stationID), trip.sourceStationID);
    assert.equal(pilot.stockDrawn, true);
    assert.equal(pilot.stockReservationID, trip.token);
    assert.equal(universe.machines.shouldHoldFlightAwaitingStock(flight, trip.arriveAtMs + 2000), true);
    fetch.wave(state, boardedAt + 1000, { force: true });
    assert.equal(trip.mover.lastError, undefined, trip.mover.lastError);
    assert.deepEqual(trip.mover.missionJourney.systemIDs, trip.systemIDs.slice().reverse(), "the issued ship reverses the same legal path");

    // Home with the ship, and the flight may undock. The faction's stock fell by the one fit.
    drive(s, pilot, null, boardedAt);
    t.mock.restoreAll();
    assert.equal(pilot.fetch, undefined);
    assert.equal(universe.machines.shouldHoldFlightAwaitingStock(flight, trip.arriveAtMs + 600000), false);
    assert.deepEqual(totals(pool, pilot.factionID, fit.items), stockBefore.map((units, index) => units - fit.items[index].quantity));
    assert.equal(state.metrics.fetchCompleted, 1);
  });
}

test("a cancelled trip releases its reservation and the pilot can be sent again under a new token", {
  skip: reference.available ? false : reference.reason, timeout: 170000,
}, () => {
  const s = scene();
  const chosen = choose(s, false);
  assert.ok(chosen);
  const { pilot, fit } = chosen;
  const { ledger, pool, fetch, state } = s;
  emptyShelf(ledger, pilot);
  pilot.stockDrawn = false; pilot.stockReservationID = null; pilot.stockGeneration = 1;
  pilot.awaitingStockShipTypeID = pilot.shipTypeID; pilot.awaitingStockSinceMs = T;
  addSurplus(ledger, chosen.lender, fit, "surplus-1");
  const before = totals(pool, pilot.factionID, fit.items);

  fetch.wave(state, T + WAIT, { force: true });
  const first = pilot.fetch;
  assert.ok(first);
  assert.equal(fetch.cancel(state, pilot, T + WAIT + 1000), true);
  assert.equal(pilot.fetch, undefined);
  assert.equal(ledger.deployments.getIssue(pilot.corporationID, first.token).status, "cancelled");
  assert.deepEqual(totals(pool, pilot.factionID, fit.items), before, "the reservation went back where it was held");

  fetch.wave(state, T + WAIT + 2000, { force: true });
  const second = pilot.fetch;
  assert.ok(second, "sent again");
  assert.notEqual(second.token, first.token, "a settled token is never reserved twice");
  assert.equal(Number(pilot.stockGeneration), 2);
  assert.equal(ledger.deployments.getIssue(pilot.corporationID, second.token).status, "reserved");
  assert.deepEqual(totals(pool, pilot.factionID, fit.items), before.map((units, index) => units - fit.items[index].quantity));
});
