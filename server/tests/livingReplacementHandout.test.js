"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");

function scene(hull = 621) {
  const rows = new Map();
  const actors = {};
  const requests = [];
  let requestRows = null, delivery = 0;
  const items = [{ typeID: hull, quantity: 1 }, { typeID: 100, quantity: 5 }];
  const ledger = { deployments: createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, value) => { rows.set(key, structuredClone(value)); return true; },
  }) };
  const pilot = (id, age) => {
    const actor = actors[id] = { actorID: id, corporationID: 42, homeStationID: 10,
      shipTypeID: hull, doctrineID: "test", skillTier: "entry", stockGeneration: 1,
      awaitingStockShipTypeID: hull, stockDrawn: false };
    requestRows = null;
    requests.push({ demandID: `request-${id}`, actorID: id, corporationID: 42,
      shipTypeID: hull, stationID: 10, createdAtMs: age, status: "pending", requirements: items });
    return actor;
  };
  const supply = createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => ({ items }), getSkillTier: () => "entry", markActorDirty() {},
    replacementRequests: () => requestRows ||= requests.slice(), getActor: id => actors[id] });
  const deliver = () => ledger.deployments.credit({ corporationID: 42, stationID: 10,
    token: `one-fit:${delivery++}`, items });
  return { ledger, supply, actors, requests, items, pilot, deliver };
}

test("a younger pilot cannot board the only complete fit before the oldest replacement request", () => {
  const s = scene();
  const younger = s.pilot("pilot-1", 200), older = s.pilot("pilot-9", 100);
  s.deliver();
  assert.equal(s.supply.draw(younger, younger.shipTypeID), "refused");
  assert.equal(s.supply.draw(older, older.shipTypeID), "drawn");
  assert.equal(s.supply.draw(younger, younger.shipTypeID), "refused");
});

for (const hull of [587, 621, 24698, 11993, 1944, 17478, 17738]) {
  test(`hull ${hull}: reservations and boarding both obey request age`, () => {
    const s = scene(hull), young = s.pilot("a", 200), old = s.pilot("z", 100);
    s.deliver();
    assert.equal(s.supply.reserveFit(young, hull).status, "refused");
    assert.equal(s.supply.reserveFit(old, hull).status, "reserved");
    assert.equal(s.supply.draw(old, hull), "drawn");
    assert.equal(s.supply.draw(young, hull), "refused");
  });
}

test("a repeat loss takes its new request's place instead of its old fulfilled request's age", () => {
  const s = scene(), repeat = s.pilot("a", 10), waiting = s.pilot("z", 100);
  s.requests[0].status = "fulfilled";
  s.requests[0].pilotIssuedToken = "a:1:test";
  s.requests.push({ ...s.requests[0], demandID: "repeat-loss", createdAtMs: 200,
    status: "pending", pilotIssuedToken: undefined });
  repeat.stockGeneration = 2;
  s.deliver();
  assert.equal(s.supply.draw(repeat, repeat.shipTypeID), "refused");
  assert.equal(s.supply.draw(waiting, waiting.shipTypeID), "drawn");
});

test("station and complete-fit boundaries do not hold a usable ship for an ineligible older request", () => {
  const s = scene(), old = s.pilot("z", 100), young = s.pilot("a", 200);
  s.requests[0].stationID = 11;
  s.deliver();
  assert.equal(s.supply.draw(young, young.shipTypeID), "drawn", "a request at a different station does not block");
  const t = scene(), incomplete = t.pilot("z", 100), ready = t.pilot("a", 200);
  t.requests[0].requirements = [...t.items, { typeID: 999, quantity: 1 }];
  t.deliver();
  assert.equal(t.supply.draw(ready, ready.shipTypeID), "drawn", "an older incomplete fit cannot hold a complete different fit");
  assert.equal(incomplete.stockDrawn, false);
  assert.equal(old.stockDrawn, false);
});

test("an existing reservation and an interrupted issue finish the same token across replay", () => {
  const s = scene(), p = s.pilot("a", 200);
  s.deliver();
  const held = s.supply.reserveFit(p, p.shipTypeID);
  assert.equal(held.status, "reserved");
  s.pilot("z", 100); // an older saved request appears after reservation recovery
  assert.equal(s.supply.draw(p, p.shipTypeID), "drawn");
  p.stockDrawn = false; p.stockReservationID = null;
  assert.equal(s.supply.draw(p, p.shipTypeID), "drawn");
  assert.equal(p.stockReservationID, held.token);
  assert.equal(s.ledger.deployments.get(42).hulls[p.shipTypeID].issued, 1);
});

