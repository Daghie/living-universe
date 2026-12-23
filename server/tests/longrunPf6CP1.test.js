"use strict";
// 1.0.2 LONGRUN: PF6 (every failing economy stage is logged) and C-P1 (completed
// capsuleer hold/group rows are pruned after a safe age, never an open one).
const test = require("node:test");
const assert = require("node:assert/strict");
const { recordFailure } = require("../src/_secondary/economyFailureIsolation");
const { createCapsuleerRecovery, HOUR_MS } = require("../src/_secondary/capsuleerRecovery");
const { createGroupRecovery } = require("../src/_secondary/capsuleerRecovery/groups");
const { createRecoveryStorage } = require("../src/_secondary/capsuleerRecovery/state");
const { COMPLETED_RETENTION_MS } = require("../src/_secondary/capsuleerRecovery/retention");
const clone = value => structuredClone(value);
const DAY = 24 * HOUR_MS;

test("PF6: every new failing stage is logged once, even past the 64-stage detail cap; saved rows stay capped", () => {
  const state = {}, lines = [];
  for (let i = 0; i < 80; i++) recordFailure(state, `stage${i}`, `item${i}`, Error("boom"), 1000 + i, line => lines.push(line), 1);
  assert.equal(Object.keys(state.stageFailures).length, 64, "detail rows stay bounded");
  for (let i = 0; i < 80; i++) assert.ok(lines.some(line => line.includes(`stage=stage${i} `)), `stage${i} was logged`);
  assert.ok(lines.some(line => /over cap/.test(line)));
  // The same overflow stage failing again inside the throttle window is not re-logged per failure.
  const before = lines.length;
  for (let i = 0; i < 50; i++) recordFailure(state, "stage79", "again", Error("boom"), 2000 + i, line => lines.push(line), 1);
  assert.ok(lines.length - before <= 1, `overflow repeats are throttled (${lines.length - before})`);
});

test("PF6: past the name budget one throttled summary still reports a failing stage; memory stays bounded", () => {
  const state = {}, lines = [];
  for (let i = 0; i < 400; i++) recordFailure(state, `s${i}`, "x", Error("e"), 1000, line => lines.push(line), 1);
  assert.ok(lines.length <= 64 + 256 + 1, `bounded log lines (${lines.length})`);
  assert.ok(lines.some(line => /stage s\d+ failing \(\d+\+ stages over cap, \d+ failures not detailed\)/.test(line)), "a throttled summary line reports the stages past the name budget");
  assert.equal(Object.keys(state.stageFailures).length, 64);
});

// ---- C-P1 groups -------------------------------------------------------------------------------
function groupFixture(seed) {
  const records = clone(seed), flight = { flightID: "g", currentSystemID: 9 }, removed = [];
  const d = { storage: { list: () => clone(records), put: (_c, id, row) => { records[id] = clone(row); return clone(row); },
    remove: (_c, id) => { removed.push(id); delete records[id]; return true; } },
  key: f => f.flightID, flight: () => flight, crew: () => [], requirements: () => ({}), task: () => ({}), home: () => ({}),
  project() {}, fallback: () => null, travel: () => ({ success: true, arrived: false }), dock: () => true, resume: () => true,
  cancel: () => true, returnHome: () => ({ success: true, arrived: false }), finish: () => true };
  const make = () => { const groups = createGroupRecovery(d); groups.load(); return groups; };
  return { records, removed, d, make };
}
const done = (id, completedAtMs, extra = {}) => ({ id, version: 1, flightID: id, lossID: `l:${id}`, requirements: {}, phase: "complete",
  outcome: "cancelled", completedAtMs, nextWakeAtMs: 0, ...extra });
const open = (id, phase, extra = {}) => ({ id, version: 1, flightID: id, lossID: `l:${id}`, requirements: {}, phase,
  startedAtMs: 1, nextWakeAtMs: 10 ** 15, ...extra });

