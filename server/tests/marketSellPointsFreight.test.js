"use strict";
require("./helpers/testEnv")();

// MARKETS LANE D: sold goods travel to a pirate faction's low-sec sell point on the existing faction hauler job
// (outpost_freight: pickup custody, delivered credit, loss recovery), never teleported. Rows D13-D17.
// Scope: /srv/drive1/lu/internal-docs/MARKETS-SELLPOINTS-DESIGN-20261207.md.

const test = require("node:test");
const assert = require("node:assert/strict");
const side = require("../src/_secondary/factionMarkets/sideSurplusFreight");
const sellPoints = require("../src/_secondary/factionMarkets/sellPoints");
const { fixture, employer, NOW } = require("./helpers/factoryFreight");

const SIDE = 10, MAIN = 20, POINT = 50, TYPE = 34;
// The fixture access authorizes [10,20,30,40]: POINT is NOT one of the faction's own stations, so the sell-only
// allowance is what lets the trip reach it.
const fakeMain = { isMainStation: (id) => id !== SIDE, mainStationIDOf: (id) => (id === SIDE ? MAIN : id) };

function pointApi(enabled = true) {
  return sellPoints.createSellPoints({
    root: {},
    config: enabled ? { livingEconomyMarketSellPointsEnabled: true, livingEconomyStationTradingEnabled: true } : {},
    deps: { worldData: { getStationByID: (stationID) => ({ stationID }) },
      pick: (factionID) => (Number(factionID) === employer.factionID
        ? [{ stationID: POINT, systemID: 9, regionID: 8, security: 0.3, stationsInSystem: 3, jumps: 5 }] : []) },
    nowMs: NOW, markDirty: () => {},
  });
}

function world({ sellPoint = false } = {}) {
  const f = fixture(1);
  f.catalog.isMineralGood = (good) => good.category === "mineral";
  f.catalog.getGood = (typeID) => ({ typeID, name: `fx-${typeID}`, category: "combat_module", priceAnchor: 1e5,
    volume: 1, shipmentQuantity: 1000 });
  f.services.sideSurplus = { enabled: () => true, categories: () => ["finished"], mainStation: fakeMain,
    ...(sellPoint ? { sellPoints: () => pointApi() } : {}) };
  return f;
}

function offers(f) {
  return side.opportunities({ state: f.state, pool: f.pool, access: f.access, catalog: f.catalog,
    routePlanner: f.routePlanner, balances: f.pool.listBalances(), targets: new Map(), requirements: [],
    factoryBatches: [], categories: ["finished"],
    employers: require("../src/space/npc/ambientTraffic/factionProductionOwners"), mainStation: fakeMain,
    ...(f.services.sideSurplus.sellPoints ? { sellPoints: f.services.sideSurplus.sellPoints } : {}),
    isStationTransferSpec: () => false, classify: require("../src/_secondary/factionMarkets").classify,
    readyMineralStock: require("../src/_secondary/factionMarkets/eligibility").readyMineralStock,
    createBatchProtection: require("../src/_secondary/factoryBatchProtection").createFactoryBatchProtection,
    reportFailure: (_stage, _item, error) => { throw error; }, nowMs: NOW, deferMs: 0 });
}

test("D13 off: the offer goes to the system's main station as before", () => {
  const f = world(); f.credit(SIDE, TYPE, 100);
  const rows = offers(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].destinationStation.stationID, MAIN);
  assert.equal(rows[0].sideSurplus, true);
  assert.equal(rows[0].sourceStation.stationID, SIDE);
});

test("D14 on: stock already at the home main station is offered to the sell point", () => {
  const f = world({ sellPoint: true }); f.credit(MAIN, TYPE, 100);
  const rows = offers(f);
  assert.equal(rows.length, 1, "a home main-station row is not skipped while a sell point differs from it");
  assert.equal(rows[0].destinationStation.stationID, POINT);
  assert.equal(rows[0].sideSurplus, true);
  assert.equal(rows[0].sourceStation.stationID, MAIN);
});

// A real custody trip SIDE -> POINT, exactly the freight path's steps: transfer (in-transit + debit at the source),
// then settleTransfer delivered (credit at the destination). The sell-only destination hook is what allows the point;
// without it the same trip is refused before any stock moves.
function trip(quantity = 100) {
  return { corporationID: employer.corporationID, stationID: SIDE, destinationStationID: POINT,
    token: "d-seed:1", items: [{ typeID: TYPE, quantity }], authority: "outpost-logistics" };
}

test("D15 on: a row already at the sell point is not hauled again", () => {
  const f = world({ sellPoint: true }); f.credit(SIDE, TYPE, 100);
  f.pool.setSellPointDestination((_corporationID, stationID) => Number(stationID) === POINT);
  const details = trip();
  assert.equal(f.pool.transfer(details).status, "in-transit");
  assert.equal(f.pool.settleTransfer({ ...details, delivered: true }).success, true);
  assert.equal(f.pool.available(employer.factionID, TYPE, POINT), 100, "delivered custody really sits at the point");
  assert.deepEqual(offers(f), []);
});

test("D15b custody: delivery at the sell point is refused without the sell-only hook and allowed with it", () => {
  const f = world({ sellPoint: true }); f.credit(SIDE, TYPE, 100);
  const details = trip();
  assert.throws(() => f.pool.transfer(details), /FACTION_BASE_UNAUTHORIZED/);
  assert.equal(f.pool.available(employer.factionID, TYPE, SIDE), 100, "a refused trip moves nothing");
  f.pool.setSellPointDestination((_corporationID, stationID) => Number(stationID) === POINT);
  assert.equal(f.pool.transfer(details).status, "in-transit");
  assert.equal(f.pool.available(employer.factionID, TYPE, SIDE), 0, "pickup custody debit");
  assert.equal(f.pool.settleTransfer({ ...details, delivered: true }).success, true);
  assert.equal(f.pool.available(employer.factionID, TYPE, POINT), 100, "delivered credit, no mint");
});

test("D16 on: the sell point is a listing address for this trip even though the faction does not own it", () => {
  const f = world({ sellPoint: true }); f.credit(SIDE, TYPE, 100);
  assert.equal(f.access.authorizeTransport(employer, POINT), false, "the fixture does not authorize the point");
  const rows = offers(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].destinationStation.stationID, POINT);
});

test("D17 on: a side station's surplus rides straight to the sell point, not via the system main", () => {
  const f = world({ sellPoint: true }); f.credit(SIDE, TYPE, 100);
  const rows = offers(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceStation.stationID, SIDE);
  assert.equal(rows[0].destinationStation.stationID, POINT);
  assert.notEqual(rows[0].destinationStation.stationID, MAIN);
});

test("D18 on: a blocked source still refuses the offer (sell points never widen the source rule)", () => {
  const f = world({ sellPoint: true }); f.credit(SIDE, TYPE, 100);
  const real = f.access.authorizeTransport;
  f.access.authorizeTransport = (owner, stationID) => stationID !== SIDE && real(owner, stationID);
  assert.deepEqual(offers(f), []);
});