test("a pilot without a replacement request cannot take a fit before an older waiting request", () => {
  const s = scene(), old = s.pilot("z", 100);
  const fresh = { ...old, actorID: "new" };
  s.deliver();
  assert.equal(s.supply.draw(fresh, fresh.shipTypeID), "refused");
  assert.equal(s.supply.draw(old, old.shipTypeID), "drawn");
});

const handout = require("../src/_secondary/replacementHandout");
const settlement = require("../src/space/npc/ambientTraffic/livingDeploymentSettlement");
function plan(s) {
  return handout.coverage(handout.indexRequests(s.requests), {
    actor: id => s.actors[id], ledger: s.ledger,
  });
}
function credit(s, demand) {
  Object.assign(demand, { status: "fulfilled", fulfilledQuantities:
    Object.fromEntries(s.items.map(item => [item.typeID, item.quantity])) });
  return settlement.creditDemand(s.ledger, demand, 300);
}

test("a younger credited request reopens under the same identity when the older requester gets its package", () => {
  const s = scene(), old = s.pilot("z", 100), young = s.pilot("a", 200);
  const demand = s.requests[1];
  assert.equal(credit(s, demand), true);
  assert.equal(s.supply.draw(old, old.shipTypeID), "drawn");
  assert.equal(handout.reopenUncovered(plan(s), 400), 1);
  assert.equal(demand.status, "pending");
  assert.equal(demand.createdAtMs, 200, "reopening keeps its original queue age");
  assert.equal(demand.stockCreditedAtMs, 0);
  assert.equal(demand.stockCreditRevision, 1);
  assert.deepEqual(demand.fulfilledQuantities, {});
  assert.equal(handout.reopenUncovered(plan(s), 500), 0);
  assert.equal(s.requests.length, 2, "no new demand is created on retry");
  assert.equal(young.stockDrawn, false);
});

test("old saved credits keep their original replay token and restocks credit only once under a new token", () => {
  const s = scene(), old = s.pilot("z", 100), young = s.pilot("a", 200);
  const demand = s.requests[1];
  credit(s, demand);
  const saved = JSON.parse(JSON.stringify(demand));
  assert.equal(settlement.creditDemand(s.ledger, saved, 301), false);
  assert.equal(s.ledger.deployments.get(42).bases[10][young.shipTypeID], 1);
  s.supply.draw(old, old.shipTypeID);
  handout.reopenUncovered(plan(s), 400);
  credit(s, demand);
  const token = `replacement:${demand.demandID}:${demand.createdAtMs}:restock:1`;
  assert.ok(s.ledger.deployments.getIssue(42, token));
  assert.equal(settlement.creditDemand(s.ledger, demand, 500), false);
  assert.equal(s.ledger.deployments.get(42).bases[10][young.shipTypeID], 1);
});

test("a crash after credit but before the demand stamp replays one package", () => {
  const s = scene(), p = s.pilot("a", 200), demand = s.requests[0];
  Object.assign(demand, { status: "fulfilled", stockCreditRevision: 1,
    fulfilledQuantities: Object.fromEntries(s.items.map(item => [item.typeID, item.quantity])) });
  const original = s.ledger.deployments.credit;
  s.ledger.deployments.credit = details => { original(details); throw Error("CRASH_AFTER_CREDIT"); };
  assert.throws(() => settlement.creditDemand(s.ledger, demand, 300), /CRASH_AFTER_CREDIT/);
  s.ledger.deployments.credit = original;
  assert.equal(settlement.creditDemand(s.ledger, demand, 400), true);
  assert.equal(s.ledger.deployments.get(42).bases[10][p.shipTypeID], 1);
});

test("coverage counts one delivered fit once and excludes it from younger factory staging", () => {
  const s = scene();
  s.pilot("z", 100); s.pilot("a", 200);
  credit(s, s.requests[1]);
  const c = plan(s);
  assert.deepEqual([...c.covered], [s.requests[0].demandID]);
  assert.equal(handout.reopenUncovered(c, 400), 1);
  const reader = handout.stockReader(() => ({ quantity: 1, corporationID: 42 }), c.all);
  assert.equal(reader(null, 10, 621, 42).quantity, 0);
  assert.equal(s.ledger.deployments.get(42).bases[10][621], 1, "coverage never reserves or debits the shared pool");
});

