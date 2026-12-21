"use strict";
// 101 MN1: a mining-wing refit intent that cannot replay at start-up (its pilot's identity changed, or its base lost
// permission) is skipped with ONE named warn; the rest of the genesis finishes. Never a whole-start failure.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFixtureSaveRetry } = require("./helpers/retryBusyFixtureSave");
const logger = require("../src/utils/logger");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const T1 = 1_700_000_000_000;

function fixtureTest(name, run) {
  return test(name, { skip, timeout: 170000 }, async t => createFixtureSaveRetry(t, {
    resetFixture: () => require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger().clear(),
    resetTables: ["livingCorporationStock"],
  })(() => run(t)));
}
function fresh() {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
  const state = runtime.plan.buildPopulationPlan(1000, T1);
  runtime._testing.setRuntimeStateForTest(state, T1);
  runtime.machines.getCorporationStockLedger().clear();
  return { runtime, state };
}
function withIntent(state, mutate, keepToken = false) {
  const actors = Object.values(state.actors);
  const holder = actors.find(actor => actor.role === "miner") || actors.find(actor => actor.role === "combat");
  if (!keepToken) holder.stockReservationID = `${holder.actorID}:1:old`;
  holder.miningRefitIntent = { revision: 1, family: "ore", stationID: Number(holder.homeStationID), flightID: "",
    id: "mining-refit:mn1", rows: [{ actorID: holder.actorID, corporationID: Number(holder.corporationID), generation: 2,
      skillTier: holder.skillTier, oldToken: holder.stockReservationID, oldItems: [], newToken: `${holder.actorID}:2:new`,
      items: [], next: { shipTypeID: holder.shipTypeID } }] };
  mutate(holder);
  return holder;
}
const named = (warns, holder) => warns.filter(line => line.includes("Mining refit") && line.includes(String(holder.actorID)));

fixtureTest("101-MN1a a refit whose pilot changed corporation is skipped with one named warn; genesis finishes", t => {
  const warns = []; t.mock.method(logger, "warn", (...args) => { warns.push(args.join(" ")); });
  const { runtime, state } = fresh();
  const holder = withIntent(state, h => { h.corporationID = Number(h.corporationID) + 1; });
  const result = runtime.machines.ensureCorporationStockGenesis(state, T1);
  assert.ok(result.granted > 0, "the other pilots are granted");
  assert.equal(named(warns, holder).length, 1, warns.join("\n"));
  assert.match(named(warns, holder)[0], /MINING_REFIT_PILOT_IDENTITY_CHANGED/);
  assert.ok(holder.miningRefitIntent, "the intent stays with its custody");
  runtime.machines.ensureCorporationStockGenesis(state, T1 + 1000);
  assert.equal(named(warns, holder).length, 1, "a second pass does not repeat the warn");
});

fixtureTest("101-MN1b a refit whose base lost permission is skipped with one named warn; genesis finishes", t => {
  const warns = []; t.mock.method(logger, "warn", (...args) => { warns.push(args.join(" ")); });
  const { runtime, state } = fresh();
  runtime.machines.ensureCorporationStockGenesis(state, T1);       // real custody: the pilot holds an issued fit
  warns.length = 0;
  const holder = withIntent(state, h => { h.miningRefitIntent.stationID = 987654321;
    delete h.miningRefitIntent.rows[0].oldItems; // undefined = return exactly what was issued
    const op = runtime.machines.getCorporationStockLedger().factionResources.getOperation(Number(h.corporationID), h.stockReservationID);
    assert.ok(op && op.items.length, "the pilot holds a real issued fit");
    h.miningRefitIntent.rows[0].items = op.items; h.miningRefitIntent.rows[0].next = { shipTypeID: Number(op.shipTypeID) }; }, true);
  const result = runtime.machines.ensureCorporationStockGenesis(state, T1 + 1000);
  assert.equal(typeof result.granted, "number", "genesis finished (the first pass already granted everyone)");
  assert.equal(named(warns, holder).length, 1, warns.join("\n"));
  assert.ok(holder.miningRefitIntent, "the intent stays with its custody");
  assert.match(named(warns, holder)[0], /FACTION_BASE_UNAUTHORIZED/);
});

