"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { packResearchCargo, createResearchCollection, MAX_ACTIVE_TRIPS } = require("../src/_secondary/manufacturerTransport/collection");
const { collectionFixture } = require("./helpers/manufacturerCollection");

const stock = [{ typeID: 10, quantity: 2 }, { typeID: 11, quantity: 3 }, { typeID: 12, quantity: 2 },
  { typeID: 20, quantity: 20 }, { typeID: 30, quantity: 20 }];

test("packing reserves a whole wanted attempt, other cores, then decryptors, within measured remaining cargo", () => {
  const f = collectionFixture(), quantities = new Map(stock.map(row => [row.typeID, row.quantity]));
  const args = { datacores: f.plan.datacores, materials: f.materials,
    volume: f.volume, available: id => quantities.get(id) || 0, capacityM3: 11 };
  assert.deepEqual(packResearchCargo(args), { items: [{ typeID: 10, quantity: 2 }, { typeID: 11, quantity: 3 },
    { typeID: 12, quantity: 2 }, { typeID: 20, quantity: 4 }], volumeM3: 11 });
  assert.equal(packResearchCargo({ ...args, capacityM3: 4 }), null);
  quantities.set(11, 2); assert.equal(packResearchCargo(args), null, "no partial attempt flies");
  quantities.set(11, 3);
  assert.equal(packResearchCargo({ ...args, volume: () => 0 }), null, "unknown volume cannot bypass the hold");
});

test("no trip is raised for partial cores or an unready ship", () => {
  const f = collectionFixture(); f.credit(stock.map(row => row.typeID === 11 ? { ...row, quantity: 2 } : row));
  f.service.tick(1); assert.equal(f.flight.manufacturerTrip, undefined);
  f.credit([{ typeID: 11, quantity: 1 }], "last-core"); f.ready(false);
  f.service.tick(60001); assert.equal(f.flight.manufacturerTrip, undefined);
  f.ready(true); f.service.tick(120001);
  assert.equal(f.flight.manufacturerTrip.status, "outbound");
  assert.deepEqual(f.flight.missionJourney.actorIDs, ["m"], "the companion remains at work");
});

test("a refused intent checkpoint starts no journey and changes no stock", () => {
  const f = collectionFixture(); f.credit(stock); f.checkpoint(() => false); f.service.tick(1);
  assert.equal(f.flight.manufacturerTrip.status, "planned");
  assert.equal(f.flight.missionJourney, undefined); assert.equal(f.balance(10), 2);
  assert.equal(f.service.blocked(f.flight), true);
  f.checkpoint(() => true); f.service.tick(2);
  assert.equal(f.flight.missionJourney.kind, "manufacturer_research");
});

test("real gate journeys debit once, survive a restart mid-trip, and deliver only at the traveller's workplace", () => {
  const f = collectionFixture(); f.credit(stock); let projections = [];
  f.project((_flight, _trip, items) => { projections = items; return true; });
  let now = f.until(() => f.flight.manufacturerTrip?.status === "returning", 1);
  const token = f.flight.manufacturerTrip.cargoToken;
  const manifest = f.pool.getOperation(f.actor.corporationID, token).items;
  assert.equal(f.balance(10), 0); assert.equal(f.balance(10, 100), 0);
  assert.equal(projections.reduce((n, row) => n + row.quantity * f.volume(row.typeID), 0), 11);
  for (const item of stock) assert.equal(f.balance(item.typeID) + Number(manifest.find(row => row.typeID === item.typeID)?.quantity || 0), item.quantity);
  f.restart(now); f.service.tick(now);
  assert.equal(f.pool.getOperation(f.actor.corporationID, token).status, "in-transit");
  assert.deepEqual(f.service.cargo(f.flight, f.actor).map(({ typeID, quantity }) => ({ typeID, quantity })), manifest);
  f.plans([]); now = f.until(() => f.flight.lastManufacturerTrip?.status === "delivered", now);
  assert.equal(f.flight.currentSystemID, 1); assert.equal(f.state.actors.companion.currentSystemID, 1);
  assert.equal(f.balance(10, 100), 2); assert.equal(f.balance(11, 100), 3);
  for (const item of stock) assert.equal(f.balance(item.typeID) + f.balance(item.typeID, 100), item.quantity);
  f.restart(now); f.service.tick(now + 1);
  assert.equal(f.balance(10, 100), 2); assert.equal(f.pool.getOperation(f.actor.corporationID, token).status, "delivered");
});

test("stock consumed during a refused loading checkpoint causes an empty return, with no partial debit", () => {
  const f = collectionFixture(); f.credit(stock);
  f.checkpoint(state => state.flights.f.manufacturerTrip?.status !== "loading");
  let now = f.until(() => f.flight.manufacturerTrip?.status === "loading", 1);
  assert.equal(f.balance(10), 2);
  assert.equal(f.pool.reserve({ corporationID: f.actor.corporationID, actorID: "factory", stationID: 200,
    token: "other-job", items: [{ typeID: 10, quantity: 1 }] }).success, true);
  f.checkpoint(() => true); f.returnOK(false); f.service.tick(now);
  assert.equal(f.flight.manufacturerTrip.status, "empty_return");
  assert.equal(f.flight.missionJourney.pending, undefined);
  f.returnOK(true); f.plans([]); f.until(() => f.flight.lastManufacturerTrip?.status === "empty", now + 1);
  assert.equal(f.balance(10), 1); assert.equal(f.balance(10, 100), 0); assert.equal(f.balance(11), 3);
});