test("rearming a surviving ship cannot strip the modules from an older waiting pilot's complete fit", () => {
  const s = scene(), survivor = s.pilot("survivor", 10);
  s.deliver(); assert.equal(s.supply.draw(survivor, 621), "drawn");
  s.requests[0].pilotIssuedToken = survivor.stockReservationID;
  const old = s.pilot("waiting", 100);
  s.deliver();
  survivor.shipEquipment = { snapshotID: "spent", modules: [], charges: [{ typeID: 100, quantity: 4 }] };
  assert.equal(s.supply.recover(survivor, 10, 300), false);
  assert.equal(s.ledger.deployments.get(42).bases[10][100], 5);
  assert.equal(s.supply.draw(old, 621), "drawn");
  s.ledger.deployments.credit({ corporationID: 42, stationID: 10, token: "ammo", items: [{ typeID: 100, quantity: 1 }] });
  assert.equal(s.supply.recover(survivor, 10, 400), true);
  assert.equal(s.ledger.deployments.get(42).bases[10][100], 0);
  // A crash before the actor snapshot was cleared must replay the same rearm.
  survivor.shipEquipment = { snapshotID: "spent", modules: [], charges: [{ typeID: 100, quantity: 4 }] };
  s.pilot("older-after-restart", 50); s.deliver();
  assert.equal(s.supply.recover(survivor, 10, 500), true);
  assert.equal(s.ledger.deployments.get(42).bases[10][100], 5, "replay does not spend the older request's modules");
});

test("repeated draws build one request index and inspect only the relevant hull group", () => {
  const s = scene();
  s.pilot("old", 100); const young = s.pilot("young", 200);
  let read = 0;
  for (let i = 0; i < 5000; i++) s.requests.push({ demandID: `other-${i}`, actorID: `other-${i}`,
    corporationID: 42, shipTypeID: 999, status: "pending", createdAtMs: 1,
    get requirements() { read++; return [{ typeID: 999, quantity: 1 }]; } });
  s.deliver();
  for (let i = 0; i < 100; i++) assert.equal(s.supply.draw(young, 621), "refused");
  assert.equal(read, 5000, "unrelated request manifests are read once, not once per draw");
});

test("an old saved credited demand with its bill archived still queues, reopens, and preserves its already counted value", () => {
  const s = scene(), old = s.pilot("z", 100), young = s.pilot("a", 200);
  const demand = s.requests[1];
  credit(s, demand);
  delete demand.requirements;
  delete demand.adjustmentNamespaceVersion;
  demand.archivedAtMs = 350;
  assert.equal(s.supply.draw(young, 621), "refused");
  assert.equal(s.supply.draw(old, 621), "drawn");
  assert.equal(handout.reopenUncovered(plan(s), 400), 1);
  assert.deepEqual(demand.requirements.map(({ typeID, quantity }) => ({ typeID, quantity })).sort((a, b) => a.typeID - b.typeID),
    s.items.slice().sort((a, b) => a.typeID - b.typeID));
  assert.equal(demand.archivedAtMs, undefined);
  assert.equal(demand.fulfillmentValueAccountingAtMs, 300);
  assert.equal(demand.adjustmentNamespaceVersion, 2);
});

test("a pilot recovering its primary hull from a finite fallback keeps its original request's place", () => {
  const s = scene(), old = s.pilot("z", 100), young = s.pilot("a", 200);
  Object.assign(old, { shipTypeID: 587, primaryShipTypeID: 621, primaryDoctrineID: "test",
    awaitingStockShipTypeID: 0, stockDrawn: true, stockReservationID: "fallback" });
  credit(s, s.requests[1]);
  assert.equal(s.supply.draw(young, 621), "refused");
  assert.deepEqual([...plan(s).covered], [s.requests[0].demandID]);
  assert.equal(s.supply.draw(old, 621), "drawn");
  assert.equal(handout.reopenUncovered(plan(s), 400), 1);
  assert.equal(s.requests[1].status, "pending");
});

test("pilots of different employers share faction queue order, while another faction keeps its own stock", () => {
  const requests = [{ actorID: "old", demandID: "old", corporationID: 43, shipTypeID: 621,
    stationID: 10, status: "pending", createdAtMs: 100, requirements: [{ typeID: 621, quantity: 1 }] }];
  const actors = { old: { actorID: "old", corporationID: 43, shipTypeID: 621, stockDrawn: false } };
  const employer = id => ({ factionID: Number(id) === 44 ? 2 : 1 });
  const ledger = { deployments: { getIssue: () => null }, factionResources: { available: () => 1 } };
  const index = handout.indexRequests(requests, employer);
  const details = { token: "new", shipTypeID: 621, stationID: 10 };
  assert.equal(handout.mayDraw(index, { actorID: "young", corporationID: 42 }, details,
    { actor: id => actors[id], ledger, employer }), false);
  assert.equal(handout.mayDraw(index, { actorID: "foreign", corporationID: 44 }, details,
    { actor: id => actors[id], ledger, employer }), true);
});
