"use strict";
require("./helpers/testEnv")();

// The Map activity ring is saved at mapTelemetry /livingActivity/<slot>. SQLite keeps a table's
// top-level key as ONE row unless the table lists it in ROW_GROUPS, so without the entry every
// 5-minute flush rewrote all 24 hourly slots. These tests judge the stored rows themselves, using
// the store's own explode/assemble encoding over a table object the way the flush path sees it.

const test = require("node:test");
const assert = require("node:assert/strict");

const sqliteStore = require("../src/gameStore/sqliteStore");
const activity = require("../src/services/map/livingMapActivity");

const HOUR = 3_600_000;
const T0 = Math.floor(Date.UTC(2026, 10, 14, 12) / HOUR) * HOUR;
const noShutdown = () => () => {};

// A store over a mapTelemetry table object. It records which stored rows each save changed.
function rowStore() {
  const table = {};
  const changedRows = [];
  return {
    table,
    changedRows,
    load() { return table.livingActivity ? JSON.parse(JSON.stringify(table.livingActivity)) : null; },
    saveSlot(index, row) {
      const before = JSON.parse(JSON.stringify(sqliteStore.explodeToRows("mapTelemetry", table)));
      (table.livingActivity || (table.livingActivity = {}))[index] = JSON.parse(JSON.stringify(row));
      const after = sqliteStore.explodeToRows("mapTelemetry", table);
      for (const key of Object.keys(after)) {
        if (JSON.stringify(after[key]) !== JSON.stringify(before[key])) changedRows.push(key);
      }
      return true;
    },
  };
}

test.beforeEach(() => activity._testing.reset());
test.afterEach(() => activity._testing.reset());

test("livingActivity is a mapTelemetry row group: each slot is its own row", () => {
  assert.ok(sqliteStore.rowGroupsFor("mapTelemetry").includes("livingActivity"));
  const rows = sqliteStore.explodeToRows("mapTelemetry", {
    livingActivity: { 3: { hour: 3, jumps: [[1, 2]], kills: [] }, 4: { hour: 4, jumps: [], kills: [[1, 1]] } },
  });
  assert.deepEqual(Object.keys(rows).sort(), ["livingActivity", `livingActivity${sqliteStore.ROW_KEY_SEP}3`, `livingActivity${sqliteStore.ROW_KEY_SEP}4`]);
});

test("a flush rewrites only the dirty slot's row, not the other 23", () => {
  const store = rowStore();
  for (let hour = 0; hour < 24; hour += 1) activity.recordJump(30_000_001 + hour, 1, T0 + hour * HOUR);
  activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 + 23 * HOUR });
  assert.equal(activity.flush(), 24);
  store.changedRows.length = 0;

  activity.recordJump(30_000_001, 1, T0 + 23 * HOUR); // one bump in the current hour
  assert.equal(activity.flush(), 1);
  assert.deepEqual(store.changedRows, [`livingActivity${sqliteStore.ROW_KEY_SEP}${(T0 / HOUR + 23) % 24}`]);
});

test("save then reload gives identical counts", () => {
  const store = rowStore();
  activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 + 5 * HOUR });
  activity.recordJump(30_000_001, 3, T0 + 2 * HOUR);
  activity.recordKill(30_000_002, T0 + 5 * HOUR);
  activity.flush();
  // Through the store's row encoding and back, as a restart reads it.
  const rows = sqliteStore.explodeToRows("mapTelemetry", store.table);
  const reloaded = sqliteStore.assembleFromRows("mapTelemetry", JSON.parse(JSON.stringify(rows)));
  const expectedJumps = [...activity.listJumpCounts(24, T0 + 5 * HOUR)];
  const expectedKills = [...activity.listKillCounts(24, T0 + 5 * HOUR)];
  activity._testing.reset();
  activity.startPersistence({ store: { load: () => reloaded.livingActivity, saveSlot: () => true }, registerShutdown: noShutdown, nowMs: T0 + 5 * HOUR });
  assert.deepEqual([...activity.listJumpCounts(24, T0 + 5 * HOUR)], expectedJumps);
  assert.deepEqual([...activity.listKillCounts(24, T0 + 5 * HOUR)], expectedKills);
  assert.equal(expectedJumps[0][1], 3);
});

test("a slot reused 24 h later replaces its own row; the ring never holds more than 24 rows", () => {
  const store = rowStore();
  activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 });
  for (let hour = 0; hour < 60; hour += 1) {
    activity.recordJump(30_000_001, 1, T0 + hour * HOUR);
    activity.flush();
  }
  const rows = sqliteStore.explodeToRows("mapTelemetry", store.table);
  assert.equal(Object.keys(rows).length, 25); // 24 slot rows + the group skeleton
  const slot = rows[`livingActivity${sqliteStore.ROW_KEY_SEP}${(T0 / HOUR + 59) % 24}`];
  assert.equal(slot.hour, T0 / HOUR + 59);
});

test("a row removed from the table object is a deleted row for the flush path", () => {
  const table = { livingActivity: { 1: { hour: 1, jumps: [], kills: [] } } };
  const key = `livingActivity${sqliteStore.ROW_KEY_SEP}1`;
  assert.ok(sqliteStore.rowValueForKey("mapTelemetry", table, key));
  delete table.livingActivity[1];
  assert.equal(sqliteStore.rowValueForKey("mapTelemetry", table, key), undefined);
});