test("a native cargo projection failure holds loading and retries the same debit after restart", () => {
  const f = collectionFixture(); f.credit(stock); f.project(() => false);
  let now = f.until(() => f.flight.manufacturerTrip?.status === "loading" && Boolean(f.flight.manufacturerTrip.cargoToken), 1);
  f.service.tick(now); const token = f.flight.manufacturerTrip.cargoToken;
  assert.equal(f.pool.getOperation(f.actor.corporationID, token).status, "in-transit");
  assert.equal(f.service.blocked(f.flight), true); assert.equal(f.balance(10), 0);
  f.restart(now); f.project(() => true); f.plans([]);
  f.until(() => f.flight.lastManufacturerTrip?.status === "delivered", now + 1);
  assert.equal(f.balance(10, 100), 2); assert.equal(f.balance(20, 100), 4);
});

test("a delivery cleanup failure and restart cannot credit the same cargo twice", () => {
  const f = collectionFixture(); f.credit(stock); f.clear(() => false);
  let now = f.until(() => f.flight.manufacturerTrip?.status === "delivering", 1);
  const token = f.flight.manufacturerTrip.cargoToken;
  assert.equal(f.pool.getOperation(f.actor.corporationID, token).status, "delivered");
  assert.equal(f.balance(10, 100), 2); assert.equal(f.service.blocked(f.flight), true);
  f.restart(now); f.clear(() => true); f.plans([]);
  f.until(() => !f.flight.manufacturerTrip, now + 1);
  assert.equal(f.balance(10, 100), 2); assert.equal(f.balance(20, 100), 4);
});

test("destroying the travelling ship settles carried cargo as lost once, never remote delivery or refund", () => {
  const f = collectionFixture(); f.credit(stock);
  let now = f.until(() => f.flight.manufacturerTrip?.status === "returning", 1);
  const token = f.flight.manufacturerTrip.cargoToken;
  const loss = { lossID: "wreck-proof", lostIssueToken: "issued-heron" };
  assert.equal(f.service.lose(f.actor, { ...loss, lostIssueToken: "an-older-hull" }, now), true);
  assert.equal(f.pool.getOperation(f.actor.corporationID, token).status, "in-transit");
  assert.equal(f.service.lose(f.actor, loss, now), true);
  f.flight.missionJourney.casualties.push("m");
  f.restart(now); assert.equal(f.service.lose(f.actor, loss, now + 1), true);
  f.flight.missionJourney.casualties = ["m"]; f.plans([]);
  f.until(() => f.flight.lastManufacturerTrip?.status === "lost", now + 1);
  assert.equal(f.balance(10), 0); assert.equal(f.balance(10, 100), 0);
  const op = f.pool.getOperation(f.actor.corporationID, token);
  assert.equal(op.status, "lost"); assert.equal(op.items.find(row => row.typeID === 10).quantity, 2);
  assert.equal(f.state.actors.companion.currentSystemID, 1);
});

test("dispatch costs are bounded by four simultaneous trips and one per faction", () => {
  const f = collectionFixture(), state = { createdAtMs: 1, actors: {}, flights: {} }, plans = [];
  for (let n = 0; n < 10; n++) {
    const actorID = `m${n}`, flightID = `f${n}`;
    state.actors[actorID] = { ...f.actor, actorID, flightID, manufacturerLastCollectionAtMs: n === 0 ? 50 : 0 };
    state.flights[flightID] = { ...f.flight, flightID, actorIDs: [actorID] };
    plans.push({ ...f.plan, actorID, factionID: 500001 + Math.floor(n / 2) });
  }
  let planned = 0;
  const service = createResearchCollection({ state: () => state, actor: id => state.actors[id], flight: id => state.flights[id],
    pool: () => ({ available: () => 100 }), plans: () => { planned++; return structuredClone(plans); },
    volume: () => 1, materials: () => [], capacity: () => ({ capacityM3: 100 }), ready: () => true,
    journeys: { assign: () => ({ success: true }) }, checkpoint: () => true, mark() {}, markActor() {} });
  service.tick(1);
  const active = Object.values(state.flights).filter(flight => flight.manufacturerTrip);
  assert.equal(active.length, MAX_ACTIVE_TRIPS); assert.equal(new Set(active.map(flight => flight.manufacturerTrip.factionID)).size, 4);
  assert.equal(state.flights.f0.manufacturerTrip, undefined, "least recently served pilot wins");
  assert.ok(state.flights.f1.manufacturerTrip); service.tick(2); assert.equal(planned, 1);
});
