"use strict";

// Blocker 12 (coord GO, R27 R1-R7): a player-triggered sync fence on miningRuntimeState flushes ONLY the rows it wrote (flushTableSync
// options.onlyPaths); the seeded backlog stays dirty. Real gameStore in child processes (module-level switch EVEJS_ROW_SCOPED_FLUSH).
//  (a)+(R7) with the switch on the fence is fast and leaves the backlog dirty; off = the old whole-table fence (the bite: much slower)
//  (b)/(c)  the epoch does NOT move at the scoped ack (a resumable fence staged earlier is not completed), it moves at the full flush
//  (d)/R1/R4 kill after the scoped fence: the fenced rows are durable, the backlog absent; a row forgotten in onlyPaths is NOT durable
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const { installSharedSchema, markSharedSchema } = require("../src/gameStore/shared-schema/install");
function scratchStore(t, { typed = false } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "rowflush-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  if (typed) {
    // a v35 (typed) store at the path the gameStore opens (root/gamestore.sqlite): shared schema installed and marked
    const Database = require("better-sqlite3");
    const db = new Database(path.join(root, "gamestore.sqlite"));
    try { db.pragma("journal_mode = WAL"); installSharedSchema(db); markSharedSchema(db); } finally { db.close(); }
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return { root, data };
}
function start(store, extra = {}, execArgv = []) {
  const child = fork(path.join(__dirname, "fixtures/rowScopedFlushWorker.cjs"), [], {
    execArgv: ["--max-old-space-size=1024", ...execArgv],
    env: { ...process.env, EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_TEST_STORE_ROOT: store.root, EVEJS_GAMESTORE_DATA_DIR: store.data, ...extra }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const rows = []; let stderr = "", stdout = ""; child.stderr.on("data", c => { stderr += c; }); child.stdout.on("data", c => { stdout += c; });
  child.on("message", row => rows.push(row));
  const exit = once(child, "exit");
  const wait = async phase => { const end = Date.now() + 90000;
    while (!rows.some(r => r.phase === phase) && child.exitCode === null && child.signalCode === null && Date.now() < end) await delay(10);
    const row = rows.find(r => r.phase === phase); assert.ok(row, `${phase} missing: ${stderr}`); return row; };
  return { child, rows, exit, wait, stderr: () => stderr, output: () => stdout + stderr };
}
const finish = async p => { await p.exit; };
async function verify(store) { const v = start(store, { ROWFLUSH_MODE: "verify" }); const row = await v.wait("verified"); await v.exit; return row; }

test("scoped fence: fast, leaves the backlog dirty, the epoch does not move until the full flush; switch off = whole-table fence (bite)", { timeout: 240000 }, async t => {
  const on = start(scratchStore(t), { ROWFLUSH_MODE: "run" }), off = start(scratchStore(t), { ROWFLUSH_MODE: "run", EVEJS_ROW_SCOPED_FLUSH: "0" });
  t.after(() => { for (const p of [on, off]) if (p.child.exitCode === null) p.child.kill("SIGKILL"); });
  const fencedOn = await on.wait("fenced"), fullOn = await on.wait("full");
  const fencedOff = await off.wait("fenced");
  await Promise.all([finish(on), finish(off)]);
  assert.equal(fencedOn.scoped, true, "a scoped fence");
  assert.ok(fencedOn.remaining >= 20, `the 20-system backlog stays dirty: ${fencedOn.remaining}`);
  assert.ok(fencedOn.epochAfterFence <= fencedOn.markBefore, `the scoped ack must not complete a resumable fence staged at mark ${fencedOn.markBefore}: epoch ${fencedOn.epochBefore} -> ${fencedOn.epochAfterFence}`);
  assert.ok(fullOn.epochAfterFull > fencedOn.markBefore, "the full flush completes it");
  assert.equal(fencedOff.scoped, false, "switch off = whole-table fence");
  assert.ok(fencedOff.epochAfterFence > fencedOff.markBefore, "off: the whole-table fence moves the epoch, as before");
  // The bite is structural, not a wall-clock ratio (a 20 ms fence on a loaded slice is noise): off flushes the WHOLE table, on leaves the backlog dirty.
  assert.ok(fencedOn.dirtyAfter >= 20, `on: the store still holds the 20-system backlog dirty after the fence: ${fencedOn.dirtyAfter}`);
  assert.equal(fencedOff.dirtyAfter, 0, `switch off = whole-table fence leaves no dirty key in the store (on left ${fencedOn.dirtyAfter})`);
  t.diagnostic(`fence ms: scoped ${fencedOn.fenceMs.toFixed(0)} vs whole-table ${fencedOff.fenceMs.toFixed(0)}`);
});

for (const typed of [false, true]) test(`(${typed ? "typed v35 store" : "legacy layout"}) kill right after the scoped fence: the fenced row is durable, the seeded backlog is not (it re-seeds); a row forgotten in onlyPaths is NOT durable`, { timeout: 240000 }, async t => {
  const both = scratchStore(t, { typed }), drop = scratchStore(t, { typed });
  for (const [store, extra] of [[both, {}], [drop, { ROWFLUSH_DROP: "1" }]]) {
    const w = start(store, { ROWFLUSH_MODE: "crash", ROWFLUSH_SECOND: "1", ...extra });
    t.after(() => { if (w.child.exitCode === null) w.child.kill("SIGKILL"); });
    const fenced = await w.wait("fenced");
    assert.equal(fenced.scoped, true);
    assert.doesNotMatch(w.output(), /save refused/, "refused rows 0");
    w.child.kill("SIGKILL"); await w.exit;
  }
  const kept = await verify(both), forgotten = await verify(drop);
  t.diagnostic(`isSharedSchemaTable(miningRuntimeState)=${kept.firstVisit.shared} (row claims typed=${typed})`);
  assert.equal(kept.firstVisit.shared, typed, "the layout is what the row claims (typed = shared schema, split disabled: one row per system)");
  assert.equal(kept.player, 4989, "the fenced row is durable");
  assert.equal(kept.second, 4988, "both rows named in onlyPaths are durable");
  assert.ok(kept.backlog.every(v => v === 5000), "the 20 backlog changes were never written (nothing half-written)");
  assert.equal(forgotten.player, 4989);
  assert.equal(forgotten.second, 5000, "a row the caller touched but forgot to name is NOT durable (the key set must cover every row touched)");
});

test("a whole-table fence AFTER a scoped one still waits for the unfenced rows: they are durable when it returns (R27 R2)", { timeout: 240000 }, async t => {
  const store = scratchStore(t);
  const w = start(store, { ROWFLUSH_MODE: "crashfull" });
  t.after(() => { if (w.child.exitCode === null) w.child.kill("SIGKILL"); });
  const fenced = await w.wait("fenced");
  assert.equal(fenced.scoped, true);
  await w.wait("full");                       // the whole-table fence returned
  w.child.kill("SIGKILL"); await w.exit;      // nothing else ever flushes
  const after = await verify(store);
  assert.equal(after.player, 4989);
  assert.ok(after.backlog.every(v => v === 4000), "every row the scoped fence left dirty is durable once the following whole-table fence returned");
});

test("C1: when the scoped keys are ALL that is dirty the fence is the whole-table flush: its ack moves the epoch like any other", { timeout: 240000 }, async t => {
  const w = start(scratchStore(t), { ROWFLUSH_MODE: "run", ROWFLUSH_NOBACKLOG: "1" });
  t.after(() => { if (w.child.exitCode === null) w.child.kill("SIGKILL"); });
  const fenced = await w.wait("fenced"); await w.exit;
  assert.equal(fenced.scoped, false, "nothing else dirty = the normal whole-table path");
  assert.ok(fenced.epochAfterFence > fenced.markBefore, `the normal ack moves the epoch: mark ${fenced.markBefore} -> epoch ${fenced.epochAfterFence}`);
});

test("C4: scoped fences during a budgeted diff of the backlog never restart it: its slices only grow and it drains within rows + margin turns", { timeout: 240000 }, async t => {
  const w = start(scratchStore(t), { ROWFLUSH_MODE: "cursor", EVEJS_BUDGETED_DIFF_SLICE_BYTES: "2000", EVEJS_BUDGETED_DIFF_SLICE_MS: "0", EVEJS_SCOPED_BACKLOG_WARN_MS: "0" });
  t.after(() => { if (w.child.exitCode === null) w.child.kill("SIGKILL"); });
  const { trace } = await w.wait("cursor"); await w.exit;
  assert.ok(trace[0].active, "the backlog diff cursor is open before the first scoped fence");
  assert.ok(trace.slice(1).every(step => step.scoped === true || step.active === false), "the fences were scoped while the cursor was open");
  const slices = trace.map(step => step.slices || 0);
  for (let i = 1; i < slices.length; i += 1) assert.ok(slices[i] >= slices[i - 1], `slices never reset: ${slices.join(",")}`);
  assert.match(w.output(), /row-scoped fence on miningRuntimeState: the budgeted diff of the other dirty rows has been open \d+ s \(\d+ of \d+ rows still to diff/, "the seeded-backlog age is logged (G1-B/G3b read it)");
  assert.equal(trace.at(-1).active, false, `the backlog drained within ${trace.length - 1} turns (20 systems + margin): ${JSON.stringify(trace.map(s => s.slices))}`);
});

test("C5/FIFO: when the seeded rows are ALREADY in the lane (a slow COMMIT holds that batch) the scoped fence waits behind it", { timeout: 240000 }, async t => {
  const store = scratchStore(t);
  const w = start(store, { ROWFLUSH_MODE: "inflight", SAVEFIX_COMMIT_ARM: path.join(store.root, "arm"), SAVEFIX_COMMIT_SIGNAL: path.join(store.root, "commit"),
    SAVEFIX_COMMIT_MS: "1500" }, ["--require", path.join(__dirname, "fixtures/slowPersistenceCommit.cjs")]);
  t.after(() => { if (w.child.exitCode === null) w.child.kill("SIGKILL"); });
  const fenced = await w.wait("fenced"); await w.exit;
  assert.ok(fenced.fenceMs >= 1200, `the scoped fence queued behind the in-flight seeded batch (held 1.5 s): ${fenced.fenceMs.toFixed(0)} ms`);
});

test("C2 drift guard: a caller whose own writes touched a row it did NOT name in onlyPaths gets the whole-table flush (and a warning), so nothing is left unflushed; a correct key set stays scoped", { timeout: 240000 }, async t => {
  const drift = scratchStore(t), fine = scratchStore(t);
  const w = start(drift, { ROWFLUSH_MODE: "crash", ROWFLUSH_SECOND: "1", ROWFLUSH_DROP: "1", ROWFLUSH_DRIFT: "1" });
  const ok = start(fine, { ROWFLUSH_MODE: "crash", ROWFLUSH_SECOND: "1", ROWFLUSH_DRIFT: "1" });
  t.after(() => { for (const p of [w, ok]) if (p.child.exitCode === null) p.child.kill("SIGKILL"); });
  const fencedDrift = await w.wait("fenced"), fencedOk = await ok.wait("fenced");
  for (const p of [w, ok]) { p.child.kill("SIGKILL"); await p.exit; }
  assert.equal(fencedDrift.scoped, false, "drift detected: the whole-table path");
  assert.match(w.output(), /its writes touched 1 row\(s\) it did not name/, "the fallback is said out loud");
  assert.equal(fencedOk.scoped, true, "all touched rows named: the fence stays scoped");
  assert.doesNotMatch(ok.output(), /did not name/);
  const afterDrift = await verify(drift);
  assert.equal(afterDrift.second, 4988, "the forgotten row IS durable now (the fallback flushed everything)");
  assert.ok(afterDrift.backlog.every(v => v === 4000), "and so is the backlog");
});

for (const [name, typed] of [["legacy (subsplit) layout", false], ["typed v35 store", true]]) {
  test(`R27 finding 1 (${name}): a first-visit system + a scoped fence on one of its rocks + SIGKILL: the system is durable whole (never a chunk without its record), refused rows 0`, { timeout: 240000 }, async t => {
    const store = scratchStore(t, { typed });
    const w = start(store, { ROWFLUSH_MODE: "firstvisit", ...(typed ? { ROWFLUSH_TYPED: "1" } : {}) });
    t.after(() => { if (w.child.exitCode === null) w.child.kill("SIGKILL"); });
    const fenced = await w.wait("fenced");
    w.child.kill("SIGKILL"); await w.exit;
    assert.doesNotMatch(w.output(), /save refused|NOT_TYPED/, "no refused rows, and the typed run really was typed");
    const v = await verify(store);
    t.diagnostic(`isSharedSchemaTable(miningRuntimeState)=${v.firstVisit.shared} (row claims typed=${typed})`);
    assert.equal(v.firstVisit.shared, typed, "the store layout is what the row claims");
    assert.equal(v.firstVisit.mined, 4989, "the mined rock is durable");
    assert.equal(v.firstVisit.present, 300, "every rock of the first-visit system is durable with it (record + all chunks), not just the mined rock's chunk");
  });
}

test("R27 C4: getPersistenceCounters reports the dirty-key backlog and its age while it is dirty, and zero after the flush (drain proof for G1-B)", { timeout: 240000 }, async t => {
  const w = start(scratchStore(t), { ROWFLUSH_MODE: "counters" });
  t.after(() => { if (w.child.exitCode === null) w.child.kill("SIGKILL"); });
  const row = await w.wait("counters"); await w.exit;
  assert.ok(row.during.keys >= 20, `the 20-system backlog is counted: ${row.during.keys}`);
  assert.ok(row.during.age >= 40, `its age is measured: ${row.during.age} ms`);
  assert.equal(row.after.keys, 0, "drained");
  assert.equal(row.after.age, 0, "no age once clean");
});
