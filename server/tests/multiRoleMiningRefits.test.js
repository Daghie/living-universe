"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createMiningRefits } = require("../src/_secondary/multiRoleMiningRefits");
const { grantMiningKits } = require("../src/_secondary/multiRoleMiningKits");
const { reserveItems } = require("../src/_secondary/multiRoleMiningFits");

function fixture({ legacy = false } = {}) {
  const stored = new Map();
  const ledger = { deployments: null };
  let checkpoint = () => true, durable, healthy = true, lateCommit = false;
  const state = { actors: {}, flights: {}, miningKitMigration: { revision: 1, actorIDs: ["a", "b", "support"] } };
  for (const id of state.miningKitMigration.actorIDs) {
    const support = id === "support";
    const pointers = Object.fromEntries(["ore", "ice", "gas"].map(family => [family,
      { doctrineID: `${id}:${family}`, profileID: `${id}:${family}`, shipTypeID: support ? 20 : 10 }]));
    state.actors[id] = { actorID: id, role: support ? "mining_support" : "miner", flightID: "wing",
      corporationID: 42, factionID: 500001, homeStationID: 100, stockLocationStationID: 100,
      skillTier: "competent", miningFits: pointers, miningFitRole: "ore", ...pointers.ore,
      stockGeneration: 0, stockReservationID: `${id}:0:${pointers.ore.doctrineID}`, stockDrawn: true };
    if (legacy && id === "a") Object.assign(state.actors[id], { shipTypeID: 9,
      doctrineID: "legacy:ore", profileID: "legacy:ore", stockReservationID: "a:0:legacy:ore" });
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
        const result = checkpoint(); if (result || lateCommit) durable = structuredClone(state); return result;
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
  return { state, ledger, resolveFit, grant, restart, balances, get refits() { return refits; },
    checkpoint: fn => { checkpoint = fn; }, healthy: value => { healthy = value; }, lateCommit: value => { lateCommit = value; }, wing: () => state.flights.wing };
}

test("one kit per supported trade, exactly once across restart; two ore hull spares stay intact", () => {
  const f = fixture(); assert.equal(f.grant().kitsGranted, 4);
  const before = f.balances();
  assert.equal(before[10], 4); assert.equal(before[20], 2);
  assert.equal(before[102], 4); assert.equal(before[103], 4);
  f.restart(); assert.equal(f.grant().kitsGranted, 0); assert.deepEqual(f.balances(), before);
  assert.equal(f.refits.refitWing(f.wing(), "ice", 200).success, true);
  assert.equal(f.grant().kitsGranted, 0, "using the initial kit never grants it again");
  assert.equal(f.balances()[102], 0); assert.equal(f.balances()[10], 4);
  for (const actor of Object.values(f.state.actors)) assert.equal(actor.miningFitRole, "ice");
  assert.equal(f.refits.refitWing(f.wing(), "ore", 300).success, true);
  assert.equal(f.refits.refitWing(f.wing(), "gas", 400).success, true);
  assert.equal(f.refits.refitWing(f.wing(), "ore", 500).success, true);
  assert.deepEqual(f.balances(), before, "round trips conserve every item and hull");
  const reserve = reserveItems(f.state.actors.a, f.resolveFit);
  assert.equal(reserve.find(row => row.typeID === 10).quantity, 2);
  assert.equal(reserve.find(row => row.typeID === 102).quantity, 2);
});

test("a missing kit refuses the entire wing before any member or custody changes", () => {
  const f = fixture(); f.grant();
  const take = { corporationID: 42, stationID: 100, destinationStationID: 200,
    token: "other-user", items: [{ typeID: 102, quantity: 1 }] };
  assert.equal(f.ledger.deployments.transfer(take).success, true);
  const before = structuredClone(f.state), balances = f.balances();
  assert.equal(f.refits.refitWing(f.wing(), "ice", 200).errorMsg, "ICE_KIT_NOT_IN_STOCK");
  assert.deepEqual(f.state, before); assert.deepEqual(f.balances(), balances);
});

test("saved refit intent replays after stock committed but the actor checkpoint failed", () => {
  const f = fixture(); f.grant(); const before = f.balances();
  // Calls: #1 the intent save, #2 applyIntent's durable-intent fence (W89), #3 the projection save refused.
  let calls = 0; f.checkpoint(() => ++calls !== 3);
  assert.equal(f.refits.refitWing(f.wing(), "ice", 200).errorMsg, "MINING_REFIT_PROJECTION_PENDING");
  assert.equal(f.balances()[102], 0);
  f.restart(true); assert.equal(f.state.actors.a.miningFitRole, "ore");
  f.checkpoint(() => true);
  assert.equal(f.refits.applyIntent(f.wing(), 201).success, true);
  assert.equal(f.wing().miningRefitIntent, undefined);
  assert.equal(f.state.actors.support.miningFitRole, "ice");
  f.restart(); assert.equal(f.refits.refitWing(f.wing(), "ore", 300).success, true);
  assert.deepEqual(f.balances(), before);
});

test("an intent checkpoint refusal, damage, travel, or a different mission never exchanges equipment", () => {
  const f = fixture(); f.grant(); const before = f.balances();
  f.checkpoint(() => false);
  assert.equal(f.refits.refitWing(f.wing(), "ice", 200).errorMsg, "MINING_REFIT_INTENT_PENDING");
  assert.deepEqual(f.balances(), before);
  f.checkpoint(() => true); assert.equal(f.refits.applyIntent(f.wing(), 201).success, true);
  assert.equal(f.refits.refitWing(f.wing(), "ore", 202).success, true);
  f.healthy(false);
  assert.equal(f.refits.refitWing(f.wing(), "gas", 203).errorMsg, "MINING_REFIT_REPAIR_OR_REARM_REQUIRED");
  f.healthy(true);
  f.wing().phase = "virtual_transit";
  assert.equal(f.refits.refitWing(f.wing(), "gas", 300).success, false);
  f.wing().phase = "docked"; f.wing().missionID = "other";
  assert.equal(f.refits.refitWing(f.wing(), "gas", 300, "requested").success, false);
  f.state.actors.b.liveEntityID = 12;
  assert.equal(f.refits.check(Object.values(f.state.actors), 100, "gas").errorMsg, "MINING_REFIT_CUSTODY_BUSY");
});

test("an existing higher-tier hull changes only when finite stock supplies the barge; kits grant no hull", () => {
  const f = fixture({ legacy: true });
  assert.equal(f.grant().kitsGranted, 4);
  assert.equal(f.ledger.deployments.transfer({ corporationID: 42, stationID: 100,
    destinationStationID: 200, token: "move-barge-spares", items: [{ typeID: 10, quantity: 2 }] }).success, true);
  assert.equal(f.refits.refitWing(f.wing(), "ice", 200).errorMsg, "MINING_TIER_HULL_NOT_SUPPLIED");
  assert.equal(f.refits.refitWing(f.wing(), "ore", 201).errorMsg, "MINING_ORE_FIT_NOT_IN_STOCK");
  assert.equal(f.state.actors.a.shipTypeID, 9);
  f.ledger.deployments.credit({ corporationID: 42, stationID: 100, token: "factory-barge",
    authority: "manufacturing", items: [{ typeID: 10, quantity: 1 }] });
  assert.equal(f.refits.refitWing(f.wing(), "ore", 202).success, true);
  assert.equal(f.state.actors.a.shipTypeID, 10);
  assert.equal(f.state.actors.a.actorID, "a"); assert.equal(f.state.actors.a.corporationID, 42);
  assert.equal(f.balances()[10], 0); assert.equal(f.balances()[9], 3);
  assert.equal(f.refits.refitWing(f.wing(), "ice", 203).success, true);
  assert.equal(f.grant().kitsGranted, 0);
});

test("a replacement refits at its frozen clone home after its future home changes", () => {
  const f = fixture(); f.grant();
  const actor = f.state.actors.a;
  actor.homeStationID = 200;
  actor.capsuleerRecovery = { phase: "boarding", homeStationID: 100 };
  assert.equal(f.refits.refitPilot(actor, 100, "ice", 200).success, true);
  assert.equal(actor.miningFitRole, "ice");
  assert.equal(actor.stockLocationStationID, 100);
  assert.equal(actor.homeStationID, 200);
  actor.capsuleerRecovery.phase = "traveling";
  assert.equal(f.refits.refitPilot(actor, 100, "ore", 201).success, false);
});

test("F2b (R31): a projection checkpoint answered FALSE whose snapshot became durable late replays once after restart (balances, tokens, intent)", () => {
  // The bounded PENDING answer of F2b is a false while the worker may still commit that snapshot: restart then restores the LATE-durable state.
  const f = fixture(); f.grant(); const before = f.balances();
  let calls = 0; f.lateCommit(true);
  // #1 (intent) and #2 (applyIntent's durable-intent fence, W89) true; #3 (projection save) false, but its snapshot is durable
  f.checkpoint(() => ++calls !== 3);
  assert.equal(f.refits.refitWing(f.wing(), "ice", 200).errorMsg, "MINING_REFIT_PROJECTION_PENDING");
  assert.equal(f.balances()[102], 0, "the new fit was issued once");
  f.restart(true);
  assert.ok(f.wing().miningRefitIntent, "the late-durable snapshot still carries the intent");
  f.checkpoint(() => true); f.lateCommit(false);
  assert.equal(f.refits.applyIntent(f.wing(), 201).success, true, "the replay applies cleanly");
  assert.equal(f.wing().miningRefitIntent, undefined, "the intent is cleared");
  assert.equal(f.balances()[102], 0, "no second issue of the new tokens");
  assert.equal(f.state.actors.support.miningFitRole, "ice");
  f.restart(); assert.equal(f.refits.refitWing(f.wing(), "ore", 300).success, true);
  assert.deepEqual(f.balances(), before, "balances return to the start");
});
