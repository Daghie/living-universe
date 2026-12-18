"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";

function stockFixture() {
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const hull = itemTypeIDByName("Dramiel"), module = itemTypeIDByName("Damage Control I");
  const drone = itemTypeIDByName("Warrior I");
  const items = [{ typeID: hull, quantity: 1 }, { typeID: module, quantity: 1 }, { typeID: drone, quantity: 3 }];
  const rows = new Map();
  const stock = require(root + "livingDeploymentStock").createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    now: () => 100,
  });
  const actor = { actorID: "gun-pilot", corporationID: 42, factionID: 500011, homeStationID: 10,
    doctrineID: "regional_angels_piratestandard_1_v1", role: "escort", skillTier: "entry",
    shipTypeID: hull, droneBay: [{ typeID: drone, quantity: 3 }] };
  const supply = require(root + "livingDeploymentSupply").createDeploymentSupply({
    getLedger: () => ({ deployments: stock }), resolveFit: () => ({ items }),
    getSkillTier: () => "entry", markActorDirty() {}, requestSupply() {},
  });
  const credit = (token, delivered) => stock.credit({ corporationID: 42, stationID: 10, token, items: delivered });
  return { stock, actor, supply, items, hull, module, drone, credit };
}

test("U3: a drone shortage allows departure with issued drones only, and the next draw requests the full flight", { skip }, () => {
  const f = stockFixture();
  f.credit("hull-and-module", f.items.slice(0, 2));
  assert.equal(f.supply.draw(f.actor, f.hull, { nowMs: 100 }), "drawn", "only drones are short");
  assert.deepEqual(require(root + "livingDeploymentCondition").droneBay(f.actor), []);
  assert.equal(f.supply.canDepart([f.actor]), true);
  const issued = f.stock.getIssue(42, f.actor.stockReservationID);
  assert.deepEqual(issued.items, f.items.slice(0, 2).sort((a, b) => a.typeID - b.typeID));
  f.stock.returnFit({ corporationID: 42, stationID: 10, token: f.actor.stockReservationID,
    remainingItems: issued.items, nowMs: 200 });
  f.actor.stockDrawn = false;
  f.actor.stockReservationID = null;
  f.credit("drones-arrive", [{ typeID: f.drone, quantity: 3 }]);
  assert.equal(f.supply.draw(f.actor, f.hull, { nowMs: 300 }), "drawn");
  assert.deepEqual(require(root + "livingDeploymentCondition").droneBay(f.actor), f.actor.droneBay);
  assert.equal(f.stock.getIssue(42, f.actor.stockReservationID).items.find(i => i.typeID === f.drone).quantity, 3);
  const missingModule = stockFixture();
  missingModule.credit("no-module", missingModule.items.filter(i => i.typeID !== missingModule.module));
  assert.equal(missingModule.supply.draw(missingModule.actor, missingModule.hull), "refused");
});

