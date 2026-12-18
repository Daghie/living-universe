"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const { createShipExchange } = require("../src/_secondary/manufacturerTransport/shipExchange");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

function fixture() {
  const employer = employers.EMPLOYERS[0], stored = new Map();
  let state = { actorID: "m", role: "manufacturer", corporationID: employer.corporationID,
    factionID: employer.factionID, flightID: "f", shipTypeID: 10, doctrineID: "badger",
    stockDrawn: true, stockGeneration: 0, stockReservationID: "old", skillTier: "competent" };
  const oldItems = [{ typeID: 10, quantity: 1 }, { typeID: 20, quantity: 2 }, { typeID: 30, quantity: 1 }];
  const newItems = [{ typeID: 11, quantity: 1 }, { typeID: 20, quantity: 4 }, { typeID: 31, quantity: 3 }];
  let durable = structuredClone(state), checkpoint = () => true, busy = false, refuseFlush = false;
  const ledger = {};
  function create() {
    ledger.factionResources = createFactionResources({ read: (id, fallback) => stored.get(id) || fallback,
      write: (id, value) => { stored.set(id, structuredClone(value)); return true; },
      remove: id => stored.delete(id), flush: () => { if (refuseFlush) throw Error("injected-flush"); },
      authorize: () => true });
    ledger.deployments = createDeploymentStock({ read: (id, fallback) => stored.get(id) || fallback,
      write: (id, value) => { stored.set(id, structuredClone(value)); return true; },
      faction: require("../src/space/npc/ambientTraffic/livingFactionDeployment").createFactionDeployment(
        ledger.factionResources, { active: () => true }) });
    const resolveFit = actor => ({ items: actor.doctrineID === "badger" ? oldItems : newItems });
    const supply = createDeploymentSupply({ getLedger: () => ledger, resolveFit, markActorDirty() {}, getSkillTier: () => "entry" });
    return createShipExchange({ ledger: () => ledger, selected: actor => ({ next: { ...actor, shipTypeID: 11, doctrineID: "magnate" } }),
      assign: actor => { actor.shipTypeID = 11; actor.doctrineID = "magnate"; }, resolveFit,
      describeReturn: supply.describeReturn, berth: () => 100, mark() {}, busy: () => busy,
      checkpoint() { const ok = checkpoint(); if (ok) durable = structuredClone(state); return ok; } });
  }
  let exchange = create();
  ledger.deployments.credit({ corporationID: state.corporationID, stationID: 100, token: "initial",
    items: oldItems.map(row => ({ ...row, quantity: row.quantity * 3 })) });
  const draw = { corporationID: state.corporationID, actorID: state.actorID, shipTypeID: 10,
    stationID: 100, token: "old", items: oldItems };
  assert.equal(ledger.deployments.reserve(draw).success, true);
  assert.equal(ledger.deployments.issue(draw).success, true);
  return { get actor() { return state; }, get exchange() { return exchange; }, ledger,
    restart() { state = structuredClone(durable); exchange = create(); },
    checkpoint: fn => { checkpoint = fn; }, busy: value => { busy = value; },
    flush: value => { refuseFlush = value; },
    balance: typeID => ledger.factionResources.available(employer.factionID, typeID, 100) };
}

test("existing Badger and surviving fit return at the berth; one fitted frigate issue, no repeat after loss or restart", () => {
  const f = fixture();
  assert.equal(f.exchange.exchange(f.actor, 100).success, true);
  assert.equal(f.balance(10), 3);
  assert.equal(f.balance(20), 6);
  assert.equal(f.balance(30), 3);
  assert.equal(f.balance(11), 0);
  assert.equal(f.balance(31), 0);
  assert.equal(f.actor.shipTypeID, 11);
  assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, "old").status, "returned");
  const savedToken = f.actor.stockReservationID;
  f.restart();
  assert.equal(f.exchange.exchange(f.actor, 200).changed, false);
  assert.equal(f.actor.stockReservationID, savedToken);
  assert.equal(f.ledger.deployments.lose({ corporationID: f.actor.corporationID, token: savedToken,
    actorID: "m", nowMs: 201 }).success, true);
  f.actor.stockDrawn = false; f.actor.stockReservationID = null;
  assert.equal(f.exchange.exchange(f.actor, 202).changed, false);
  assert.equal(f.balance(11), 0, "upgrade receipt never replenishes a destroyed ship");
});

for (const boundary of [1, 2, 3]) test(`exchange restart at checkpoint ${boundary} never repeats its grant or old return`, () => {
  const f = fixture(); let count = 0;
  f.checkpoint(() => ++count !== boundary);
  assert.equal(f.exchange.exchange(f.actor, 100).success, false);
  if (boundary === 1) assert.equal(f.balance(10), 2, "failed intent changes no stock");
  f.restart(); f.checkpoint(() => true);
  assert.equal(f.exchange.exchange(f.actor, 101).success, true);
  assert.equal(f.actor.shipTypeID, 11);
  assert.equal(f.balance(10), 3); assert.equal(f.balance(20), 6); assert.equal(f.balance(31), 0);
  const token = f.actor.stockReservationID;
  f.restart(); assert.equal(f.exchange.exchange(f.actor, 102).changed, false);
  assert.equal(f.actor.stockReservationID, token);
});

test("busy or live hulls keep their custody; a grounded pilot changes its requested hull without a free replacement", () => {
  const f = fixture(); f.busy(true);
  assert.equal(f.exchange.exchange(f.actor, 100).errorMsg, "MANUFACTURER_EXCHANGE_BUSY");
  assert.equal(f.balance(10), 2);
  f.busy(false); f.actor.liveEntityID = 123;
  assert.equal(f.exchange.exchange(f.actor, 101).errorMsg, "MANUFACTURER_EXCHANGE_BUSY");
  f.actor.liveEntityID = 0;
  f.ledger.deployments.lose({ corporationID: f.actor.corporationID, token: "old", actorID: "m", nowMs: 102 });
  f.actor.stockReservationID = null; f.actor.stockDrawn = false;
  assert.equal(f.exchange.exchange(f.actor, 103).grounded, true);
  assert.equal(f.actor.awaitingStockShipTypeID, 11);
  assert.equal(f.balance(11), 0);
});
