"use strict";

// X3 n2 (port 261126.2; W6 17.6 / R35 DESIGN ACCEPT C1-C5): the economy retention prune (livingEconomyRuntime.pruneOldState) removes at most a BUDGET of stale rows per persisted
// npcRuntimeState batch (default 150, EVEJS_ECONOMY_PRUNE_BUDGET, 0 = unlimited = today) instead of every stale row in one pass (the owner copy's 9,685-removal, 53 s batch).
//   N-1 the first pass removes <= budget (RED on 0c97af5f3: all of them)      N-2 drained over passes the final state equals the unpaced prune's
//   N-3 C1 the budget is per persisted batch: two passes in one journal epoch together <= budget; an epoch change reopens it
//   N-4 C2 the start collection rotates: a backlog in jobs does not starve the others      N-5 active / young rows are never removed
//   N-6 a backlog that does not shrink WARNs      N-7 env 0 = today      N-8 industry history prune is paced too and its readers (projectIndustryHistory) are date-filtered: paced == unpaced
//   N-9 C3 the batch's upsert / delete phase times ride in the slow-txn record
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ambient = "../src/space/npc/ambientTraffic/";
const runtime = require(path.join(__dirname, ambient + "livingEconomyRuntime")).createLivingEconomyRuntime();
const stateStore = require(path.join(__dirname, ambient + "livingEconomyState"));
const gameStore = require("../src/gameStore");
const logger = require("../src/utils/logger");
const { setRuntimeStateForTest, pruneOldState, pruneStats, resetPruneStats, clearDirtyForTest, getPersistenceRemovedForTest, buildEconomyPersistenceBatch } = runtime._testing;
// W20 Q4: the prune budget window follows the ECONOMY write ACK (a FAILED write keeps it closed - R38 T2), not the
// npcRuntimeState journal mark. buildEconomyPersistenceBatch (the take) and clear (the ack) are synchronous (R38 T1,
// see N-11d), so the take->ack is atomic and the <=150 bound is exact. The batch builder lives in _testing (the
// runtime's top-level object does not export it - the f51ee6eb2 gate ran 8 rows red on exactly that mismatch).
// Helpers:
//   econTake()   one economy take (buildEconomyPersistenceBatch) -> the rows a write carries are fixed; does NOT advance the window
//   ackOnly()    the write's ACK (clearEconomyPersistenceDirtyState) -> clears the sets and ADVANCES the window
//   flush()      a full economy write = take + ack (exactly persistState: buildEconomyPersistenceBatch then clear)
//   epoch.take() the OLD npc journal MARK (flights/actors), which the fixed code ignores
const econTake = () => buildEconomyPersistenceBatch();
const ackOnly = () => clearDirtyForTest();
const flush = () => { econTake(); ackOnly(); };

const DAY = 24 * 3600 * 1000, NOW = 1_800_000_000_000, OLD = 1_000;

function withEpoch() {
  // The OLD (R37 F-n2-1) window key: the npcRuntimeState journal MARK, which moves when a batch is TAKEN. The fixed
  // code ignores it; these mocks stay so a RED row on 38b369432 sees the mark move (as flights/actors did each pass).
  const realMark = gameStore.getTableJournalMark, realEpoch = gameStore.getTableJournalEpoch;
  let mark = 100, acked = 100;
  gameStore.getTableJournalMark = () => Math.max(mark, acked);
  gameStore.getTableJournalEpoch = () => acked;
  const take = () => { mark += 1; }, ack = () => { acked = mark; };
  return { take, ack, bump: () => { take(); ack(); }, restore: () => { gameStore.getTableJournalMark = realMark; gameStore.getTableJournalEpoch = realEpoch; } };
}
function withBudget(value) {
  resetPruneStats();   // the prune counters / WARN rate limit live in the runtime: every row starts from zero
  const previous = process.env.EVEJS_ECONOMY_PRUNE_BUDGET;
  if (value === undefined) delete process.env.EVEJS_ECONOMY_PRUNE_BUDGET; else process.env.EVEJS_ECONOMY_PRUNE_BUDGET = String(value);
  return () => { if (previous === undefined) delete process.env.EVEJS_ECONOMY_PRUNE_BUDGET; else process.env.EVEJS_ECONOMY_PRUNE_BUDGET = previous; };
}
function backlog({ jobs = 0, replacements = 0, campaigns = 0, industry = 0 } = {}) {
  const state = stateStore.buildDefaultState();
  for (let i = 0; i < jobs; i += 1) state.jobs[`J${i}`] = { jobID: `J${i}`, status: "completed", completedAtMs: OLD };
  for (let i = 0; i < replacements; i += 1) state.replacementDemands[`R${i}`] = { demandID: `R${i}`, status: "fulfilled", fulfilledAtMs: OLD, actorID: 0 };
  for (let i = 0; i < campaigns; i += 1) state.campaignDemands[`C${i}`] = { demandID: `C${i}`, status: "fulfilled", fulfilledAtMs: OLD };
  for (let i = 0; i < industry; i += 1) state.industryJobs[`LEI-${i + 1}`] = { jobID: `LEI-${i + 1}`, status: "completed", completedAtMs: OLD, corporationID: 1, activity: "manufacturing" };
  return state;
}
const sizes = state => [Object.keys(state.jobs).length, Object.keys(state.replacementDemands).length, Object.keys(state.campaignDemands).length, Object.keys(state.industryJobs).length];

