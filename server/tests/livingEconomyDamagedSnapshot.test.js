"use strict";

// A damaged V2 snapshot row used to read back as a healthy world.
//
// Measured on 2026-08-28: overwrite the events row with entries the assembler
// cannot use, and readState() answers with an empty ring while
// getPersistenceStatus() still says `source: "v2", lastError: null` - byte for
// byte what an undamaged world reports. The empty ring is a deliberate repair
// and is not what these cases guard; the silence around it was the defect, so
// what is asserted here is that the repair is now *reported*.
//
// Needs a game store, so the isolation helper comes first and every product
// import comes after it.

require(require("path").join(__dirname, "helpers/isolatedGameStore"));

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const database = require(path.join(repoRoot, "server/src/gameStore"));
const economyState = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingEconomyState",
));

const TABLE_NAME = "npcRuntimeState";
const EVENTS_PATH = "/livingEconomyEventsV2";

function writeHealthySnapshot(eventCount) {
  const state = economyState.readState();
  state.events = Array.from({ length: eventCount }, (unused, index) => ({
    eventID: `LEE-${String(10_000_000 + index)}`,
    kind: "test",
    atMs: 1_700_000_000_000 + index,
  }));
  state.nextEventNumber = 10_000_000 + eventCount;
  const result = economyState.writeState(state, { dirtyEvents: true });
  assert.equal(result.success, true, "the seeding write must land");
}

test("a healthy V2 snapshot reports no repair", () => {
  writeHealthySnapshot(250);

  assert.equal(economyState.readState().events.length, 250);
  const status = economyState.getPersistenceStatus();
  assert.equal(status.source, "v2");
  assert.equal(status.lastError, null);
  assert.equal(
    status.lastCoercion,
    null,
    "an undamaged read must not claim anything was repaired",
  );
});

test("assembling a snapshot leaves stored nested metadata unchanged", () => {
  writeHealthySnapshot(12);
  // The procurement review (without its orders) is a row of its own; orders are a collection.
  const meta = database.read(TABLE_NAME, "/livingEconomyProcurementV2").data;
  assert.equal(Object.hasOwn(meta.procurement, "orders"), false);
  const before = JSON.stringify(meta);
  economyState.readState();
  assert.equal(JSON.stringify(meta), before, "a read must not attach orders to the stored metadata");
});

test("a mangled events row still loads, and now says so", () => {
  writeHealthySnapshot(250);
  assert.equal(economyState.readState().events.length, 250);

  // What the probe did: replace the row with entries that share one eventID and
  // carry no container, so nothing about the row is usable.
  const damaged = Array.from({ length: 4096 }, () => ({ eventID: "LEE-10000000" }));
  assert.equal(
    database.write(TABLE_NAME, EVENTS_PATH, damaged, { force: true }).success,
    true,
  );

  // The behaviour is unchanged and deliberate: an empty ring, no throw, even
  // under strict.
  assert.deepEqual(economyState.readState({ strict: true }).events, []);

  const status = economyState.getPersistenceStatus();
  assert.equal(status.source, "v2", "the snapshot is still the source it was");
  assert.ok(status.lastCoercion, "a lost event ring must not read as healthy");
  assert.ok(
    status.lastCoercion.paths.includes("events"),
    `the events row must be named, got ${JSON.stringify(status.lastCoercion.paths)}`,
  );
  assert.equal(
    status.lastCoercion.rowsLost,
    4096,
    "the report must say how much did not survive",
  );
});

test("a repaired read does not leave the flag set for the next one", () => {
  writeHealthySnapshot(250);
  const damaged = Array.from({ length: 8 }, () => ({ eventID: "LEE-10000000" }));
  database.write(TABLE_NAME, EVENTS_PATH, damaged, { force: true });
  economyState.readState();
  assert.ok(economyState.getPersistenceStatus().lastCoercion);

  writeHealthySnapshot(12);
  assert.equal(economyState.readState().events.length, 12);
  assert.equal(
    economyState.getPersistenceStatus().lastCoercion,
    null,
    "a clean read after a repaired one must report clean",
  );
});

test.after(() => {
  try {
    database._closeSqliteForTests();
  } catch (error) {
    /* the scratch store is deleted on exit either way */
  }
});
