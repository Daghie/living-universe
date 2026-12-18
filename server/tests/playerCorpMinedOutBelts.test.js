"use strict";

require("./helpers/testEnv")();

// Idle mining looks past belts that are mined out: they are skipped, are not
// looks, and what was learned about a system is shared for an hour.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const world = require("./helpers/referenceData").linkWorldData();
const {
  EMPTY_BELT_MEMO_MS, MAX_BELT_CHECKS_PER_WINDOW, MAX_BELT_LOOKS, createIdleMining,
} = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpIdleMining"));

const ORE = 1230;
const MIN = 60 * 1000;

const cycles = {
  buildOffGridYieldSnapshots: () => [{ miningAmountM3: 10 }],
  runOffGridMiningCycles: ({ mineables }) => ({
    cyclesRun: 1,
    allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 10, transferredQuantity: 10, yieldTypeID: ORE, unitVolume: 0.1 }],
  }),
};

// systems: { [systemID]: { [beltID]: [remaining quantities] } }; [] is a belt
// never generated. Systems chain 1 - 2 - 3 ...
// hidden: { [beltID]: [quantities] }, roids with no row until the belt is
// seeded. seed: "ok", "none" (no such call), "fail" or "throw".
function memoWorld(systems, { sessionsIn = [], jumpRange = 5, hidden = {}, seed = "ok", available } = {}) {
  const row = (beltID, entityID, remainingQuantity) => ({ entityID: Number(entityID), beltID: Number(beltID), yieldKind: "ore", yieldTypeID: ORE, unitVolume: 0.1, remainingQuantity });
  const rows = {};
  for (const [systemID, beltList] of Object.entries(systems)) {
    rows[systemID] = {};
    for (const [beltID, roids] of Object.entries(beltList)) {
      roids.forEach((remaining, index) => { rows[systemID][`${beltID}${index}`] = row(beltID, `${beltID}${index}`, remaining); });
    }
  }
  const counts = { reads: 0, listed: [], seeds: [] };
  const ids = Object.keys(systems).map(Number).sort((a, b) => a - b);
  const miningState = {
    applyPersistedMiningBatch: () => ({ success: true, data: { results: [] } }),
    readPersistedSystemEntities: (systemID) => {
      counts.reads += 1;
      return rows[systemID] || {};
    },
  };
  if (seed !== "none") {
    miningState.ensurePersistedAsteroidBaselines = (systemID, options) => {
      counts.seeds.push(options.beltIDs);
      if (seed === "throw") throw new Error("seed boom");
      if (seed === "fail") return { success: false, errorMsg: "ASTEROID_BASELINE_WRITE_FAILED" };
      let seededCount = 0;
      for (const beltID of options.beltIDs) {
        (hidden[beltID] || []).forEach((remaining, index) => {
          rows[systemID][`${beltID}9${index}`] = row(beltID, `${beltID}9${index}`, remaining);
          seededCount += 1;
        });
        delete hidden[beltID];
      }
      return { success: true, data: { systemID, seededCount } };
    };
  }
  const idle = createIdleMining({
    offGrid: {
      ...cycles,
      listOffGridMineables: ({ systemID, beltID }) => {
        counts.listed.push(beltID);
        return Object.values(rows[systemID]).filter((entry) => entry.beltID === beltID && entry.remainingQuantity > 0 &&
          (!available || available(systemID, entry)));
      },
    },
    miningState,
    isResourceAvailable: available,
    belts: (systemID) => Object.keys(systems[systemID] || {}).map((beltID) => ({ itemID: Number(beltID) })),
    neighbours: (systemID) => ids.filter((id) => Math.abs(id - systemID) === 1),
    getScene: (systemID) => (sessionsIn.includes(systemID) ? { sessions: new Map([[1, {}]]) } : null),
    skillMap: () => new Map(),
    holdCapacityM3: () => 5000,
    jumpRange,
  });
  return { idle, counts, rows };
}

