"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingModuleHost } = require("../src/space/npc/ambientTraffic/livingModuleHost");
const register = require("../src/space/npc/ambientTraffic/livingModules");
const orders = require("../src/space/npc/pirateHuntOrders");

test("all production modules register together with independent hunt and population switches", () => {
  const host = createLivingModuleHost({ config: {}, log: { info() {}, warn() {} } });
  assert.doesNotThrow(() => register(host));
});

test("ordinary reserved encounters keep their combat authority", () => {
  const entity = { livingUniversePirate: true, livingUniverseFlightID: "patrol" };
  orders.reset({ flights: { patrol: { encounterID: "distress" } } }, null);
  assert.equal(orders.get(entity, 1), null);
  assert.equal(orders.allows(entity, { itemID: 1 }, 1), true);
  orders.reset(null, null);
});

test("disabling hunts keeps return orders until the journey releases its reservation", () => {
  const flight = { flightID: "patrol", missionJourney: { stage: "travel" } };
  const entity = { livingUniversePirate: true, livingUniverseFlightID: "patrol" };
  orders.reset({ flights: { patrol: flight } }, null);
  orders.set(flight, { mode: "returning", targetID: 1 });
  orders.enable(false);
  assert.equal(orders.get(entity, 1).mode, "returning");
  flight.missionJourney = null;
  assert.equal(orders.get(entity, 2), null);
  orders.enable(true); orders.reset(null, null);
});

test("re-enabling hunts before a return finishes does not leave a permanent return order", () => {
  const flight = { flightID: "patrol", missionJourney: { stage: "travel" } };
  const entity = { livingUniversePirate: true, livingUniverseFlightID: "patrol" };
  orders.reset({ flights: { patrol: flight } }, null);
  orders.set(flight, { mode: "returning" }); orders.enable(false); orders.enable(true);
  assert.equal(orders.get(entity, 1).mode, "returning");
  flight.missionJourney = null;
  assert.equal(orders.get(entity, 2).mode, "staging");
  orders.reset(null, null);
});