test("C-P1 groups: a completed group older than the retention is pruned, saved, and stays gone after a restart", () => {
  const f = groupFixture({ old: done("old", 1000), fresh: done("fresh", 9 * DAY), legacy: done("legacy", undefined), nulled: done("nulled", null) });
  delete f.records.legacy.completedAtMs;
  const groups = f.make(), now = 10 * DAY;
  groups.tick(now);
  assert.deepEqual(Object.keys(f.records).sort(), ["fresh", "legacy", "nulled"], "only the old completed row is deleted");
  assert.deepEqual(f.removed, ["old"]);
  assert.equal(groups.status().rows, 3);
  const restarted = f.make();
  assert.equal(restarted.status().rows, 3, "a restart loads the pruned table: old row stays gone");
  restarted.tick(now + 8 * DAY);
  assert.deepEqual(Object.keys(f.records).sort(), ["legacy", "nulled"],
    "fresh ages out later; a legacy row without completedAtMs (old save) loads and is never pruned");
});

test("C-P1 groups: a group with open custody/return state is never pruned, however old", () => {
  const seed = {};
  for (const phase of ["fallback", "waiting", "resuming", "cancelling", "returning"]) seed[phase] = open(phase, phase, { completedAtMs: 1 });
  const f = groupFixture(seed), groups = f.make();
  groups.tick(1000 * DAY);
  assert.deepEqual(f.removed, []);
  assert.equal(groups.status().rows, 5);
});

test("C-P1 groups: a failing or pending delete keeps the row and retries later", () => {
  const f = groupFixture({ old: done("old", 1000) });
  let fail = true; const remove = f.d.storage.remove;
  f.d.storage.remove = (...args) => { if (fail) throw Object.assign(Error("busy"), { pending: true }); return remove(...args); };
  const groups = f.make();
  assert.doesNotThrow(() => groups.tick(10 * DAY));
  assert.ok(f.records.old && groups.status().rows === 1, "row kept while the delete is not durable");
  fail = false; groups.tick(10 * DAY + 2 * HOUR_MS);
  assert.equal(f.records.old, undefined);
});

test("C-P1 groups: the batch is bounded per pass", () => {
  const seed = {}; for (let i = 0; i < 100; i++) seed[`g${i}`] = done(`g${i}`, 1000);
  const f = groupFixture(seed), groups = f.make();
  groups.tick(10 * DAY);
  assert.equal(groups.status().rows, 36, "one pass removes at most 64");
  groups.tick(10 * DAY + 2 * HOUR_MS);
  assert.equal(groups.status().rows, 0);
});

// ---- C-P1 holds --------------------------------------------------------------------------------
function holdFixture() {
  const rows = { pilots: {}, holds: {} }, removed = [], released = [];
  const storage = { list: c => clone(rows[c]), entries: c => Object.entries(clone(rows[c])),
    put: (c, id, row) => { rows[c][id] = clone(row); return clone(row); },
    remove: (c, id) => { removed.push(id); delete rows[c][id]; return true; } };
  const ports = { storage, key: p => `epoch:${p.actorID}`, pilot: () => null, home: () => null, project() {},
    holdWork: () => true, releaseWork: row => { released.push(row.id); return true; }, error() {} };
  return { rows, removed, released, ports, make: () => createCapsuleerRecovery(ports) };
}

test("C-P1 holds: a completed hold is pruned after the retention, never a held one; restart keeps it gone", () => {
  const f = holdFixture(), r = f.make();
  r.hold("done-task", { lossID: "a", ownerPilotID: "x" }, 0);
  r.hold("live-task", { lossID: "b", ownerPilotID: "y" }, 6 * DAY);
  r.tick(2 * HOUR_MS);                     // done-task released -> complete at 2h
  assert.equal(f.rows.holds["done-task"].phase, "complete");
  r.tick(2 * HOUR_MS + COMPLETED_RETENTION_MS - 1000);
  assert.ok(f.rows.holds["done-task"], "not pruned before the retention");
  r.tick(2 * HOUR_MS + COMPLETED_RETENTION_MS + 2 * HOUR_MS);
  assert.equal(f.rows.holds["done-task"], undefined, "pruned and saved as a delete");
  assert.ok(f.rows.holds["live-task"], "a hold still held is kept");
  assert.equal(r.isHeld("done-task"), false);
  const r2 = f.make(); r2.load();
  assert.equal(r2.status().holds, 1, "restart: only the open hold loads");
  assert.deepEqual(f.removed, ["done-task"]);
});

