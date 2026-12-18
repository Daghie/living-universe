"use strict";

// The return shapes of the two NPC spawn entry points, pinned where they are
// produced.
//
// These payloads are a contract between modules, and the failure mode when one
// changes is not a red test -- it is a caller reading a key that no longer
// exists, getting `undefined`, mapping it to an empty array, and treating that
// as a refused spawn. The alliance POC did exactly that against both of them at
// once: it guessed `itemID` from the batch spawn and
// `{ fleetID, minerEntityIDs, haulerEntityIDs }` from the mining one, and the
// result was ninety Serpentis battleships around a Fortizar, because a fleet
// that never counts as materialized is respawned every five seconds and never
// despawned.
//
// tests/allianceAiMaterialization.test.js pins the consumer's reading of these
// shapes, which guards that module and nothing else. This file pins the
// producers, so renaming a key here fails in the module that owns it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const OTOSELA = 30000196;
// Far enough out that a batch does not land inside the station or a belt.
const ANCHOR = Object.freeze({ x: 2_000_000_000, y: 0, z: 2_000_000_000 });

let bootedScene = null;
function scene() {
  if (!bootedScene) {
    bootedScene = require(path.join(repoRoot, "server/src/space/runtime")).ensureScene(OTOSELA);
  }
  return bootedScene;
}

// space/runtime.js must be required before npcService, not after. npcRuntime.js
// and npcService.js are a require cycle, and npcRuntime resolves npcService's
// exports at module scope -- so a test that reaches npcService first gets a
// half-populated object and `getControllerByEntityID is not a function` from
// somewhere three modules away. Going through the runtime first is how the
// server itself loads them.
function npcService() {
  scene();
  return require(path.join(repoRoot, "server/src/space/npc/npcService"));
}

test("spawnNpcBatchInSystem answers the shape it documents", { skip }, () => {
  const npc = npcService();

  const amount = 2;
  const result = npc.spawnNpcBatchInSystem(OTOSELA, {
    profileID: "parity_serpentis_rear_admiral",
    amount,
    position: ANCHOR,
    anchorName: "return-shape anchor",
    transient: true,
  });

  assert.equal(result.success, true, `spawn refused: ${result.errorMsg}`);
  assert.ok(result.data, "a successful spawn must carry data");

  // Every key the JSDoc over spawnNpcBatchInSystem promises. Renaming one of
  // these is a breaking change to every caller, and this is where it should be
  // noticed.
  for (const key of [
    "spawnedEntityIDs",
    "spawned",
    "requestedAmount",
    "partialFailure",
    "selectionKind",
    "selectionID",
    "selectionName",
  ]) {
    assert.ok(key in result.data, `the batch payload no longer carries "${key}"`);
  }

  assert.equal(result.data.requestedAmount, amount);
  assert.equal(result.data.partialFailure, null, "a clean batch reports no partial failure");
  assert.equal(result.data.spawned.length, amount);

  // The convenience array exists so a caller never has to know how deep the
  // hull ID is buried. It must agree with the nested records, or it is worse
  // than not having it.
  assert.equal(result.data.spawnedEntityIDs.length, amount);
  result.data.spawnedEntityIDs.forEach((entityID, index) => {
    assert.ok(Number.isInteger(entityID) && entityID > 0, `entry ${index} is not an entity ID`);
    assert.equal(
      entityID,
      result.data.spawned[index].entityRecord.entityID,
      "spawnedEntityIDs is out of step with spawned",
    );
    assert.equal(entityID, result.data.spawned[index].entity.itemID);
    assert.ok(scene().getEntityByID(entityID), `hull ${entityID} is not on the scene`);
  });

  for (const entry of result.data.spawned) {
    for (const key of [
      "entity",
      "controller",
      "entityRecord",
      "shipItem",
      "virtualizedRuntime",
      "modules",
      "fittedModules",
      "cargo",
      "lootEntries",
      "definition",
    ]) {
      assert.ok(key in entry, `a spawned entry no longer carries "${key}"`);
    }
    assert.equal(entry.virtualizedRuntime, false, "a materialized spawn is not virtualized");
    assert.equal(entry.shipItem, null, "the native path owns no inventory item");

    // The wrong guess, kept as an assertion so the shape that caused the defect
    // stays absent rather than quietly becoming valid with a different meaning.
    assert.equal(
      entry.itemID,
      undefined,
      "a spawned entry has grown a top-level itemID -- callers guess this key, so it must not exist with another meaning",
    );
  }

  assert.equal(
    result.data.itemID,
    undefined,
    "the batch payload has grown a top-level itemID",
  );

  for (const entityID of result.data.spawnedEntityIDs) {
    npc.destroyNpcControllerByEntityID(entityID);
  }
});

