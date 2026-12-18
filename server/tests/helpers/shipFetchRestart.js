"use strict";
process.env.EVEJS_TEST_STORE_KEEP = "1";
const isolation = require("./testEnv")({ livingEconomy: true });
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [stage, receiptFile] = process.argv.slice(2);
const saved = stage === "outbound" ? null : JSON.parse(fs.readFileSync(receiptFile));
if (saved) fs.copyFileSync(path.join(saved.storeRoot, "gamestore.sqlite"),
  path.join(isolation.storeRoot, "gamestore.sqlite"), fs.constants.COPYFILE_EXCL);
assert.equal(require("./referenceData").linkWorldData().available, true);
const root = "../../src/space/npc/ambientTraffic/";
const stateStore = require(root + "livingUniverseState");
const { WAIT, drive } = require("./shipFetchTravel");
const { scene, choose, totals, T } = require("./shipFetchWorld");
let s, pilot, trip, now;
if (!saved) {
  s = scene();
  const chosen = choose(s, false); assert.ok(chosen);
  pilot = chosen.pilot;
  require("./deploymentStock").emptyShelf(s.ledger, pilot);
  Object.assign(pilot, { stockDrawn: false, stockReservationID: null, stockGeneration: 1,
    awaitingStockShipTypeID: pilot.shipTypeID, awaitingStockSinceMs: T });
  const before = totals(s.pool, pilot.factionID, chosen.fit.items);
  s.fetch.wave(s.state, T + WAIT, { force: true });
  trip = pilot.fetch; assert.ok(trip);
  now = T + WAIT;
  fs.writeFileSync(receiptFile, JSON.stringify({ actorID: pilot.actorID, token: trip.token,
    sourceStationID: trip.sourceStationID, homeStationID: trip.originStationID,
    factionID: pilot.factionID, items: chosen.fit.items, before,
    population: Object.keys(s.state.actors).length }));
} else {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
  });
  const state = stateStore.readState({ strict: true });
  universe._testing.setRuntimeStateForTest(state, saved.now);
  const ledger = universe.machines.getCorporationStockLedger();
  s = { universe, state, ledger, pool: ledger.factionResources, fetch: universe.machines.getShipFetch() };
  pilot = state.actors[saved.actorID]; assert.ok(pilot);
  assert.equal(Object.keys(state.actors).length, saved.population);
  assert.equal(pilot.stockGeneration, 1);
  const expected = saved.before.map((units, i) => units - saved.items[i].quantity);
  assert.deepEqual(totals(s.pool, saved.factionID, saved.items), expected, "cold stock has one reserved/issued fit fewer");
  if (stage === "boarding") {
    assert.equal(pilot.fetch.token, saved.token);
    assert.equal(pilot.fetch.phase, "outbound");
    now = drive(s, pilot, "returning", saved.now);
    assert.equal(pilot.stockDrawn, true);
  } else if (stage === "home") {
    assert.equal(pilot.fetch.token, saved.token);
    assert.equal(pilot.fetch.phase, "returning");
    now = drive(s, pilot, null, saved.now);
    assert.equal(pilot.stockLocationStationID, saved.homeStationID);
  } else {
    assert.equal(stage, "replay");
    assert.equal(pilot.fetch, undefined);
    now = saved.now + 60_000;
    s.fetch.wave(state, now, { force: true });
    assert.equal(pilot.fetch, undefined);
    assert.equal(pilot.stockReservationID, saved.token);
  }
  const issue = s.ledger.deployments.getIssue(pilot.corporationID, saved.token);
  assert.equal(issue.status, "issued");
  assert.equal(Number(issue.stationID), saved.sourceStationID);
  assert.equal(issue.actorID, pilot.actorID);
  assert.deepEqual(totals(s.pool, saved.factionID, saved.items), expected);
}
assert.equal(stateStore.writeState(s.state, { fullRewrite: true }).success, true);
assert.equal(require("../../src/gameStore").flushAllSync().success, true);
const receipt = JSON.parse(fs.readFileSync(receiptFile));
Object.assign(receipt, { storeRoot: isolation.storeRoot, now });
fs.writeFileSync(receiptFile, JSON.stringify(receipt));
require("../../src/gameStore").shutdown("ship-fetch-" + stage);
console.log("SHIP_FETCH_" + stage.toUpperCase() + "_OK");