const request = (extra = {}) => ({ homeSystemID: 1, shipTypeID: 32880, modules: [{ typeID: 483, quantity: 1 }], windowMs: 60 * MIN, nowMs: 1_000_000, random: () => 0.5, ...extra });

test("eleven mined-out belts in two systems and a full one in the third: one window finds it", () => {
  const { idle, counts } = memoWorld({
    1: { 11: [0], 12: [0, 0], 13: [0] },
    2: { 21: [0], 22: [0], 23: [0], 24: [0], 25: [0], 26: [0], 27: [0], 28: [0] },
    3: { 31: [500, 500] },
  });
  const planned = idle.plan(request());
  assert.equal(planned.success, true, planned.errorMsg);
  assert.deepEqual([planned.data.systemID, planned.data.beltID, planned.data.beltLooks], [3, 31, 1]);
  assert.deepEqual(counts.listed, [31], "only the full belt was listed");
  assert.equal(counts.reads, 3, "one read a system, as the walk reached it");
});

test("a belt with no rows is not generated yet, and is looked at", () => {
  const { idle, counts } = memoWorld({ 1: { 11: [], 12: [0] }, 2: { 21: [100] } });
  assert.equal(idle.plan(request()).data.beltID, 21);
  assert.deepEqual(counts.listed, [11, 21]);
});

test("a belt with only ice rows, or of another system's belt ID, is not taken for mined out", () => {
  const { idle, counts, rows } = memoWorld({ 1: { 12: [] } });
  rows[1][999] = { entityID: 999, beltID: 12, yieldKind: "ice", remainingQuantity: 0 };
  // an anomaly's spent rock: its site is no belt of the system and is never seeded
  rows[1][998] = { entityID: 998, beltID: 5_830_001_363_001, yieldKind: "ore", remainingQuantity: 0 };
  idle.plan(request());
  assert.deepEqual(counts.listed, [12]);
  assert.deepEqual(counts.seeds, []);
});

test("a moon rock whose generation is not ready is not ore left; once ready, the belt is mined after the hour", () => {
  let ready = false;
  const { idle, counts, rows } = memoWorld({ 1: { 11: [0] }, 2: { 21: [100] } }, {
    available: (systemID, state) => state.resourceSource !== "moon-belt" || ready,
  });
  rows[1][119] = { entityID: 119, beltID: 11, yieldKind: "ore", yieldTypeID: 45490, unitVolume: 10, remainingQuantity: 400, resourceSource: "moon-belt" };
  assert.equal(idle.plan(request()).data.beltID, 21);
  assert.deepEqual(counts.listed, [21], "the waiting moon rock does not make its belt a look");
  ready = true;
  assert.equal(idle.plan(request({ nowMs: 1_000_000 + EMPTY_BELT_MEMO_MS })).data.beltID, 11);
});

test("what was learned is kept an hour and shared by members of different corps", () => {
  const { idle, counts, rows } = memoWorld({ 1: { 11: [0], 12: [0] }, 2: { 21: [100] } });
  assert.equal(idle.plan(request({ spread: 0 })).data.beltID, 21);
  assert.equal(idle.plan(request({ spread: 1, nowMs: 1_000_000 + EMPTY_BELT_MEMO_MS - 1 })).data.beltID, 21);
  assert.deepEqual([counts.reads, counts.seeds.length], [2, 1], "the second member read and seeded nothing");
  rows[1][110].remainingQuantity = 50;
  assert.equal(idle.plan(request({ nowMs: 1_000_000 + EMPTY_BELT_MEMO_MS })).data.beltID, 11, "looked at again after the hour");
});

