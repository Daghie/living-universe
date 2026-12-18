"use strict";

// go1q 36 (3 Dec): corp industry jobs that complete are never delivered.
//
// The owner's log showed installs refused with FLUSH_PENDING while their
// durable settlement was only queued. The corp worker treated that as a failed
// install and dropped its claim; the settlement then completed on its own and
// installed a job no claim owned. Deliver orders are built from claims, so the
// job sat READY for ever (diag: internal-docs/go1q-34-industry-delivery-diag-20261203).
//
// R1 (real path): a queued settlement save comes out of the real
// installIndustryJob / settlement state as a wait, with the flags the worker
// reads. R1w: the worker keeps its claim, adopts the job when it appears and
// delivers it once. R2: a real refusal is still a failure. R3: a corp job no
// claim holds is adopted and delivered once (and never twice). R4: a different
// install behind the same member's queued settlement is a wait. R5: a queued
// delivery grant retries quietly; a real delivery error still warns.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { MachoWrappedException, buildUserErrorPayload } = require("../src/common/machoErrors");
const industryRuntime = require("../src/services/industry/industryRuntimeState");
const settlements = require("../src/services/industry/industryInstallSettlementState");
const gameStore = require("../src/gameStore");

const CORP = 98000001;
const HQ = 60003760;
const OFFICE = 500;
const MEMBER = 2129000114;
const OTHER = 2129000115;
const STRANGER = 777777;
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

// The flags a refusal carries in its CustomNotify dict (macho header[1][1]),
// as the worker reads them: never from the text.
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

function customNotify(values) {
  return new MachoWrappedException(buildUserErrorPayload("CustomNotify", values));
}

// What industryRuntimeState now throws for a queued install settlement.
function settlementPendingError() {
  return customNotify({
    notify: "The industry installation is queued for saving; it will be retried.",
    pending: true,
    settlementPending: true,
  });
}

// What industryRuntimeState now throws for a queued delivery grant.
function deliveryPendingError() {
  return customNotify({ notify: "Failed to deliver the industry job outputs.", pending: true });
}

