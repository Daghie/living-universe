"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/space/npc/nativeNpcStore");
const { createMissionHullState, clearKnownSpaceIceCargoSnapshots } = require("../src/space/npc/ambientTraffic/livingMissionHullState");

test("known-space ice production spawn and capture do not resurrect handed-off cargo", () => {
  const ice = 16265;
  const actor = { actorID: "pilot", profileID: "fixture", corporationID: 98190101,
    factionID: 500001, miningHold: { ore: [{ typeID: ice, quantity: 1000 }] } };
  const saved = { profileID: "fixture", typeID: 100, condition: { armorDamage: 2 },
    modules: [{ moduleID: 11, typeID: 200, flagID: 27 }], cargo: [
      { cargoID: 1, typeID: ice, quantity: 2000 },
      { cargoID: 2, typeID: 300, quantity: 7, moduleID: 11 },
      { cargoID: 3, typeID: 34, quantity: 5 },
    ] };
  const flight = { flightID: "ice", family: "miner", currentSystemID: 1,
    knownSpaceIceExpedition: { typeID: ice },
    missionJourney: { casualties: [], hulls: { pilot: saved } },
    journeyHullState: { pilot: structuredClone(saved) } };
  let cargo = [];
  let entity;
  let nextCargo = 100;
  const modules = [{ moduleID: 22, typeID: 200, flagID: 27 }];
  const scene = { getCurrentSimTimeMs: () => 1000 };
  const runtime = { scenes: new Map([[1, scene]]) };
  const hull = createMissionHullState({
    store: {
      listNativeCargoForEntity: () => structuredClone(cargo),
      listNativeModulesForEntity: () => structuredClone(modules),
      upsertNativeModule: () => ({ success: true }),
      removeNativeCargo: id => { cargo = cargo.filter(row => row.cargoID !== id); },
      allocateCargoID: () => ({ success: true, data: nextCargo++ }),
      upsertNativeCargo: row => { cargo.push(row); return { success: true }; },
    },
    getFlightActors: () => [actor],
    getLiveEntities: () => [entity],
    getCargo: (_flight, row) => row.miningHold.ore,
    captureMiningHold: (_flight, row) => {
      row.miningHold.ore = cargo.filter(entry => !entry.moduleID && entry.typeID === ice)
        .map(entry => ({ typeID: entry.typeID, quantity: entry.quantity }));
    },
    canMaterialize: () => true,
    getService: () => ({ spawnNativeNpcEntityInSystem: () => {
      cargo = [];
      entity = { itemID: 99, typeID: 100, ownerID: 42, position: { x: 0, y: 0, z: 0 } };
      return { success: true, data: { entity } };
    } }),
    adopt: () => { actor.liveEntityID = 99; flight.materialized = true; return true; },
    cleanupEntity: () => {}, mark: () => {},
  });
  assert.equal(hull.spawn(runtime, flight, { itemID: 1 }), true);
  assert.equal(cargo.find(row => row.typeID === ice).quantity, 1000);
  hull.capture(runtime, flight);
  assert.equal(actor.miningHold.ore[0].quantity, 1000,
    "return/diversion without handoff retains real cargo");

  // The real caller does these only after deposit custody accepts the goods.
  actor.miningHold.ore = [];
  assert.equal(clearKnownSpaceIceCargoSnapshots(flight, ice), true);
  assert.ok(!flight.journeyHullState.pilot.cargo.some(row => row.typeID === ice));
  assert.equal(hull.spawn(runtime, flight, { itemID: 1 }), true);
  hull.capture(runtime, flight);
  assert.deepEqual(actor.miningHold.ore, []);
  assert.ok(!cargo.some(row => row.typeID === ice));
  assert.equal(cargo.find(row => row.typeID === 300).quantity, 7);
  assert.equal(cargo.find(row => row.typeID === 300).moduleID, 22);
  assert.equal(cargo.find(row => row.typeID === 34).quantity, 5);
  assert.equal(flight.missionJourney.hulls.pilot.condition.armorDamage, 2);
});

test("hull snapshots remain detached and refresh damage, ammunition and position on the next capture", () => {
  const entity = { itemID: 980050899500, typeID: 1,
    conditionState: { armorDamage: 0.1 }, capacitorChargeRatio: 0.8,
    position: { x: 1, y: 2, z: 3 }, direction: { x: 0, y: 0, z: 1 } };
  const module = { moduleID: 980150899500, entityID: entity.itemID,
    typeID: 2, flagID: 27, moduleState: { online: true }, chargeQuantity: 10 };
  const cargo = { cargoID: 980250899500, entityID: entity.itemID,
    moduleID: module.moduleID, typeID: 3, quantity: 10 };
  assert.equal(store.upsertNativeModule(module, { transient: true }).success, true);
  assert.equal(store.upsertNativeCargo(cargo, { transient: true }).success, true);
  const actor = { actorID: "pilot", profileID: "fixture", liveEntityID: entity.itemID };
  const flight = { materialized: true, missionJourney: { hulls: {} } };
  let marks = 0;
  const hull = createMissionHullState({ store, getLiveEntities: () => [entity],
    getFlightActors: () => [actor], mark: () => marks++ });
  hull.capture({}, flight);
  const first = flight.missionJourney.hulls.pilot;
  entity.conditionState.armorDamage = 0.6;
  entity.capacitorChargeRatio = 0.3;
  entity.position.x = 20;
  store.upsertNativeModule({ ...module, chargeQuantity: 4 }, { transient: true });
  store.upsertNativeCargo({ ...cargo, quantity: 4 }, { transient: true });
  assert.equal(first.condition.conditionState.armorDamage, 0.1);
  assert.equal(first.modules[0].chargeQuantity, 10);
  assert.equal(first.cargo[0].quantity, 10);
  assert.equal(flight.missionJourney.lastPosition.position.x, 1);
  hull.capture({}, flight);
  const latest = flight.missionJourney.hulls.pilot;
  assert.equal(latest.condition.conditionState.armorDamage, 0.6);
  assert.equal(latest.condition.capacitorChargeRatio, 0.3);
  assert.equal(latest.modules[0].chargeQuantity, 4);
  assert.equal(latest.cargo[0].quantity, 4);
  assert.equal(flight.missionJourney.lastPosition.position.x, 20);
  latest.modules[0].moduleState.online = false;
  latest.cargo[0].quantity = 0;
  assert.equal(store.listNativeModulesForEntity(entity.itemID)[0].moduleState.online, true);
  assert.equal(store.listNativeCargoForEntity(entity.itemID)[0].quantity, 4);
  assert.equal(marks, 2);
});
