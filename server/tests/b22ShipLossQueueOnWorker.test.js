"use strict";
// b22 A2 follow-up row SL-Q (Perf SPEC-b22-A2-ROW-SHIPLOSS-QUEUE-ON-20261109): an LU ship loss with the durable
// fence queue ON and a REAL persistence worker. The child (fixtures/b22ShipLossQueueOnWorker.cjs) sets its own env
// (EVEJS_DURABLE_FENCE_QUEUE=1 EVEJS_PERSISTENCE_DIRECT=1, or =0 for the control), so this file does not depend on
// quiet.env. The parent file keeps the default testEnv.
require("./helpers/testEnv")({ durableFenceQueue: true, persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

function launch(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shiploss-queue-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  const env = { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data,
    SAVEFIX_COMMIT_ARM: path.join(root, "arm"), SAVEFIX_COMMIT_SIGNAL: path.join(root, "commit"), ...extra };
  function start(more = {}) {
    const child = fork(path.join(__dirname, "fixtures/b22ShipLossQueueOnWorker.cjs"), [], {
      execArgv: ["--max-old-space-size=1536", "--require", path.join(__dirname, "fixtures/slowPersistenceCommit.cjs")],
      env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const rows = []; let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; }); child.stdout.resume();
    child.on("message", row => rows.push(row));
    return { child, rows, exit: once(child, "exit"), stderr: () => stderr };
  }
  return { root, start };
}
// Event-driven: resolve when the child sends one of the phases, or when it exits (then the caller's assert
// reports what was seen and its stderr). No wall-clock budget decides the row: a loaded host only makes the
// child slower. CHILD_TIMEOUT_MS (the suite's 120 s child hang guard) is the outer give-up for a wedged child.
function waitForPhase(p, phases) {
  const seen = () => p.rows.find(value => phases.includes(value.phase));
  return new Promise(resolve => {
    if (seen()) return resolve(seen());
    const finish = () => { clearTimeout(guard); p.child.off("message", onMessage); p.child.off("exit", finish); resolve(seen()); };
    const onMessage = () => { if (seen()) finish(); };
    const guard = setTimeout(finish, CHILD_TIMEOUT_MS);
    p.child.on("message", onMessage); p.child.on("exit", finish);
  });
}
async function row(p, phase) {
  const found = await waitForPhase(p, [phase]);
  assert.ok(found, `${phase} missing: ${p.stderr()}`); return found;
}
async function called(p) {
  const found = await waitForPhase(p, ["called", "skip"]);
  assert.ok(found, `called missing: ${p.stderr()}`); return found;
}
// The A2 sync deadline is 5000 ms; allow scheduling slack, not a different bar.
const SYNC_DEADLINE_MS = 5500;
// One recovery tick may pay one sync-fence give-up (5000 ms) plus its own ordinary commits.
// The bar's meaning is a COUNT: a recovery tick pays at most ONE give-up (maxGiveUpsPerTick <= 1, counted in the
// child). Wall time is only a hang guard: 5000 give-up + 3000 slack for a loaded host (#343; alone ~5500).
const TICK_BAR_MS = 8000;
const assertTickBar = acked => {
  assert.ok(acked.maxGiveUpsPerTick <= 1, `no recovery tick paid more than one sync-fence give-up (${acked.maxGiveUpsPerTick})`);
  // Per-waiter bound (Test Orch): every sync wait is released inside the 5 s deadline, timed from its own start,
  // so a tick cannot hide two back-to-back 5 s waits behind a count of one.
  assert.ok(acked.maxWaitMs <= SYNC_DEADLINE_MS, `every sync wait returned inside the sync deadline (${acked.maxWaitMs} ms)`);
  assert.ok(acked.maxTickMs <= TICK_BAR_MS, `no recovery tick held the game thread past the hang guard (${acked.maxTickMs} ms)`);
};
// The only error the DB layer may log in the slow-ack rows is the bounded sync-fence give-up itself.
const onlyBoundedFenceGiveUp = v => v.errors.filter(line => !/persistence worker direct wait timed out/.test(line) &&
  !/CAPSULEER_RECORD_FLUSH_FAILED/.test(line));

// One loss booked exactly once, no fail-closed error reached the log.
function assertBookedOnce(v, label) {
  assert.equal(v.losses, 1, `${label}: actor.losses`);
  assert.equal(v.replacementCount, 1, `${label}: replacementCount`);
  assert.equal(v.issueStatus, "lost", `${label}: original fit settled lost`);
  assert.equal(v.lostReceipts, 1, `${label}: one lost receipt`);
  assert.equal(v.ledgerLoseCalls, 1, `${label}: ledger.lose once`);
  assert.equal(v.stockHullsLost, 1, `${label}: stock hull counted once`);
  assert.equal(v.shipLosses, 1, `${label}: ship loss telemetry once`);
  assert.deepEqual(v.errors, [], `${label}: no CHECKPOINT_PENDING / fail-closed error in the log`);
}

test("SL-Q1 queue ON, real worker: a normal ack books the ship loss exactly once, three more ticks never book it again", async t => {
  const p = launch({ SL_QUEUE: "1" }).start();
  t.after(() => { if (p.child.exitCode === null) p.child.kill(); });
  const first = await called(p);
  if (first.phase === "skip") return t.skip(first.reason);
  assert.equal(first.threw, null, "recordShipDestruction did not throw");
  assert.equal(first.result, false, "the loss is held while its fence is pending, not reported as booked");
  assert.equal(first.losses, 0, "nothing of the loss is booked before the ack");
  const acked = await row(p, "acked"), after = await row(p, "after3");
  assert.deepEqual(await p.exit, [0, null], p.stderr());
  assert.ok(acked.ackedMs !== null && acked.ackedMs <= 5000, `booked within 5 s of the ack (${acked.ackedMs} ms)`);
  assertBookedOnce(acked, "after ack");
  assertBookedOnce(after, "after 3 more ticks");
  t.diagnostic(JSON.stringify({ syncCostAtCall: first.syncCost, syncCostAfter3: after.syncCost }));
  t.diagnostic(JSON.stringify({ callMs: first.callMs, sync: first.sync, resultAtCall: first.result, asyncFlushesAtCall: first.asyncFlushes, asyncFlushesAtAck: acked.asyncFlushes, asyncFlushesAfter3: after.asyncFlushes, ackedMs: acked.ackedMs }));
});

test("SL-Q1m queue ON, real worker: a loss that arrives while the FIRST v2-migration save is still in flight (no kill) is booked exactly once within 10 s", async t => {
  // Env as the other rows (queue ON, direct ON, test world); the setup's migration save is held 3 s in the worker.
  const p = launch({ SL_QUEUE: "1", SL_MIGRATION_INFLIGHT: "1", SL_REQUIRE_FENCE: "1", SAVEFIX_COMMIT_MS: "3000" }).start();
  t.after(() => { if (p.child.exitCode === null) p.child.kill(); });
  const first = await called(p);
  if (first.phase === "skip") return t.skip(first.reason);
  const acked = await row(p, "acked"), after = await row(p, "after3");
  assert.deepEqual(await p.exit, [0, null], p.stderr());
  const info = JSON.stringify({ firstResult: first.firstResult, threw: first.threw, fenced: first.fenced, attempts: first.attempts,
    callMs: first.callMs, persistence: first.persistence && first.persistence.source, ackedMs: acked.ackedMs, syncCostAfter3: after.syncCost });
  assert.equal(first.fenced, true, `the loss was fenced (retried by the pass cadence if first deferred): ${info}`);
  assert.ok(acked.ackedMs !== null && acked.ackedMs <= 10000, `booked within 10 s (${info})`);
  assertBookedOnce(acked, "migration in flight, after ack"); assertBookedOnce(after, "migration in flight, after 3 more ticks");
  t.diagnostic(info);
});

for (const kill of ["after-call", "mid-commit"]) test(`SL-Q2 queue ON, real worker: a crash ${kill} and before the ack replays the loss exactly once, also after a second restart`, async t => {
  // after-call: killed right after recordShipDestruction returned (only the recovery-row fence is durable).
  // mid-commit: ticks ran, the stock settlement is durable, the worker is inside a held COMMIT (never acked).
  const midCommit = kill === "mid-commit";
  const f = launch({ SL_QUEUE: "1", SL_STOP_AT: midCommit ? "holding" : "called", SAVEFIX_COMMIT_MS: "120000",
    ...(midCommit ? {} : { SL_REQUIRE_FENCE: "1" }),
    ...(midCommit ? { SL_ARM_AFTER: "livingCorporationStock" } : {}) });
  const p = f.start();
  t.after(() => { if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill("SIGKILL"); });
  const first = await called(p);
  if (first.phase === "skip") return t.skip(first.reason);
  assert.equal(first.losses, 0);
  if (!midCommit) assert.equal(first.fenced, true, `the recovery-row fence is durable before the kill (result=${first.result} first=${first.firstResult} threw=${first.threw} attempts=${first.attempts})`);
  // b22.x A2: a durable fence means acknowledged. A fence that answered durable over a still-unacknowledged batch
  // (the old not-dirty branch of flushTable) is exactly the false-durable bug: a kill now would lose the row.
  if (!midCommit) assert.equal(first.recoveryInFlight, false, `fence durable => the batch carrying the recovery row is acknowledged (attempts=${first.attempts} syncFenced=${first.syncFenced})`);
  if (midCommit) {
    const held = await row(p, "holding");
    assert.equal(held.recPhase, "settling", "the loss is still fenced, not acknowledged");
    assert.ok(fs.existsSync(path.join(f.root, "commit.1")), "the worker is mid-commit");
  }
  t.diagnostic(JSON.stringify({ kill, beforeKill: { intent: first.intent, fenced: first.fenced, syncFenced: first.syncFenced, recoveryInFlight: first.recoveryInFlight, firstResult: first.firstResult, result: first.result, threw: first.threw, attempts: first.attempts, journalEpoch: first.journalEpoch, source: first.persistence && first.persistence.source, syncCost: first.syncCost } }));
  const killView = { intent: first.intent, journalEpoch: first.journalEpoch, persistence: first.persistence };
  p.child.kill("SIGKILL");
  assert.deepEqual(await p.exit, [null, "SIGKILL"]);
  fs.rmSync(path.join(f.root, "arm"), { force: true });
  for (let restart = 1; restart <= 2; restart++) {
    const recovered = f.start({ SL_MODE: "recover", SL_ARM_AFTER: "", SL_STOP_AT: "", SAVEFIX_COMMIT_MS: "1" });
    const acked = await row(recovered, "acked"), after = await row(recovered, "after3");
    assert.deepEqual(await recovered.exit, [0, null], recovered.stderr());
    for (const [label, v] of [["acked", acked], ["after3", after]]) {
      const row = JSON.stringify({ losses: v.losses, replacementCount: v.replacementCount, issueStatus: v.issueStatus,
        lostReceipts: v.lostReceipts, stockHullsLost: v.stockHullsLost, shipLosses: v.shipLosses, recPhase: v.recPhase, errors: v.errors,
        ackedMs: acked.ackedMs, ticks: acked.ticks, ledgerLoseCalls: v.ledgerLoseCalls, blocker: v.blocker,
        intent: v.intent, journalEpoch: v.journalEpoch, persistence: v.persistence, beforeKill: killView, call: { firstResult: first.firstResult, result: first.result, threw: first.threw, fenced: first.fenced, attempts: first.attempts } });
      assert.equal(v.losses, 1, `restart ${restart} ${label}: booked once, never zero, never twice; row=${row}`);
      assert.equal(v.replacementCount, 1, `${label} restart ${restart} row=${row}`);
      assert.equal(v.issueStatus, "lost", `${label} restart ${restart} row=${row}`);
      assert.equal(v.lostReceipts, 1, `${label} restart ${restart} row=${row}`);
      assert.equal(v.stockHullsLost, 1, `${label} restart ${restart} row=${row}`);
      assert.equal(v.shipLosses, 1, `${label} restart ${restart} row=${row}`);
      assert.deepEqual(v.errors, [], `${label} restart ${restart} row=${row}`);
    }
    assert.ok(acked.ackedMs !== null && acked.ackedMs <= 5000, `restart ${restart} booked within 5 s (${acked.ackedMs} ms)`);
    t.diagnostic(JSON.stringify({ kill, restart, syncCostAfter3: after.syncCost }));
  }
});

// b22.x A2 (#410, TO condition): the other side of SL-Q2 after-call. The crash lands while the loss row's own fence is
// still PENDING (its batch is held inside the worker, never acknowledged; the store reported it pending, never durable).
// That is the case the old row misread: the restart must be a CONSISTENT ROLLBACK, nothing of the loss half-applied
// (no booked loss, no ledger lose, no stock loss, no receipt, the original fit still issued), also after a second restart.
test("SL-Q2p queue ON, real worker: a crash while the loss row's fence is still pending (un-acked) is a consistent rollback, also after a second restart", async t => {
  // SL_ARM_AFTER=capsuleerRecoveryState: the first sync fence of that table is the store's one-time migration marker,
  // inside the loss call; the next commit after it is the loss row's batch, and the worker holds it (120 s).
  const f = launch({ SL_QUEUE: "1", SL_STOP_AT: "called", SAVEFIX_COMMIT_MS: "120000", SL_ARM_AFTER: "capsuleerRecoveryState" });
  const p = f.start();
  t.after(() => { if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill("SIGKILL"); });
  const first = await called(p);
  if (first.phase === "skip") return t.skip(first.reason);
  const info = JSON.stringify({ result: first.result, firstResult: first.firstResult, threw: first.threw, attempts: first.attempts,
    syncFenced: first.syncFenced, recoveryInFlight: first.recoveryInFlight, intent: first.intent, journalEpoch: first.journalEpoch,
    source: first.persistence && first.persistence.source, syncCost: first.syncCost });
  assert.equal(first.threw, null, info);
  assert.equal(first.result, false, `the loss is reported not booked: ${info}`);
  assert.equal(first.losses, 0, info);
  assert.equal(first.intent, null, `the owner never adopted the un-acked row: ${info}`);
  assert.equal(first.recoveryInFlight, true, `the loss row's batch is still un-acked at the kill: ${info}`);
  for (let i = 0; i < 200 && !fs.existsSync(path.join(f.root, "commit.1")); i++) await delay(50);
  assert.ok(fs.existsSync(path.join(f.root, "commit.1")), "the worker holds the loss row's commit");
  t.diagnostic(JSON.stringify({ kill: "while-pending", beforeKill: JSON.parse(info) }));
  p.child.kill("SIGKILL");
  assert.deepEqual(await p.exit, [null, "SIGKILL"]);
  fs.rmSync(path.join(f.root, "arm"), { force: true });
  for (let restart = 1; restart <= 2; restart++) {
    const recovered = f.start({ SL_MODE: "recover", SL_ARM_AFTER: "", SL_STOP_AT: "", SAVEFIX_COMMIT_MS: "1", SL_EXPECT_ROLLBACK: "1" });
    const acked = await row(recovered, "acked"), after = await row(recovered, "after3");
    assert.deepEqual(await recovered.exit, [0, null], recovered.stderr());
    for (const [label, v] of [["restart", acked], ["after3", after]]) {
      const seen = JSON.stringify({ losses: v.losses, replacementCount: v.replacementCount, issueStatus: v.issueStatus, lostReceipts: v.lostReceipts,
        ledgerLoseCalls: v.ledgerLoseCalls, stockHullsLost: v.stockHullsLost, shipLosses: v.shipLosses, recPhase: v.recPhase, errors: v.errors });
      assert.equal(v.losses, 0, `restart ${restart} ${label}: nothing booked ${seen}`);
      assert.equal(v.replacementCount, 0, `restart ${restart} ${label}: ${seen}`);
      assert.equal(v.issueStatus, "issued", `restart ${restart} ${label}: the original fit is still issued ${seen}`);
      assert.equal(v.lostReceipts, 0, `restart ${restart} ${label}: ${seen}`);
      assert.equal(v.ledgerLoseCalls, 0, `restart ${restart} ${label}: ${seen}`);
      assert.equal(v.stockHullsLost, 0, `restart ${restart} ${label}: ${seen}`);
      assert.equal(v.shipLosses, 0, `restart ${restart} ${label}: ${seen}`);
      assert.equal(v.recPhase, null, `restart ${restart} ${label}: no recovery row survived ${seen}`);
      assert.deepEqual(v.errors, [], `restart ${restart} ${label}: ${seen}`);
    }
  }
});

test("SL-Q3a FORCED queue ON, real worker held >5 s at the first fence (sync fence not reached, no kill, no harness re-offer): the game-thread call is released by the 5 s sync deadline and the loss is booked once after the worker resumes", async t => {
  const p = launch({ SL_QUEUE: "1", SL_ARM: "1", SAVEFIX_COMMIT_MS: "7000" }).start();
  t.after(() => { if (p.child.exitCode === null) p.child.kill(); });
  const first = await called(p);
  if (first.phase === "skip") return t.skip(first.reason);
  assert.equal(first.threw, null);
  assert.ok(first.callMs <= SYNC_DEADLINE_MS, `the call returned inside the sync deadline (${first.callMs} ms)`);
  assert.equal(first.losses, 0);
  // FORCED variant: the sync fence was NOT reached inside the 5 s deadline (timed out, no kill), the call reports
  // the loss not booked, and the harness does NOT re-offer it (SL_REQUIRE_FENCE is off): only the production
  // module's own retry (capsuleerRecovery guarded(): retry:lose key, scheduled by the next tick) may book it.
  assert.equal(first.fenced, false, "the recovery-row fence was not durable inside the deadline");
  assert.equal(first.result, false, "the call reports the loss not booked");
  assert.equal(first.attempts, 1, "no harness re-offer");
  const acked = await row(p, "acked"), after = await row(p, "after3");
  assert.deepEqual(await p.exit, [0, null], p.stderr());
  assertTickBar(acked);
  for (const [label, v] of [["acked", acked], ["after3", after]]) {
    assert.equal(v.losses, 1, `${label}: booked once`);
    assert.equal(v.replacementCount, 1);
    assert.equal(v.issueStatus, "lost"); assert.equal(v.lostReceipts, 1);
    assert.equal(v.stockHullsLost, 1); assert.equal(v.shipLosses, 1);
    assert.deepEqual(onlyBoundedFenceGiveUp(v), [], `${label}: only the bounded sync-fence give-up was logged`);
  }
  t.diagnostic(JSON.stringify({ callMs: first.callMs, maxTickMs: acked.maxTickMs, ackedMs: acked.ackedMs, giveUps: acked.giveUps, maxWaitMs: acked.maxWaitMs, maxGiveUpsPerTick: acked.maxGiveUpsPerTick, syncCostAfter3: after.syncCost }));
});

test("SL-Q3b queue ON, real worker held >5 s at the queued LU-state checkpoint: the loss is held, never dropped, and booked once after the worker resumes", async t => {
  const p = launch({ SL_QUEUE: "1", SL_ARM_AFTER: "livingCorporationStock", SAVEFIX_COMMIT_MS: "7000" }).start();
  t.after(() => { if (p.child.exitCode === null) p.child.kill(); });
  const first = await called(p);
  if (first.phase === "skip") return t.skip(first.reason);
  assert.equal(first.threw, null);
  assert.ok(first.callMs <= SYNC_DEADLINE_MS, `the call returned inside the sync deadline (${first.callMs} ms)`);
  const acked = await row(p, "acked"), after = await row(p, "after3");
  assert.deepEqual(await p.exit, [0, null], p.stderr());
  assertTickBar(acked);
  for (const [label, v] of [["acked", acked], ["after3", after]]) {
    assert.equal(v.losses, 1, `${label}: booked once`);
    assert.equal(v.replacementCount, 1);
    assert.equal(v.issueStatus, "lost"); assert.equal(v.lostReceipts, 1);
    assert.equal(v.stockHullsLost, 1); assert.equal(v.shipLosses, 1);
    assert.deepEqual(onlyBoundedFenceGiveUp(v), [], `${label}: only the bounded sync-fence give-up was logged`);
  }
  t.diagnostic(JSON.stringify({ callMs: first.callMs, maxTickMs: acked.maxTickMs, ackedMs: acked.ackedMs, giveUps: acked.giveUps, maxGiveUpsPerTick: acked.maxGiveUpsPerTick, syncCostAfter3: after.syncCost }));
});

test("SL-Q control: EVEJS_DURABLE_FENCE_QUEUE=0 books the ship loss once, synchronously, inside the call", async t => {
  const p = launch({ SL_QUEUE: "0" }).start();
  t.after(() => { if (p.child.exitCode === null) p.child.kill(); });
  const first = await called(p);
  if (first.phase === "skip") return t.skip(first.reason);
  assert.equal(first.threw, null);
  assert.equal(first.result, true, "the call reports the loss booked");
  assertBookedOnce(first, "queue OFF, inside the call");
  const after = await row(p, "after3");
  assert.deepEqual(await p.exit, [0, null], p.stderr());
  assertBookedOnce(after, "queue OFF, after 3 more ticks");
  t.diagnostic(JSON.stringify({ syncCostAfter3: after.syncCost }));
});