// A raw industry stand-in: jobs, blueprint states, deliveries, injectable
// refusals. listJobsByOwner serves F2's adoption scan.
function fakeIndustry() {
  const state = {
    jobs: {}, blueprintJob: {}, nextJobID: 900, installs: [], delivers: [], deliverTries: [],
    installRefuse: null, installOnce: false, deliverRefuse: null, deliverOnce: false, facilities: [HQ],
  };
  const industry = {
    state,
    resolveFacilityLocations: (facilityID, ownerID) => {
      assert.ok(state.facilities.includes(facilityID), `no office at ${facilityID}`);
      return [115, 116, 117, 118, 119].map((flagID) => ({ itemID: OFFICE, flagID, ownerID }));
    },
    getBlueprintState: (itemID) => (state.blueprintJob[itemID] ? { jobID: state.blueprintJob[itemID] } : { jobID: null }),
    getJobByID: (jobID) => {
      const job = state.jobs[jobID];
      return job ? { ...job } : null;
    },
    listJobsByOwner: (ownerID, includeCompleted = false) => Object.values(state.jobs)
      .filter((job) => Number(job.ownerID) === Number(ownerID))
      .filter((job) => includeCompleted || Number(job.status) < 100),
    installIndustryJob: async (session, request) => {
      state.installs.push({ session, request });
      if (state.installRefuse) {
        const refuse = state.installRefuse;
        if (state.installOnce) state.installRefuse = null;
        throw refuse;
      }
      const jobID = state.nextJobID++;
      state.jobs[jobID] = { jobID, ownerID: request.corporationID, installerID: session.characterID, status: 1, blueprintID: request.blueprintID };
      state.blueprintJob[request.blueprintID] = jobID;
      return { success: true, data: { jobID } };
    },
    quoteIndustryJob: (session, request) => ({ success: true, quote: { materialMap: { 20: 2 * request.runs, 21: 2 * request.runs } } }),
    deliverIndustryJob: async (session, jobID) => {
      state.deliverTries.push(jobID);
      if (state.deliverRefuse) {
        const refuse = state.deliverRefuse;
        if (state.deliverOnce) state.deliverRefuse = null;
        throw refuse;
      }
      state.delivers.push(jobID);
      state.jobs[jobID].status = 101;
      delete state.blueprintJob[state.jobs[jobID].blueprintID];
      return { success: true };
    },
    // The settlement completing on its own (the durable retry installed it).
    completeInstall(jobID, blueprintID, installerID, status = 3) {
      state.jobs[jobID] = { jobID, ownerID: CORP, installerID, status, blueprintID, blueprintTypeID: 1600, activityID: 1, productTypeID: 600, runs: 1, stationID: HQ };
      state.blueprintJob[blueprintID] = jobID;
      return state.jobs[jobID];
    },
  };
  return industry;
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

function setup({ ready = true, log = null } = {}) {
  const repo = memRepo();
  const reservations = createReservations({ repo });
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: HQ } : null);
  const divisions = createDivisions({ getCorporationRecord });
  const job = {
    key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, name: "Testhull", runs: 1,
    blueprint: { itemID: 801, typeID: 1600, isCopy: false, me: 0, te: 0 },
    inputs: [{ typeID: 34, quantity: 1000 }], skills: [{ typeID: SKILL, level: 1 }], status: ready ? "ready" : "waiting",
  };
  const industry = fakeIndustry();
  const buildBoard = () => {
    const taken = reservations.list(CORP).some((entry) => entry.key === job.key) || industry.state.delivers.length > 0;
    return { jobs: taken ? [] : [job], claimed: [], blueprints: [] };
  };
  const planning = {
    refresh() {},
    getBoard: () => buildBoard(),
    claimJob(request) {
      return reservations.claim({ corporationID: request.corporationID, job: { key: request.jobKey }, memberID: request.memberID, board: { jobs: [job] } });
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
  const wagesPaid = [];
  const wages = {
    pay: async (request) => {
      wagesPaid.push(request);
      return { success: true, data: { net: 100 } };
    },
  };
  let nowMs = 1000;
  const worker = createIndustryWorker({
    planning,
    reservations,
    divisions,
    standIn,
    readMembers: () => [
      { memberID: MEMBER, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } },
      { memberID: OTHER, name: "Miner", career: "miner", skills: {} },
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
    wages,
    now: () => nowMs,
    ...(log ? { log } : {}),
  });
  return { worker, industry, reservations, wagesPaid, setNow: (value) => { nowMs = value; } };
}

// ---- R1 (real path): the queued settlement is a wait, not a failed install --

const HAS_DURABLE_API = typeof gameStore.readDurable === "function" && typeof gameStore.flushTableDurable === "function";

function seedPendingSettlement({ characterID, fingerprint }) {
  gameStore.ensureTable(settlements.TABLE_NAME);
  const row = { operationID: 1, createdAt: "2026-12-03T00:00:00Z", clientRequestFingerprint: fingerprint };
  const written = gameStore.write(settlements.TABLE_NAME, "/", {
    version: 1, nextOperationID: 5, byCharacter: { [String(characterID)]: row },
  });
  assert.equal(written.success, true);
}

test("R1 a queued settlement save leaves installIndustryJob as a settlement pending wait", { skip: HAS_DURABLE_API ? false : "needs the durable store API" }, async () => {
  const CHARACTER = 140009901;
  const request = { activityID: 1, blueprintID: 801, facilityID: HQ, runs: 1 };
  // buildIndustryInstallRequestFingerprint: JSON.stringify({ characterID, request }).
  seedPendingSettlement({ characterID: CHARACTER, fingerprint: JSON.stringify({ characterID: CHARACTER, request }) });
  const originalRead = gameStore.readDurable;
  const originalFlush = gameStore.flushTableDurable;
  gameStore.readDurable = () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" });
  gameStore.flushTableDurable = async () => ({ success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true });
  try {
    let thrown = null;
    try {
      await industryRuntime.installIndustryJob({ characterID: CHARACTER }, request);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, "the install answered with a refusal");
    const flags = refusalFlags(thrown);
    assert.equal(flags.pending, true, "the bounded-fence pending flag reaches the wire");
    assert.equal(flags.settlementPending, true, "the worker can tell this is a queued settlement, not a queued reservation");
  } finally {
    gameStore.readDurable = originalRead;
    gameStore.flushTableDurable = originalFlush;
  }
});

// ---- R1w: the worker keeps the claim across a queued settlement --------------

test("R1w a queued settlement keeps the claim, and the job the settlement installs is adopted and delivered", async () => {
  const rec = recorder();
  const { worker, industry, reservations, wagesPaid, setNow } = setup({ log: rec.log });
  industry.state.installRefuse = settlementPendingError();
  industry.state.installOnce = true;

  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "the install was attempted once");
  const kept = reservations.heldBy(CORP, MEMBER);
  assert.ok(kept, "the claim is kept while the settlement is queued");
  assert.equal(kept.stage, "installing", "the saved request is still the claim's");
  assert.deepEqual(worker.recentFailures(CORP), [], "a queued settlement is not a failure on the plans page");
  assert.equal(worker.stats().failed, 0, "a queued settlement does not count as a failed install");
  assert.equal(rec.lines.warn.filter((line) => /install refused/.test(line)).length, 0, "no install-failed line");
  assert.equal(rec.lines.info.filter((line) => /install settlement is queued/.test(line)).length, 1, "one INFO line per claim");

  // The durable retry completed the settlement on its own: the job exists and
  // no claim records it. The kept claim must adopt it and deliver.
  industry.state.installRefuse = null;
  industry.completeInstall(900, 801, MEMBER);
  setNow(1000 + 61 * 1000);
  await worker.tick(CORP);

  assert.deepEqual(industry.state.delivers, [900], "the installed job is delivered");
  assert.equal(wagesPaid.filter((entry) => entry.key === "job:900").length, 1, "the installer is paid once");
  assert.equal(reservations.heldBy(CORP, MEMBER), null, "the claim is released after delivery");
});