test("101-MN1c both tokens of an unreplayed mining refit (actor or wing holder) are protected from the orphan sweep", () => {
  const { findOrphanedIssues } = require("../src/space/npc/ambientTraffic/livingOrphanIssueReturn");
  const intent = { rows: [{ actorID: "pilot", corporationID: 42, oldToken: "pilot:0:a", newToken: "pilot:1:b" }] };
  const operations = ["pilot:0:a", "pilot:1:b", "pilot:2:c"].map(token => ({ token, actorID: "pilot", corporationID: 42,
    shipTypeID: 10, stationID: 100, status: "issued", items: [{ typeID: 10, quantity: 1 }] }));
  const base = () => ({ actors: { pilot: { actorID: "pilot", corporationID: 42, stockReservationID: "pilot:2:c" } }, flights: {} });
  for (const holder of ["actor", "flight"]) {
    const state = base();
    if (holder === "actor") state.actors.pilot.miningRefitIntent = intent; else state.flights.wing = { miningRefitIntent: intent };
    assert.deepEqual(findOrphanedIssues(state, operations).map(row => row.token), [], holder);
  }
  assert.deepEqual(findOrphanedIssues(base(), operations).map(row => row.token), ["pilot:0:a", "pilot:1:b"], "without an intent they are orphans");
});

// 101 probe row H1 (mutant L1: drop the success-continue so every healed replay warns): skip conserves stock; the wing heals when its base is authorized again (one warn total, intent cleared).
fixtureTest("101-MN1d unauthorized-base skip moves no stock and heals once the cause goes", t => {
  const warns = []; t.mock.method(logger, "warn", (...args) => { warns.push(args.join(" ")); });
  const { runtime, state } = fresh();
  runtime.machines.ensureCorporationStockGenesis(state, T1);
  warns.length = 0;
  const fr = runtime.machines.getCorporationStockLedger().factionResources;
  let op, realStation;
  const holder = withIntent(state, h => { realStation = h.miningRefitIntent.stationID; h.miningRefitIntent.stationID = 987654321;
    delete h.miningRefitIntent.rows[0].oldItems;
    op = fr.getOperation(Number(h.corporationID), h.stockReservationID);
    h.miningRefitIntent.rows[0].items = op.items; h.miningRefitIntent.rows[0].next = { shipTypeID: Number(op.shipTypeID) }; }, true);
  const faction = Number(holder.factionID), opStation = Number(op.stationID);
  const types = [...new Set([Number(op.shipTypeID), ...op.items.map(i => Number(i.typeID))])];
  const snap = () => types.map(id => fr.available(faction, id, opStation)).join(",");
  const before = snap(), oldToken = holder.stockReservationID, newToken = holder.miningRefitIntent.rows[0].newToken;
  runtime.machines.ensureCorporationStockGenesis(state, T1 + 1000);
  assert.equal(snap(), before, "skip: station stock unchanged");
  assert.equal(fr.getOperation(Number(holder.corporationID), oldToken).status, "issued", "skip: old fit still issued (not swept)");
  assert.ok(!fr.getOperation(Number(holder.corporationID), newToken), "skip: no new issue");
  assert.equal(warns.filter(l => l.includes("Mining refit")).length, 1, warns.join("\n"));
  holder.miningRefitIntent.stationID = realStation;                 // cause goes away (base authorized again)
  runtime.machines.ensureCorporationStockGenesis(state, T1 + 2000);
  assert.equal(holder.miningRefitIntent, undefined, "healed: intent cleared");
  assert.equal(holder.stockReservationID, newToken);
  assert.equal(fr.getOperation(Number(holder.corporationID), oldToken).status, "returned");
  assert.equal(fr.getOperation(Number(holder.corporationID), newToken).status, "issued");
  assert.equal(snap(), before, "heal: same items returned and re-issued, station stock net zero");
  assert.equal(warns.filter(l => l.includes("Mining refit")).length, 1, "no warn on the healing pass");
});
