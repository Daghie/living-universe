"use strict";

// W107 (2 Dec): the owner saw 132 "install failed ... will try again after a
// pause" lines in 3 h for one corp. Two retryable waits were counted as
// failures:
//   (a) the bounded-fence reservation answer "pending" lost pending:true at the
//       CustomNotify boundary, so the corp worker paused the batch for the
//       10-minute failure cooldown and showed it on the plans page;
//   (b) the install settlement's queued save ("FLUSH_PENDING") was thrown as a
//       plain Error, so the durable scheduler spent the dead-letter attempt
//       budget on a pending save (and a parked row blocks that character until
//       the next boot reconcile).
// R1 and R3 are RED on ae80606c9; R2 and R4 pin the unchanged failure paths.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { MachoWrappedException, buildUserErrorPayload } = require("../src/common/machoErrors");
const industryRuntime = require("../src/services/industry/industryRuntimeState");
const settlements = require("../src/services/industry/industryInstallSettlementState");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const gameStore = require("../src/gameStore");

// ---- the corp worker fixture (as tests/playerCorpIndustryWorker.test.js) ----

const CORP = 98000001;
const HQ = 60003760;
const OFFICE = 500;
const MEMBER = 2129000114;
const SKILL = 3380;
const TYPES = {
  600: { typeID: 600, name: "Testhull", categoryID: 6 },
  500: { typeID: 500, name: "Hull Plate", categoryID: 17 },
};

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      const prefix = `${path}/`;
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(prefix)) data[key.slice(prefix.length)] = value;
      return rows[path] !== undefined ? { success: true, data: rows[path] } : { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

function fakeIndustry() {
  const state = {
    jobs: {}, blueprintJob: {}, nextJobID: 900, installs: [], refuses: [],
    refuse: null, clockReady: false, facilities: [HQ],
  };
  return {
    state,
    resolveFacilityLocations: (facilityID, ownerID) => {
      assert.ok(state.facilities.includes(facilityID), `no office at ${facilityID}`);
      return [115, 116, 117, 118, 119].map((flagID) => ({ itemID: OFFICE, flagID, ownerID }));
    },
    getBlueprintState: (itemID) => (state.blueprintJob[itemID] ? { jobID: state.blueprintJob[itemID] } : { jobID: null }),
    getJobByID: (jobID) => {
      const job = state.jobs[jobID];
      if (!job) return null;
      return { ...job, status: job.status === 1 && state.clockReady ? 3 : job.status };
    },
    installIndustryJob: async (session, request) => {
      state.installs.push({ session, request });
      if (state.refuse && typeof state.refuse === "object") throw state.refuse;
      if (state.refuse) throw Object.assign(new Error("UserError"), { payload: { notify: state.refuse } });
      const jobID = state.nextJobID++;
      state.jobs[jobID] = { jobID, installerID: session.characterID, status: 1, blueprintID: request.blueprintID };
      state.blueprintJob[request.blueprintID] = jobID;
      return { success: true, data: { jobID } };
    },
    quoteIndustryJob: (session, request) => {
      return { success: true, quote: { materialMap: { 20: 2 * request.runs, 21: 2 * request.runs } } };
    },
    deliverIndustryJob: async (session, jobID) => {
      state.jobs[jobID].status = 101;
      delete state.blueprintJob[state.jobs[jobID].blueprintID];
      return { success: true };
    },
  };
}

function setup({ log = null } = {}) {
  const repo = memRepo();
  const reservations = createReservations({ repo });
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: HQ } : null);
  const divisions = createDivisions({ getCorporationRecord });
  const job = {
    key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, name: "Testhull", runs: 1,
    blueprint: { itemID: 801, typeID: 1600, isCopy: false, me: 0, te: 0 },
    inputs: [{ typeID: 34, quantity: 1000 }], skills: [{ typeID: SKILL, level: 1 }], status: "ready",
  };
  const industry = fakeIndustry();
  const planning = {
    refresh() {},
    getBoard: () => ({ jobs: [job], claimed: [], blueprints: [] }),
    claimJob({ corporationID, jobKey, memberID }) {
      return reservations.claim({ corporationID, job: { key: jobKey }, memberID, board: { jobs: [job] } });
    },
  };
  const standIn = {
    available: true,
    rolesFor: () => 7n,
    sessionFor: (characterID, options) => ({
      success: true,
      data: { session: { characterID, corporationID: CORP, stationID: options.stationID || HQ, solarsystemid2: 30000142, roles: options.roles }, station: {} },
    }),
  };
  let nowMs = 1000;
  const worker = createIndustryWorker({
    planning,
    reservations,
    divisions,
    standIn,
    readMembers: () => [
      { memberID: MEMBER, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } },
      { memberID: 2129000115, name: "Miner", career: "miner", skills: {} },
    ],
    staticData: {
      getType: (typeID) => TYPES[typeID] || null,
      getBlueprintForProduct: (typeID) => (typeID === 600
        ? { blueprintTypeID: 1600, activities: { manufacturing: { materials: [{ typeID: 34, quantity: 1000 }], skills: [{ typeID: SKILL, level: 1 }] } } }
        : null),
    },
    industry: () => industry,
    blueprintDefinition: (blueprintTypeID) => (blueprintTypeID === 1600 ? {
      productTypeID: 600,
      activities: {
        research_material: { skills: [{ typeID: SKILL, level: 1 }] },
        research_time: { skills: [{ typeID: SKILL, level: 1 }] },
        copying: { skills: [{ typeID: SKILL, level: 1 }] },
      },
    } : null),
    facility: (facilityID) => (facilityID === HQ ? { activities: { 1: {}, 3: {}, 4: {}, 5: {}, 8: {} } } : { activities: { 1: {} } }),
    now: () => nowMs,
    ...(log ? { log } : {}),
  });
  return { worker, industry, reservations, setNow: (value) => { nowMs = value; } };
}

