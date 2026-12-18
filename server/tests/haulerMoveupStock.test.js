"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createDeploymentStock, normalizeItems } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const loadout = require("../src/space/npc/governance/actorLoadout");
const condition = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const { createHaulerMoveup } = require("../src/_secondary/haulerMoveup");

function fixture({ snapshot = false } = {}) {
  const rows = new Map(), ledger = {};
  let actor = { actorID: "pilot", flightID: "wing", corporationID: 42, factionID: 500001,
    role: "hauler", homeStationID: 100, stockLocationStationID: 200, haulerMixVersion: 1,
    doctrineID: "small", haulerSmallDoctrineID: "small", shipTypeID: 101, primaryDoctrineID: "large",
    primaryProfileID: "large", primaryShipTypeID: 102, primaryDroneBay: [], primaryEquipmentBand: "standard",
    stockGeneration: 0, stockReservationID: "pilot:0:small", stockDrawn: true,
    droneBay: [{ typeID: 401, quantity: 2 }] };
  const flight = { phase: "docked", actorIDs: [actor.actorID] };
  const small = [{ typeID: 101, quantity: 1 }, { typeID: 201, quantity: 2 }, { typeID: 301, quantity: 10 }, { typeID: 401, quantity: 2 }];
  const large = [{ typeID: 102, quantity: 1 }, { typeID: 202, quantity: 3 }, { typeID: 302, quantity: 20 }];
  const resolveFit = row => ({ items: row.shipTypeID === 101 ? small : large });
  let checkpoint = () => true, durable, cargo = false, blocked = false, logs = 0, warnings = 0, pendingAnswer = false; const warnReasons = [];
  function create() {
    ledger.deployments = createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
      write: (key, value) => { rows.set(key, structuredClone(value)); return true; } });
    const supply = createDeploymentSupply({ getLedger: () => ledger, resolveFit, getSkillTier: () => "", markActorDirty() {} });
    return createHaulerMoveup({ loadout, condition, normalizeItems, ledger: () => ledger, resolveFit, describeReturn: supply.describeReturn,
      flight: () => flight, berth: () => 200, blocked: () => blocked, hasCargo: () => cargo,
      mark() {}, moved() { logs++; }, warn(_actor, reason) { warnings++; warnReasons.push(reason); }, checkpointPending: () => pendingAnswer, checkpoint() {
        const result = checkpoint(); if (result) durable = structuredClone(actor); return result;
      } });
  }
  let owner = create();
  ledger.deployments.credit({ corporationID: 42, stationID: 100, token: "starter", items: small });
  const details = { corporationID: 42, stationID: 100, actorID: actor.actorID, token: actor.stockReservationID, shipTypeID: 101, items: small };
  assert.equal(ledger.deployments.reserve(details).success, true); assert.equal(ledger.deployments.issue(details).success, true);
  if (snapshot) {
    actor.shipCondition = { damage: 0, armorDamage: 0 };
    actor.shipEquipment = { snapshotID: "seen", modules: [{ typeID: 201, flagID: 27, moduleState: {} }],
      charges: [{ typeID: 301, quantity: 3, flagID: 27 }] };
    actor.remainingDroneBay = [{ typeID: 401, quantity: 1 }];
  }
  return { ledger, flight, large, small, get actor() { return actor; }, get owner() { return owner; },
    checkpoint: fn => { checkpoint = fn; }, cargo: value => { cargo = value; }, blocked: value => { blocked = value; },
    get warnReasons() { return warnReasons; }, pendingAnswer: value => { pendingAnswer = value; }, get logs() { return logs; }, get warnings() { return warnings; }, balances: () => ledger.deployments.get(42).bases,
    save() { durable = structuredClone(actor); },
    supply: (items = large) => ledger.deployments.credit({ corporationID: 42, stationID: 200, token: "built", items }),
    restart() { actor = structuredClone(durable); owner = create(); } };
}