test("N-1 the first pass removes at most the budget (150), not every stale row", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 400, replacements: 300, campaigns: 300 });
  setRuntimeStateForTest(state);
  await pruneOldState(NOW);
  const left = sizes(state).reduce((a, b) => a + b, 0);
  assert.equal(1000 - left, 150, `removed ${1000 - left} (the budget is 150; 0c97af5f3 removes all 1,000)`);
});

test("N-2 drained over passes (one per ECONOMY FLUSH, W20 Q4) the final state equals the unpaced prune's, and no pass removes more than the budget", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const paced = backlog({ jobs: 400, replacements: 300, campaigns: 300, industry: 200 });
  setRuntimeStateForTest(paced);
  let before = sizes(paced).reduce((a, b) => a + b, 0);
  for (let pass = 0; pass < 40 && before > 0; pass += 1) {
    await pruneOldState(NOW);
    const after = sizes(paced).reduce((a, b) => a + b, 0);
    assert.ok(before - after <= 150, `pass ${pass} removed ${before - after}`);
    before = after;
    flush();
  }
  assert.deepEqual(sizes(paced), [0, 0, 0, 0], "everything stale is gone after enough passes");
  const unpacedReset = withBudget(0);
  const unpaced = backlog({ jobs: 400, replacements: 300, campaigns: 300, industry: 200 });
  setRuntimeStateForTest(unpaced);
  await pruneOldState(NOW);
  unpacedReset();
  assert.deepEqual(sizes(unpaced), [0, 0, 0, 0]);
  assert.deepEqual(Object.keys(paced.jobs), Object.keys(unpaced.jobs));
});

test("N-3 (C1, W20 Q4) the budget is per ECONOMY FLUSH: two passes between two acknowledged economy writes together <= budget; an ack reopens it", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 600 });
  setRuntimeStateForTest(state);
  await pruneOldState(NOW);
  const afterFirst = Object.keys(state.jobs).length;
  assert.equal(600 - afterFirst, 150);
  await pruneOldState(NOW + 1);
  await pruneOldState(NOW + 2);
  assert.equal(Object.keys(state.jobs).length, afterFirst, "the window is spent: no pulse between two acknowledged economy writes removes more");
  assert.ok(pruneStats().skipped >= 2);
  flush();
  await pruneOldState(NOW + 3);
  assert.equal(afterFirst - Object.keys(state.jobs).length, 150, "a new economy flush (ack) has its own 150");
});

test("N-4 (C2) the start collection ROTATES: a jobs backlog does not starve the other collections", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 2000, replacements: 300 });
  setRuntimeStateForTest(state);
  for (let pass = 0; pass < 6; pass += 1) { await pruneOldState(NOW); flush(); }
  const [jobs, replacements] = sizes(state);
  assert.ok(replacements < 300, `replacement demands were reached (${replacements} left)`);
  assert.ok(jobs > 1000, `jobs still have a backlog (${jobs} left): the rotation did not wait for them to drain first`);
});

test("N-5 active, unresolved and young rows are never removed, however many passes", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 300 });
  state.jobs.ACTIVE = { jobID: "ACTIVE", status: "in_transit", completedAtMs: OLD };
  state.jobs.YOUNG = { jobID: "YOUNG", status: "completed", completedAtMs: NOW - 1000 };
  setRuntimeStateForTest(state);
  for (let pass = 0; pass < 10; pass += 1) { await pruneOldState(NOW); flush(); }
  assert.deepEqual(Object.keys(state.jobs).sort(), ["ACTIVE", "YOUNG"]);
});