test("U3b: a drone-less issue creates doctrine-flight plus two spare-flight freight demand and a home-base offer", { skip }, () => {
  const { buildTargets, buildOpportunities } = require(root + "livingFactionLogistics");
  const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
  const employer = EMPLOYERS[2], factionID = employer.factionID, corporationID = employer.corporationID;
  const drone = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Hornet I");
  const actor = { actorID: "out-without-drones", role: "escort", factionID, corporationID, homeStationID: 20,
    shipTypeID: 603, doctrineID: "test-gun", stockDrawn: true, stockReservationID: "pilot:0:test-gun",
    droneBay: [{ typeID: drone, quantity: 3 }], remainingDroneBay: [] };
  const issued = { status: "issued", shipTypeID: 603, items: [{ typeID: 603, quantity: 1 }] };
  const pool = { listBalances: () => [{ factionID, corporationID, stationID: 10, typeID: drone, available: 9 }],
    getOperation: () => issued, available: (_f, typeID, stationID) => typeID === drone && stationID === 10 ? 9 : 0,
    recentLosses: () => 0 };
  const access = { stations: () => [], authorizeTransport: () => true, authorize: () => true };
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getGood: typeID => ({ typeID, category: "drone",
    name: "Hornet I", priceAnchor: 1, volume: 5, shipmentQuantity: 20 }),
    getStation: stationID => ({ stationID, systemID: stationID, factionID, corporationID }) };
  const state = { jobs: {}, metrics: {} }, livingState = { actors: { [actor.actorID]: actor }, flights: {} };
  const targets = buildTargets({ state, livingState, pool, access, catalog, requirements: [],
    resolveFit: () => ({ items: [...issued.items, ...actor.droneBay] }) });
  const target = targets.get(`${factionID}:20:${drone}`);
  assert.equal(target?.quantity, 9, "three missing fitted drones plus six spare drones");
  assert.equal(target.spareFitQuantity, 6);
  const routePlanner = {
    buildRouteSpec: (source, destination) => ({ routeID: "factory-to-home",
      endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 5,
  };
  const offers = buildOpportunities({ targets, pool, access, catalog, routePlanner, state, nowMs: 100 });
  assert.ok(offers.some(o => o.good.typeID === drone && o.destinationStation.stationID === 20),
    "stock at another station produces a drone offer to the pilot's home");
});

test("U3 partial: fetch, replay and rearm preserve only the two drones actually issued", { skip }, () => {
  const f = stockFixture();
  f.credit("partial-drones", f.items.map(i => ({ ...i, quantity: i.typeID === f.drone ? 2 : i.quantity })));
  assert.equal(f.supply.reserveFit(f.actor, f.hull).status, "reserved");
  assert.equal(f.supply.draw(f.actor, f.hull), "drawn");
  assert.deepEqual(f.actor.remainingDroneBay, [{ typeID: f.drone, quantity: 2 }]);
  assert.equal(f.supply.draw(f.actor, f.hull), "drawn", "replay uses the reduced reservation fingerprint");
  assert.equal(f.supply.canDepart([f.actor]), true);
  f.actor.shipEquipment = { snapshotID: "partial-rearm", modules: [{ typeID: f.module, moduleState: {} }], charges: [] };
  assert.equal(f.supply.recover(f.actor, 10, 100), true);
  assert.deepEqual(f.actor.remainingDroneBay, [{ typeID: f.drone, quantity: 2 }], "rearm never creates the third drone");
});

test("U4: a saved empty-bay gun pilot upgrades once, preserves drone-less custody, and upgrades fallback primaries", { skip }, () => {
  const upgrade = require("../src/_secondary/gunHullDroneUpgrade");
  const f = stockFixture();
  const doctrine = { doctrineID: f.actor.doctrineID, droneBay: f.actor.droneBay,
    pilotSkills: [{ typeID: 3436, name: "Drones", level: 3 }] };
  const docked = { ...f.actor, actorID: "docked", droneBay: [], pilotSkills: [] };
  const out = { ...f.actor, actorID: "out", droneBay: [], pilotSkills: [], stockDrawn: true,
    stockReservationID: "out:0:test", shipEquipment: { modules: [{ typeID: f.module }], charges: [] } };
  const fallback = { ...f.actor, actorID: "fallback", doctrineID: "other", droneBay: [],
    primaryDoctrineID: doctrine.doctrineID, primaryDroneBay: [], pilotSkills: [] };
  const state = { actors: { docked, out, fallback } };
  f.credit("played-issue", f.items.slice(0, 2));
  const request = { corporationID: 42, stationID: 10, token: out.stockReservationID,
    actorID: out.actorID, shipTypeID: out.shipTypeID, items: f.items.slice(0, 2) };
  assert.equal(f.stock.reserve(request).success, true);
  assert.equal(f.stock.issue(request).success, true);
  const rowsBefore = structuredClone(f.stock.get(42));
  const options = { state, resolveDoctrine: id => id === doctrine.doctrineID ? doctrine : null,
    changedDoctrineIDs: new Set([doctrine.doctrineID]), getIssue: (corp, token) => f.stock.getIssue(corp, token),
    markActorDirty() {} };
  assert.equal(upgrade.upgradeDroneBays(options).changed, 3);
  assert.deepEqual(docked.droneBay, doctrine.droneBay);
  assert.deepEqual(out.droneBay, doctrine.droneBay);
  assert.deepEqual(require(root + "livingDeploymentCondition").droneBay(out), [], "no unissued drones appear");
  assert.deepEqual(require(root + "livingDeploymentCondition").remainingItems(out).filter(i => i.typeID === f.drone), []);
  assert.deepEqual(fallback.primaryDroneBay, doctrine.droneBay);
  assert.ok(docked.pilotSkills.some(s => s.name === "Drones" && s.level >= 3));
  assert.deepEqual(f.stock.get(42), rowsBefore, "boot writes no stock/ledger rows");
  const saved = structuredClone(state);
  assert.equal(upgrade.upgradeDroneBays(options).changed, 0);
  assert.deepEqual(state, saved, "second boot changes nothing");
  assert.equal(f.supply.describeReturn(out).success, true, "no DEPLOYMENT_RETURN_ITEMS_EXCEED_ISSUE");
  assert.equal(f.supply.returnHeldFit(out, null, 200).success, true);
  out.stockDrawn = false; out.stockReservationID = null;
  f.credit("played-drones-arrive", [{ typeID: f.drone, quantity: 3 }]);
  assert.equal(f.supply.draw(out, f.hull, { nowMs: 300 }), "drawn");
  assert.deepEqual(require(root + "livingDeploymentCondition").droneBay(out), doctrine.droneBay,
    "the first draw after return includes the full restored doctrine flight");
});