for (const snapshot of [false, true]) test(`a full waiting fit exchanges an undamaged ${snapshot ? "previously materialized" : "virtual"} hauler at its actual berth`, () => {
  const f = fixture({ snapshot });
  assert.equal(f.owner.recover(f.actor), false); f.supply();
  const oldToken = f.actor.stockReservationID;
  assert.equal(f.owner.recover(f.actor), true); assert.equal(f.actor.shipTypeID, 102);
  assert.equal(f.actor.primaryDoctrineID, null); assert.equal(f.actor.shipEquipment, null);
  const old = f.ledger.deployments.getIssue(42, oldToken);
  assert.equal(old.status, "returned"); assert.equal(old.returnSettlement.stationID, 200);
  const expected = snapshot ? [{ typeID: 101, quantity: 1 }, { typeID: 201, quantity: 1 }, { typeID: 301, quantity: 3 }, { typeID: 401, quantity: 1 }] : f.small;
  assert.deepEqual(old.returnSettlement.items, expected);
  assert.deepEqual(Object.entries(f.balances()[200]).filter(([, qty]) => qty > 0).map(([typeID, quantity]) => ({ typeID: Number(typeID), quantity })), expected,
    "the only available stock is exactly the returned hull, surviving modules, remaining charges and drones");
  assert.deepEqual(f.ledger.deployments.getIssue(42, f.actor.stockReservationID).items, f.large);
  assert.equal(f.owner.recover(f.actor), false); assert.equal(f.logs, 1);
});

for (const damage of ["hull", "armor", "module"]) test(`${damage} damage leaves the small ship and all stock untouched`, () => {
  const f = fixture({ snapshot: true }); f.supply();
  if (damage === "module") f.actor.shipEquipment.modules[0].moduleState.damage = 1;
  else f.actor.shipCondition[damage === "hull" ? "damage" : "armorDamage"] = 1;
  const before = structuredClone(f.actor), balances = f.balances();
  assert.equal(f.owner.recover(f.actor), false); assert.deepEqual(f.actor, before); assert.deepEqual(f.balances(), balances);
});

test("a hull without its full equipment cannot use the small ship's return to complete the bigger fit", () => {
  const f = fixture(); f.supply(f.large.slice(0, 1));
  const before = f.balances(), token = f.actor.stockReservationID;
  assert.equal(f.owner.recover(f.actor), false); assert.deepEqual(f.balances(), before); assert.equal(f.actor.stockReservationID, token);
});

for (const restriction of ["space", "cargo", "physical", "pinned", "retiring", "fetching", "capsule"]) test(`${restriction} custody prevents a swap`, () => {
  const f = fixture(); f.supply();
  if (restriction === "space") f.flight.phase = "virtual_travel";
  if (restriction === "cargo") f.cargo(true);
  if (restriction === "physical") f.actor.liveEntityID = 900;
  if (restriction === "pinned") f.blocked(true);
  if (restriction === "retiring") f.actor.retirementOperationID = "retiring";
  if (restriction === "fetching") f.actor.fetch = {};
  if (restriction === "capsule") f.actor.capsuleerRecovery = {};
  assert.equal(f.owner.recover(f.actor), false); assert.equal(f.actor.shipTypeID, 101);
});

for (const failAt of [1, 2, 3]) test(`checkpoint ${failAt} refusal replays the same exchange once after restart`, () => {
  const f = fixture({ snapshot: true }); f.supply();
  let calls = 0; f.checkpoint(() => ++calls !== failAt);
  assert.equal(f.owner.recover(f.actor, 100), false);
  const balances = f.balances();
  if (failAt !== 1) f.restart();
  f.checkpoint(() => true);
  assert.equal(f.owner.recover(f.actor, 101), true);
  if (failAt !== 1) assert.deepEqual(f.balances(), balances, "stock committed before restart is replayed, never credited again");
  assert.equal(f.actor.shipTypeID, 102); assert.equal(f.actor.haulerMoveupIntent, undefined);
  assert.equal(f.owner.recover(f.actor, 102), false);
});

