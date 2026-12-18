"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const repo = require("../src/gameStore");
const policy = require("../src/_secondary/moonBeltPolicy");
const { createDeposits } = require("../src/_secondary/moonBeltDeposits");
const { startBusyFlush } = require("./helpers/busyFlush");

const TABLE = "miningRuntimeState", SYSTEM = 30000001;
const BELT = { itemID: Array.from({ length: 100 }, (_, i) => 40000001 + i)
  .find(id => policy.occupied(id, "highsec")), position: { x: 100, y: 200, z: 300 } };
const rockPath = id => `/systems/${SYSTEM}/entities/${id}`;

function fixture(t) {
  repo.ensureTable(TABLE);
  assert.equal(repo.write(TABLE, "/", {}).success, true);
  assert.equal(repo.flushTableSync(TABLE).success, true);
  let elapsed = 0;
  const calls = { handoffs: [], fences: 0, sync: 0 };
  const sync = repo.flushTableSync;
  t.mock.method(repo, "flushTableSync", (...args) => { calls.sync++; return sync(...args); });
  t.after(() => { repo.resumeTableFlush(TABLE); assert.equal(sync(TABLE).success, true); });
  const d = { read: key => repo.read(TABLE, key).data || null,
    write: (key, row) => repo.write(TABLE, key, row), remove: key => repo.remove(TABLE, key),
    nowMs: () => elapsed,
    handoff() { const result = repo.flushTableAsync(TABLE); calls.handoffs.push(result); return result; },
    fence() {
      calls.fences++;
      const result = repo.flushTableAsync(TABLE);
      return result?.success && !result.blocked && !result.pendingDirty ? result : repo.flushTableSync(TABLE);
    },
    baseline: rock => ({ entityID: rock.itemID, beltID: rock.beltID, yieldTypeID: rock.typeID,
      originalQuantity: rock.quantity, remainingQuantity: rock.quantity, resourceSource: policy.SOURCE,
      resourceGeneration: rock.generation, resourcePolicyRevision: policy.REVISION }) };
  return { d, calls, owner: createDeposits(d), read: d.read, elapsed: value => { elapsed = value; },
    busy() { startBusyFlush(repo, TABLE); calls.sync = 0; calls.fences = 0; calls.handoffs.length = 0; } };
}

