"use strict";

// b23 D1.2 guard: mining one rock down in a 5,700-rock system re-serialises one
// 32-rock row on the game thread, with a partial (not whole-table) diff. A
// whole-system write on the tick path re-serialises every row of the system and
// fails this. (spec SPEC-b23-D1 R2)

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const database = require("../src/gameStore");
const ledger = require("../src/utils/mainThreadBlockLedger");
const fixture = require("./helpers/miningRowFixture");

const T = "miningRuntimeState";
const SYSTEM_ID = 30003001;
test.after(() => database._closeSqliteForTests());

function flushWindow() {
  assert.equal(database.flushTableSync(T).success, true);
  const window = ledger.takeTelemetryWindow();
  return {
    rows: window.rows.find(entry => entry.table === T) || { serializedRows: 0, fullFlushes: 0, flushes: 0 },
    diff: window.phases.find(entry => entry.label === `diff:${T}`),
  };
}

// 12 belts x 475 rocks = 5,700 rocks, the b22 bundle-end busiest system.
const system = fixture.system(SYSTEM_ID, 12, 475, 4);
const rockIDs = Object.keys(system.entities);

test("a 5,700-rock system mined one rock at a time re-serialises one row per flush", () => {
  assert.equal(rockIDs.length, 5700);
  assert.equal(database.write(T, `/systems/${SYSTEM_ID}`, system).success, true);
  flushWindow();
  for (const rockID of [rockIDs[0], rockIDs[2000], rockIDs[5699]]) {
    const path = `/systems/${SYSTEM_ID}/entities/${rockID}`;
    const rock = database.read(T, path).data;
    assert.equal(database.write(T, path, { ...rock, remainingQuantity: rock.remainingQuantity - 1,
      revision: rock.revision + 1 }).success, true);
    // Diff measured at about 0.9 ms here (14 Nov); work is asserted, not time.
    const { rows } = flushWindow();
    assert.equal(rows.flushes, 1);
    assert.equal(rows.fullFlushes, 0, "the flush was a partial diff");
    // One 32-rock row, plus the 2-byte "{}" skeleton row of the systems group.
    assert.ok(rows.serializedRows <= 2, `re-serialised ${rows.serializedRows} rows`);
    assert.ok(rows.serializedBytes < 16_000, `${rows.serializedBytes} bytes`);
  }
});

test("mutant: a whole-system entities write re-serialises every rock row", () => {
  const entities = database.read(T, `/systems/${SYSTEM_ID}/entities`).data;
  assert.equal(database.write(T, `/systems/${SYSTEM_ID}/entities`, { ...entities,
    [rockIDs[1]]: { ...entities[rockIDs[1]], remainingQuantity: 1 } }).success, true);
  const { rows } = flushWindow();
  assert.ok(rows.serializedRows > 100, `the guard sees ${rows.serializedRows} rows`);
});