test("C-P1 holds: held/applying holds and a hold awaiting its fence are never pruned; old row without completedAtMs loads", () => {
  const f = holdFixture();
  const base = { version: 1, ownerPilotID: "o", lossID: "l", startedAtMs: 1, holdUntilMs: 5 };
  f.rows.holds = { applying: { ...base, id: "applying", phase: "applying", nextWakeAtMs: 10 ** 15 },
    held: { ...base, id: "held", phase: "held", nextWakeAtMs: 10 ** 15 },
    nodate: { ...base, id: "nodate", phase: "complete", nextWakeAtMs: 0 } };
  const r = f.make(); r.load();
  r.tick(1000 * DAY);
  assert.deepEqual(f.removed, []);
  assert.equal(r.status().holds, 3);
});

// ---- the storage delete is a fenced row delete like every other row write ----------------------
function fakeRepo({ migrated = true, failFence = false } = {}) {
  const tables = { capsuleerRecoveryState: migrated ? { "migrationV1": { x: 1 }, capsuleerHoldsV1: { h1: { id: "h1" } } } : {}, npcRuntimeState: {} };
  const log = [];
  const getPath = (t, p) => { const s = p.split("/").filter(Boolean); let c = tables[t]; for (const k of s) { if (c == null || !(k in c)) return undefined; c = c[k]; } return c; };
  return { tables, log, ensureTable: () => ({ success: true }),
    read: (t, p) => { const v = getPath(t, p); return v === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: v }; },
    write: (t, p, v) => { const s = p.split("/").filter(Boolean); let c = tables[t]; for (const k of s.slice(0, -1)) c = c[k] ||= {}; c[s.at(-1)] = v; return { success: true }; },
    remove: (t, p) => { log.push(`remove ${p}`); const s = p.split("/").filter(Boolean); let c = tables[t];
      for (const k of s.slice(0, -1)) { c = c?.[k]; } if (!c || !(s.at(-1) in c)) return { success: false, errorMsg: "ENTRY_NOT_FOUND" }; delete c[s.at(-1)]; return { success: true }; },
    flushTableSync: () => { log.push("flush"); return failFence ? { success: false } : { success: true }; } };
}

test("C-P1 storage: remove deletes the row, then fences it; a failed fence is reported, not swallowed", () => {
  const repo = fakeRepo(); const s = createRecoveryStorage(repo);
  assert.equal(s.remove("holds", "h1"), true);
  assert.deepEqual(repo.log, ["remove /capsuleerHoldsV1/h1", "flush"]);
  assert.equal(repo.tables.capsuleerRecoveryState.capsuleerHoldsV1.h1, undefined);
  const bad = fakeRepo({ failFence: true });
  assert.throws(() => createRecoveryStorage(bad).remove("holds", "h1"), /CAPSULEER_RECORD_FLUSH_FAILED/);
});

test("C-P1 storage: nothing is deleted before the legacy migration is durable", () => {
  const repo = fakeRepo({ migrated: false, failFence: true }); const s = createRecoveryStorage(repo);
  assert.equal(s.remove("holds", "h1"), false);
  assert.ok(!repo.log.some(line => line.startsWith("remove")));
});

// ---- fix round 1 (items 1-3) -----------------------------------------------------
const fences = require("../src/gameStore/durableHandoff");
const T0 = 1_700_000_000_000;

// Item 1: a pilot still settling loss L1 keeps the completed L1 hold (replay guard) past the retention.
// Kills: pruneHolds without the live-pilot check (`live.has(...)` line removed).
test("C-P1 holds: a completed hold is never pruned while a live pilot row still settles the same loss", () => {
  const f = holdFixture(); let holdWork = 0;
  f.ports.pilot = () => ({ actorID: "p1" });
  f.ports.settleLoss = () => true; f.ports.afterLoss = () => false;   // effects pending: pilot stays "settling"
  f.ports.holdWork = () => { holdWork++; return true; };
  f.rows.pilots["epoch:p1"] = { id: "epoch:p1", version: 1, ownerPilotID: "p1", lossID: "L1", phase: "settling", policy: "hold_task",
    continuation: { taskID: "task1" }, homeStationID: 60000001, homeSystemID: 30000001, lostAtMs: T0, readyAtMs: T0, nextWakeAtMs: 0 };
  f.rows.holds.task1 = { id: "task1", version: 1, taskID: "task1", lossID: "L1", ownerPilotID: "p1", phase: "complete",
    startedAtMs: T0, holdUntilMs: T0 + HOUR_MS, completedAtMs: T0 + HOUR_MS, nextWakeAtMs: 0 };
  const r = f.make();
  r.tick(T0 + 8 * DAY);
  assert.deepEqual(f.removed, [], "hold of a still-settling loss is kept");
  assert.equal(holdWork, 0, `task hold not re-applied on replay of the same loss (calls=${holdWork})`);
  assert.ok(f.rows.holds.task1);
});