// A separate process reads only this test's scratch database; a fresh clock
// owner then receives that durable image and a new process's zero elapsed time.
function coldSnapshot() {
  return JSON.parse(execFileSync(process.execPath, ["--max-old-space-size=128", "-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    try {
      const rows = db.prepare('SELECT key, json FROM "miningRuntimeState"').all();
      const snapshot = require(process.argv[2]).assembleFromRows("miningRuntimeState",
        Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.json)])));
      process.stdout.write(JSON.stringify(snapshot));
    } finally { db.close(); }
  `, repo._sqliteDbPath, require.resolve("../src/gameStore/sqliteStore")], { encoding: "utf8" }));
}

test("ordinary moon clock checkpoints accept real in-flight flushes with pending dirty rows", async t => {
  const f = fixture(t); f.busy(); f.elapsed(1234);
  assert.doesNotThrow(() => f.owner.checkpointClock());
  assert.equal(f.calls.handoffs[0].blocked, true);
  assert.equal(f.calls.handoffs[0].pendingDirty, true);
  assert.equal(f.calls.sync, 0, "a minute checkpoint must not fence the whole mining table");
  assert.equal(f.calls.fences, 0);
  assert.equal(f.read("/moonBeltClock").onlineMs, 1234);
  f.elapsed(1235); f.owner.checkpointClock();
  assert.equal(f.calls.handoffs.length, 1, "an accepted checkpoint retains its minute cadence");
  const deadline = Date.now() + 10_000;
  while (repo.readPersisted(TABLE, "/moonBeltClock").data?.onlineMs !== 1234 && Date.now() < deadline) await delay(25);
  assert.equal(repo.readPersisted(TABLE, "/moonBeltClock").data?.onlineMs, 1234,
    "the acknowledged first batch schedules the pending clock through the ordinary flush");
  assert.equal(f.calls.sync, 0, "ordinary persistence needs no synchronous assistance");
  const snapshot = coldSnapshot();
  // REPLACED (owner, 13 Oct 2026): the clock is real time, so a restarted owner reads the current time.
  const restarted = createDeposits({ ...f.d, read: key => snapshot[key.slice(1)], nowMs: () => 5_000_000 });
  assert.equal(restarted.onlineMs(), 5_000_000, "a restarted owner's clock is the real time (downtime counts)");
});

test("occupied moon belts reconcile while another real mining flush has dirty rows pending", t => {
  const f = fixture(t); f.busy(); f.elapsed(3210);
  const first = f.owner.reconcile(SYSTEM, BELT, "highsec");
  assert.equal(first.rocks.length, 2); assert.equal(first.changed, true);
  assert.equal(f.calls.handoffs[0].blocked, true);
  assert.equal(f.calls.fences, 1);
  assert.equal(f.calls.sync, 1, "the ready generation still needs its durable fence");
  const snapshot = coldSnapshot(), slot = snapshot.systems[SYSTEM].moonBelts[BELT.itemID];
  assert.equal(slot.phase, "ready"); assert.equal(slot.generation, 1);
  assert.equal(snapshot.moonBeltClock.onlineMs, 3210);
  for (const rock of first.rocks) {
    assert.equal(snapshot.systems[SYSTEM].entities[rock.itemID].remainingQuantity, rock.quantity);
    assert.equal(f.owner.available(SYSTEM, f.read(rockPath(rock.itemID))), true);
  }
});

test("busy depletion fences both zero remainders and the online deadline before restart and renewal", t => {
  const f = fixture(t), first = f.owner.reconcile(SYSTEM, BELT, "highsec");
  f.busy(); f.elapsed(9123);
  for (const rock of first.rocks) assert.equal(f.d.write(rockPath(rock.itemID), {
    ...f.read(rockPath(rock.itemID)), remainingQuantity: 0 }).success, true);
  assert.equal(f.owner.noteDepletion(SYSTEM, BELT.itemID), true);
  assert.equal(f.calls.fences, 1); assert.equal(f.calls.sync, 1);
  const snapshot = coldSnapshot(), slot = snapshot.systems[SYSTEM].moonBelts[BELT.itemID];
  assert.equal(slot.depletedAtOnlineMs, 9123); assert.equal(snapshot.moonBeltClock.onlineMs, 9123);
  assert.ok(first.rocks.every(rock => snapshot.systems[SYSTEM].entities[rock.itemID].remainingQuantity === 0));
  assert.equal(repo.write(TABLE, "/", snapshot).success, true);
  f.elapsed(100_000); const restarted = createDeposits(f.d);   // REPLACED (13 Oct 2026): real, absolute clock
  assert.equal(restarted.onlineMs(), 100_000);
  f.elapsed(9123 + policy.RENEWAL_MS - 1);
  assert.equal(restarted.reconcile(SYSTEM, BELT, "highsec").changed, false);
  f.busy(); f.elapsed(9123 + policy.RENEWAL_MS);
  const next = restarted.reconcile(SYSTEM, BELT, "highsec");
  assert.equal(next.changed, true); assert.equal(f.calls.sync, 1);
  assert.ok(next.rocks.every(rock => !first.rocks.some(old => old.itemID === rock.itemID)));
  const renewed = coldSnapshot();
  assert.equal(renewed.systems[SYSTEM].moonBelts[BELT.itemID].generation, 2);
  assert.equal(renewed.moonBeltClock.onlineMs, 9123 + policy.RENEWAL_MS);
});

test("a genuine busy depletion fence failure keeps the generation unavailable until reconciliation", t => {
  const f = fixture(t), first = f.owner.reconcile(SYSTEM, BELT, "highsec");
  f.busy(); f.elapsed(4567);
  for (const rock of first.rocks) assert.equal(f.d.write(rockPath(rock.itemID), {
    ...f.read(rockPath(rock.itemID)), remainingQuantity: 0 }).success, true);
  t.mock.method(repo, "flushTableSync", () => ({ success: false, errorMsg: "INJECTED_FENCE_FAILURE" }));
  assert.throws(() => f.owner.noteDepletion(SYSTEM, BELT.itemID), /FENCE_FAILED/);
  assert.equal(f.owner.available(SYSTEM, f.read(rockPath(first.rocks[0].itemID))), false);
  const before = coldSnapshot();
  assert.equal(before.systems[SYSTEM].moonBelts[BELT.itemID].depletedAtOnlineMs, null);
  assert.ok(first.rocks.every(rock => before.systems[SYSTEM].entities[rock.itemID].remainingQuantity === rock.quantity));
  t.mock.restoreAll();
  assert.equal(f.owner.reconcile(SYSTEM, BELT, "highsec").changed, true);
  const after = coldSnapshot();
  assert.equal(after.systems[SYSTEM].moonBelts[BELT.itemID].depletedAtOnlineMs, 4567);
  assert.equal(after.moonBeltClock.onlineMs, 4567);
});

test("genuine clock handoff failures still stop and remain eligible for retry", t => {
  const f = fixture(t); f.busy(); f.elapsed(6789);
  repo.suspendTableFlush(TABLE, "INJECTED_HANDOFF_FAILURE");
  assert.throws(() => f.owner.checkpointClock(), /CLOCK_HANDOFF_FAILED/);
  assert.equal(f.calls.handoffs[0].success, false);
  repo.resumeTableFlush(TABLE);
  assert.doesNotThrow(() => f.owner.checkpointClock());
  assert.equal(f.calls.handoffs.length, 2); assert.equal(f.calls.sync, 0);
  assert.equal(repo.flushTableSync(TABLE).success, true);
  assert.equal(coldSnapshot().moonBeltClock.onlineMs, 6789);
});

test("renewal cleanup accepts another real busy handoff after the new generation is fenced", t => {
  const f = fixture(t), first = f.owner.reconcile(SYSTEM, BELT, "highsec");
  for (const rock of first.rocks) assert.equal(f.d.write(rockPath(rock.itemID), {
    ...f.read(rockPath(rock.itemID)), remainingQuantity: 0 }).success, true);
  assert.equal(f.owner.noteDepletion(SYSTEM, BELT.itemID), true);
  f.busy(); f.elapsed(policy.RENEWAL_MS);
  const remove = f.d.remove; let cleanupSync;
  f.d.remove = key => {
    if (cleanupSync === undefined) { startBusyFlush(repo, TABLE); cleanupSync = f.calls.sync; }
    return remove(key);
  };
  const next = f.owner.reconcile(SYSTEM, BELT, "highsec");
  assert.equal(next.changed, true); assert.equal(f.calls.fences, 1);
  assert.equal(f.calls.handoffs.at(-1).blocked, true);
  assert.equal(f.calls.handoffs.at(-1).pendingDirty, true);
  assert.equal(f.calls.sync, cleanupSync, "cleanup must not add another synchronous flush");
  assert.equal(repo.flushTableSync(TABLE).success, true);
  const snapshot = coldSnapshot();
  assert.equal(snapshot.systems[SYSTEM].moonBelts[BELT.itemID].generation, 2);
  assert.equal(snapshot.systems[SYSTEM].moonBelts[BELT.itemID].previousEntityIDs, undefined);
  assert.ok(first.rocks.every(rock => snapshot.systems[SYSTEM].entities[rock.itemID] === undefined));
});

test("a genuine cleanup handoff failure stops after preserving the durable replacement generation", t => {
  const f = fixture(t), first = f.owner.reconcile(SYSTEM, BELT, "highsec");
  for (const rock of first.rocks) assert.equal(f.d.write(rockPath(rock.itemID), {
    ...f.read(rockPath(rock.itemID)), remainingQuantity: 0 }).success, true);
  assert.equal(f.owner.noteDepletion(SYSTEM, BELT.itemID), true);
  f.elapsed(policy.RENEWAL_MS);
  const handoff = f.d.handoff; let handoffs = 0;
  f.d.handoff = () => {
    if (++handoffs === 2) repo.suspendTableFlush(TABLE, "INJECTED_CLEANUP_FAILURE");
    return handoff();
  };
  assert.throws(() => f.owner.reconcile(SYSTEM, BELT, "highsec"), /CLEANUP_HANDOFF_FAILED/);
  const replacement = coldSnapshot();
  assert.equal(replacement.systems[SYSTEM].moonBelts[BELT.itemID].generation, 2);
  assert.equal(replacement.moonBeltClock.onlineMs, policy.RENEWAL_MS);
  assert.ok(first.rocks.every(rock => replacement.systems[SYSTEM].entities[rock.itemID].remainingQuantity === 0));
  repo.resumeTableFlush(TABLE);
  assert.equal(repo.write(TABLE, "/", replacement).success, true);
  const restarted = createDeposits({ ...f.d, handoff, nowMs: () => 0 });
  assert.equal(restarted.reconcile(SYSTEM, BELT, "highsec").changed, false);
  assert.equal(repo.flushTableSync(TABLE).success, true);
  assert.equal(coldSnapshot().systems[SYSTEM].moonBelts[BELT.itemID].generation, 2);
});
