"use strict";
const isolation = require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { fork } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: delay } = require("node:timers/promises");
const { createWalletAuthorityTransport } = require("../src/services/account/walletAuthorityTransport");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const { createOrderedProcessClient } = require("../src/services/_shared/orderedProcessClient");

async function until(predicate, message) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) { if (predicate()) return; await delay(20); }
  assert.fail(message);
}

// The helpers read this file on every Date.now(). Windows refuses to rename over
// a file another process has open (EPERM/EBUSY/EACCES), so retry the swap briefly.
function setStallClock(clockPath, offset, busy) {
  fs.writeFileSync(`${clockPath}.tmp`, JSON.stringify({ offset, busy }));
  const deadline = Date.now() + 5000;
  for (;;) {
    try { fs.renameSync(`${clockPath}.tmp`, clockPath); return; }
    catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

// Teardown must not depend on the test body: a stall left on would keep every
// helper refusing its lease, and a live world fork keeps this file running.
function releaseStallClock(clockPath) {
  try { setStallClock(clockPath, 50_000, false); } catch { /* shutdown below still bounds the helpers */ }
}

test("wallet restarts without a request, keeps its identity, and does not restart during shutdown", async t => {
  let settings, starts = 0, closes = 0;
  const warnings = [];
  const transport = createWalletAuthorityTransport({ restartDelayMs: 5,
    logger: { warn: x => warnings.push(x), error: x => warnings.push(x) },
    orderedProcessClientFactory(o) {
      settings = o;
      return { start: async () => { starts++; return {}; }, shutdown: async () => { closes++; },
        call: async () => ({}), getStats: () => ({ state: "ready" }) };
    } });
  t.after(() => transport.shutdown());
  await transport.start();
  settings.onExit({ unexpected: true, previousState: "ready", code: 1, signal: null });
  await until(() => starts === 2, "idle wallet was not restarted");
  assert.equal(transport.getStats().supervisor.restartCount, 1);
  assert.equal(settings.env.EVEJS_GAMESTORE_OWNER_INSTANCE, transport.getStats().persistenceOwnerInstanceId);
  assert.equal(warnings.length, 1);
  settings.onExit({ unexpected: true, previousState: "ready", code: 1 });
  await transport.shutdown(); await delay(20);
  assert.equal(starts, 2);
  assert.equal(closes, 1);
  await assert.rejects(transport.start(), /shutting down/);
});

test("wallet startup exits have a bounded restart budget", async t => {
  let settings, starts = 0;
  const transport = createWalletAuthorityTransport({ restartDelayMs: 5, maxStartupRestartAttempts: 2,
    logger: { warn() {}, error() {} },
    orderedProcessClientFactory(o) {
      settings = o;
      return { start: async () => {
        starts++;
        queueMicrotask(() => settings.onExit({ unexpected: true, previousState: "starting", code: 1 }));
        throw Object.assign(Error("startup failed"), { code: "AUTHORITY_START_FAILED" });
      }, shutdown: async () => ({}), getStats: () => ({}), call: async () => ({}) };
    } });
  t.after(() => transport.shutdown());
  await assert.rejects(transport.start(), { code: "AUTHORITY_START_FAILED" });
  await until(() => starts === 3 && transport.getStats().supervisor.state === "failed", "startup restart budget was not enforced");
  await delay(20);
  assert.equal(starts, 3);
  assert.equal(transport.getStats().supervisor.restartCount, 2);
});

async function retryWhileUnreachable(call, attempts = 40) {
  for (let i = 0; ; i += 1) {
    try { return await call(); } catch (error) {
      if (error.code !== "PERSISTENCE_OWNER_UNREACHABLE" || i >= attempts) throw error;
      await delay(250);
    }
  }
}

for (const role of ["wallet", "scheduler"]) {
  test(`${role}: a fresh store survives a 50-second renewal stall and a later unexpected process exit`,
    { timeout: 30_000 }, async t => {
      const clockPath = path.join(isolation.storeRoot, `${role}-clock.json`);
      const setClock = (offset, busy) => setStallClock(clockPath, offset, busy);
      setClock(0, false);
      const options = { restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 3000,
        env: { EVEJS_PERSISTENCE_OWNER_LEASE_MS: "3000", EVEJS_TEST_PERSISTENCE_STALL_CLOCK: clockPath },
        orderedProcessClientFactory(settings) {
          return createOrderedProcessClient({ ...settings, forkProcess(modulePath, args, forkOptions) {
            return fork(modulePath, args, { ...forkOptions, execArgv: ["--max-old-space-size=256",
              "--require", require.resolve("./fixtures/persistenceStallClock")] });
          } });
        } };
      const authority = role === "wallet" ? createWalletAuthorityTransport(options) : createDurableScheduler(options);
      t.after(() => { releaseStallClock(clockPath); return authority.shutdown(); });
      await authority.start();
      if (role === "wallet") {
        // Stock 261130.2: the wallet process no longer reads the game's characters table. The
        // game seeds the owners a command touches (walletCommandAuthority.executeInWalletProcess
        // sends owner.seed before the first command), so the test seeds the same way.
        const seeded = await authority.execute("owner.seed", {
          characters: [{ characterID: 140000001, balance: 100 }],
        }, {});
        assert.equal(seeded.success, true, JSON.stringify(seeded));
        assert.equal(seeded.seeded, 1, "the character record landed in the wallet owner state");
      }
      const originalPID = authority.getStats().pid;
      assert.ok(originalPID > 0);
      const walletCommand = { charId: 140000001, nextBalance: 125 };
      if (role === "wallet") {
        const result = await authority.execute("character.set-isk", walletCommand, { commandID: "before-stall" });
        assert.equal(result.success, true);
        assert.equal(result.data.balance, 125);
      } else await authority.schedule({ jobID: "persisted-job", type: "stall-test", dueAtMs: Date.now() + 3600_000, payload: { saved: 1 } });
      setClock(50_000, true);
      // One real renewal interval, with a 50-second clock jump and busy lease
      // connection. The production process and keeper must both retain the role.
      await delay(1200);
      assert.equal(authority.getStats().pid, originalPID);
      assert.equal(authority.getStats().state, "ready");
      assert.equal(authority.getStats().processExits, 0);
      setClock(50_000, false);
      if (role === "wallet") {
        const result = await authority.execute("character.set-isk", { ...walletCommand, nextBalance: 150 }, { commandID: "after-stall" });
        assert.equal(result.success, true); assert.equal(result.data.balance, 150);
      } else {
        // R18 R-P1: the scheduler role refuses a write inside the #628 reclaim window with the typed, retryable
        // PERSISTENCE_OWNER_UNREACHABLE (its dispatch pass retries). Nothing is lost: the same call lands once the
        // window passes. Wallet and world keep the old 5 s reclaim and never see the refusal (rows above/below).
        const listed = await retryWhileUnreachable(() => authority.list());
        assert.equal(listed.find(x => x.jobID === "persisted-job").payload.saved, 1);
      }
      process.kill(originalPID, "SIGKILL");
      await until(() => authority.getStats().state === "ready" && authority.getStats().pid !== originalPID,
        `${role} was not restarted while idle`);
      assert.ok(authority.getStats().supervisor.restartCount >= 1);
      if (role === "wallet") {
        const duplicate = await authority.execute("character.set-isk", { ...walletCommand, nextBalance: 150 }, { commandID: "after-stall" });
        assert.equal(duplicate.success, true); assert.equal(duplicate.duplicate, true);
        assert.equal(duplicate.data.balance, 150);
      } else assert.equal((await authority.list()).find(x => x.jobID === "persisted-job").payload.saved, 1);
      const db = new DatabaseSync(path.join(isolation.storeRoot, "gamestore.sqlite"), { readOnly: true });
      try {
        const row = db.prepare("SELECT * FROM _persistence_owners WHERE owner_role = ?").get(role);
        assert.equal(row.active, 1);
        assert.equal(row.instance_id, authority.getStats().supervisor.persistenceOwnerInstanceId || authority.getStats().persistenceOwnerInstanceId);
        assert.ok(row.lease_expires_at > Date.now() + 50_000);
      } finally { db.close(); }
      const result = await authority.shutdown();
      assert.equal(result.state, "closed");
    });
}

test("world, wallet and scheduler remain alive together and drain their saved work after a 50-second stall",
  { timeout: 30_000 }, async t => {
    const clockPath = path.join(isolation.storeRoot, "three-owners-clock.json");
    const setClock = (offset, busy) => setStallClock(clockPath, offset, busy);
    setClock(0, false);
    const clockArgs = ["--max-old-space-size=256", "--require", require.resolve("./fixtures/persistenceStallClock")];
    const env = { EVEJS_PERSISTENCE_OWNER_LEASE_MS: "3000", EVEJS_TEST_PERSISTENCE_STALL_CLOCK: clockPath };
    const options = { env, startupTimeoutMs: 10_000,
      orderedProcessClientFactory(settings) {
        return createOrderedProcessClient({ ...settings, forkProcess(file, args, forkOptions) {
          return fork(file, args, { ...forkOptions, execArgv: clockArgs });
        } });
      } };
    const wallet = createWalletAuthorityTransport(options), scheduler = createDurableScheduler(options);
    let world, sequence = 0;
    const replies = new Map();
    function command(name) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { replies.delete(id); reject(Error(`world fixture ${name} timed out`)); }, 5000);
        replies.set(id, result => { clearTimeout(timer); resolve(result); });
        world.send({ id, command: name });
      });
    }
    t.after(async () => {
      releaseStallClock(clockPath);
      const stopped = await Promise.allSettled([scheduler.shutdown(), wallet.shutdown()]);
      let worldResult = null;
      if (world && world.exitCode === null && world.signalCode === null) {
        worldResult = await command("shutdown").catch(error => ({ success: false, error: error.message }));
        if (worldResult.success !== true) world.kill("SIGKILL");
      }
      for (const outcome of stopped) if (outcome.status === "rejected") throw outcome.reason;
      if (worldResult) assert.equal(worldResult.success, true, `world fixture shutdown: ${worldResult.error}`);
    });
    await wallet.start(); await scheduler.start();
    world = fork(require.resolve("./fixtures/persistenceWorldProcess"), [], {
      env: { ...process.env, ...env, EVEJS_GAMESTORE_OWNER_ROLE: "world" }, execArgv: clockArgs,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let ready = false;
    world.on("message", message => {
      if (message.ready) ready = true;
      if (replies.has(message.id)) { replies.get(message.id)(message.result); replies.delete(message.id); }
    });
    await until(() => ready, "world role did not become ready");
    const walletPID = wallet.getStats().pid, schedulerPID = scheduler.getStats().pid;
    await scheduler.schedule({ jobID: "three-owners-job", type: "stall-test", dueAtMs: Date.now() + 3600_000, payload: { saved: 232 } });
    assert.equal((await command("stage")).success, true);
    setClock(50_000, true);
    await delay(1200);
    assert.equal((await command("flush")).code, "SQLITE_BUSY", "uncertain ownership cannot write");
    assert.equal(world.exitCode, null); assert.equal(world.signalCode, null);
    assert.equal(wallet.getStats().pid, walletPID); assert.equal(wallet.getStats().processExits, 0);
    assert.equal(scheduler.getStats().pid, schedulerPID); assert.equal(scheduler.getStats().processExits, 0);
    setClock(50_000, false);
    assert.equal((await command("flush")).success, true);
    assert.deepEqual((await command("read")).data, { saved: 232 });
    const result = await wallet.execute("character.set-isk", { charId: 140000001, nextBalance: 175 }, { commandID: "three-owners-paid" });
    assert.equal(result.success, true); assert.equal(result.data.balance, 175);
    assert.equal((await scheduler.list()).find(x => x.jobID === "three-owners-job").payload.saved, 232);
    const db = new DatabaseSync(path.join(isolation.storeRoot, "gamestore.sqlite"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT owner_role FROM _persistence_owners WHERE active = 1 ORDER BY owner_role").all();
      assert.deepEqual(rows.map(row => row.owner_role), ["scheduler", "wallet", "world"]);
    } finally { db.close(); }
  });

// Port 261130.2 D0: a durable barrier must not answer success while a held table's rows are
// still unsaved. Stock's group save leaves held tables out of the group and its flushDurable
// waiter waits for them; LU's per-table lane used to filter them out and answer success.
test("flushDurable waits for a held table instead of reporting it durable", async t => {
  const store = require("../src/gameStore");
  const TABLE = "npcRuntimeState";
  t.after(() => store._closeSqliteForTests());
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store.write(TABLE, "/heldDurable", { saved: 7 }).success, true);
  const release = store.holdTableFlush(TABLE);
  let answered = false;
  const pending = store.flushDurable().then((result) => { answered = true; return result; });
  await delay(50);
  assert.equal(answered, false, "a held dirty table keeps the durable answer pending");
  release();
  const result = await pending;
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.flushed, true, "the table was actually flushed after the hold ended");
  const read = store.readPersisted(TABLE, "/heldDurable");
  assert.equal(read.success, true, JSON.stringify(read));
  assert.deepEqual(read.data, { saved: 7 }, "the held row reached disk before the answer");
});