test("N-6 a backlog that keeps spending the whole budget WARNs (rate-limited), with the counters", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  const warns = [];
  const original = logger.warn;
  logger.warn = line => { warns.push(String(line)); };
  t.after(() => { logger.warn = original; epoch.restore(); reset(); });
  const state = backlog({ jobs: 5000 });
  setRuntimeStateForTest(state);
  for (let pass = 0; pass < 12; pass += 1) { await pruneOldState(NOW); flush(); }
  assert.ok(warns.some(line => /retention prune backlog: \d+ passes in a row spent the whole budget/.test(line)), warns.join(" | "));
  assert.equal(warns.filter(line => /retention prune backlog/.test(line)).length, 1, "one WARN, not one per pass");
  assert.ok(pruneStats().removedTotal >= 1500);
});

test("N-7 EVEJS_ECONOMY_PRUNE_BUDGET=0 is today's unpaced prune (one pass removes everything)", async t => {
  const epoch = withEpoch(), reset = withBudget(0);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 400, replacements: 300, campaigns: 300, industry: 200 });
  setRuntimeStateForTest(state);
  await pruneOldState(NOW);
  assert.deepEqual(sizes(state), [0, 0, 0, 0]);
});

test("N-8 (C5) the industry history prune is paced (a limit; due entries stay queued) and its date-filtered reader gives the same answer paced or not", () => {
  const { createIndustryHistory, projectIndustryHistory } = require("../src/_secondary/industryHistory");
  const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
  const make = () => createIndustryHistory({ getFactionID: () => 500001, getOnlineMs: () => 100 * 86_400_000, createQueue: () => new DeadlineQueue() });
  const build = () => {
    const state = { industryJobs: {}, industryDailyTotals: {}, nextIndustryJobNumber: 1 };
    for (let i = 0; i < 300; i += 1) state.industryJobs[`LEI-${i + 1}`] = { jobID: `LEI-${i + 1}`, status: "completed", completedAtMs: 1_000 };
    for (let day = 1; day <= 200; day += 1) state.industryDailyTotals[`${day}:500001:34:manufacturing`] = { totalID: `${day}:500001:34:manufacturing`, factionID: 500001, typeID: 34, activity: "manufacturing", onlineDay: day, jobs: 1, units: 1, successes: 0, failures: 0, copies: 0, copyRuns: 0 };
    return state;
  };
  const pacedHistory = make(), pacedState = build();
  const removed = [];
  const mutations = { removed: (collection, id) => removed.push([collection, id]) };
  const first = pacedHistory.prune(pacedState, 90_000_000, mutations, 150);
  assert.equal(first.detail + first.daily, 150, "the limit holds");
  assert.equal(removed.length, 150);
  for (let pass = 0; pass < 10; pass += 1) {
    const step = pacedHistory.prune(pacedState, 90_000_000, mutations, 150);
    assert.ok(step.detail + step.daily <= 150);
    if (step.detail + step.daily === 0) break;
  }
  const unpacedHistory = make(), unpacedState = build();
  unpacedHistory.prune(unpacedState, 90_000_000, {});
  assert.deepEqual(Object.keys(pacedState.industryJobs), Object.keys(unpacedState.industryJobs));
  assert.deepEqual(projectIndustryHistory(pacedState).dailyTotals, projectIndustryHistory(unpacedState).dailyTotals, "the date-filtered reader answers the same");
  // and the reader is date-filtered even while stale totals are still in the table
  const mid = build();
  const midHistory = make();
  midHistory.prune(mid, 90_000_000, {}, 10);
  assert.deepEqual(projectIndustryHistory(mid).dailyTotals, projectIndustryHistory(unpacedState).dailyTotals, "stale totals still stored never reach the reader");
});

test("N-9 (C3) the batch's upsert and delete phase times (upsertMs / deleteMs) are measured in sqliteStore and kept by the diagnostics whitelist", () => {
  const store = fs.readFileSync(path.join(__dirname, "../src/gameStore/sqliteStore.js"), "utf8");
  assert.match(store, /phases\.upsertMs = phaseMiddleAt - phaseStartedAt; phases\.deleteMs = performance\.now\(\) - phaseMiddleAt;/);
  assert.match(store, /writeDiagnostics\.annotate\(\{ upsertMs: Math\.round\(phases\.upsertMs\), deleteMs: Math\.round\(phases\.deleteMs\) \}\)/);
  const diag = fs.readFileSync(path.join(__dirname, "../src/gameStore/writeDiagnostics.js"), "utf8");
  assert.match(diag, /"upsertMs", "deleteMs"\]/);
});