test("a refused batch says so rather than answering an empty list", { skip }, () => {
  const npc = npcService();

  // One letter wrong. This must not partial-match its way to another hull, and
  // it must not come back successful with nothing in it -- an empty
  // spawnedEntityIDs on a successful result is the ambiguity this whole file
  // exists to keep out.
  const result = npc.spawnNpcBatchInSystem(OTOSELA, {
    profileID: "parity_serpentis_rear_admiraal",
    amount: 2,
    position: ANCHOR,
    transient: true,
  });
  assert.equal(result.success, false);
  assert.ok(result.errorMsg, "a refusal must name itself");
});

test("spawnManagedMiningFleet answers { fleetRecord, entityIDs }", { skip }, () => {
  const mining = require(path.join(repoRoot, "server/src/services/mining/miningNpcOperations"));
  const worldData = require(path.join(repoRoot, "server/src/space/worldData"));
  const belts = worldData.getAsteroidBeltsForSystem(OTOSELA) || [];
  assert.ok(belts.length > 0, "Otosela has no belts -- the world data did not link");

  const operator = { operatorKind: "returnShapeTest", operatorID: "return-shape-1" };
  const minerAmount = 2;
  const haulerAmount = 1;
  const result = mining.spawnManagedMiningFleet(scene(), {
    ...operator,
    minerAmount,
    haulerAmount,
    centerTarget: belts[0],
    systemID: OTOSELA,
  });

  assert.equal(result.success, true, `mining spawn refused: ${result.errorMsg}`);
  assert.deepEqual(
    Object.keys(result.data).sort(),
    ["entityIDs", "fleetRecord"],
    "the managed mining payload has changed shape",
  );

  assert.ok(Array.isArray(result.data.entityIDs));
  assert.equal(
    result.data.entityIDs.length,
    minerAmount + haulerAmount,
    "entityIDs is the flat list of every hull, miners and haulers together",
  );
  for (const entityID of result.data.entityIDs) {
    assert.ok(scene().getEntityByID(entityID), `mining hull ${entityID} is not on the scene`);
  }

  // The fleet's own ID and the per-role splits live on the record, one level
  // down. Guessing them at the top level is what the POC did.
  const record = result.data.fleetRecord;
  assert.ok(record, "no fleet record came back");
  assert.ok(Number(record.fleetID) > 0, "fleetRecord.fleetID is not a fleet ID");
  assert.equal(record.minerEntityIDs.length, minerAmount);
  assert.equal(record.haulerEntityIDs.length, haulerAmount);
  assert.equal(record.operatorKind, operator.operatorKind);
  assert.equal(String(record.operatorID), operator.operatorID);

  for (const key of ["fleetID", "minerEntityIDs", "haulerEntityIDs"]) {
    assert.equal(
      result.data[key],
      undefined,
      `"${key}" has appeared at the top level -- callers guess it there, so it must stay on fleetRecord`,
    );
  }

  // Carrying operator fields is what makes the wing match hasManagedOperator,
  // which is what puts it inside the managed threat scan and retreat.
  assert.equal(mining.hasManagedOperator(record), true);

  mining.destroyManagedMiningFleet(record.fleetID, operator);
});