test("a window learns about no further system once it has checked its share of belts; later windows go on", () => {
  const systems = {};
  const count = MAX_BELT_CHECKS_PER_WINDOW + 6;
  for (let system = 1; system <= count; system += 1) systems[system] = { [system * 10]: [0] };
  systems[count + 1] = { 9999: [100] };
  const { idle, counts } = memoWorld(systems, { jumpRange: 99 });
  const day = { windowMs: 24 * 60 * MIN }; // time to fly that far
  const first = idle.plan(request(day));
  assert.equal(first.errorMsg, "NO_ORE_IN_RANGE");
  assert.equal(first.data.beltLooks, MAX_BELT_LOOKS);
  assert.equal(counts.seeds.length, MAX_BELT_CHECKS_PER_WINDOW);
  assert.equal(idle.plan(request(day)).data.beltID, 9999);
  assert.equal(counts.seeds.length, count, "each belt checked once");
});

test("a belt mined out since its system was learned about is listed once more, then skipped", () => {
  const { idle, counts, rows } = memoWorld({ 1: { 11: [100] }, 2: { 21: [100] } });
  assert.equal(idle.plan(request()).data.beltID, 11);
  rows[1][110].remainingQuantity = 0;
  assert.equal(idle.plan(request()).data.beltID, 21);
  assert.equal(idle.plan(request()).data.beltID, 21);
  assert.deepEqual(counts.listed, [11, 11, 21, 21]);
});

test("a raw empty listing mined out after the system was learned is remembered and skipped next window", () => {
  // Opus FINAL-75c finding 3: without the memo every window spends its four looks on the same
  // empty belts and never reaches the full belt in the next system.
  const { idle, counts, rows } = memoWorld({ 1: { 11: [100], 12: [100], 13: [100], 14: [100] }, 2: { 21: [500] } });
  const T = 1_000_000;
  assert.equal(idle.plan(request({ nowMs: T })).data.beltID, 11, "window one learns the system with every belt full");
  for (const row of Object.values(rows[1])) row.remainingQuantity = 0;
  assert.equal(idle.plan(request({ nowMs: T + 60_000 })).errorMsg, "NO_ORE_IN_RANGE",
    "window two spends all four looks on the now-empty belts");
  assert.deepEqual(counts.listed.slice(-4), [11, 12, 13, 14], "window two lists the four now-empty belts once");
  counts.listed.length = 0;
  const third = idle.plan(request({ nowMs: T + 120_000 }));
  assert.equal(third.success, true, third.errorMsg);
  assert.equal(third.data.beltID, 21, "window three skips the remembered belts and finds belt 21");
  assert.deepEqual(counts.listed, [21], "a remembered empty belt is not listed again");
});

test("spent rows whose seeding fails for a while are not remembered: the belt is mined once seeding works", () => {
  const { idle, counts, rows } = memoWorld({ 1: { 11: [0] } }, { seed: "fail" });
  assert.equal(idle.plan(request()).errorMsg, "NO_ORE_IN_RANGE");
  rows[1][1190] = { entityID: 1190, beltID: 11, yieldKind: "ore", yieldTypeID: ORE, unitVolume: 0.1, remainingQuantity: 500 };
  assert.equal(idle.plan(request()).data.beltID, 11);
  assert.deepEqual(counts.listed, [11, 11]);
});

test("an empty listing of a belt that could not be seeded is not remembered", () => {
  // No rows at all: the listing is empty because its seeding failed.
  const { idle, counts } = memoWorld({ 1: { 11: [] } });
  idle.plan(request());
  idle.plan(request());
  assert.deepEqual(counts.listed, [11, 11]);
});

test("spent rows with roids that have no row yet: only the suspects are seeded, and the belt is mined", () => {
  const { idle, counts } = memoWorld({ 1: { 11: [0, 0], 12: [0], 13: [40] } }, { hidden: { 11: [500, 500] } });
  assert.equal(idle.plan(request()).data.beltID, 11);
  assert.deepEqual(counts.seeds, [[11, 12]]);
});

test("seeding that fails, throws or is missing leaves the listing to decide", () => {
  for (const seed of ["fail", "throw", "none"]) {
    const { idle, counts } = memoWorld({ 1: { 11: [0, 0] } }, { seed });
    assert.equal(idle.plan(request()).errorMsg, "NO_ORE_IN_RANGE", seed);
    assert.deepEqual(counts.listed, [11], seed);
  }
});