test("C-P1 holds: once the pilot is complete the same old hold is pruned", () => {
  const f = holdFixture();
  f.rows.pilots["epoch:p1"] = { id: "epoch:p1", version: 1, ownerPilotID: "p1", lossID: "L1", phase: "complete", completedAtMs: T0,
    homeStationID: 1, homeSystemID: 1, lostAtMs: T0, readyAtMs: T0, nextWakeAtMs: 0 };
  f.rows.holds.task1 = { id: "task1", version: 1, taskID: "task1", lossID: "L1", ownerPilotID: "p1", phase: "complete",
    startedAtMs: T0, holdUntilMs: T0 + HOUR_MS, completedAtMs: T0 + HOUR_MS, nextWakeAtMs: 0 };
  const r = f.make(); r.tick(T0 + 8 * DAY);
  assert.deepEqual(f.removed, ["task1"]);
});

// Item 2: ONE fence per prune batch, through the REAL storage + REAL durableHandoff.
// The fake repository models gameStore flushTable: while a worker batch is in flight a second handoff is blocked.
function blockingRepo(tablesSeed) {
  const tables = { capsuleerRecoveryState: { migrationV1: { x: 1 }, ...tablesSeed } };
  let inFlight = false, dirty = false, handoffs = 0, blocked = 0;
  const seg = p => p.split("/").filter(Boolean);
  const get = (t, p) => { let c = tables[t]; for (const k of seg(p)) { if (c == null || !(k in c)) return undefined; c = c[k]; } return c; };
  return { tables, stats: () => ({ handoffs, blocked }), ack() { inFlight = false; },
    ensureTable: () => ({ success: true }),
    read: (t, p) => { const v = get(t, p); return v === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: v }; },
    write: (t, p, v) => { let c = tables[t]; const s = seg(p); for (const k of s.slice(0, -1)) c = c[k] ||= {}; c[s.at(-1)] = v; dirty = true; return { success: true }; },
    remove: (t, p) => { const s = seg(p); let c = tables[t]; for (const k of s.slice(0, -1)) c = c?.[k];
      if (!c || !(s.at(-1) in c)) return { success: false, errorMsg: "ENTRY_NOT_FOUND" }; delete c[s.at(-1)]; dirty = true; return { success: true }; },
    flushTableSync: () => { dirty = false; return { success: true }; },
    isDurableFenceQueueEnabled: () => true, getTableJournalEpoch: () => handoffs,
    flushTableAsync: () => {
      if (inFlight && dirty) { blocked++; return { success: true, blocked: true, pendingDirty: true }; }
      if (dirty) { inFlight = true; handoffs++; dirty = false; }
      return { success: true, handedOff: true };
    } };
}
const oldHold = i => ({ id: `h${i}`, version: 1, taskID: `h${i}`, lossID: `L${i}`, ownerPilotID: `o${i}`, phase: "complete",
  startedAtMs: T0, holdUntilMs: T0 + HOUR_MS, completedAtMs: T0 + HOUR_MS, nextWakeAtMs: 0 });

// Kills: per-row fencing (remove() without deferFence in pruneHolds).
test("C-P1 holds: one pass prunes the whole batch with ONE fence (real storage + real durableHandoff)", () => {
  const seed = { capsuleerHoldsV1: {}, capsuleerPilotsV1: {} };
  for (let i = 0; i < 20; i++) seed.capsuleerHoldsV1[`h${i}`] = oldHold(i);
  const repo = blockingRepo(seed);
  const storage = createRecoveryStorage(repo, fences);
  const r = createCapsuleerRecovery({ storage, key: p => p.actorID, pilot: () => null, home: () => null, project() {}, error() {} });
  r.tick(T0 + 8 * DAY);
  assert.equal(r.status().holds, 0, `all 20 pruned in the first pass (stats ${JSON.stringify(repo.stats())})`);
  assert.equal(Object.keys(repo.tables.capsuleerRecoveryState.capsuleerHoldsV1).length, 0);
  assert.deepEqual(repo.stats(), { handoffs: 1, blocked: 0 }, "one handoff for the batch, none blocked");
});

