"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm");
const source = fs.readFileSync(require.resolve("../src/gameStore/persistenceWorker.worker"), "utf8");
const renewal = require("../src/gameStore/persistenceOwnerRenewal");

function keeper(role, mode = "unreachable") {
  const messages = [], counters = new Int32Array(new SharedArrayBuffer(16));
  const control = new Int32Array(new SharedArrayBuffer(4));
  let now = 100_000, tick, handle, renews = 0, reclaims = 0, stopped = 0;
  const fence = { ownerRole: role, epoch: 7, instanceId: `${role}-same`, leaseExpiresAt: now + 30_000 };
  const busy = () => Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" });
  const sqlite = {
    init() {}, close() { stopped++; },
    onRejectedRows() {}, // Port 261126.2: stock worker relays rejected rows through this hook
    renewPersistenceOwner() {
      renews++; now += 45_000;
      if (mode === "stopping") Atomics.or(control, 0, renewal.OWNER_RENEWAL_STOP);
      throw busy();
    },
    reclaimPersistenceOwnerIfUnclaimed() {
      reclaims++;
      if (mode === "unreachable") throw busy();
      if (mode === "superseded") throw Object.assign(Error("taken over"), { code: "PERSISTENCE_OWNER_SUPERSEDED" });
      return { ...fence, leaseExpiresAt: now + 120_000 };
    },
  };
  vm.runInNewContext(source, {
    require(name) {
      if (name === "worker_threads") return { parentPort: { postMessage: x => messages.push(x), on: (_name, fn) => { handle = fn; }, close() {} },
        workerData: { sharedBuffer: counters.buffer, ownerRenewalBuffer: control.buffer,
          ownerFence: fence, ownerLease: { leaseMs: 120_000, renewMs: 40_000 } } };
      if (name === "./sqliteStore") return sqlite;
      if (name === "../utils/workerMemoryProbe") return { attachReporter() {} };
      if (name === "./persistenceOwnerRenewal") return renewal;
      throw Error(`unexpected dependency ${name}`);
    },
    Int32Array, BigInt64Array, Atomics, Date: { now: () => now },
    setInterval: fn => { tick = fn; return { unref() {} }; }, clearInterval() { stopped++; },
    // the L1b soon-retry of a busy renewal (W15 sec 19) is armed with setTimeout; this harness drives the keeper by hand, so the retry timer is a no-op here (portLeaseSafety covers it)
    setTimeout: () => ({ unref() {} }), clearTimeout() {},
  }, { filename: "persistenceWorker.worker.js" });
  return { counters, control, messages, tick: () => tick(), handle: msg => handle(msg),
    recover() { mode = "recovered"; }, counts: () => ({ renews, reclaims, stopped }) };
}

for (const role of ["world", "wallet", "scheduler"]) {
  test(`${role}: 45-second renewal stall keeps the role, then recovers`, () => {
    const k = keeper(role);
    k.tick();
    assert.equal(k.counters[2], 0);
    assert.equal(k.messages.at(-1).type, "owner-recovered");
    assert.equal(k.messages.at(-1).recovered, false);
    k.recover(); k.tick();
    assert.equal(k.messages.at(-1).recovered, true);
    assert.equal(k.messages.at(-1).ownerEpoch, 7);
    assert.equal(k.counters[2], 0);
  });
  test(`${role}: genuine supersession still reports ownership loss`, () => {
    const k = keeper(role, "superseded"); k.tick();
    assert.equal(k.counters[2], 1);
    assert.equal(k.messages.at(-1).type, "owner-error");
    assert.ok(k.counts().stopped > 0);
  });
}

test("shutdown during a native renewal cancels its following reclaim", () => {
  const k = keeper("wallet", "stopping");
  k.tick();
  assert.equal(k.counts().reclaims, 0);
  assert.equal(k.control[0], 2, "SQLite ACTIVE bit was cleared before teardown");
  k.tick();
  assert.equal(k.counts().renews, 1, "a queued timer cannot enter SQLite after stop");
});

test("close and explicit stop cancel any already queued renewal callback", () => {
  for (const type of ["close", "stop-owner-renewal"]) {
    const k = keeper("scheduler");
    k.handle({ type }); k.tick();
    assert.equal(k.counts().renews, 0);
    assert.equal(k.counts().reclaims, 0);
    assert.ok(k.counts().stopped > 0);
  }
});