// The production propagator (industryReservationRefusal) keeps pending:true on
// the CustomNotify dict; the worker must read that flag, never the text.
function pendingInstallError() {
  const payload = buildUserErrorPayload("CustomNotify", industryRuntime.industryReservationRefusal({
    success: false, pending: true, retryable: true,
    errorMsg: "The industry job could not be reserved yet; try again in a moment.",
  }));
  return new MachoWrappedException(payload);
}

function recorder() {
  const lines = { info: [], warn: [], error: [] };
  return {
    lines,
    log: {
      info: (line) => lines.info.push(String(line)),
      warn: (line) => lines.warn.push(String(line)),
      error: (line) => lines.error.push(String(line)),
    },
  };
}

// ---- R1: reservation pending is a wait, not a failure ------------------------

test("R1 a reservation-pending install retries the same claim after the short cooldown with no failure message", async () => {
  const rec = recorder();
  const { worker, industry, reservations, setNow } = setup({ log: rec.log });
  const refusal = industryRuntime.industryReservationRefusal({ success: false, pending: true, errorMsg: "queued" });
  assert.equal(refusal.pending, true, "the reservation refusal keeps pending on the wire");
  assert.equal(industryRuntime.industryReservationRefusal({ success: false, errorMsg: "real" }).pending, undefined,
    "a real reservation failure carries no pending flag");

  industry.state.refuse = pendingInstallError();
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "the install was attempted once");
  assert.equal(reservations.heldBy(CORP, MEMBER), null, "the claim is dropped for the retry");
  assert.deepEqual(worker.recentFailures(CORP), [], "a pending reservation is not a failure on the plans page");
  assert.equal(worker.stats().failed, 0, "a pending reservation does not count as a failed install");
  assert.equal(rec.lines.warn.filter((line) => /install refused/.test(line)).length, 0,
    "no install-failed line is logged for a pending reservation");

  // Before the short pending cooldown: no retry.
  setNow(1000 + 30 * 1000);
  industry.state.refuse = null;
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "not retried before the short pending cooldown");

  // After it: the same claim is retried and installs.
  setNow(1000 + 61 * 1000);
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 2, "retried after the short pending cooldown");
  assert.equal(reservations.heldBy(CORP, MEMBER)?.jobID, 900, "the retried claim installed");
  assert.equal(rec.lines.info.filter((line) => /install reservation is queued/.test(line)).length, 1,
    "at most one INFO line per claim for the queued reservation");
});

// ---- R2: a real install failure is unchanged --------------------------------

test("R2 a real install failure keeps the 10-minute pause and the failure message", async () => {
  const rec = recorder();
  const { worker, industry, setNow } = setup({ log: rec.log });
  industry.state.refuse = "Missing materials";
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "the install was attempted once");
  assert.deepEqual(worker.recentFailures(CORP), [{ name: "Testhull", reason: "install refused: Missing materials" }],
    "a real failure is still shown on the plans page");
  assert.ok(rec.lines.warn.some((line) => line.includes("install refused: Missing materials")),
    "a real failure is still logged");

  setNow(1000 + 30 * 1000);
  industry.state.refuse = null;
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "still paused at 30 s (the failure cooldown is 10 min)");
  setNow(1000 + 11 * 60 * 1000);
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 2, "retried after the 10-minute failure pause");
});

// ---- R3/R4: the install settlement's durable retry ---------------------------

async function retryBookedFor({ type, attempt, error }) {
  const calls = [];
  let onEvent = null;
  const scheduler = createDurableScheduler({
    retryBaseMs: 100,
    logger: { info() {}, warn() {}, error() {} },
    orderedProcessClientFactory(clientOptions) {
      onEvent = clientOptions.onEvent;
      return {
        start: async () => ({ ok: true }),
        call: async (command, payload) => { calls.push({ command, payload }); return { state: "scheduled" }; },
        getStats: () => ({ processExits: 0 }),
        shutdown: async () => ({ ok: true }),
      };
    },
  });
  await scheduler.start();
  scheduler.register(type, () => { throw error; });
  const before = Date.now();
  onEvent({ topic: "scheduler.due", payload: { jobID: "j1", type, leaseToken: "t", attempt, dueAtMs: 0 } });
  const deadline = Date.now() + 5000;
  while (!calls.some((call) => call.command === "retry") && Date.now() < deadline) await delay(5);
  const retry = calls.find((call) => call.command === "retry");
  await scheduler.shutdown();
  assert.ok(retry, "the job was rescheduled with a retry");
  return { bookedMs: retry.payload.dueAtMs - before, retry: retry.payload };
}

