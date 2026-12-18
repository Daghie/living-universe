"use strict";
// LEGACY-PINNED (b22 A2 step 3): kills the process at the main-thread journal INSERT / journal-ack / "journaled" points of the old outbox path (legacy-only code, still used by upgrade-boot recover()).
// Direct-lane equivalents: tests/b22A2DirectCrash.test.js (kill inside the worker txn -> nothing survives; after commit -> all survives) + b22A2DirectStore/DirectLane (atomic, FIFO prefix).
require("./helpers/testEnv")({ durableFenceQueue: true, persistenceDirect: false });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
function launch(domain, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pending-commit-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  const env = { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data,
    SAVEFIX_DOMAIN: domain, SAVEFIX_COMMIT_ARM: path.join(root, "arm"), SAVEFIX_COMMIT_SIGNAL: path.join(root, "commit"), ...extra };
  function start(recover = false) {
    const child = fork(path.join(__dirname, "fixtures/pendingDurabilityWorker.cjs"), [], {
      execArgv: ["--max-old-space-size=512", "--require", path.join(__dirname, "fixtures/slowPersistenceCommit.cjs")],
      env: { ...env, SAVEFIX_RECOVER: recover ? "1" : "0" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const rows = []; let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdout.resume(); child.on("message", row => rows.push(row));
    const exit = once(child, "exit");
    return { child, rows, exit, stderr: () => stderr };
  }
  return { root, start };
}
async function row(p, phase) {
  const deadline = Date.now() + 10000;
  while (!p.rows.some(value => value.phase === phase) && p.child.exitCode === null && Date.now() < deadline) await delay(5);
  const result = p.rows.find(value => value.phase === phase);
  assert.ok(result, phase + " missing: " + p.stderr()); return result;
}

for (const domain of ["mining", "npc"]) {
  test(domain + " fence yields while a real worker holds slow COMMIT and resumes exact data after ack", async t => {
    const f = launch(domain), p = f.start();
    t.after(() => { if (p.child.exitCode === null) p.child.kill(); });
    const staged = await row(p, "staged");
    const complete = await row(p, "complete");
    assert.deepEqual(await p.exit, [0, null], p.stderr());
    assert.equal(staged.result.success, false); assert.equal(staged.result.pending, true); assert.equal(staged.sync, 0);
    assert.equal(complete.result.success, true); assert.ok(complete.heartbeats > 0, "timers continued during the disk wait");
    if (domain === "mining") {
      assert.equal(complete.result.data.totalAcceptedQuantity, 11);
      assert.equal(complete.source.entities[91].remainingQuantity, 89);
    } else assert.equal(complete.source.losses, 1);
    t.diagnostic(JSON.stringify({ domain, callMs: staged.callMs, blockedMs: staged.blockedMs, heartbeats: complete.heartbeats }));
  });
  for (const boundary of ["staged", "journaled"]) test(domain + " cold replay after crash at " + boundary + " preserves exact source and receipt", async t => {
    const f = launch(domain, { SAVEFIX_STOP_AT: boundary, SAVEFIX_SLOW_COUNT: 2 }), p = f.start();
    t.after(() => { if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill(); });
    const staged = await row(p, "staged");
    assert.equal(staged.result.success, false);
    if (boundary === "journaled") await row(p, "journaled");
    p.child.kill("SIGKILL"); const ended = await p.exit;
    assert.equal(ended[1], "SIGKILL", "intentional fixture crash reached its boundary");
    for (let restart = 0; restart < 2; restart++) {
      const recovered = f.start(true), result = await row(recovered, "recovered");
      assert.deepEqual(await recovered.exit, [0, null], recovered.stderr());
      assert.equal(result.result.success, true);
      if (domain === "mining") {
        assert.equal(result.source.entities[91].remainingQuantity, 89);
        assert.equal(result.result.data.totalAcceptedQuantity, 11);
        assert.equal(result.result.idempotent, boundary === "journaled" || restart > 0);
      } else assert.equal(result.result.data.losses, boundary === "journaled" ? 1 : 0,
        "only the journaled checkpoint survives; an unreported staged action remains uncommitted");
    }
  });
}

for (const boundary of ["stock", "projection", "complete"]) {
  test("refit crash after " + boundary + " replays its finite old/new fits exactly once", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "custody-checkpoint-"));
    const data = path.join(root, "data"); fs.mkdirSync(data);
    fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
      kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
      dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
    const signal = path.join(root, "boundary.json");
    function start(recover) {
      const child = fork(path.join(__dirname, "fixtures/custodyCheckpointWorker.cjs"), [], {
        execArgv: ["--max-old-space-size=512"],
        env: { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data,
          CUSTODY_SIGNAL: signal, CUSTODY_RECOVER: recover ? "1" : "0", CUSTODY_STOP_AT: recover ? "" : boundary },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      const rows = []; let stderr = ""; child.stdout.resume();
      child.stderr.on("data", chunk => { stderr += chunk; }); child.on("message", value => rows.push(value));
      const exit = once(child, "exit");
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
      return { child, rows, exit, stderr: () => stderr };
    }
    const writer = start(false), deadline = Date.now() + 10000;
    while (!fs.existsSync(signal) && writer.child.exitCode === null && Date.now() < deadline) await delay(5);
    assert.equal(fs.existsSync(signal), true, "crash boundary missing: " + writer.stderr());
    const receipt = JSON.parse(fs.readFileSync(signal, "utf8"));
    assert.equal(receipt.boundary, boundary); assert.equal(receipt.issueToken, "new");
    assert.equal(receipt.hasIntent, boundary !== "complete");
    writer.child.kill("SIGKILL"); assert.equal((await writer.exit)[1], "SIGKILL");
    let firstStock;
    for (let restart = 0; restart < 2; restart++) {
      const fresh = start(true), result = await row(fresh, "recovered");
      assert.deepEqual(await fresh.exit, [0, null], fresh.stderr());
      assert.equal(result.hasIntent, false); assert.equal(result.actor.stockReservationID, "new");
      assert.equal(result.actor.stockGeneration, 1); assert.equal(result.actor.miningFitRole, "ice");
      assert.deepEqual(result.stock.bases[60000001], { 1: 2, 2: 3, 3: 2 }, "one hull and the exact new module remain issued");
      assert.equal(result.stock.operations.old.status, "returned"); assert.equal(result.stock.operations.new.status, "issued");
      assert.deepEqual(result.stock.operations.new.items, [{ typeID: 1, quantity: 1 }, { typeID: 3, quantity: 1 }]);
      if (restart) assert.deepEqual(result.stock, firstStock, "another cold replay changes no stock or receipt");
      else firstStock = result.stock;
    }
  });
}

// perf-minerows (1 Nov 2026): a mining transaction's rocks and its receipt are separate stored rows now
// (two 32-rock rows + one receipt row here). They must still be one durable unit: the flush writes every
// dirty row of the table in ONE journal operation, which SQLite applies in ONE transaction and startup
// replays whole. Kill the process with the batch not journaled, and with it journaled but not applied:
// a restarted store holds all of the transaction (both rocks debited and the receipt) or none of it.
for (const boundary of ["staged", "journaled"]) test("mining transaction over two rock rows: crash at " + boundary + " leaves all of it or none, never rocks without the receipt", async t => {
  const f = launch("mining", { SAVEFIX_STOP_AT: boundary, SAVEFIX_SLOW_COUNT: 2, SAVEFIX_ROCKS: "2" }), p = f.start();
  t.after(() => { if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill(); });
  const staged = await row(p, "staged");
  assert.equal(staged.result.success, false);
  if (boundary === "journaled") await row(p, "journaled");
  p.child.kill("SIGKILL"); assert.equal((await p.exit)[1], "SIGKILL");
  for (let restart = 0; restart < 2; restart++) {
    const recovered = f.start(true), result = await row(recovered, "recovered");
    assert.deepEqual(await recovered.exit, [0, null], recovered.stderr());
    const found = result.found, receipt = found.virtualMiningTransactions && found.virtualMiningTransactions["crash-cycle"];
    const debited = [found.entities[91].remainingQuantity === 89, found.entities[5091].remainingQuantity === 93];
    const untouched = [found.entities[91].remainingQuantity === 100, found.entities[5091].remainingQuantity === 100];
    assert.ok((debited[0] && debited[1] && receipt) || (untouched[0] && untouched[1] && !receipt),
      "found " + JSON.stringify({ r91: found.entities[91].remainingQuantity, r5091: found.entities[5091].remainingQuantity, receipt: Boolean(receipt) }));
    if (boundary === "journaled" || restart > 0) assert.ok(receipt, "the journaled batch was replayed whole");
    assert.equal(result.result.success, true);
    assert.equal(result.source.entities[91].remainingQuantity, 89);
    assert.equal(result.source.entities[5091].remainingQuantity, 93);
    assert.equal(result.result.data.totalAcceptedQuantity, 18);
  }
});
