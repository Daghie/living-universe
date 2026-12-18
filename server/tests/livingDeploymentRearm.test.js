"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");

test("returning duplicate modules and magazines need no replacement stock; actual missing rounds do", () => {
  const rows = new Map(), corporationID = 98190101, stationID = 60000880;
  const access = { authorize: () => true, stations: () => [] };
  const resources = require("../src/space/npc/ambientTraffic/livingFactionResources").createFactionResources({
    read: key => rows.get(key), write: (key, row) => (rows.set(key, structuredClone(row)), true),
    remove: key => rows.delete(key), flush() {}, authorize: access.authorize });
  const faction = require("../src/space/npc/ambientTraffic/livingFactionDeployment").createFactionDeployment(resources, access);
  const stock = require("../src/space/npc/ambientTraffic/livingDeploymentStock").createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => (rows.set(key, structuredClone(row)), true), faction });
  const items = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 2 }, { typeID: 3, quantity: 4 }];
  const issue = { corporationID, stationID, token: "fit", actorID: "pilot", shipTypeID: 1, items };
  assert.equal(stock.credit({ ...issue, token: "fixture-factory", authority: "manufacturing" }).success, true);
  assert.equal(stock.reserve(issue).success, true); assert.equal(stock.issue(issue).success, true);
  const actor = { actorID: "pilot", corporationID, factionID: 500001, shipTypeID: 1,
    stockReservationID: "fit", droneBay: [], shipEquipment: { snapshotID: "returned",
      modules: [{ typeID: 2, flagID: 27, moduleState: {} }, { typeID: 2, flagID: 28, moduleState: {} }],
      charges: [{ typeID: 3, quantity: 2 }, { typeID: 3, quantity: 2 }] } };
  const supply = require("../src/space/npc/ambientTraffic/livingDeploymentSupply").createDeploymentSupply({
    getLedger: () => ({ deployments: stock, factionResources: resources }), resolveFit: () => ({ items }),
    markActorDirty() {}, requestSupply() {} });
  const snapshot = structuredClone(actor.shipEquipment), balances = resources.listBalances();
  assert.equal(supply.recover(actor, stationID, 1), true);
  assert.equal(actor.shipEquipment, null); assert.deepEqual(resources.listBalances(), balances);
  actor.shipEquipment = snapshot; actor.shipEquipment.charges.pop();
  assert.equal(supply.recover(actor, stationID, 2), false);
  assert.ok(actor.shipEquipment); assert.deepEqual(resources.listBalances(), balances);
});