test("repeated refusal to save the intent never changes stock on an in-memory retry", () => {
  const f = fixture(); f.supply();
  const before = f.balances(), token = f.actor.stockReservationID;
  f.checkpoint(() => false);
  assert.equal(f.owner.recover(f.actor, 100), false);
  assert.equal(f.owner.recover(f.actor, 101), false);
  assert.deepEqual(f.balances(), before);
  assert.equal(f.ledger.deployments.getIssue(42, token).status, "issued");
  f.checkpoint(() => true);
  assert.equal(f.owner.recover(f.actor, 102), true);
});

function stageIntent(f) {
  let intent;
  f.checkpoint(() => {
    if (f.actor.haulerMoveupIntent) intent = structuredClone(f.actor.haulerMoveupIntent);
    return false;
  });
  assert.equal(f.owner.recover(f.actor, 100), false);
  assert.ok(intent, "capture the real saved-intent shape before any stock mutation");
  f.actor.haulerMoveupIntent = intent;
  f.checkpoint(() => true); f.save();
  return intent;
}

for (const failure of ["fit taken", "pilot token changed", "corporation changed", "save refused"]) {
  test(`an uncommitted intent is abandoned when ${failure}, preserving the small ship and every stock unit`, () => {
    const f = fixture(); f.supply(); const intent = stageIntent(f);
    if (failure === "fit taken") assert.equal(f.ledger.deployments.transfer({ corporationID: 42,
      stationID: 200, destinationStationID: 300, token: "other-shipment", items: f.large }).success, true);
    if (failure === "pilot token changed") f.actor.stockReservationID = "a-different-live-pointer";
    if (failure === "corporation changed") f.actor.corporationID = 43;
    f.save(); f.restart();
    if (failure === "save refused") f.checkpoint(() => false);
    const before = f.balances(), warnings = f.warnings;
    assert.equal(f.owner.apply(f.actor, 200).status, "abandoned");
    assert.equal(f.actor.haulerMoveupIntent, undefined); assert.equal(f.actor.shipTypeID, 101);
    assert.equal(f.ledger.deployments.getIssue(42, intent.oldToken).status, "issued");
    assert.deepEqual(f.balances(), before); assert.equal(f.warnings, warnings + 1);
    assert.equal(f.owner.apply(f.actor, 201).status, "complete");
    assert.equal(f.warnings, warnings + 1, "a cleared dead intent cannot warn or ground the crew again");
  });
}

test("a partially reserved bigger fit finishes by replay even though no copy remains available", () => {
  const f = fixture(); f.supply(); const intent = stageIntent(f);
  assert.equal(f.ledger.deployments.reserve({ corporationID: 42, stationID: 200,
    token: intent.newToken, actorID: f.actor.actorID, shipTypeID: 102, items: f.large }).success, true);
  f.restart(); f.checkpoint(() => false);
  assert.equal(f.owner.apply(f.actor, 200).status, "pending", "a consistent stock hold waits for its save without aborting the world");
  assert.ok(f.actor.haulerMoveupIntent); assert.equal(f.actor.shipTypeID, 101);
  f.checkpoint(() => true);
  assert.equal(f.owner.apply(f.actor, 201).status, "complete");
  assert.equal(f.actor.shipTypeID, 102); assert.equal(f.actor.haulerMoveupIntent, undefined);
  assert.equal(f.ledger.deployments.getIssue(42, intent.oldToken).status, "returned");
  assert.equal(f.ledger.deployments.getIssue(42, intent.newToken).status, "issued");
});

test("a conflicting active custody receipt is a proven ledger inconsistency", () => {
  const f = fixture(); f.supply(); const intent = stageIntent(f);
  assert.equal(f.ledger.deployments.reserve({ corporationID: 42, stationID: 200,
    token: intent.newToken, actorID: "another-pilot", shipTypeID: 102, items: f.large }).success, true);
  const before = f.balances();
  assert.equal(f.owner.apply(f.actor, 200).status, "inconsistent");
  assert.deepEqual(f.balances(), before); assert.equal(f.actor.shipTypeID, 101);
});

