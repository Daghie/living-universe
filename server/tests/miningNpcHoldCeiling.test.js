"use strict";

// An NPC miner mined past its own cargo capacity.
//
// `availableVolume` started at Number.POSITIVE_INFINITY and was replaced only
// for players, so `maximumTransferredQuantity` was infinite for an NPC, the
// normalQuantity clamp was skipped and the critical-hit bonus was uncapped. The
// haul trigger did eventually fire, because it is a fill RATIO -- computed from
// the same overfilled volume, on a hold reporting more than 100% full.
//
// `getFullState` had computed the right answer all along. It was consulted at
// five places and every one was on the jetcan / on-grid-support path; the plain
// ambient loop never asked. These cases pin that it asks now.

// miningRuntime reaches the space runtime, which constructs the world and
// starts its 100 ms tick at import time unless this says otherwise.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// A hull's mining hold is a dogma attribute, so the item types and dogma have
// to be linked in. This is the fast lane's own reference data, not the world
// lane -- no scene is built here.
const reference = require("./helpers/referenceData").linkReferenceData();

const repoRoot = path.join(__dirname, "..", "..");
const miningRuntime = require(path.join(repoRoot, "server/src/services/mining/miningRuntime"));
const miningNpcOperations = require(path.join(
  repoRoot,
  "server/src/services/mining/miningNpcOperations",
));

const { resolveNpcAvailableVolumeM3, nextNpcCycleKey } = miningRuntime._testing;

const VELDSPAR = 1_230;

function buildEntity(units, overrides = {}) {
  return {
    itemID: 9_001,
    typeID: 17_478, // Retriever. Resolved through dogma, not typed as a capacity.
    nativeCargoItems: units > 0
      ? [{ itemID: 0, typeID: VELDSPAR, quantity: units, volume: 0.1 }]
      : [],
    ...overrides,
  };
}

// The capacity has to come from somewhere real for the rest of this file to
// mean anything. If the reference data is not linked there is nothing to
// resolve it from, and a fabricated number would prove only that the stub works.
const CAPACITY_M3 = reference.available
  ? miningNpcOperations.getNpcCargoCapacityM3(buildEntity(0), 0)
  : 0;
const capacityUnavailable = CAPACITY_M3 > 0
  ? false
  : (reference.reason || "the hull's mining hold did not resolve to a capacity");

test("an NPC hold has a ceiling, and it is the hull's own", { skip: capacityUnavailable }, () => {
  const empty = resolveNpcAvailableVolumeM3(buildEntity(0));

  assert.ok(
    Number.isFinite(empty.availableVolume),
    "this is the defect: an infinite hold skipped every clamp below it",
  );
  assert.equal(empty.availableVolume, CAPACITY_M3);
  assert.equal(empty.fullState.capacityM3, CAPACITY_M3);
  assert.equal(empty.fullState.operationallyFull, false);
});

test("room left shrinks by exactly what is already aboard", { skip: capacityUnavailable }, () => {
  const halfFullUnits = Math.floor((CAPACITY_M3 / 2) / 0.1);
  const partial = resolveNpcAvailableVolumeM3(buildEntity(halfFullUnits));

  assert.equal(
    Number(partial.availableVolume.toFixed(4)),
    Number((CAPACITY_M3 - (halfFullUnits * 0.1)).toFixed(4)),
  );
  assert.ok(partial.availableVolume > 0);
});

test("a hold that cannot take another unit reports no room at all", { skip: capacityUnavailable }, () => {
  const fullUnits = Math.floor(CAPACITY_M3 / 0.1);
  const full = resolveNpcAvailableVolumeM3(buildEntity(fullUnits));

  assert.ok(
    full.availableVolume < 0.1 || full.fullState.operationallyFull,
    "a full hold has to stop the cycle, or the clamp it feeds is decorative",
  );
});

// A hull whose capacity resolves to nothing at all is a genuine unknown rather
// than an infinite hold, but clamping it to zero would stop the miner dead --
// which is worse than the behaviour every NPC had before this.
test("a hull with no resolvable capacity is left uncapped rather than stalled", () => {
  const unknown = resolveNpcAvailableVolumeM3(buildEntity(0, { typeID: 0 }));

  assert.equal(unknown.fullState.capacityM3, 0);
  assert.equal(unknown.availableVolume, Number.POSITIVE_INFINITY);
});

test("a cycle key is unique per module and counts up", () => {
  const entity = buildEntity(0);
  const first = nextNpcCycleKey(entity, { itemID: 4_010 });
  const second = nextNpcCycleKey(entity, { itemID: 4_010 });
  const otherLane = nextNpcCycleKey(entity, { itemID: 4_011 });

  assert.equal(second.sequence, first.sequence + 1);
  assert.equal(second.key, `9001:4010:${second.sequence}`);
  assert.equal(otherLane.sequence, 1, "each module counts its own cycles");
  assert.notEqual(second.key, otherLane.key);
});
