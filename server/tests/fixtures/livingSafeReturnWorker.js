"use strict";
require("../helpers/testEnv")();
const assert = require("node:assert/strict");
const database = require("../../src/gameStore");
assert.equal(database.isMutationDetectorEnabled(), false);
const repo = require("../../src/gameStore/tableRepository").createTableRepository("in-space", { strict: true });
const storage = require("../../src/_secondary/capsuleerRecovery/state").createRecoveryStorage(repo);
const native = require("../../src/space/npc/nativeNpcStore");
const owners = require("../../src/_secondary/capsuleerRecovery/nativeOwners");
const { createLivingSafeReturns } = require("../../src/space/npc/ambientTraffic/livingSafeReturns");
const { createCorporationStockLedger } = require("../../src/space/npc/ambientTraffic/livingCorporationStock");
const mining = require("../../src/services/mining/miningNpcOperations");
const miningStore = require("../../src/services/mining/miningCustodyStore").getDefaultMiningCustodyStore();
const employer = require("../../src/services/corporation/empireEmployers").EMPLOYERS[0];
const stage = process.argv[2], id = 980070000001;
const reused = ["reuse", "replay-reused"].includes(stage);
const projectionID = reused ? "cold-projection-two" : "cold-projection-one";
const cargoUnits = reused ? 175 : 125;
repo.ensureTable("npcRuntimeState");
const ledger = createCorporationStockLedger({ repo, authorizeFactionBase: () => true, factionMigrationStation: () => 10 });
const fit = { corporationID: employer.corporationID, stationID: 10, token: "cold-fit", actorID: "a", shipTypeID: 50,
  items: [{ typeID: 50, quantity: 1 }, { typeID: 51, quantity: 1 }, { typeID: 52, quantity: 10 }] };
let state = structuredClone(repo.read("npcRuntimeState", "/safeReturnFixture/population").data);
function checkpoint() {
  if (stage === "interrupt") throw Error("INJECTED_AFTER_STOCK_COMMIT");
  assert.equal(repo.write("npcRuntimeState", "/safeReturnFixture/population", structuredClone(state)).success, true);
  return repo.flushTableSync("npcRuntimeState").success;
}
if (stage === "interrupt") {
  state = { createdAtMs: 500, actors: { a: { actorID: "a", flightID: "f", corporationID: employer.corporationID,
    shipTypeID: 50, stockReservationID: fit.token, stockGeneration: 2, stockDrawn: true, losses: 3,
    pilot: { characterID: 444 }, homeStationID: 20, homeSystemID: 30000140, currentSystemID: 30000142,
    liveEntityID: id, state: "materialized", miningHold: { ore: [{ typeID: 1230, quantity: 125 }], volumeM3: 12.5 } } },
    flights: { f: { flightID: "f", actorIDs: ["a"], entityIDs: [id], materialized: true, phase: "duty_live",
      currentSystemID: 30000142, miningManifest: { ore: [{ typeID: 1230, quantity: 125 }], totalVolumeM3: 12.5 } } } };
  assert.equal(repo.write("npcRuntimeState", "/safeReturnFixture/population", structuredClone(state)).success, true);
  assert.equal(repo.flushTableSync("npcRuntimeState").success, true);
  ledger.factionResources.credit({ ...fit, token: "cold-seed" });
  ledger.factionResources.reserve(fit); ledger.factionResources.issue(fit);
  assert.equal(native.upsertNativeEntity({ entityID: id, itemID: id, typeID: 50, systemID: 30000142,
    transient: false, livingUniverseActorID: "a", capsuleerIssueToken: fit.token, capsuleerStockGeneration: 2,
    capsuleerProjectionID: projectionID,
    conditionState: { damage: 0.2, armorDamage: 0.3 } }).success, true);
  assert.equal(native.upsertNativeController({ entityID: id, systemID: 30000142, operatorKind: "livingUniverse", transient: false }).success, true);
  assert.equal(native.upsertNativeModule({ moduleID: id + 100, entityID: id, typeID: 51, flagID: 27,
    moduleState: { damage: 0.15, online: true }, transient: false }).success, true);
  for (const cargo of [{ cargoID: id + 200, typeID: 1230, quantity: 125, flagID: 5 },
    { cargoID: id + 201, typeID: 52, quantity: 7, flagID: 27, moduleID: id + 100 }])
    assert.equal(native.upsertNativeCargo({ ...cargo, entityID: id, transient: false }).success, true);
  assert.equal(database.flushAllSync().success, true);
  miningStore.saveHolding(id, { 1230: 125 });
  miningStore.saveLedger({ version: 1, minedUnitsByTypeID: { 1230: 125 }, deliveredUnitsByTypeID: {},
    writtenOffUnitsByTypeID: {}, outstandingUnitsByTypeID: { 1230: 125 }, deliveryCount: 0 });
  assert.equal(database.flushAllSync().success, true);
}
if (stage === "reuse") {
  // Native IDs repeat after a restart. This is a NEW physical sortie of the
  // SAME original pilot and issued fit, carrying another 50 ore.
  Object.assign(state.actors.a, { liveEntityID: id, state: "materialized", currentSystemID: 30000142,
    miningHold: { ore: [{ typeID: 1230, quantity: 50 }], volumeM3: 5 } });
  delete state.actors.a.capsuleerDetached;
  Object.assign(state.flights.f, { entityIDs: [id], materialized: true, phase: "duty_live", currentSystemID: 30000142,
    miningManifest: { ore: [{ typeID: 1230, quantity: 50 }], totalVolumeM3: 5 } });
  checkpoint();
  assert.equal(native.upsertNativeEntity({ entityID: id, itemID: id, typeID: 50, systemID: 30000142,
    transient: false, livingUniverseActorID: "a", capsuleerIssueToken: fit.token, capsuleerStockGeneration: 2,
    capsuleerProjectionID: projectionID, conditionState: { damage: 0.2, armorDamage: 0.3 } }).success, true);
  assert.equal(native.upsertNativeController({ entityID: id, systemID: 30000142,
    operatorKind: "livingUniverse", transient: false }).success, true);
  assert.equal(native.upsertNativeModule({ moduleID: id + 100, entityID: id, typeID: 51, flagID: 27,
    moduleState: { damage: 0.15, online: true }, transient: false }).success, true);
  for (const cargo of [{ cargoID: id + 200, typeID: 1230, quantity: 50, flagID: 5 },
    { cargoID: id + 201, typeID: 52, quantity: 7, flagID: 27, moduleID: id + 100 }])
    assert.equal(native.upsertNativeCargo({ ...cargo, entityID: id, transient: false }).success, true);
  miningStore.saveHolding(id, { 1230: 50 });
  miningStore.saveLedger({ version: 1, minedUnitsByTypeID: { 1230: 175 }, deliveredUnitsByTypeID: { 1230: 125 },
    writtenOffUnitsByTypeID: {}, outstandingUnitsByTypeID: { 1230: 50 }, deliveryCount: 1 });
  assert.equal(database.flushAllSync().success, true);
}
const returns = createLivingSafeReturns({ storage, native, state: () => state, ledger: () => ledger,
  home: () => ({ stationID: 20, systemID: 30000140 }), economy: () => ({}), pending: () => false,
  entity: () => null, releaseBudget() {}, markActor() {}, markFlight() {}, checkpoint, removeProjection: () => true,
  settleMiningCargo: row => mining.settleSafeReturnCargo(row) });
