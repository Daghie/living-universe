"use strict";

// A mining cycle had no key, and applied its delta without checking it.
//
// `applyMiningDelta` subtracted what the cycle took and nothing ever asked
// whether the belt lost exactly that much, or whether what entered the hold was
// the normal yield plus the critical bonus and nothing else. Both are recorded
// per cycle now, keyed entity:module:sequence, so a discrepancy is a query
// after the fact rather than a number nobody can reconstruct.
//
// The repository is injected, so no database is opened and this runs in the
// fast lane.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  createMiningCustodyStore,
  CUSTODY_TABLE,
} = require(path.join(repoRoot, "server/src/services/mining/miningCustodyStore"));

const VELDSPAR = 1_230;

// A minimal stand-in for the gameStore: slash-separated paths over a nested
// object, which is the shape the real repository presents.
function buildFakeRepo() {
  const tables = {};
  function segments(pathArg) {
    return String(pathArg || "/").split("/").filter(Boolean);
  }
  return {
    tables,
    ensureTable: (table) => {
      if (!tables[table]) tables[table] = {};
      return { success: true };
    },
    read: (table, pathArg) => {
      let node = tables[table];
      if (node === undefined) return { success: false, errorMsg: "TABLE_NOT_FOUND" };
      for (const key of segments(pathArg)) {
        if (!node || typeof node !== "object" || !(key in node)) return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
        node = node[key];
      }
      return { success: true, data: node };
    },
    write: (table, pathArg, value) => {
      if (!tables[table]) tables[table] = {};
      const keys = segments(pathArg);
      if (keys.length <= 0) {
        tables[table] = value;
        return { success: true };
      }
      let node = tables[table];
      for (const key of keys.slice(0, -1)) {
        if (!node[key] || typeof node[key] !== "object") node[key] = {};
        node = node[key];
      }
      node[keys[keys.length - 1]] = value;
      return { success: true };
    },
    remove: (table, pathArg) => {
      const keys = segments(pathArg);
      let node = tables[table];
      for (const key of keys.slice(0, -1)) {
        if (!node || typeof node !== "object") return { success: false };
        node = node[key];
      }
      if (node && typeof node === "object") delete node[keys[keys.length - 1]];
      return { success: true };
    },
  };
}

function buildStore(options = {}) {
  const repo = buildFakeRepo();
  const warnings = [];
  const store = createMiningCustodyStore({
    repo,
    logger: { info() {}, warn: (message) => warnings.push(String(message)), error() {} },
    ...options,
  });
  return { store, repo, warnings };
}

function cycle(overrides = {}) {
  // A cycle that adds up: the belt lost 110, the hold took the 100 normal plus
  // the 5 critical bonus, and 10 was wasted.
  return {
    key: "9001:4010:1",
    entityID: 9_001,
    moduleID: 4_010,
    sequence: 1,
    targetID: 5_500,
    typeID: VELDSPAR,
    requestedQuantity: 200,
    transferredQuantity: 105,
    normalQuantity: 100,
    criticalQuantity: 5,
    wastedQuantity: 10,
    sourceBefore: 1_000,
    sourceAfter: 890,
    availableVolumeM3: 500,
    capacityM3: 5_000,
    cycleAtMs: 1_000,
    ...overrides,
  };
}

test("a cycle that adds up records that it did", () => {
  const { store, warnings } = buildStore();
  const result = store.recordCycle(cycle());

  assert.equal(result.success, true);
  assert.equal(result.data.depletionHolds, true);
  assert.equal(result.data.transferHolds, true);
  assert.deepEqual(warnings, [], "an assertion that holds is not worth a log line");
  assert.deepEqual(store.listFailedAssertions(), []);
  assert.equal(store.getCycle("9001:4010:1").typeID, VELDSPAR);
});

test("the belt losing the wrong amount is recorded and said out loud", () => {
  const { store, warnings } = buildStore();
  // 1,000 -> 900 is 100 gone, but the cycle claims 100 mined plus 10 wasted.
  const result = store.recordCycle(cycle({ sourceAfter: 900 }));

  assert.equal(result.data.depletionHolds, false);
  assert.equal(result.data.transferHolds, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /failed an accounting assertion/);
  assert.equal(store.listFailedAssertions().length, 1);
});

test("a hold taking more than normal plus critical is recorded and said out loud", () => {
  const { store, warnings } = buildStore();
  const result = store.recordCycle(cycle({ transferredQuantity: 130 }));

  assert.equal(result.data.transferHolds, false);
  assert.equal(warnings.length, 1);
  assert.equal(store.listFailedAssertions().length, 1);
});

