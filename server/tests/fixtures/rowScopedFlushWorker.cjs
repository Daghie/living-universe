"use strict";
// Blocker 12 row-scoped sync flush (R27 R1-R7): ROWFLUSH_MODE = run | crash | verify. A baseline of SYSTEMS system rows of ROCKS rocks each is durable;
// then SYSTEMS rows are dirtied (the seeded backlog, rock0 -> 4000) and ONE player-style write changes system 777 rock 1 -> 4989; the player fence
// flushes with onlyPaths (or the whole table when EVEJS_ROW_SCOPED_FLUSH=0).
require("../helpers/testEnv")({ durableFenceQueue: true });
const fs = require("node:fs");
const store = require("../../src/gameStore");
const sqliteStore = require("../../src/gameStore/sqliteStore"); // isSharedSchemaTable lives here, not on the gameStore facade
const TABLE = "miningRuntimeState", SYSTEMS = Number(process.env.ROWFLUSH_SYSTEMS || 20), ROCKS = Number(process.env.ROWFLUSH_ROCKS || 1500);
const PLAYER = 777, SECOND = 778, FV = 9001, FV_ROCKS = Number(process.env.ROWFLUSH_FV_ROCKS || 300);
const rock = (id, remaining) => ({ entityID: id, beltID: 40000001, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, originalQuantity: 5000,
  remainingQuantity: remaining, originalRadius: 10, updatedAtMs: 1764300000000, version: 1, revision: 0 });
const system = (s, rock0 = 5000, rock1 = 5000) => { const entities = {};
  for (let i = 0; i < ROCKS; i += 1) entities[String(s * 100000 + i + 1)] = rock(s * 100000 + i + 1, i === 0 ? rock0 : i === 1 ? rock1 : 5000);
  return { entities, belts: {}, moonBelts: {} }; };