const entity = { ...native.getNativeEntity(id), itemID: id, livingUniverseActorID: "a",
  capsuleerIssueToken: fit.token, capsuleerStockGeneration: 2, capsuleerProjectionID: projectionID };
owners.register(entity, { safeReturn: returns.prepare, safeReturnPending: () => Boolean(returns.lookup(entity)), lookup: () => null });
if (stage === "interrupt") {
  const result = native.removeNativeEntityCascade(id);
  assert.equal(result.success, false); assert.match(result.errorMsg, /INJECTED_AFTER_STOCK_COMMIT/);
  assert.ok(native.getNativeEntity(id)); assert.equal(native.listNativeCargoForEntity(id).length, 2);
  assert.equal(repo.read("npcRuntimeState", "/safeReturnFixture/population").data.actors.a.liveEntityID, id);
} else if (["resume", "reuse"].includes(stage)) {
  returns.resume();
  assert.equal(native.removeNativeEntityCascade(id).success, true);
} else if (["replay", "replay-reused"].includes(stage)) {
  returns.resume(); assert.equal(returns.prepare(entity).success, true);
  assert.equal(native.getNativeEntity(id), null); assert.deepEqual(native.listNativeCargoForEntity(id), []);
} else throw Error("Unknown stage");
const op = ledger.factionResources.getOperation(employer.corporationID, fit.token);
assert.equal(op.status, "issued"); assert.equal(op.heldStationID, 20); assert.deepEqual(op.items, fit.items);
assert.equal(ledger.factionResources.available(employer.factionID, 1230, 20), cargoUnits);
assert.equal(ledger.factionResources.available(employer.factionID, 50), 0);
const intents = [...storage.entries("returns")]; assert.equal(intents.length, reused ? 2 : 1);
if (stage !== "interrupt") {
  assert.equal(state.actors.a.state, "docked"); assert.equal(state.actors.a.currentSystemID, 30000140);
  assert.equal(state.actors.a.stockReservationID, fit.token); assert.equal(state.actors.a.losses, 3);
  assert.equal(state.actors.a.pilot.characterID, 444);
  assert.deepEqual(state.actors.a.shipCondition, { damage: 0.2, armorDamage: 0.3 });
  assert.equal(state.actors.a.shipEquipment.charges[0].quantity, 7);
  assert.equal(state.flights.f.phase, "docked"); assert.equal(intents[0][1].phase, "complete");
  assert.equal(intents[0][1].cargo, undefined);
  assert.ok(intents.every(([, row]) => row.phase === "complete" && row.cargo === undefined));
  if (reused) assert.equal(new Set(intents.map(([, row]) => row.projectionID)).size, 2);
}
assert.deepEqual([...storage.entries("pilots")], []); assert.deepEqual([...storage.entries("holds")], []);
const ore = miningStore.load();
assert.deepEqual(ore.ledger.deliveredUnitsByTypeID, { 1230: cargoUnits });
assert.deepEqual(ore.ledger.writtenOffUnitsByTypeID, {}); assert.deepEqual(ore.ledger.outstandingUnitsByTypeID, {});
assert.equal(ore.ledger.deliveryCount, reused ? 2 : 1); assert.equal(ore.deliveries.length, reused ? 2 : 1);
assert.equal(ore.holdingsByEntityID[id], undefined);
assert.equal(database.flushAllSync().success, true);
console.log("RESULT=" + JSON.stringify({ stage, intents: intents.length, phase: intents[0][1].phase,
  cargoUnitsAtHome: cargoUnits, issuedFits: 1, losses: state.actors.a.losses, rss: process.memoryUsage().rss }));
database.shutdown("living-safe-return-cold-stage");
