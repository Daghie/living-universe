"use strict";

// go1q 77 F2 (6 Dec 2026, owner report 10:32 ): a mining cycle whose ore grant failed
// because the save timed out was reported to the client as 'cargo hold full'. The mapping in
// executeMiningCycle turned EVERY failed player grant into stopReason "cargo", which
// godmaShipEffectNotification renders as MiningDronesDeactivatedCargoHoldNowFull -- while the
// hold was nearly empty.
//
// Only the two hold errors mean the hold is full (MINING_CARGO_FULL) or the destination bay is
// invalid (MINING_HOLD_INVALID). A save failure or a pending save keeps the laser cycling; one
// WARN names the error for the server log. Rows: injected FLUSH_ERROR -- red on d9eb9bcab
// (base answers stopReason 'cargo'), head does not stop on 'cargo'; a real full hold still does.
//
// The cycle is driven through the real executeMiningCycle with a stated preparedCycle; the
// grant is the injected seam (miningCargoCommits.extractPlayer) so the row pins the mapping
// itself, and the hold capacity comes from the ship resource-state cache seam.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const miningRuntime = require("../src/services/mining/miningRuntime");
const miningCargoCommits = require("../src/services/mining/miningCargoCommits");
const shipResourceStateCache = require("../src/services/mining/shipResourceStateCache");
const logger = require("../src/utils/logger");

const SYSTEM = 30000162;
const CHARACTER = 9_100_003;
const T0 = 1_800_000_000_000;
let nextIDs = 0;

function buildHarness() {
  nextIDs += 1;
  const ROCK = 5_100_000 + nextIDs;
  const SHIP = 9_100_000 + nextIDs;
  const MODULE = 9_100_500 + nextIDs;
  const rock = { itemID: ROCK, kind: "asteroid", typeID: 1_230, systemID: SYSTEM,
    position: { x: 0, y: 0, z: 0 }, radius: 0 };
  const mineableState = { entityID: ROCK, beltID: 40_000_001, yieldTypeID: 1_230, yieldKind: "ore",
    unitVolume: 0.1, originalQuantity: 1_000_000, remainingQuantity: 1_000_000 };
  const scene = {
    systemID: SYSTEM,
    staticEntities: [],
    getEntityByID: (id) => (Number(id) === ROCK ? rock : null),
    getTargetsForEntity: () => [ROCK],
    getEntitySurfaceDistance: () => 0,
    removeStaticEntity() {},
    _miningRuntimeState: { version: 1, persistedByEntityID: {}, byEntityID: new Map([[ROCK, mineableState]]) },
  };
  const entity = { itemID: SHIP, kind: "ship", typeID: 17_478, systemID: SYSTEM,
    session: { characterID: CHARACTER }, position: { x: 0, y: 0, z: 0 }, radius: 0,
    activeModuleEffects: new Map() };
  const effectState = { moduleID: MODULE, targetID: ROCK, miningEffect: true, durationMs: 180_000, chargeTypeID: 0 };
  const moduleItem = { itemID: MODULE, typeID: 17_912, flagID: 27, online: true, moduleState: { online: true } };
  const snapshot = { family: "ore", moduleID: MODULE, moduleTypeID: 17_912, durationMs: 180_000,
    miningAmountM3: 540, wasteVolumeMultiplier: 0.35, wasteProbability: 0, critChance: 0, critQuantityMultiplier: 0 };
  return { scene, entity, effectState, moduleItem, snapshot };
}

// Run one real cycle, with the player grant injected. Returns the cycle result and the grant
// request the runtime passed down (so the row proves the runtime reached the player path).
// `harness` may be passed to run the same ship/module twice (the warn-once row).
function runCycle(t, grantResult, harness = buildHarness()) {
  const originalCache = shipResourceStateCache.getShipResourceState;
  const originalExtract = miningCargoCommits.extractPlayer;
  const grants = [];
  shipResourceStateCache.getShipResourceState = () => ({ cargoCapacity: 5_000 });
  miningCargoCommits.extractPlayer = (input) => { grants.push(input); return grantResult; };
  t.after(() => {
    shipResourceStateCache.getShipResourceState = originalCache;
    miningCargoCommits.extractPlayer = originalExtract;
  });
  const result = miningRuntime.executeMiningCycle(
    harness.scene, harness.entity, harness.effectState, T0,
    { preparedCycle: { moduleItem: harness.moduleItem, snapshot: harness.snapshot, cycleBoundaryMs: T0 } },
  );
  return { result, grants };
}

function captureWarnings(t) {
  const lines = [];
  t.mock.method(logger, "warn", (line) => { lines.push(String(line)); });
  return () => lines;
}

test("a pending save keeps the laser cycling and warns once -- it is not a full hold", { skip }, (t) => {
  const warnings = captureWarnings(t);
  const { result, grants } = runCycle(t, { success: false, pending: true, errorMsg: "FLUSH_ERROR" });
  assert.equal(grants.length, 1, "the cycle did not reach the player grant path");
  assert.notEqual(result.stopReason, "cargo", "a save timeout must not be reported as a full hold");
  assert.equal(result.success, true, "the laser keeps cycling and settles the intent next cycle");
  assert.equal(result.data && result.data.stopReason, undefined);
  const named = warnings().filter((line) => line.includes("FLUSH_ERROR"));
  assert.equal(named.length, 1, `one WARN must name the error, saw: ${warnings().join(" | ")}`);
});

test("a real (non-pending) save failure keeps the laser cycling too", { skip }, (t) => {
  const warnings = captureWarnings(t);
  const { result } = runCycle(t, { success: false, errorMsg: "FLUSH_ERROR", busy: true });
  assert.notEqual(result.stopReason, "cargo", "a failed save must not be reported as a full hold");
  assert.equal(result.success, true);
  assert.equal(warnings().filter((line) => line.includes("FLUSH_ERROR")).length, 1);
});

test("a real full hold still stops the laser with stopReason cargo", { skip }, (t) => {
  const { result } = runCycle(t, { success: false, errorMsg: "MINING_CARGO_FULL" });
  assert.equal(result.success, false);
  assert.equal(result.stopReason, "cargo", "the client's hold-full message must still fire for a full hold");
});

test("an invalid destination bay still stops the laser with stopReason cargo", { skip }, (t) => {
  const { result } = runCycle(t, { success: false, errorMsg: "MINING_HOLD_INVALID" });
  assert.equal(result.success, false);
  assert.equal(result.stopReason, "cargo");
});

test("the warning for one pending failure is written once, not once per cycle", { skip }, (t) => {
  const warnings = captureWarnings(t);
  const harness = buildHarness();
  runCycle(t, { success: false, pending: true, errorMsg: "FLUSH_ERROR" }, harness);
  runCycle(t, { success: false, pending: true, errorMsg: "FLUSH_ERROR" }, harness);
  assert.equal(warnings().filter((line) => line.includes("FLUSH_ERROR")).length, 1);
});