test("an uncommitted intent yields to another custody owner without touching stock", () => {
  const f = fixture(); f.supply(); stageIntent(f);
  f.blocked(true); const before = f.balances();
  assert.equal(f.owner.apply(f.actor, 200).status, "abandoned");
  assert.equal(f.actor.haulerMoveupIntent, undefined); assert.equal(f.actor.shipTypeID, 101);
  assert.deepEqual(f.balances(), before);
});

test("a committed fit waits for another custody owner to release the pilot before replay", () => {
  const f = fixture(); f.supply(); const intent = stageIntent(f);
  assert.equal(f.ledger.deployments.reserve({ corporationID: 42, stationID: 200,
    token: intent.newToken, actorID: f.actor.actorID, shipTypeID: 102, items: f.large }).success, true);
  f.blocked(true); const before = f.balances();
  assert.equal(f.owner.apply(f.actor, 200).status, "pending");
  assert.equal(f.actor.shipTypeID, 101); assert.deepEqual(f.balances(), before);
  f.blocked(false); assert.equal(f.owner.apply(f.actor, 201).status, "complete");
  assert.equal(f.actor.shipTypeID, 102);
});

test("replay returns current remaining items if the still-issued small ship spent equipment after the intent", () => {
  const f = fixture({ snapshot: true }); f.supply(); const intent = stageIntent(f);
  assert.equal(f.ledger.deployments.reserve({ corporationID: 42, stationID: 200,
    token: intent.newToken, actorID: f.actor.actorID, shipTypeID: 102, items: f.large }).success, true);
  f.actor.shipEquipment.charges[0].quantity = 1; f.actor.remainingDroneBay[0].quantity = 0;
  assert.equal(f.owner.apply(f.actor, 200).status, "complete");
  const items = f.ledger.deployments.getIssue(42, intent.oldToken).returnSettlement.items;
  assert.equal(items.find(row => row.typeID === 301).quantity, 1);
  assert.equal(items.find(row => row.typeID === 401), undefined);
  assert.equal(f.balances()[200][301], 1);
});

for (const partial of [false, true]) test(`a ${partial ? "partly committed" : "planned"} exchange cannot replay while the pilot is in space`, () => {
  const f = fixture(); f.supply(); const intent = stageIntent(f);
  if (partial) assert.equal(f.ledger.deployments.reserve({ corporationID: 42, stationID: 200,
    token: intent.newToken, actorID: f.actor.actorID, shipTypeID: 102, items: f.large }).success, true);
  f.flight.phase = "virtual_transit"; const before = f.balances();
  assert.equal(f.owner.apply(f.actor, 200).status, partial ? "pending" : "abandoned");
  assert.deepEqual(f.balances(), before); assert.equal(f.actor.shipTypeID, 101);
  if (partial) { f.flight.phase = "docked"; assert.equal(f.owner.apply(f.actor, 201).status, "complete"); }
});

test("a reserved bigger fit waits when the small ship becomes damaged after its intent", () => {
  const f = fixture({ snapshot: true }); f.supply(); const intent = stageIntent(f);
  assert.equal(f.ledger.deployments.reserve({ corporationID: 42, stationID: 200,
    token: intent.newToken, actorID: f.actor.actorID, shipTypeID: 102, items: f.large }).success, true);
  f.actor.shipCondition.damage = 1; const before = f.balances();
  assert.equal(f.owner.apply(f.actor, 200).status, "pending");
  assert.equal(f.actor.shipTypeID, 101); assert.deepEqual(f.balances(), before);
  f.actor.shipCondition.damage = 0;
  assert.equal(f.owner.apply(f.actor, 201).status, "complete");
});