function holdSettlementStore({ mode }) {
  const originalRead = gameStore.readDurable;
  const originalFlush = gameStore.flushTableDurable;
  const held = { flushes: 0, mode };
  gameStore.readDurable = () => ({ success: false, errorMsg: "FLUSH_ERROR" });
  gameStore.flushTableDurable = async () => {
    held.flushes += 1;
    if (held.mode === "pending") {
      return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true };
    }
    if (held.mode === "error") return { success: false, errorMsg: "TEST_FLUSH_FAILED", flushed: false };
    return { success: true, errorMsg: null, flushed: true };
  };
  return {
    held,
    release() {
      gameStore.readDurable = originalRead;
      gameStore.flushTableDurable = originalFlush;
    },
  };
}

test("R3 a pending install settlement never spends the dead-letter budget and settles once the flush clears", { timeout: 60_000 }, async () => {
  // Part 1: the production default retry table names the job type and gives it
  // the fixed 2 s pending delay. On ae80606c9 the type is not registered: the
  // retry doubles (400 ms at attempt 3 on a 100 ms base) and no pendingRetry
  // flag is sent.
  const { bookedMs, retry } = await retryBookedFor({
    type: "industry.install-settle", attempt: 3,
    error: Object.assign(new Error("FLUSH_PENDING"), { pending: true }),
  });
  assert.ok(bookedMs >= 1900 && bookedMs <= 2600, `fixed 2 s pending delay, got ${bookedMs} ms`);
  assert.equal(retry.pendingRetry, true, "the pending attempt is handed back to the job");

  // Part 2: the real handler over 30 queued-save outcomes. The dead-letter
  // ceiling is 3 here; a pending save must never reach it, then the settlement
  // settles as soon as the flush clears.
  gameStore.ensureTable(settlements.TABLE_NAME);
  const store = holdSettlementStore({ mode: "pending" });
  const scheduler = createDurableScheduler({
    retryBaseMs: 10, restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 5000,
    pendingRetryTypes: { "industry.install-settle": { delayMs: 10 } },
    logger: { info() {}, warn() {}, error() {} },
    env: { EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS: "3" },
  });
  try {
    await scheduler.start();
    scheduler.register("industry.install-settle", (job) => settlements.handleDurableIndustryInstallSettlement(job));
    await scheduler.schedule({
      jobID: "install-settle-1", type: "industry.install-settle",
      dueAtMs: Date.now() + 10, payload: { characterID: 140009901 },
    });
    const deadline = Date.now() + 30_000;
    let job = null;
    while (store.held.flushes < 32) {
      job = (await scheduler.list()).find((row) => row.jobID === "install-settle-1");
      if (job && job.state === "dead-letter") break;
      if (Date.now() > deadline) assert.fail(`only ${store.held.flushes} queued-save outcomes in 30 s`);
      await delay(10);
    }
    assert.ok(job && job.state !== "dead-letter",
      `pending saves never dead-letter (state=${job && job.state}, flushes=${store.held.flushes})`);
    assert.ok(Number(job.attempt) <= 1,
      `pending saves do not spend the attempt budget (attempt=${job.attempt})`);

    store.held.mode = "ok";
    const settleDeadline = Date.now() + 15_000;
    let settled = false;
    while (Date.now() < settleDeadline) {
      settled = !(await scheduler.list()).some((row) => row.jobID === "install-settle-1");
      if (settled) break;
      await delay(10);
    }
    assert.equal(settled, true, "the settlement job is acknowledged once the flush clears");
  } finally {
    await scheduler.shutdown().catch(() => {});
    store.release();
  }
});

test("R4 a real install settlement error still reaches the normal dead-letter ceiling", { timeout: 60_000 }, async () => {
  gameStore.ensureTable(settlements.TABLE_NAME);
  const store = holdSettlementStore({ mode: "error" });
  const scheduler = createDurableScheduler({
    retryBaseMs: 10, restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 5000,
    pendingRetryTypes: { "industry.install-settle": { delayMs: 10 } },
    logger: { info() {}, warn() {}, error() {} },
    env: { EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS: "3" },
  });
  try {
    await scheduler.start();
    scheduler.register("industry.install-settle", (job) => settlements.handleDurableIndustryInstallSettlement(job));
    await scheduler.schedule({
      jobID: "install-settle-real", type: "industry.install-settle",
      dueAtMs: Date.now() + 10, payload: { characterID: 140009902 },
    });
    const deadline = Date.now() + 15_000;
    let state = null;
    while (Date.now() < deadline) {
      state = (await scheduler.list()).find((row) => row.jobID === "install-settle-real")?.state;
      if (state === "dead-letter") break;
      await delay(10);
    }
    assert.equal(state, "dead-letter", "a real settlement error still counts toward dead-letter");
  } finally {
    await scheduler.shutdown().catch(() => {});
    store.release();
  }
});
