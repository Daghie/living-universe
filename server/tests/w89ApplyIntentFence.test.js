"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createMiningRefits } = require("../src/_secondary/multiRoleMiningRefits");
const { grantMiningKits } = require("../src/_secondary/multiRoleMiningKits");

// W78-9 / W89 (VERDICT R31 N1): applyIntent must fence a retained in-memory
// intent before it moves stock. Fixture is the one in multiRoleMiningRefits.test.js.
function fixture() {
  const stored = new Map();
  const ledger = { deployments: null };
  let checkpoint = () => true, durable, healthy = true;
  const state = { actors: {}, flights: {}, miningKitMigration: { revision: 1, actorIDs: ["a", "b", "support"] } };
  for (const id of state.miningKitMigration.actorIDs) {
    const support = id === "support";
    const pointers = Object.fromEntries(["ore", "ice", "gas"].map(family => [family,
      { doctrineID: `${id}:${family}`, profileID: `${id}:${family}`, shipTypeID: support ? 20 : 10 }]));
    state.actors[id] = { actorID: id, role: support ? "mining_support" : "miner", flightID: "wing",
      corporationID: 42, factionID: 500001, homeStationID: 100, stockLocationStationID: 100,
      skillTier: "competent", miningFits: pointers, miningFitRole: "ore", ...pointers.ore,
      stockGeneration: 0, stockReservationID: `${id}:0:${pointers.ore.doctrineID}`, stockDrawn: true };
  }
  state.flights.wing = { flightID: "wing", family: "miner", actorIDs: Object.keys(state.actors), phase: "docked" };
  const resolveFit = actor => ({ shipTypeID: actor.shipTypeID, items: [
    { typeID: actor.shipTypeID, quantity: 1 }, { typeID: 30, quantity: 1 },
    ...actor.role === "mining_support" ? [] : [{ typeID: { ore: 101, ice: 102, gas: 103 }[actor.doctrineID.split(":").at(-1)], quantity: 2 }],
  ] });
  const stock = () => createDeploymentStock({ read: (key, fallback) => stored.get(key) || fallback,
    write: (key, row) => { stored.set(key, structuredClone(row)); return true; } });
  const create = () => {
    ledger.deployments = stock();
    return createMiningRefits({ ledger: () => ledger, resolveFit, actor: id => state.actors[id],
      flight: id => state.flights[id], actors: f => f.actorIDs.map(id => state.actors[id]), berth: () => 100,
      markActor() {}, markFlight() {}, checkpoint() {
        const result = checkpoint(); if (result) durable = structuredClone(state); return result;
      }, healthy: () => healthy, holdUnits: () => 0,
      isBoarding: actor => actor.capsuleerRecovery?.phase === "boarding" });
  };
  let refits = create();
  for (const actor of Object.values(state.actors)) {
    const items = resolveFit(actor).items;
    ledger.deployments.credit({ corporationID: 42, stationID: 100, token: `initial:${actor.actorID}`,
      items: items.map(item => ({ ...item, quantity: item.quantity * 3 })) });
    const fit = { corporationID: 42, stationID: 100, actorID: actor.actorID,
      shipTypeID: actor.shipTypeID, token: actor.stockReservationID, items };
    assert.equal(ledger.deployments.reserve(fit).success, true);
    assert.equal(ledger.deployments.issue(fit).success, true);
  }
  const grant = () => grantMiningKits({ state, actors: Object.values(state.actors), ledger, resolveFit, nowMs: 100 });
  const restart = (restore = false) => {
    if (restore) Object.assign(state, structuredClone(durable));
    refits = create();
  };
  const balances = () => ledger.deployments.get(42).bases[100];
  return { state, ledger, grant, restart, balances, get refits() { return refits; },
    checkpoint: fn => { checkpoint = fn; }, wing: () => state.flights.wing };
}

test("W89: crash after an intent is retained but before the stock move moves no stock; the replay after restart applies it exactly once", () => {
  const f = fixture(); f.grant();
  const before = f.balances();
  // A durable baseline: one full ice -> ore round trip (balances conserved).
  assert.equal(f.refits.refitWing(f.wing(), "ice", 200).success, true);
  assert.equal(f.refits.refitWing(f.wing(), "ore", 201).success, true);
  assert.deepEqual(f.balances(), before);

  // A gas intent is retained in memory while every save refuses: it is NOT durable.
  f.checkpoint(() => false);
  assert.equal(f.refits.refitWing(f.wing(), "gas", 202).errorMsg, "MINING_REFIT_INTENT_PENDING");
  assert.ok(f.wing().miningRefitIntent, "the refused intent is kept in memory");
  assert.deepEqual(f.balances(), before, "a refused intent save moves no stock");

  // A later event replays that retained intent: it must refuse until the intent is durable.
  assert.equal(f.refits.applyIntent(f.wing(), 203).errorMsg, "MINING_REFIT_INTENT_PENDING");
  assert.deepEqual(f.balances(), before, "applyIntent never moves stock for a non-durable intent");
  assert.ok(f.wing().miningRefitIntent, "the intent is still there to retry");

  // Crash after the intent was retained, before any stock move: the last durable state restores.
  f.restart(true);
  assert.equal(f.wing().miningRefitIntent, undefined, "the refused intent was never durable");
  assert.deepEqual(f.balances(), before, "no exchange survived the crash");

  // The replay after restart applies the exchange exactly once, and back conserves it.
  f.checkpoint(() => true);
  assert.equal(f.refits.refitWing(f.wing(), "gas", 204).success, true);
  assert.equal(f.balances()[103], 0, "the gas kit was issued exactly once");
  assert.equal(f.state.actors.a.shipTypeID, 10);
  assert.equal(f.refits.refitWing(f.wing(), "ore", 205).success, true);
  assert.deepEqual(f.balances(), before, "balances return to the start");
});