test("finishing an already published exchange preserves later cargo, damage and remaining items", () => {
  const f = fixture(); f.supply(); let calls = 0; f.checkpoint(() => ++calls !== 3);
  assert.equal(f.owner.recover(f.actor, 100), false); assert.equal(f.actor.shipTypeID, 102);
  f.actor.shipCondition = { armorDamage: 1 };
  f.actor.shipEquipment = { modules: [], charges: [{ typeID: 302, quantity: 7 }] };
  f.flight.phase = "virtual_transit"; f.cargo(true); f.blocked(true); f.checkpoint(() => true);
  const before = f.balances();
  assert.equal(f.owner.recover(f.actor, 200), true);
  assert.equal(f.actor.haulerMoveupIntent, undefined); assert.equal(f.actor.shipEquipment.charges[0].quantity, 7);
  assert.equal(f.actor.shipCondition.armorDamage, 1); assert.equal(f.flight.phase, "virtual_transit");
  assert.deepEqual(f.balances(), before); assert.equal(f.logs, 1);
});

for (const disposition of ["lost", "returned"]) test(`a later ${disposition} bigger fit clears stale completed metadata without resurrecting a ship`, () => {
  const f = fixture(); f.supply(); let calls = 0; f.checkpoint(() => ++calls !== 3);
  assert.equal(f.owner.recover(f.actor, 100), false);
  const token = f.actor.stockReservationID;
  const details = { corporationID: 42, token, stationID: 200, actorID: f.actor.actorID, remainingItems: f.large };
  assert.equal((disposition === "lost" ? f.ledger.deployments.lose(details) : f.ledger.deployments.returnFit(details)).success, true);
  f.actor.stockDrawn = false; f.actor.stockReservationID = null; f.checkpoint(() => true);
  const before = f.balances();
  assert.equal(f.owner.apply(f.actor, 200).status, "abandoned");
  assert.equal(f.actor.haulerMoveupIntent, undefined); assert.equal(f.actor.stockDrawn, false);
  assert.deepEqual(f.balances(), before); assert.equal(f.ledger.deployments.getIssue(42, token).status, disposition);
});

// W2 (R31 29 Nov): the first intent fence is tri-state. A bounded PENDING keeps the intent (retry next tick); a real refusal still abandons.
test("W2: a bounded PENDING answer on the first intent save keeps the intent and applies the move-up exactly once on retry", () => {
  const f = fixture(); f.supply();
  const before = f.balances(), token = f.actor.stockReservationID;
  f.pendingAnswer(true); f.checkpoint(() => false);
  assert.equal(f.owner.recover(f.actor, 100), false);
  assert.ok(f.actor.haulerMoveupIntent, "the pending intent is kept for the next tick");
  assert.deepEqual(f.balances(), before, "nothing moved while the fence was pending");
  assert.equal(f.ledger.deployments.getIssue(42, token).status, "issued");
  assert.equal(f.owner.recover(f.actor, 101), false);
  assert.ok(f.actor.haulerMoveupIntent, "still kept on a second pending answer");
  assert.equal(f.warnReasons.some(r => /discarded exchange intent: intent save refused/.test(r)), false, "no discard line on a pending answer");
  f.pendingAnswer(false); f.checkpoint(() => true);
  assert.equal(f.owner.recover(f.actor, 102), true);
  assert.equal(f.actor.shipTypeID, 102); assert.equal(f.actor.haulerMoveupIntent, undefined);
  const after = f.balances();
  assert.equal(f.owner.recover(f.actor, 102), false);
  assert.deepEqual(f.balances(), after, "applied exactly once");
  assert.equal(f.logs, 1);
});

test("W2: a real refusal of the first intent save still abandons the uncommitted intent", () => {
  const f = fixture(); f.supply();
  f.pendingAnswer(false); f.checkpoint(() => false);
  assert.equal(f.owner.recover(f.actor, 100), false);
  assert.equal(f.actor.haulerMoveupIntent, undefined);
  assert.equal(f.warnReasons.some(r => /discarded exchange intent: intent save refused/.test(r)), true);
});
