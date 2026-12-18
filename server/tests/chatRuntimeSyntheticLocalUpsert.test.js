"use strict";

// The incremental Local update the Living Universe presence sync makes every
// tick: upsertSyntheticLocalMembers with the few pilots whose presence changed.
// It used to rebuild and diff the whole synthetic population on each call
// (copy every member, JSON-compare every member), which with every Living
// Universe pilot in Local -- docked ones included since 28 Oct 2026 -- is 5,000
// comparisons per tick for a handful of changes. The behaviour cases pin what a
// caller sees; the work-count case pins that the cost follows the batch.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const chatRuntime = require("../src/_secondary/chat/chatRuntime");

const SOURCE = "upsert_cost_test";
const OTHER = "upsert_cost_other";
const SYSTEM_A = 30000142;
const SYSTEM_B = 30000144;

function member(characterID, solarSystemID, extra = {}) {
  return {
    characterID,
    characterName: `Pilot ${characterID}`,
    corporationID: 1000035,
    solarSystemID,
    localVisible: true,
    ...extra,
  };
}

function recordEvents(t) {
  const events = [];
  const listeners = {
    "synthetic-local-join": (event) => events.push(["join", event.pilot.characterID, event.solarSystemID]),
    "synthetic-local-leave": (event) => events.push(["leave", event.characterID, event.solarSystemID]),
    "synthetic-local-refresh": (event) => events.push(["refresh", event.pilot.characterID, event.solarSystemID]),
  };
  for (const [name, listener] of Object.entries(listeners)) chatRuntime.on(name, listener);
  t.after(() => {
    for (const [name, listener] of Object.entries(listeners)) chatRuntime.off(name, listener);
  });
  return events;
}

function ids(systemID) {
  return chatRuntime.getSyntheticLocalMembers(systemID).map((pilot) => pilot.characterID);
}

function reset() {
  chatRuntime.syncSyntheticLocalMembers([], { sourceID: SOURCE });
  chatRuntime.syncSyntheticLocalMembers([], { sourceID: OTHER });
}

test("an upsert joins, moves, refreshes and removes only the pilots it is handed", (t) => {
  reset();
  t.after(reset);
  chatRuntime.syncSyntheticLocalMembers([
    member(2120000001, SYSTEM_A),
    member(2120000002, SYSTEM_A),
  ], { sourceID: SOURCE });
  const events = recordEvents(t);

  const result = chatRuntime.upsertSyntheticLocalMembers([
    member(2120000003, SYSTEM_A),
    member(2120000001, SYSTEM_B),
    member(2120000002, SYSTEM_A, { characterName: "Renamed" }),
  ], { sourceID: SOURCE });
  assert.deepEqual(ids(SYSTEM_A), [2120000002, 2120000003]);
  assert.deepEqual(ids(SYSTEM_B), [2120000001]);
  assert.equal(chatRuntime.getSyntheticLocalMembers(SYSTEM_A)[0].characterName, "Renamed");
  assert.deepEqual(
    [...events].sort(),
    [
      ["join", 2120000001, SYSTEM_B],
      ["join", 2120000003, SYSTEM_A],
      ["leave", 2120000001, SYSTEM_A],
      ["refresh", 2120000002, SYSTEM_A],
    ].sort(),
  );
  assert.equal(result.joins, 2);
  assert.equal(result.leaves, 1);
  assert.equal(result.refreshes, 1);
  assert.equal(result.sourceMembers, 3);

  // An unchanged record is no event; a hidden one leaves.
  events.length = 0;
  chatRuntime.upsertSyntheticLocalMembers([
    member(2120000003, SYSTEM_A),
    member(2120000002, SYSTEM_A, { characterName: "Renamed", localVisible: false }),
  ], { sourceID: SOURCE });
  assert.deepEqual(events, [["leave", 2120000002, SYSTEM_A]]);
  assert.deepEqual(ids(SYSTEM_A), [2120000003]);

  // The last record for a character in one batch wins.
  events.length = 0;
  chatRuntime.upsertSyntheticLocalMembers([
    member(2120000004, SYSTEM_A),
    member(2120000004, SYSTEM_B),
  ], { sourceID: SOURCE });
  assert.deepEqual(events, [["join", 2120000004, SYSTEM_B]]);
});

test("an upsert naming another source's pilot throws and changes nothing", (t) => {
  reset();
  t.after(reset);
  chatRuntime.syncSyntheticLocalMembers([member(2120000101, SYSTEM_A)], { sourceID: OTHER });
  chatRuntime.syncSyntheticLocalMembers([member(2120000102, SYSTEM_A)], { sourceID: SOURCE });
  assert.throws(
    () => chatRuntime.upsertSyntheticLocalMembers([
      member(2120000103, SYSTEM_A),
      member(2120000101, SYSTEM_B),
    ], { sourceID: SOURCE }),
    (error) => error.code === "SYNTHETIC_CHAT_CHARACTER_SOURCE_COLLISION",
  );
  assert.deepEqual(ids(SYSTEM_A), [2120000101, 2120000102]);
  assert.deepEqual(ids(SYSTEM_B), []);
});

test("an upsert's cost follows the batch, not the population", (t) => {
  reset();
  t.after(reset);
  const population = [];
  for (let index = 0; index < 5000; index += 1) {
    population.push(member(2120010000 + index, 30000001 + (index % 400)));
  }
  chatRuntime.syncSyntheticLocalMembers(population, { sourceID: SOURCE });

  // Every member comparison is a JSON.stringify of the record; count them.
  let comparisons = 0;
  const original = JSON.stringify;
  t.mock.method(JSON, "stringify", function countedStringify(...args) {
    comparisons += 1;
    return original.apply(JSON, args);
  });
  chatRuntime.upsertSyntheticLocalMembers([
    member(2120010000, 30000400),
    member(2120010001, 30000002, { characterName: "Renamed" }),
  ], { sourceID: SOURCE });
  t.mock.restoreAll();
  assert.ok(comparisons <= 20, `expected a handful of comparisons, got ${comparisons}`);
  assert.ok(ids(30000400).includes(2120010000));
  assert.equal(chatRuntime.getSyntheticLocalMembers(30000001).length, 12);
});
