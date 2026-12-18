"use strict";

// Item 17 (15 Dec): recurring "install refused: Industry installation failed: FLUSH_ERROR" in
// play. Diagnosis: internal-docs/DIAG-item17-install-flusherr-20261215.md. Every member's install
// settlement checkpoints the ONE shared industryInstallSettlements table through
// gameStore.flushTableDurable. All callers share one waiter; the first lane to resume writes its
// next step before the second lane's continuation runs, so the second sees the table dirty again
// and gets {success:false, errorMsg:"FLUSH_ERROR", busy:true, timedOut:false} although its own row
// was saved. The install then fails on the plans page (10-minute pause, adopted a minute later),
// and the durable scheduler spends a dead-letter attempt on it.
//
// Fix A (industryInstallSettlementState.fenceSettlementTable): a busy answer that is NOT a timeout
// is fenced again (bounded). Still busy -> {pending:true, errorMsg:"FLUSH_PENDING"}, so the worker
// keeps its claim and the scheduler hands the attempt back. A real timeout still fails as before.
//
// R1  two members' settlements on the real gameStore + persistence worker with a re-dirtying
//     lane: neither answers FLUSH_ERROR (RED on 7024467236f8).
// R2  the production install path turns a still-busy save into the settlementPending wait the corp
//     worker keeps its claim on (fu3IndustryDelivery R1w pins the worker side) (RED on 7024467).
// R3  a re-dirty race never spends the durable scheduler's dead-letter budget (RED on 7024467).
// R4  a real timeout (timedOut:true) is still a counted failure and is not fenced again.
// R5  money: busy checkpoints (retried inside, and left pending then resumed) charge once, move each
//     leg once, install one job.
// R6  a real error is not retried and not turned into pending.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const src = path.join(__dirname, "..", "src");
const gameStore = require(path.join(src, "gameStore"));
const settlements = require(path.join(src, "services/industry/industryInstallSettlementState"));
const industryRuntime = require(path.join(src, "services/industry/industryRuntimeState"));
const { createDurableScheduler } = require(path.join(src, "services/scheduler/durableScheduler"));

const TABLE = settlements.TABLE_NAME;
const HAS_API = typeof gameStore.readDurable === "function" && typeof gameStore.flushTableDurable === "function";
const SKIP = HAS_API ? false : "needs the durable store API";
const CHAR_A = 140009911;
const CHAR_B = 140009912;
const BUSY = { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: false };
const TIMED_OUT = { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true };

function seedRoot(byCharacter = {}) {
  gameStore.ensureTable(TABLE);
  const result = gameStore.write(TABLE, "/", { version: 1, nextOperationID: 5, byCharacter });
  assert.equal(result.success, true);
}