test("N-10 (R35) the reset hook is test-only: the one resetPruneStats sits inside the _testing object, and no production code calls it", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  assert.equal((src.match(/resetPruneStats/g) || []).length, 1, "defined once, referenced nowhere else in the runtime");
  const testingStart = src.indexOf("    _testing: {");
  assert.ok(testingStart > 0);
  assert.ok(src.indexOf("resetPruneStats") > testingStart, "inside the _testing block");
  const srcDir = path.join(__dirname, "../src");
  const offenders = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js") && !full.endsWith("livingEconomyRuntime.js") && fs.readFileSync(full, "utf8").includes("resetPruneStats")) offenders.push(full);
    }
  })(srcDir);
  assert.deepEqual(offenders, [], "no other production file under server/src mentions it");
});

test("N-11 (W20 Q4, RED on 38b369432) the window follows the ECONOMY write ACK, not the npc journal MARK and not the take: a mark take or a bare take opens nothing; the ack opens a budget", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 1000 });
  setRuntimeStateForTest(state);
  const left = () => Object.keys(state.jobs).length;
  await pruneOldState(NOW);
  assert.equal(left(), 850, "the first pass removed one budget (150)");
  epoch.take();                                                   // npc mark take (flights/actors persist every pass) - must NOT open a window
  await pruneOldState(NOW);
  assert.equal(left(), 850, "npc journal-mark take alone: 0 removed");
  econTake();                                                     // the economy take (batch built) but the write NOT yet acked - must NOT open a window
  await pruneOldState(NOW);
  assert.equal(left(), 850, "economy take (no ack) alone: 0 removed");
  ackOnly();                                                      // the write ACK (successful writeState) - a new window
  await pruneOldState(NOW);
  assert.equal(left(), 700, "economy ack: one more budget (RED on 38b369432: it reads the mark, so an ack opens no budget -> still 850)");
});

test("N-11b (W20 Q4, R38 T1, RED on 38b369432) prune passes each with an npc journal-MARK take, between two economy ACKS -> the actual npcRuntimeState DB batch carries <= budget (150) deletes, every removed id gone from state (counts load-valid)", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 1500 });
  setRuntimeStateForTest(state);
  // The removed-ID sets are shared module state (one runtime for the whole file) and earlier rows leave
  // recordings in them; this row asserts the batch's delete payload, so it starts from a clean take+ack.
  ackOnly();
  const left = () => Object.keys(state.jobs).length;
  const start = left();
  // 10 passes; a flights/actors batch is TAKEN after each (the mark moves each pass, exactly the observed cadence),
  // but NO economy ack between them. A mark-keyed window resets every pass -> 10 x 150 = 1500 removed; the fixed
  // ack-keyed window keeps one budget:
  for (let pass = 0; pass < 10; pass += 1) { await pruneOldState(NOW + pass); epoch.take(); }
  assert.ok(start - left() <= 150, `removed ${start - left()} rows across 10 passes / one economy window (must be <= 150; RED on 38b369432 = ${start - left()} > 150)`);
  // the actual delete payload the next economy write hands to writeState: buildEconomyPersistenceBatch's removed* arrays
  // (exactly what becomes the npc-chunk-batch deletes= count - not just the prune counter):
  const batch = buildEconomyPersistenceBatch();
  const batchRemoved = Object.entries(batch).filter(([k, v]) => k.startsWith("removed") && k.endsWith("IDs") && Array.isArray(v))
    .reduce((n, [, v]) => n + v.length, 0);
  assert.ok(batchRemoved <= 150, `the npcRuntimeState DB batch carries ${batchRemoved} deletes (must be <= budget 150; RED on 38b369432 = 1500)`);
  assert.equal(batchRemoved, start - left(), "the batch's delete payload equals the rows gone from state");
  // and cannot run between the build and the ack: the take->ack is synchronous (see N-11d), so the bound is exact <=150.
  const removed = getPersistenceRemovedForTest();
  for (const id of removed.ids) assert.equal(state.jobs[id], undefined, `removed id ${id} is gone from state (counts load-valid)`);
});

