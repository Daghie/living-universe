"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createSafeReturns } = require("../src/_secondary/capsuleerRecovery/safeReturns");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

test("a deferred completion keeps the pilot held and retries only the tombstone", () => {
  const row = { id: "return", actorID: "a", issueToken: "fit", corporationID: 42, phase: "prepared", worldCreatedAtMs: 1 };
  const actor = { actorID: "a", corporationID: 42, stockReservationID: "fit" };
  const writes = [];
  let credits = 0, removals = 0, busy = true;
  const storage = {
    *entries() { yield [row.id, row]; },
    put(_group, id, value) {
      writes.push(value.phase);
      if (busy && value.phase === "complete") throw Object.assign(Error("busy"), { pending: true });
    },
  };
  const returns = createSafeReturns({ DeadlineQueue, storage, epoch: () => 1, pending: () => false,
    credit() { credits++; return true; }, project: () => true, remove() { removals++; return true; } });
  assert.equal(returns.tick(100).pending, 1);
  assert.equal(returns.blocked(actor), true);
  busy = false;
  assert.equal(returns.tick(1100).completed, 1);
  assert.equal(returns.blocked(actor), false);
  assert.deepEqual(writes, ["prepared", "complete", "complete"]);
  assert.equal(credits, 1);
  assert.equal(removals, 1);
});

test("ordinary return work uses one history index, bounds retries and rotates past a blocked pilot", () => {
  const rows = new Map(); let reads = 0, visited = 0;
  for (let i = 0; i < 10000; i++) rows.set(`history-${i}`, { id: `history-${i}`, phase: "complete", worldCreatedAtMs: 1 });
  for (const actorID of ["a", "b", "c"]) rows.set(actorID, { id: actorID, actorID, corporationID: 42,
    issueToken: `fit-${actorID}`, phase: "prepared", worldCreatedAtMs: 1 });
  const storage = { get: (_group, id) => structuredClone(rows.get(id)),
    put: (_group, id, row) => rows.set(id, structuredClone(row)),
    *entries() { reads++; for (const entry of rows) { visited++; yield entry; } } };
  const returns = createSafeReturns({ DeadlineQueue, storage, epoch: () => 1, pending: () => false,
    credit: row => row.actorID !== "a", project: () => true });
  const actor = { actorID: "a", corporationID: 42, stockReservationID: "fit-a" };
  for (let i = 0; i < 1000; i++) assert.equal(returns.blocked(actor), true);
  assert.equal(reads, 1); assert.equal(visited, 10003);
  assert.deepEqual(returns.tick(100, { limit: 1, budgetMs: 100 }), { visited: 1, completed: 0, pending: 3 });
  assert.deepEqual(returns.tick(100, { limit: 1, budgetMs: 100 }), { visited: 1, completed: 1, pending: 2 });
  assert.deepEqual(returns.tick(100, { limit: 1, budgetMs: 100 }), { visited: 1, completed: 1, pending: 1 });
  assert.deepEqual(returns.tick(100, { limit: 1, budgetMs: 100 }), { visited: 0, completed: 0, pending: 1 });
  assert.equal(returns.blocked({ ...actor, actorID: "b", stockReservationID: "fit-b" }), false);
  assert.equal(reads, 1); assert.equal(visited, 10003, "ordinary ticks never revisit completed history");
});

for (const boundary of ["first read", "partial iteration"]) {
  test(`an interrupted ${boundary} stays visible until the complete return index is rebuilt`, () => {
    const rows = ["a", "b"].map(actorID => ({ id: actorID, actorID, corporationID: 42,
      issueToken: `fit-${actorID}`, phase: "prepared", worldCreatedAtMs: 1 }));
    let reads = 0, refused = true;
    const storage = { get: (_group, id) => structuredClone(rows.find(row => row.id === id)), put() {},
      *entries() {
        reads++;
        if (boundary === "partial iteration") yield [rows[0].id, rows[0]];
        if (refused) throw Error("RETURN_READ_REFUSED");
        for (const row of rows) yield [row.id, row];
      } };
    const returns = createSafeReturns({ DeadlineQueue, storage, epoch: () => 1, pending: () => false,
      credit: () => true, project: () => true });
    const actors = rows.map(row => ({ actorID: row.actorID, corporationID: 42, stockReservationID: row.issueToken }));
    assert.throws(() => returns.resume(), /RETURN_READ_REFUSED/);
    assert.throws(() => returns.blocked(actors[1]), /RETURN_READ_REFUSED/, "failure cannot become an empty authoritative index");
    assert.throws(() => returns.tick(100), /RETURN_READ_REFUSED/);
    refused = false;
    for (const actor of actors) assert.equal(returns.blocked(actor), true);
    assert.equal(reads, 4, "one successful rebuild follows each visible failed attempt");
    assert.deepEqual(returns.tick(100, { limit: 2, budgetMs: 100 }), { visited: 2, completed: 2, pending: 0 });
    for (const actor of actors) assert.equal(returns.blocked(actor), false);
    assert.equal(reads, 4, "ordinary calls retain the complete successful index");
  });
}

test("a failed epoch change never publishes the first row as the new world's complete index", () => {
  let epoch = 1, refused = false;
  const rows = [1, 2, 2].map((worldCreatedAtMs, i) => ({ id: `r-${i}`, actorID: `a-${i}`, corporationID: 42,
    issueToken: `fit-${i}`, phase: "prepared", worldCreatedAtMs }));
  const storage = { get: () => null, put() {}, *entries() {
    for (const [i, row] of rows.entries()) { yield [row.id, row]; if (refused && i === 1) throw Error("PARTIAL_EPOCH_READ"); }
  } };
  const returns = createSafeReturns({ DeadlineQueue, storage, epoch: () => epoch, pending: () => false,
    credit: () => true, project: () => true });
  assert.equal(returns.blocked({ actorID: "a-0" }), true);
  epoch = 2; refused = true;
  assert.throws(() => returns.blocked({ actorID: "a-2" }), /PARTIAL_EPOCH_READ/);
  assert.throws(() => returns.blocked({ actorID: "a-1" }), /PARTIAL_EPOCH_READ/);
  refused = false;
  assert.equal(returns.blocked({ actorID: "a-0" }), false);
  assert.equal(returns.blocked({ actorID: "a-1" }), true);
  assert.equal(returns.blocked({ actorID: "a-2" }), true);
  assert.deepEqual(returns.tick(100, { limit: 2, budgetMs: 100 }), { visited: 2, completed: 2, pending: 0 });
});