const ids = Array.from({ length: SYSTEMS }, (_, i) => 30000000 + i);
const rockPath = (s, i) => ["systems", String(s), "entities", String(s * 100000 + i)];
const send = row => process.send?.(row);
const flushOk = result => { if (!result || result.success !== true) throw Error("FLUSH_FAILED " + JSON.stringify(result)); return result; };
(async () => {
  const mode = process.env.ROWFLUSH_MODE;
  if (mode === "verify") {
    store.ensureTable(TABLE);
    // i is the 0-based rock index of system(): entity id = s * 100000 + i + 1 (rock0 = the backlog rock, rock1 = the player rock)
    const remaining = (s, i) => store.read(TABLE, `/systems/${s}/entities/${s * 100000 + i + 1}`).data?.remainingQuantity;
    const fvPresent = Array.from({ length: FV_ROCKS }, (_, i) => remaining(FV, i)).filter(v => v !== undefined).length;
    send({ phase: "verified", player: remaining(PLAYER, 1), second: remaining(SECOND, 1), backlog: ids.map(s => remaining(s, 0)),
      firstVisit: { present: fvPresent, mined: remaining(FV, 4), shared: sqliteStore.isSharedSchemaTable(TABLE) } });
    return;
  }
  store.ensureTable(TABLE);
  for (const s of [PLAYER, SECOND, ...ids]) store.write(TABLE, `/systems/${s}`, system(s));
  // The baseline seed is ~33k rows (22 systems x 1500 rocks): ~2.4 s alone, 3.6-4.5 s on a loaded lane - right at the product's 5 s bounded fence
  // (SYNC_WAIT_DEADLINE_MS, which stays untouched: it is the contract under test elsewhere). A bounded fence that gives up leaves the batch in
  // flight, and the next flushTableSync waits on it, so the seed retries until durable. Only the SEED is patient; every fence the rows assert on is a
  // single plain flushOk.
  { let seeded = store.flushTableSync(TABLE);
    for (let i = 0; i < 12 && seeded && seeded.timedOut === true; i += 1) seeded = store.flushTableSync(TABLE);
    flushOk(seeded); }
  // the seeded backlog: every system's rock0 changes (dirty, NOT flushed); ROWFLUSH_NOBACKLOG=1: nothing else dirty (the scoped keys ARE the table)
  if (process.env.ROWFLUSH_NOBACKLOG !== "1") for (const s of ids) store.write(TABLE, `/systems/${s}/entities/${s * 100000 + 1}`, rock(s * 100000 + 1, 4000));
  if (mode === "counters") {
    // R27 C4: the store's own counters: dirty keys + oldest dirty age while the backlog is dirty, zero after the flush
    await new Promise(resolve => setTimeout(resolve, 50));
    const during = store.getPersistenceCounters();
    flushOk(store.flushTableSync(TABLE));
    const after = store.getPersistenceCounters();
    send({ phase: "counters", during: { keys: during.dirtyKeys[TABLE] || 0, age: during.oldestDirtyAgeMs[TABLE] || 0 },
      after: { keys: after.dirtyKeys[TABLE] || 0, age: after.oldestDirtyAgeMs[TABLE] || 0 } });
    store.flushAllSync(); return;
  }
  if (mode === "inflight") {
    // the seeded rows are ALREADY in the lane (a slow COMMIT holds that batch): the scoped fence queues behind it (single flight, FIFO)
    fs.writeFileSync(process.env.SAVEFIX_COMMIT_ARM, "1");
    store.flushTableAsync(TABLE);
  }
  if (mode === "cursor") {
    // R27 C4: a budgeted diff of the backlog is in progress (one row per slice); scoped fences must not restart it
    store.flushTableAsync(TABLE, { budgeted: true });
    const trace = [store._diffCursorStateForTests(TABLE)];
    for (let i = 0; i < SYSTEMS + 6 && trace.at(-1).active; i += 1) {
      store.write(TABLE, `/systems/${PLAYER}/entities/${PLAYER * 100000 + 3 + i}`, rock(PLAYER * 100000 + 3 + i, 4900 - i));
      const fence = flushOk(store.flushTableSync(TABLE, { caller: "mining.cargoDepletion", onlyPaths: [rockPath(PLAYER, 3 + i)] }));
      store.flushTableAsync(TABLE, { budgeted: true });
      trace.push({ ...store._diffCursorStateForTests(TABLE), scoped: fence.scoped === true });
    }
    send({ phase: "cursor", trace });
    flushOk(store.flushTableSync(TABLE)); store.flushAllSync();
    return;
  }
  // ROWFLUSH_SECOND=1: the same player action also touched system 778; ROWFLUSH_DROP=1 forgets that key in onlyPaths (the contract: every row touched).
  // ROWFLUSH_DRIFT=1: the caller opens a write scope BEFORE its writes (the drift guard); the fence passes it as writeScope.
  const scope = process.env.ROWFLUSH_DRIFT === "1" ? store.beginWriteScope(TABLE) : undefined;
  store.write(TABLE, `/systems/${PLAYER}/entities/${PLAYER * 100000 + 2}`, rock(PLAYER * 100000 + 2, 4989));
  if (mode === "firstvisit") {
    // R27 finding 1: a FIRST-VISIT system (seeded rock by rock, never flushed) + a player mining one of its rocks + a scoped fence on that rock,
    // then SIGKILL: the system must be durable whole (record + every chunk) or absent - never a chunk without its record.
    if (process.env.ROWFLUSH_TYPED === "1" && !sqliteStore.isSharedSchemaTable(TABLE)) throw Error("NOT_TYPED");
    for (let i = 1; i <= FV_ROCKS; i += 1) store.write(TABLE, `/systems/${FV}/entities/${FV * 100000 + i}`, rock(FV * 100000 + i, 5000));
    const fvScope = store.beginWriteScope(TABLE);
    store.write(TABLE, `/systems/${FV}/entities/${FV * 100000 + 5}`, rock(FV * 100000 + 5, 4989));
    const fence = flushOk(store.flushTableSync(TABLE, { caller: "mining.cargoDepletion", onlyPaths: [rockPath(FV, 5)], writeScope: fvScope }));
    send({ phase: "fenced", scoped: fence.scoped === true, remaining: fence.remainingDirtyKeys || 0, markBefore: 0, epochBefore: 0, epochAfterFence: 0, fenceMs: 0 });
    setInterval(() => {}, 1000); return;
  }
  const paths = [rockPath(PLAYER, 2)];
  if (process.env.ROWFLUSH_SECOND === "1") {
    store.write(TABLE, `/systems/${SECOND}/entities/${SECOND * 100000 + 2}`, rock(SECOND * 100000 + 2, 4988));
    if (process.env.ROWFLUSH_DROP !== "1") paths.push(rockPath(SECOND, 2));
  }
  const markBefore = store.getTableJournalMark(TABLE), epochBefore = store.getTableJournalEpoch(TABLE);
  const started = performance.now();
  const fence = flushOk(store.flushTableSync(TABLE, { caller: "mining.cargoDepletion", onlyPaths: paths, writeScope: scope }));
  const fenceMs = performance.now() - started;
  const epochAfterFence = store.getTableJournalEpoch(TABLE);
  // R27: the backlog left dirty is measured from the STORE (a fence result carries no remainingDirtyKeys for an unscoped flush)
  const dirtyAfter = ((store.getPersistenceCounters().dirtyKeys) || {})[TABLE] || 0;
  send({ phase: "fenced", fenceMs, scoped: fence.scoped === true, remaining: fence.remainingDirtyKeys || 0, dirtyAfter, markBefore, epochBefore, epochAfterFence });
  if (mode === "crash") { setInterval(() => {}, 1000); return; }
  flushOk(store.flushTableSync(TABLE));
  send({ phase: "full", epochAfterFull: store.getTableJournalEpoch(TABLE) });
  if (mode === "crashfull") { setInterval(() => {}, 1000); return; }
  store.flushAllSync();
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