test("N-11c (W20 Q4) an ACK arriving MID-pass charges the pass's removals to the NEW window: the next pass removes none (never 2 x budget per economy write)", async t => {
  const epoch = withEpoch(), reset = withBudget(undefined);
  t.after(() => { epoch.restore(); reset(); });
  const state = backlog({ jobs: 2000 });
  setRuntimeStateForTest(state);
  const left = () => Object.keys(state.jobs).length;
  let acked = false;
  const workBudget = { checkpoint: async () => { if (!acked) { acked = true; ackOnly(); } } };   // an ack (a save completing during the yield) mid-pass
  await pruneOldState(NOW, workBudget);
  assert.equal(acked, true, "an ack fired mid-pass");
  assert.equal(left(), 1850, "the pass removed its budget (150)");
  await pruneOldState(NOW);
  assert.equal(left(), 1850, "the next pass is inside the NEW window (this pass's removals charged to it): 0 removed (a per-pass window would remove 150 more = 300 in one write)");
});

test("N-11d (W20 Q4, R38 T1+T2) by file:line: the window bump is in the ACK only, and persistState's build -> writeState -> clear has NO await (synchronous), so <=150 is exact and a FAILED write keeps the window closed", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const runtimeSrc = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  const stateSrc = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState.js"), "utf8").replace(/\r\n/g, "\n");
  const splitSrc = fs.readFileSync(path.join(__dirname, "../src/gameStore/splitStorage.js"), "utf8").replace(/\r\n/g, "\n");
  // (a) the bump is in clearEconomyPersistenceDirtyState, NOT in buildEconomyPersistenceBatch
  const clearStart = runtimeSrc.indexOf("function clearEconomyPersistenceDirtyState()");
  const clearEnd = runtimeSrc.indexOf("\n  }", clearStart);
  assert.ok(clearStart > 0 && clearEnd > clearStart, "clearEconomyPersistenceDirtyState found");
  assert.match(runtimeSrc.slice(clearStart, clearEnd), /economyAckEpoch \+= 1;/, "the ACK bumps the window");
  const buildStart = runtimeSrc.indexOf("function buildEconomyPersistenceBatch()");
  const buildEnd = runtimeSrc.indexOf("\n  }", buildStart);
  assert.ok(buildStart > 0 && buildEnd > buildStart, "buildEconomyPersistenceBatch found");
  assert.doesNotMatch(runtimeSrc.slice(buildStart, buildEnd), /economyAckEpoch \+= 1;/, "the take/build does NOT bump");
  // (b) persistState: build -> writeState -> (ONLY on success) clear, with NO await between build and clear
  const psStart = runtimeSrc.indexOf("function persistState(nowMs = simNow(), options = {})");
  const buildCallAt = runtimeSrc.indexOf("const batch = buildEconomyPersistenceBatch();", psStart);
  const clearCallAt = runtimeSrc.indexOf("clearEconomyPersistenceDirtyState();", buildCallAt);
  assert.ok(psStart > 0 && buildCallAt > psStart && clearCallAt > buildCallAt, "persistState builds, then clears");
  const between = runtimeSrc.slice(buildCallAt, clearCallAt);
  assert.doesNotMatch(between, /\bawait\b/, "no await/yield between buildEconomyPersistenceBatch and clearEconomyPersistenceDirtyState (synchronous take->ack)");
  assert.match(between, /result\.success !== true[\s\S]*return false;/, "a failed write returns BEFORE the clear (T2: window stays closed on failure)");
  // (c) writeState is a non-async function (no promise, no await in its body), both wrappers
  assert.match(stateSrc, /(^|\n)function writeState\(state, options = \{\}\) \{/, "livingEconomyState.writeState is synchronous (not async)");
  assert.doesNotMatch(stateSrc, /async function writeState\b/, "no async writeState");
  const wsStart = splitSrc.indexOf("function writeState(state, options = {}, legacyPath) {");
  assert.ok(wsStart > 0, "splitStorage.writeState found");
  const wsEnd = splitSrc.indexOf("\n  function ", wsStart + 10);   // next sibling function bounds the body
  assert.ok(wsEnd > wsStart, "splitStorage.writeState body bounded");
  assert.doesNotMatch(splitSrc.slice(wsStart, wsEnd), /\bawait\b/, "splitStorage.writeState body has no await (synchronous writer)");
});