// ---- R1c: the custody layer keeps the fence's pending flag -----------------

test("R1c an item-custody move behind a queued fence answers pending, not just a code", () => {
  const itemCustody = require("../src/services/inventory/itemCustody");
  const item = { itemID: 5001, typeID: 34, categoryID: 4, groupID: 0, ownerID: CORP, locationID: OFFICE, flagID: 115, quantity: 10, stacksize: 10 };
  const custody = itemCustody._createItemCustodyForTests({
    itemStore: {
      findItemById: (itemID) => (Number(itemID) === item.itemID ? { ...item } : null),
      // No receipt yet: the move is the first attempt.
      getIdempotentGrantReceipt: () => ({ success: true, found: false }),
      // The bounded fence could not flush in its budget: queued, not lost.
      moveItemToLocationIdempotent: () => ({ success: false, ambiguous: true, pending: true, errorMsg: "FLUSH_PENDING" }),
    },
  });
  const result = custody.transfer({
    items: { itemID: item.itemID, quantity: 10 },
    from: itemCustody.custodyRef.ownerLocation(CORP, OFFICE, 115),
    to: itemCustody.custodyRef.ownerLocation(CORP, OFFICE, 116),
    options: { syncWaitMs: 250, caller: "go1q36.test" },
    reason: itemCustody.CUSTODY_REASON.INDUSTRY_MATERIAL_STAGE,
    actor: MEMBER,
    idempotencyKey: "go1q36:material:stage",
  });
  assert.equal(result.success, false, "a queued fence is never a success");
  assert.equal(result.ambiguous, true, "the sum is still uncertain");
  assert.equal(result.pending, true, "the settlement must see a queued save, not a refusal");
  assert.equal(result.errorMsg, "FLUSH_PENDING", "the fence's own code is kept");
});

// ---- R2: a real install refusal is unchanged -------------------------------

test("R2 a real install refusal still drops the claim, notes it and pauses", async () => {
  const rec = recorder();
  const { worker, industry, reservations, setNow } = setup({ log: rec.log });
  industry.state.installRefuse = new MachoWrappedException(buildUserErrorPayload("CustomNotify", { notify: "Missing materials" }));

  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "the install was attempted once");
  assert.equal(reservations.heldBy(CORP, MEMBER), null, "a real refusal drops the claim");
  assert.deepEqual(worker.recentFailures(CORP), [{ name: "Testhull", reason: "install refused: Missing materials" }],
    "a real failure is still shown on the plans page");
  assert.ok(rec.lines.warn.some((line) => line.includes("install refused: Missing materials")), "a real failure is still logged");
  assert.equal(rec.lines.info.filter((line) => /queued/.test(line)).length, 0, "no queued line for a real failure");

  setNow(1000 + 30 * 1000);
  industry.state.installRefuse = null;
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "still paused at 30 s (the failure cooldown is 10 min)");
  setNow(1000 + 11 * 60 * 1000);
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 2, "retried after the 10-minute failure pause");
});

// ---- R3: adoption of corp jobs no claim holds ------------------------------

test("R3 a READY corp job no claim holds is adopted and delivered once; player and claimed jobs are left alone", async () => {
  const rec = recorder();
  const { worker, industry, reservations, wagesPaid } = setup({ ready: false, log: rec.log });
  // Adoptable: installed by a current member, no claim.
  industry.completeInstall(950, 801, MEMBER);
  // A player's own install into the corp hangar: never adopted.
  industry.completeInstall(951, 802, STRANGER);
  // Already held by a claim (the normal flow): never adopted a second time.
  // Its job stays INSTALLED, so it waits and is not delivered in this window.
  industry.completeInstall(952, 803, MEMBER, 1);
  const held = reservations.reserve({
    corporationID: CORP,
    entry: { key: "board/g1-500#0", nodeKey: "g1/500", kind: "manufacture", activityID: 1, typeID: 500, runs: 1, blueprintItemID: 803, blueprintTypeID: 1500 },
    memberID: MEMBER,
  });
  assert.equal(held.success, true);
  const moved = reservations.update(CORP, "board/g1-500#0", { stage: "installed", jobID: 952 });
  assert.equal(moved.success, true);

  await worker.tick(CORP);

  assert.deepEqual(industry.state.delivers, [950], "only the unclaimed member job is delivered");
  assert.equal(wagesPaid.filter((entry) => entry.key === "job:950").length, 1, "the installer of the adopted job is paid once");
  assert.equal(wagesPaid.some((entry) => entry.key === "job:951" || entry.key === "job:952"), false, "player and claimed jobs are never settled");
  assert.deepEqual(reservations.list(CORP).map((entry) => entry.key), ["board/g1-500#0"], "the adopted claim is released after delivery; none is invented for the others");
  assert.ok(rec.lines.info.some((line) => /job 950 adopted/.test(line)), "the adoption is logged");

  // A second pass must not adopt (and so not deliver or pay) again.
  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, [950], "no second delivery");
  assert.equal(wagesPaid.filter((entry) => entry.key === "job:950").length, 1, "no second wage");
  assert.equal(reservations.list(CORP).filter((entry) => entry.jobID === 950).length, 0, "no adopted claim left behind");
});