test("C-P1 holds: a pending batch fence keeps the rows in memory and the next pass finishes the prune", () => {
  const seed = { capsuleerHoldsV1: {}, capsuleerPilotsV1: {} };
  for (let i = 0; i < 5; i++) seed.capsuleerHoldsV1[`h${i}`] = oldHold(i);
  const repo = blockingRepo(seed), storage = createRecoveryStorage(repo, fences);
  const r = createCapsuleerRecovery({ storage, key: p => p.actorID, pilot: () => null, home: () => null, project() {}, error() {} });
  // another table writer has a batch in flight: our fence is blocked this pass
  repo.write("capsuleerRecoveryState", "/other", 1); repo.flushTableAsync(); repo.write("capsuleerRecoveryState", "/other", 2);
  r.tick(T0 + 8 * DAY);
  assert.equal(r.status().holds, 5, "fence pending: rows stay in memory");
  repo.ack(); r.tick(T0 + 8 * DAY + 2 * HOUR_MS);
  assert.equal(r.status().holds, 0, "next pass completes");
  assert.equal(Object.keys(repo.tables.capsuleerRecoveryState.capsuleerHoldsV1).length, 0);
});

// Kills: per-row fencing in groups prune. (Same shared storage contract.)
test("C-P1 groups: one pass prunes the whole batch with ONE fence (real storage + real durableHandoff)", () => {
  const seed = { capsuleerGroupsV1: {} };
  for (let i = 0; i < 20; i++) seed.capsuleerGroupsV1[`g${i}`] = done(`g${i}`, 1000);
  const repo = blockingRepo(seed), storage = createRecoveryStorage(repo, fences);
  const f = groupFixture({}); f.d.storage = storage;
  const groups = createGroupRecovery(f.d); groups.load();
  groups.tick(10 * DAY);
  assert.equal(groups.status().rows, 0, `all pruned in one pass (${JSON.stringify(repo.stats())})`);
  assert.deepEqual(repo.stats(), { handoffs: 1, blocked: 0 });
});

// Item 3: fence guards (mutants m4 holds / m5 groups survived). A row whose rewrite is pending in the
// store cache must not be removed (the removal would drop the new row from disk).
// Kills m4: `awaitingFence`/`pendingCheckpoints` skip removed from pruneHolds.
test("C-P1 holds: an old completed hold whose rewrite awaits its fence is never pruned", () => {
  const f = holdFixture(); let pendingPut = false;
  const put = f.ports.storage.put;
  f.ports.storage.put = (...a) => { if (pendingPut) { f.rows[a[0]][a[1]] = clone(a[2]); throw Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true }); } return put(...a); };
  f.rows.holds.task1 = { id: "task1", version: 1, taskID: "task1", lossID: "L1", ownerPilotID: "p1", phase: "complete",
    startedAtMs: T0, holdUntilMs: T0 + HOUR_MS, completedAtMs: T0 + HOUR_MS, nextWakeAtMs: 0 };
  const r = f.make(); r.load();
  pendingPut = true;
  r.hold("task1", { lossID: "L1", ownerPilotID: "p1" }, T0 + 8 * DAY - HOUR_MS);   // replay persists the row: put pending -> awaiting fence
  r.tick(T0 + 8 * DAY);
  assert.deepEqual(f.removed, [], "a hold with a pending put is not pruned");
  assert.ok(f.rows.holds.task1, "row still in the store");
});

// Kills m5: `awaitingFence.has(id)` skip removed from groups prune.
test("C-P1 groups: an old completed group whose new casualty save is pending is never pruned", () => {
  const f = groupFixture({ g: done("g", 1000) });
  f.d.requirements = () => ({ tackle: 1 });
  const groups = f.make();
  const put = f.d.storage.put; let pendingPut = true;
  f.d.storage.put = (...a) => { if (pendingPut) throw Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true }); return put(...a); };
  assert.throws(() => groups.casualty({ flightID: "g" }, { lossID: "L2" }, 5 * DAY), /FLUSH_FAILED/);
  groups.prune(10 * DAY);
  assert.deepEqual(f.removed, [], "group with a pending save is not pruned");
  assert.ok(f.records.g);
});
