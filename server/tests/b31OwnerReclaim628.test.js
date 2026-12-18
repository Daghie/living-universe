"use strict";

// #628 (b31 save-fence P1). At 10k the scheduler helper's lease ran out while the
// database was busy. Its next scheduledJobs write ran the write-path reclaim, a
// BEGIN IMMEDIATE that waited the full 5 s busy_timeout, came back SQLITE_BUSY,
// and the raw SqliteError escaped the dispatch timer: the helper exited.
//
//   R1.1 the refusal is typed: PERSISTENCE_OWNER_UNREACHABLE, retryable, cause kept,
//        message still says "database is locked" (isSqliteBusyError keeps matching)
//   R1.2 while unreachable, five writes inside the retry window touch the owner row
//        once, and that one reclaim asks for the short busy wait
//   N1.2 a recovery by any path (here: the lease is live again) ends the back-off

require("./helpers/testEnv")({ ownerReclaimRetryMs: 40, ownerReclaimRateLimit: 1 });
require("./fixtures/persistenceStallWorld")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const persistence = require("../src/gameStore/persistenceWorker");
const sqlite = require("../src/gameStore/sqliteStore");
persistence.startOwnerLease = () => persistence.getOwnerFence();
const store = require("../src/gameStore");

test.after(async () => {
  await store.shutdown("test");
  store._closeSqliteForTests();
});

function busyReclaim(t, state) {
  const reclaim = sqlite.reclaimPersistenceOwnerIfUnclaimed;
  t.mock.method(sqlite, "reclaimPersistenceOwnerIfUnclaimed", (fence, options = {}) => {
    state.calls += 1;
    state.options.push({ ...options });
    if (state.blocked) throw Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" });
    return reclaim(fence, options);
  });
}

test("R1.1 an expired lease on a busy database refuses the write with a typed, retryable error", t => {
  store.ensureTable("npcRuntimeState");
  assert.equal(store.write("npcRuntimeState", "/r11", { saved: 1 }).success, true);
  const fence = persistence.getOwnerFence();
  t.mock.method(Date, "now", () => fence.leaseExpiresAt + 35_000);
  const state = { calls: 0, options: [], blocked: true };
  busyReclaim(t, state);
  let thrown = null;
  try { store.write("npcRuntimeState", "/r11b", { saved: 2 }); } catch (error) { thrown = error; }
  assert.ok(thrown, "the write must still be refused without proven ownership");
  assert.equal(thrown.code, "PERSISTENCE_OWNER_UNREACHABLE");
  assert.equal(thrown.retryable, true);
  assert.equal(thrown.cause && thrown.cause.code, "SQLITE_BUSY");
  assert.match(thrown.message, /database is locked/);
  assert.equal(persistence.getOwnerError(), null, "unreachable is not a takeover");
});

test("R1.2 five writes inside the retry window run one short reclaim; recovery ends the back-off", async t => {
  await delay(60);
  const fence = persistence.getOwnerFence();
  let now = fence.leaseExpiresAt + 35_000;
  t.mock.method(Date, "now", () => now);
  const state = { calls: 0, options: [], blocked: true };
  busyReclaim(t, state);
  const codes = [];
  for (let n = 0; n < 5; n++) {
    try { store.write("npcRuntimeState", `/r12-${n}`, { n }); codes.push("ok"); }
    catch (error) { codes.push(error.code); }
  }
  assert.equal(state.calls, 1, `one owner-row reclaim per window, not one per write (codes ${codes.join(",")})`);
  assert.equal(state.options[0] && state.options[0].busyTimeoutMs, 250,
    "the write-path reclaim waits 250 ms on the lock, not the 5 s busy_timeout");
  assert.deepEqual([...new Set(codes)], ["PERSISTENCE_OWNER_UNREACHABLE"]);
  // The window (doubled: R1.1 left the chain unreachable) passes and storage
  // frees up: the next write reclaims and lands.
  await delay(200);
  state.blocked = false;
  assert.equal(store.write("npcRuntimeState", "/r12-after", { saved: 3 }).success, true);
  assert.equal(state.calls, 2);
  assert.equal(store.flushTableSync("npcRuntimeState").success, true);
  assert.deepEqual(store.readPersisted("npcRuntimeState", "/r12-after").data, { saved: 3 });
  // Lapse again later: the first attempt is not held back by the old window.
  now = persistence.getOwnerFence().leaseExpiresAt + 1;
  state.blocked = true;
  assert.throws(() => store.write("npcRuntimeState", "/r12-again", { n: 1 }), { code: "PERSISTENCE_OWNER_UNREACHABLE" });
  assert.equal(state.calls, 3, "a recovered owner starts a fresh back-off chain");
});

// R17 S2: a real lock, no stub. A second connection holds BEGIN IMMEDIATE; the
// write-path reclaim must give up after about 250 ms (not 5 s) with the typed
// refusal, and the store's connection must be back on the 5 s busy_timeout after.
test("S2 real lock: the write-path reclaim waits ~250 ms, refuses typed, and restores busy_timeout 5000", async t => {
  await delay(300);
  assert.equal(typeof sqlite._busyTimeoutMsForTests, "function", "sqliteStore exposes its busy_timeout for this row");
  const Database = require("better-sqlite3");
  const holder = new Database(sqlite.getDatabasePath());
  t.after(() => { try { holder.exec("ROLLBACK"); } catch (_) { /* not in a transaction */ } holder.close(); });
  const fence = persistence.getOwnerFence();
  t.mock.method(Date, "now", () => fence.leaseExpiresAt + 35_000);
  holder.exec("BEGIN IMMEDIATE");
  const startedAt = performance.now();
  let thrown = null;
  try { store.write("npcRuntimeState", "/s2", { saved: 1 }); } catch (error) { thrown = error; }
  const elapsedMs = performance.now() - startedAt;
  holder.exec("ROLLBACK");
  assert.ok(thrown, "refused while the lock is held");
  assert.equal(thrown.code, "PERSISTENCE_OWNER_UNREACHABLE");
  assert.equal(thrown.busy, true);
  assert.ok(elapsedMs >= 200 && elapsedMs < 1000, `the reclaim waited the short timeout (${Math.round(elapsedMs)} ms)`);
  assert.equal(sqlite._busyTimeoutMsForTests(), 5000, "the connection is back on the 5 s busy_timeout");
});

// R18 S1-B: the shutdown flush's catch keeps busy, so shutdownCommit retries a
// table whose owner gate THREW the busy refusal (it used to give up at once).
test("S1-B shutdown flush retries a table whose gate threw a busy refusal", t => {
  store.write("npcRuntimeState", "/s1b", { saved: 7 });
  const fence = persistence.getOwnerFence();
  t.mock.method(Date, "now", () => fence.leaseExpiresAt + 35_000);
  const reclaim = sqlite.reclaimPersistenceOwnerIfUnclaimed;
  let blocked = 2;
  t.mock.method(sqlite, "reclaimPersistenceOwnerIfUnclaimed", (...args) => {
    if (blocked > 0) { blocked -= 1; throw Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" }); }
    return reclaim(...args);
  });
  const flushed = store.flushAllSync({ retryBudgetMs: 3000 });
  const row = (flushed.results || []).find(result => result.table === "npcRuntimeState");
  assert.equal(flushed.success, true, `retried until it committed: ${JSON.stringify(row)}`);
  assert.deepEqual(store.readPersisted("npcRuntimeState", "/s1b").data, { saved: 7 });
});