test("R3b an adopted claim whose delivery fails is not adopted twice when the delivery is retried", async () => {
  const { worker, industry, reservations, wagesPaid } = setup({ ready: false });
  industry.completeInstall(960, 801, MEMBER);
  industry.state.deliverRefuse = customNotify({ notify: "The industry job output location is no longer valid." });
  industry.state.deliverOnce = true;

  await worker.tick(CORP);
  assert.equal(industry.state.deliverTries.filter((id) => id === 960).length, 1, "the delivery was tried");
  assert.equal(reservations.list(CORP).filter((entry) => entry.jobID === 960).length, 1, "exactly one adopted claim is kept for the retry");
  assert.equal(wagesPaid.length, 0, "a failed delivery pays no wage");

  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, [960], "the retry delivers");
  assert.equal(reservations.list(CORP).filter((entry) => entry.jobID === 960).length, 0, "the claim is released once delivered");
  assert.equal(wagesPaid.filter((entry) => entry.key === "job:960").length, 1, "one wage for the one delivery");
});

// ---- R4: an earlier queued settlement for the same member -------------------

test("R4 an install behind the same member's queued settlement is a wait, not a failure", { skip: HAS_DURABLE_API ? false : "needs the durable store API" }, async () => {
  const CHARACTER = 140009902;
  seedPendingSettlement({ characterID: CHARACTER, fingerprint: "another-request" });
  let thrown = null;
  try {
    await industryRuntime.installIndustryJob({ characterID: CHARACTER }, { activityID: 1, blueprintID: 802, facilityID: HQ, runs: 1 });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, "the install answered with a refusal");
  const flags = refusalFlags(thrown);
  assert.equal(flags.pending, true, "the queued settlement's pending flag reaches the wire");
  assert.equal(flags.settlementPending, true, "the worker keeps this claim too");
});

// ---- R5: a queued delivery grant retries quietly ---------------------------

test("R5 a queued delivery grant retries without a not-delivered warning, then delivers once", async () => {
  const rec = recorder();
  const { worker, industry, reservations, wagesPaid, setNow } = setup({ log: rec.log });
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "the batch installed");
  const jobID = industry.state.installs.length && Object.values(industry.state.jobs)[0].jobID;
  industry.state.jobs[jobID].status = 3; // READY
  industry.state.deliverRefuse = deliveryPendingError();
  industry.state.deliverOnce = true;

  setNow(1000 + 61 * 1000);
  await worker.tick(CORP);
  assert.equal(industry.state.deliverTries.filter((id) => id === jobID).length, 1, "the delivery was attempted");
  assert.equal(rec.lines.warn.filter((line) => /not delivered/.test(line)).length, 0,
    "a queued output grant is not a delivery failure and logs no warning");
  assert.ok(reservations.list(CORP).some((entry) => entry.jobID === jobID), "the claim is kept for the retry");

  setNow(1000 + 122 * 1000);
  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, [jobID], "the queued grant is delivered on the retry");
  assert.equal(wagesPaid.filter((entry) => entry.key === `job:${jobID}`).length, 1, "one wage");
});

test("R5 control: a real delivery error still warns", async () => {
  const rec = recorder();
  const { worker, industry, setNow } = setup({ log: rec.log });
  await worker.tick(CORP);
  const jobID = Object.values(industry.state.jobs)[0].jobID;
  industry.state.jobs[jobID].status = 3;
  industry.state.deliverRefuse = customNotify({ notify: "The industry job output location is no longer valid." });
  setNow(1000 + 61 * 1000);
  await worker.tick(CORP);
  assert.ok(rec.lines.warn.some((line) => /not delivered: The industry job output location is no longer valid\./.test(line)),
    "a real delivery error warns as before");
});