// A fresh settlement module over stubbed wallet / custody / runtime (they have their own tests);
// the gameStore, the durable root and the module's own checkpoint path are real.
function freshSettlements() {
  const calls = { wallet: [], stageMaterial: 0, stageBlueprint: 0, commitMaterial: 0,
    installBlueprint: 0, persist: [], finalize: 0, publish: 0 };
  const stub = (rel, exports) => {
    const file = require.resolve(path.join(src, rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  };
  const ok = (item) => ({ success: true, durable: true, data: { changes: item ? [{ item }] : [] } });
  stub("services/account/walletState", {
    adjustCharacterBalanceAsync: async (ownerID, delta, options) => {
      calls.wallet.push({ ownerID, delta, key: options.idempotencyKey });
      return { success: true, data: { delta } };
    },
  });
  stub("services/inventory/industryInstallItemCustody", {
    stageMaterial: (args) => { calls.stageMaterial += 1;
      return ok({ itemID: args.itemID, typeID: 34, locationID: args.escrowLocationID, flagID: 0 }); },
    stageBlueprint: (args) => { calls.stageBlueprint += 1;
      return ok({ itemID: args.itemID, typeID: 681, locationID: args.escrowLocationID, flagID: 0 }); },
    commitMaterial: () => { calls.commitMaterial += 1; return ok(); },
    installBlueprint: () => { calls.installBlueprint += 1; return ok(); },
    returnMaterial: () => ok(), returnBlueprint: () => ok(),
  });
  stub("services/industry/industryRuntimeState", {
    persistPreparedIndustryInstall: (settlement) => { calls.persist.push(settlement.jobID); return { success: true }; },
    finalizePreparedIndustryInstall: () => { calls.finalize += 1; return { success: true }; },
    publishPreparedIndustryInstall: () => { calls.publish += 1; },
  });
  delete require.cache[require.resolve(path.join(src, "services/industry/industryInstallSettlementState"))];
  const fresh = require(path.join(src, "services/industry/industryInstallSettlementState"));
  return { fresh, calls };
}

function prepare(fresh, characterID, jobID) {
  const { INDUSTRY_INSTALLED_LOCATION_ID } = require(path.join(src, "services/industry/industryConstants"));
  const prepared = fresh.prepareIndustryInstallSettlement({
    characterID, ownerID: characterID, ownerKind: "character",
    payerOwnerID: characterID, payerKind: "character", jobID, totalCost: 1500.5,
    jobRecord: { installedLocationID: INDUSTRY_INSTALLED_LOCATION_ID },
    quote: { cost: 1500.5 },
    materialInputs: [{ itemID: jobID * 10 + 1, typeID: 34, quantity: 10, ownerID: characterID, locationID: 60003760, flagID: 4 }],
    blueprintInput: { itemID: jobID * 10 + 2, typeID: 681, ownerID: characterID, locationID: 60003760, flagID: 4,
      sourceSnapshot: { itemID: jobID * 10 + 2, typeID: 681, ownerID: characterID, locationID: 60003760, flagID: 4 } },
  });
  assert.equal(prepared.success, true, JSON.stringify(prepared));
}

// Patches gameStore.flushTableDurable (the settlement module calls it through the shared module
// object). `script(callNumber)` returns an answer to use instead of the real flush, or undefined
// to run the real one. The real flush is always available as store.real.
function patchFlush(script) {
  const real = gameStore.flushTableDurable;
  const state = { calls: 0, real };
  gameStore.flushTableDurable = async (table, options) => {
    state.calls += 1;
    const answer = script(state.calls, table);
    return answer === undefined ? real(table, options) : answer;
  };
  state.restore = () => { gameStore.flushTableDurable = real; };
  return state;
}

// The race itself, on the real store: a lane that was awaiting the same shared table waiter and
// writes its next step first (fewer hops than flushTableDurable's race), so the durable fence
// sees the table dirty again. `n` injections, then the real behaviour.
function patchRedirtyLane(n) {
  const real = gameStore.flushTableDurable;
  const state = { left: n, injected: 0, real };
  gameStore.flushTableDurable = (table, options) => {
    if (state.left > 0 && table === TABLE) {
      state.left -= 1;
      const tag = state.left;
      void gameStore.waitForTableFlush(table).then(() => {
        state.injected += 1;
        gameStore.write(table, `/redirtyLane${tag}`, { tag });
      });
    }
    return real(table, options);
  };
  state.restore = () => {
    gameStore.flushTableDurable = real;
    for (let tag = 0; tag < n; tag += 1) gameStore.remove(TABLE, `/redirtyLane${tag}`);
  };
  return state;
}

test.after(() => { try { gameStore._closeSqliteForTests(); } catch (_) { /* optional */ } });

// ---- R1 ----------------------------------------------------------------------

test("R1 two members' settlements on the shared table both settle when a lane re-dirties it right after the wait", { skip: SKIP, timeout: 60_000 }, async () => {
  const { fresh, calls } = freshSettlements();
  seedRoot();
  prepare(fresh, CHAR_A, 9101);
  prepare(fresh, CHAR_B, 9102);
  const lane = patchRedirtyLane(3);
  try {
    const [a, b] = await Promise.all([
      fresh.settleIndustryInstallSettlement(CHAR_A),
      fresh.settleIndustryInstallSettlement(CHAR_B),
    ]);
    assert.ok(lane.injected >= 1, "the re-dirtying lane really ran (the race was produced)");
    assert.equal(a.success, true, `member A: ${JSON.stringify(a)}`);
    assert.equal(b.success, true, `member B: ${JSON.stringify(b)}`);
  } finally {
    lane.restore();
  }
  assert.equal(fresh.getPendingIndustryInstallSettlement(CHAR_A), null);
  assert.equal(fresh.getPendingIndustryInstallSettlement(CHAR_B), null);
  assert.deepEqual(calls.persist.sort(), [9101, 9102], "one job each");
  assert.equal(calls.wallet.length, 2, "one debit each");
});

// ---- R2 ----------------------------------------------------------------------

function refusalFlags(error) {
  const response = error && error.machoErrorResponse;
  const header = response && response.payload && response.payload.header;
  const args = Array.isArray(header) && Array.isArray(header[1]) ? header[1] : null;
  if (!args) return {};
  const entries = args[1] && Array.isArray(args[1].entries) ? args[1].entries : [];
  const flags = {};
  for (const [key, value] of entries) {
    const name = key && typeof key === "object" ? key.value : key;
    flags[name] = value && typeof value === "object" && "value" in value ? value.value : value;
  }
  return flags;
}

test("R2 a still-busy settlement save leaves installIndustryJob as a settlementPending wait, not a FLUSH_ERROR refusal", { skip: SKIP }, async () => {
  const CHARACTER = 140009913;
  const request = { activityID: 1, blueprintID: 801, facilityID: 60003760, runs: 1 };
  seedRoot({
    [String(CHARACTER)]: {
      operationID: 1, createdAt: "2026-12-15T00:00:00Z",
      clientRequestFingerprint: JSON.stringify({ characterID: CHARACTER, request }),
    },
  });
  const originalRead = gameStore.readDurable;
  gameStore.readDurable = () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" });
  const flush = patchFlush(() => BUSY);
  try {
    let thrown = null;
    try {
      await industryRuntime.installIndustryJob({ characterID: CHARACTER }, request);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, "the install answered with a refusal");
    const flags = refusalFlags(thrown);
    assert.notEqual(flags.notify, "FLUSH_ERROR");
    assert.equal(flags.pending, true, "pending reaches the wire");
    assert.equal(flags.settlementPending, true, "the corp worker keeps its claim (no failure note, no adopt:)");
  } finally {
    flush.restore();
    gameStore.readDurable = originalRead;
    seedRoot();
  }
});

// ---- durable scheduler rows --------------------------------------------------

function holdStore(answer) {
  const originalRead = gameStore.readDurable;
  gameStore.readDurable = () => ({ success: false, errorMsg: "FLUSH_ERROR" });
  const flush = patchFlush(() => (typeof answer.current === "function" ? answer.current() : answer.current));
  return {
    flush,
    release() {
      flush.restore();
      gameStore.readDurable = originalRead;
    },
  };
}

function makeScheduler() {
  return createDurableScheduler({
    retryBaseMs: 10, restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 5000,
    pendingRetryTypes: { "industry.install-settle": { delayMs: 10 } },
    logger: { info() {}, warn() {}, error() {} },
    env: { EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS: "3" },
  });
}

async function stateOf(scheduler, jobID) {
  return (await scheduler.list()).find((row) => row.jobID === jobID) || null;
}

test("R3 a re-dirty race (busy, not timed out) never spends the dead-letter budget and settles once the table clears", { skip: SKIP, timeout: 60_000 }, async () => {
  gameStore.ensureTable(TABLE);
  const answer = { current: BUSY };
  const store = holdStore(answer);
  const scheduler = makeScheduler();
  try {
    await scheduler.start();
    scheduler.register("industry.install-settle", (job) => settlements.handleDurableIndustryInstallSettlement(job));
    await scheduler.schedule({
      jobID: "refence-race", type: "industry.install-settle",
      dueAtMs: Date.now() + 10, payload: { characterID: 140009914 },
    });
    const deadline = Date.now() + 30_000;
    let job = null;
    while (store.flush.calls < 40) {
      job = await stateOf(scheduler, "refence-race");
      if (job && job.state === "dead-letter") break;
      if (Date.now() > deadline) assert.fail(`only ${store.flush.calls} outcomes in 30 s`);
      await delay(10);
    }
    assert.ok(job && job.state !== "dead-letter", `a re-dirty race never dead-letters (state=${job && job.state})`);
    assert.ok(Number(job.attempt) <= 1, `the attempt budget is not spent (attempt=${job.attempt})`);
    answer.current = undefined;
    const settleDeadline = Date.now() + 15_000;
    let gone = false;
    while (Date.now() < settleDeadline) {
      gone = !(await stateOf(scheduler, "refence-race"));
      if (gone) break;
      await delay(10);
    }
    assert.equal(gone, true, "acknowledged once the table clears");
  } finally {
    await scheduler.shutdown().catch(() => {});
    store.release();
  }
});

// ---- R4 ----------------------------------------------------------------------

test("R4 a real timeout is a counted failure, fenced once, and reaches the dead-letter ceiling", { skip: SKIP, timeout: 60_000 }, async () => {
  gameStore.ensureTable(TABLE);
  const store = holdStore({ current: TIMED_OUT });
  try {
    const before = store.flush.calls;
    const direct = await settlements.settleIndustryInstallSettlement(140009915);
    assert.equal(direct.success, false);
    assert.equal(direct.pending, undefined, "a timeout is not pending");
    assert.equal(direct.timedOut, true);
    assert.equal(store.flush.calls - before, 1, "a timed-out fence is not repeated inside one settle");
  } finally {
    store.release();
  }
  const store2 = holdStore({ current: TIMED_OUT });
  const scheduler = makeScheduler();
  try {
    await scheduler.start();
    scheduler.register("industry.install-settle", (job) => settlements.handleDurableIndustryInstallSettlement(job));
    await scheduler.schedule({
      jobID: "refence-timeout", type: "industry.install-settle",
      dueAtMs: Date.now() + 10, payload: { characterID: 140009916 },
    });
    const deadline = Date.now() + 15_000;
    let state = null;
    while (Date.now() < deadline) {
      state = (await stateOf(scheduler, "refence-timeout"))?.state;
      if (state === "dead-letter") break;
      await delay(10);
    }
    assert.equal(state, "dead-letter", "a real timeout still counts toward dead-letter");
  } finally {
    await scheduler.shutdown().catch(() => {});
    store2.release();
  }
});

// ---- R5 ----------------------------------------------------------------------

test("R5a busy checkpoints retried inside one settle: one debit, each leg once, one job", { skip: SKIP, timeout: 60_000 }, async () => {
  const { fresh, calls } = freshSettlements();
  seedRoot();
  prepare(fresh, CHAR_A, 9201);
  // Every checkpoint (post-debit walletApplied included) answers busy twice, then runs for real.
  let busyLeft = 2;
  const flush = patchFlush(() => {
    if (busyLeft <= 0) return undefined;
    busyLeft -= 1;
    return BUSY;
  });
  try {
    const first = await fresh.settleIndustryInstallSettlement(CHAR_A);
    assert.equal(first.success, true, JSON.stringify(first));
  } finally {
    flush.restore();
  }
  assert.deepEqual(calls.wallet.map((entry) => entry.delta), [-1500.5], "one debit");
  assert.equal(new Set(calls.wallet.map((entry) => entry.key)).size, 1);
  assert.equal(calls.stageMaterial, 1);
  assert.equal(calls.stageBlueprint, 1);
  assert.equal(calls.commitMaterial, 1);
  assert.equal(calls.installBlueprint, 1);
  assert.deepEqual(calls.persist, [9201], "one job");
  assert.equal(calls.finalize, 1);
  assert.equal(fresh.getPendingIndustryInstallSettlement(CHAR_A), null);
});

test("R5b a settle left pending by a busy table is resumed: still one debit, each leg once, one job", { skip: SKIP, timeout: 60_000 }, async () => {
  const { fresh, calls } = freshSettlements();
  seedRoot();
  prepare(fresh, CHAR_B, 9202);
  // Busy for the whole first settle (past the bounded re-fence), then clear.
  let busy = true;
  const flush = patchFlush(() => (busy ? BUSY : undefined));
  let first;
  try {
    first = await fresh.settleIndustryInstallSettlement(CHAR_B);
    assert.equal(first.success, false);
    assert.equal(first.pending, true, "left pending, not failed");
    assert.equal(calls.wallet.length, 1, "the debit already ran once");
    busy = false;
    const again = await fresh.settleIndustryInstallSettlement(CHAR_B);
    assert.equal(again.success, true, JSON.stringify(again));
  } finally {
    flush.restore();
  }
  assert.equal(calls.wallet.length, 1, "the resumed settle does not debit again");
  assert.equal(calls.stageMaterial, 1);
  assert.equal(calls.stageBlueprint, 1);
  assert.deepEqual(calls.persist, [9202], "one job");
  assert.equal(fresh.getPendingIndustryInstallSettlement(CHAR_B), null);
});

// ---- R6 ----------------------------------------------------------------------

test("R6 a real flush error is neither retried nor turned into pending", { skip: SKIP }, async () => {
  gameStore.ensureTable(TABLE);
  const store = holdStore({ current: { success: false, errorMsg: "TEST_FLUSH_FAILED", flushed: false } });
  try {
    const before = store.flush.calls;
    const result = await settlements.settleIndustryInstallSettlement(140009917);
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "TEST_FLUSH_FAILED");
    assert.notEqual(result.pending, true);
    assert.equal(store.flush.calls - before, 1);
  } finally {
    store.release();
  }
});