test("occupied systems are skipped before any read; with a belt known mined out it is not only occupied", () => {
  const only = memoWorld({ 1: { 11: [100] }, 2: { 21: [100] } }, { sessionsIn: [1, 2] });
  assert.equal(only.idle.plan(request()).errorMsg, "BELTS_OCCUPIED");
  assert.equal(only.counts.reads, 0);
  const mixed = memoWorld({ 1: { 11: [100] }, 2: { 21: [0] } }, { sessionsIn: [1] });
  assert.equal(mixed.idle.plan(request()).errorMsg, "NO_ORE_IN_RANGE");
});

test("the belt a member was seen mining is still planned for the rest of its window", () => {
  const { idle, counts, rows } = memoWorld({ 1: { 11: [0], 12: [0] }, 2: { 21: [100] } }, {});
  assert.equal(idle.plan(request()).data.beltID, 21);
  rows[1][110].remainingQuantity = 30; // refilled behind the memo
  const watched = idle.plan(request({ preferBeltID: 11, onGridMs: 10 * MIN }));
  assert.deepEqual([watched.data.beltID, watched.data.minedMs], [11, 47 * MIN]);
  assert.ok(counts.listed.includes(11));
});

test("real belts: spent rows beside roids with no row are mined; with every row spent the belt is skipped", { skip: world.available ? false : world.reason }, () => {
  const miningState = require("../src/services/mining/miningRuntimeState");
  const worldData = require("../src/space/worldData");
  const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");
  const systemID = 30000144;
  const belts = worldData.getAsteroidBeltsForSystem(systemID).slice(0, 2);
  const beltIDs = belts.map((belt) => Number(belt.itemID)).sort((a, b) => a - b);
  assert.equal(beltIDs.length, 2);
  const listed = [];
  const offGrid = createMiningOffGridCycleService({
    buildMiningModuleSnapshot: () => null,
    resolveItemByTypeID: () => null,
    readPersistedSystemEntities: (id) => miningState.readPersistedSystemEntities(id),
    ensurePersistedAsteroidBaselines: (id, options) => miningState.ensurePersistedAsteroidBaselines(id, options),
  });
  const build = () => createIdleMining({
    offGrid: { ...cycles, listOffGridMineables: (options) => { listed.push(options.beltID); return offGrid.listOffGridMineables(options); } },
    miningState,
    belts: (id) => (id === systemID ? belts : []),
    neighbours: () => [],
    skillMap: () => new Map(),
    holdCapacityM3: () => 5000,
  });
  const rowsOf = (beltID) => Object.values(miningState.readPersistedSystemEntities(systemID)).filter((state) => Number(state.beltID) === beltID);
  miningState.ensurePersistedAsteroidBaselines(systemID, { beltIDs, flush: false });
  const [first, second] = beltIDs;
  // As a player leaves it: two rocks mined out, the others never saved.
  rowsOf(first).forEach((state, index) => {
    if (index < 2) miningState.writePersistedSystemEntity(systemID, state.entityID, { ...state, remainingQuantity: 0 });
    else miningState.removePersistedSystemEntity(systemID, state.entityID);
  });
  assert.equal(rowsOf(first).length, 2);
  assert.equal(build().plan(request({ homeSystemID: systemID, nowMs: 1 })).data.beltID, first, "the unsaved rocks are ore");
  assert.ok(rowsOf(first).length > 2);

  for (const state of rowsOf(first)) miningState.writePersistedSystemEntity(systemID, state.entityID, { ...state, remainingQuantity: 0 });
  listed.length = 0;
  assert.equal(build().plan(request({ homeSystemID: systemID, nowMs: 1 })).data.beltID, second);
  assert.deepEqual(listed, [second], "the mined-out belt was not a look");
});