// A cycle that finishes a roid legitimately depletes less than it asked for,
// because remainingQuantity floors at zero. Dhaginator asserts strict equality
// because he never over-requests; ours has to allow the last cycle on a rock.
test("the cycle that empties a roid is not a failed assertion", () => {
  const { store, warnings } = buildStore();
  const result = store.recordCycle(cycle({
    sourceBefore: 40,
    sourceAfter: 0,
    normalQuantity: 100,
    wastedQuantity: 10,
    criticalQuantity: 5,
    transferredQuantity: 105,
  }));

  assert.equal(result.data.depletionHolds, true, "40 available, 40 taken");
  assert.deepEqual(warnings, []);
});

test("the journal is a ring, so a long-running fleet cannot grow it without bound", () => {
  const { store, repo } = buildStore({ maxCycleRows: 100 });
  for (let sequence = 1; sequence <= 150; sequence += 1) {
    store.recordCycle(cycle({ key: `9001:4010:${sequence}`, sequence, cycleAtMs: 1_000 + sequence }));
  }

  const rows = repo.tables[CUSTODY_TABLE].cyclesByKey;
  assert.equal(Object.keys(rows).length, 100);
  assert.equal(store.getCycle("9001:4010:50"), null, "the oldest fell off the front");
  assert.ok(store.getCycle("9001:4010:150"), "the newest is still there");
  assert.equal(store.listCycles(3)[0].sequence, 150, "newest first");
});

// The journal runs inside the 100 ms tick, so the shape of its cost per write
// matters more than any one measurement. Measured on 2026-08-29 against a real
// gameStore at the shipped 20,000-row ring, a steady-state write costs 0.055 ms
// -- 18,000 a second, where ten fleets of five miners with two modules each need
// under two -- and the number that matters is that it does not depend on the
// ring size. `tools/mining/measureCycleJournalRate.js` takes the timing; this
// pins the shape, by counting store operations rather than milliseconds, which
// is the same claim without the flakiness of a clock.
test("a write costs the same whether the ring holds a hundred rows or ten thousand", () => {
  function operationsPerSteadyStateWrite(maxCycleRows) {
    const { store, repo } = buildStore({ maxCycleRows });
    for (let sequence = 1; sequence <= maxCycleRows; sequence += 1) {
      store.recordCycle(cycle({ key: `9001:4010:${sequence}`, sequence, cycleAtMs: 1_000 + sequence }));
    }
    // Count only what happens once the ring is full and every write evicts.
    let writes = 0;
    let removes = 0;
    let reads = 0;
    const realWrite = repo.write;
    const realRemove = repo.remove;
    const realRead = repo.read;
    repo.write = (...args) => { writes += 1; return realWrite(...args); };
    repo.remove = (...args) => { removes += 1; return realRemove(...args); };
    repo.read = (...args) => { reads += 1; return realRead(...args); };
    for (let index = 0; index < 20; index += 1) {
      const sequence = maxCycleRows + 1 + index;
      store.recordCycle(cycle({ key: `9001:4010:${sequence}`, sequence, cycleAtMs: 9_000 + sequence }));
    }
    return { writes: writes / 20, removes: removes / 20, reads: reads / 20 };
  }

  const small = operationsPerSteadyStateWrite(100);
  const large = operationsPerSteadyStateWrite(10_000);
  assert.deepEqual(small, { writes: 1, removes: 1, reads: 0 });
  assert.deepEqual(
    large,
    small,
    "a hundred-fold larger ring must not make a write cost more",
  );
});

test("a key that could walk out of its own path is refused rather than written", () => {
  const { store } = buildStore();
  for (const key of ["", "9001/4010/1", "../ledger", "a b"]) {
    const result = store.recordCycle(cycle({ key }));
    assert.equal(result.success, false, `accepted an unsafe key: ${JSON.stringify(key)}`);
    assert.equal(result.errorMsg, "CYCLE_KEY_INVALID");
  }
});

test("the ledger, the holdings and the receipts survive a round trip", () => {
  const { store } = buildStore();
  assert.equal(store.load(), null, "an untouched store restores nothing");

  store.saveLedger({ minedUnitsByTypeID: { [VELDSPAR]: 500 }, deliveryCount: 2 });
  store.saveHolding(9_001, { [VELDSPAR]: 300 });
  store.saveHolding(9_002, { [VELDSPAR]: 200 });
  store.saveDelivery({ manifestID: "9001:1000:7", serial: 7, totalUnits: 120 });

  const snapshot = store.load();
  assert.equal(snapshot.ledger.deliveryCount, 2);
  assert.deepEqual(snapshot.holdingsByEntityID["9001"], { [VELDSPAR]: 300 });
  assert.equal(snapshot.deliveries.length, 1);
  assert.equal(
    snapshot.nextManifestSerial,
    8,
    "the serial resumes above the highest one written, so a replay is still recognised",
  );

  store.removeHolding(9_001);
  assert.equal(store.load().holdingsByEntityID["9001"], undefined);
  store.clear();
  assert.equal(store.load(), null);
});
