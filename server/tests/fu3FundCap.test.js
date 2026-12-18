"use strict";

// W78-12 follow-up (pre-existing N2 class, fund side): a reprocessing TAX
// FUNDING whose key the wallet authority cannot execute again (a receipt
// collision: IDEMPOTENCY_KEY_REUSED, fingerprintMismatch) is retried under the
// same key so no ISK is moved twice. The retry is capped: after
// MAX_FUND_ATTEMPTS poisoned answers the intent is FUND PARKED (kept on disk
// for the owner) instead of being retried on every pass, and the park WARN
// prints the stored receipt result and a same-key settle hint. A passing
// outage (busy, timed out, uncertain) is never counted and never parks.
// Rows R1-R5 are RED on dbcdecaab (abandon drops the intent on the first
// poisoned fund answer, ensureFunded clears it as UNFUNDED, no fund park
// exists, and the worker treats a fund-parked intent as a live run).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createReprocessForJobs } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");
const { createReprocessTax } = require("../src/_secondary/playerCorporations/jobs/reprocessTax");
const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");

const CORP = 98000001;
const MEMBER = 90000001;
const JOB = { key: "fu3/fundcap#0" };
const LOCATION = { inventoryLocationID: 7000, flagID: 115 };
const PER_STACK = 250.5;
const CAP = 5; // MAX_FUND_ATTEMPTS (jobs/reprocessForJobs), pinned
const TABLE = "playerCorpPlanning";

// The planning repo: a path read returns the row, or its children under a
// directory path (the member ledger and the work queue read a whole corp's
// entries that way).
function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) {
        if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      }
      return { success: true, data };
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

// The reprocess-tax world of fu2ReprocessTaxCap.test.js, with the corp debit
// of a `<key>:fund` (or `<key>:fund:<n>`) command able to answer poisoned
// (fundMode) and counted (state.fundAnswers). state.reprocessMode "ok" lets
// eve.js's reprocessItems succeed, so a run reaching it can complete.
function world() {
  const repo = memRepo();
  const state = {
    fundMode: "ok", fundAnswers: 0, receipts: {}, reprocessMode: "offline",
  };
  const corp = { balance: 1e6, seen: new Set() };
  const member = { balance: 0, keys: new Set() };
  const isFund = (commandID) => commandID.endsWith(":fund") || /:fund:\d+$/.test(commandID);
  const corpWallet = {
    // walletAuthorityReceiptState.findOwnerReceipt, wired as corpWallet.receiptOf.
    receiptOf: (corporationID, commandID) => (state.receipts[commandID] ? JSON.parse(JSON.stringify(state.receipts[commandID])) : null),
    adjust: async (corporationID, division, delta, options, metadata) => {
      const commandID = String(metadata.commandID);
      if (isFund(commandID)) {
        state.fundAnswers += 1;
        if (state.fundMode === "idem") return { success: false, errorMsg: "IDEMPOTENCY_KEY_REUSED" };
        if (state.fundMode === "fingerprint") return { success: false, fingerprintMismatch: true };
        // A passing outage: the key is fine, the answer is not a refusal.
        if (state.fundMode === "busy") return { success: false, busy: true };
        if (state.fundMode === "timedOut") return { success: false, timedOut: true };
        if (state.fundMode === "uncertain") return { success: false, uncertain: true };
        if (state.fundMode === "noFunds") return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      }
      if (corp.seen.has(commandID)) return { success: true, duplicate: true };
      if (corp.balance + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      corp.seen.add(commandID);
      corp.balance += delta;
      return { success: true };
    },
  };
  const wallets = {
    getBalance: () => member.balance,
    post: ({ key, amount }) => {
      if (member.keys.has(key)) return { success: true, data: { duplicate: true } };
      if (member.balance + amount < 0) return { success: false, errorMsg: "PLAYER_CORP_WALLET_INSUFFICIENT" };
      member.keys.add(key);
      member.balance += amount;
      return { success: true, data: { duplicate: false, balance: member.balance } };
    },
  };
  const stock = {};
  for (const id of [21, 22]) stock[id] = { itemID: id, ownerID: CORP, locationID: LOCATION.inventoryLocationID, quantity: 1050 };
  const reprocessing = {
    buildReprocessingQuotesForItems: (session, itemIDs) => ({
      success: true,
      data: { quotesByItemID: new Map(itemIDs.map((id) => [id, { itemID: id, portions: 10, totalISKCost: PER_STACK, recoverables: [] }])) },
    }),
    // eve.js refuses by default: the intent is held funded, and dropping it must take the tax back.
    reprocessItems: async () => (state.reprocessMode === "ok"
      ? { success: true, data: { processedItemIDs: [21, 22] } }
      : { success: false, errorMsg: "REPROCESSING_OFFLINE" }),
  };
  const warnings = [];
  const log = { warn: (message) => warnings.push(String(message)), info() {} };
  const make = (overrides = {}) => createReprocessForJobs({
    reprocessing: () => reprocessing,
    listItems: () => [],
    findItem: (id) => stock[id] || null,
    isMineral: () => true,
    repo,
    tax: createReprocessTax({ corpWallet, wallets }),
    balanceOf: () => member.balance,
    log,
    ...overrides,
  });
  return { repo, state, corp, member, stock, warnings, make, reprocessor: make() };
}

const begin = (w) => w.reprocessor.start({ corporationID: CORP, memberID: MEMBER, session: {}, job: JOB, itemIDs: [21, 22], location: LOCATION });
const balances = (w) => ({ corp: w.corp.balance, member: w.member.balance });
const parkedLines = (w) => w.warnings.filter((line) => line.includes("PARKED"));

// A saved intent whose funding was tried and left without a verdict (an older
// process died mid-fund): abandon() has to complete it under its key.
function savedUnfunded() {
  return {
    forJob: JOB.key, memberID: MEMBER, itemIDs: [21, 22], locationID: LOCATION.inventoryLocationID,
    startedAtMs: 900, taxKey: `reprocess-tax:${CORP}:900`, taxISK: 501,
    taxQuantities: { 21: 1050, 22: 1050 }, taxTriedAttempt: 0, taxAttempt: 0,
  };
}

test("R1: a poisoned fund key is parked after 5 answers, one loud WARN, no further fund attempt, no ISK moved", async () => {
  for (const mode of ["idem", "fingerprint"]) {
    const w = world();
    w.state.fundMode = mode;
    const done = await begin(w);
    assert.equal(done.success, false, `${mode}: the run does not proceed`);
    assert.equal(done.errorMsg, "REPROCESSING_TAX_NOT_CREDITED", `${mode}: a poisoned answer is not 'nothing paid'`);
    let intent = w.reprocessor.pending(CORP);
    assert.notEqual(intent, null, `${mode}: the intent is kept on the first poisoned answer`);
    assert.equal(intent.taxFundAttempts, 1, `${mode}: the poisoned answer is counted`);
    assert.equal(w.state.fundAnswers, 1, `${mode}: one fund attempt so far`);

    const parkedAt = [];
    for (let pass = 2; pass <= CAP; pass += 1) {
      const again = await w.reprocessor.run(CORP, {}, w.reprocessor.pending(CORP));
      assert.equal(again.success, false, `${mode}: pass ${pass} does not proceed`);
      intent = w.reprocessor.pending(CORP);
      parkedAt.push(intent.taxFundParked === true);
    }
    assert.deepEqual(parkedAt, [false, false, false, true], `${mode}: parked exactly on the ${CAP}th poisoned answer`);
    intent = w.reprocessor.pending(CORP);
    assert.equal(intent.taxFundAttempts, CAP, `${mode}: the attempts are counted`);
    assert.equal(w.state.fundAnswers, CAP, `${mode}: no ${CAP + 1}th fund attempt`);
    assert.deepEqual(balances(w), { corp: 1e6, member: 0 }, `${mode}: poisoned answers moved no ISK`);

    const settled = balances(w);
    const answered = w.state.fundAnswers;
    const again = await w.reprocessor.run(CORP, {}, w.reprocessor.pending(CORP));
    assert.equal(again.errorMsg, "REPROCESSING_TAX_NOT_CREDITED", `${mode}: a parked intent still refuses to run`);
    assert.equal(w.state.fundAnswers, answered, `${mode}: a parked intent makes no new fund attempt`);
    assert.deepEqual(balances(w), settled, `${mode}: no ISK moved after parking`);
    const parks = parkedLines(w);
    assert.equal(parks.length, 1, `${mode}: one loud WARN (${JSON.stringify(parks)})`);
    assert.ok(parks[0].includes(`corp=${CORP}`) && parks[0].includes(intent.taxKey), `${mode}: the WARN names corp and key`);
    assert.ok(parks[0].includes(`${intent.taxISK} ISK`), `${mode}: the WARN names the amount`);
  }
});

test("R2: transient fund answers never park or count; the fund lands when the wallet answers ok and the run proceeds", async () => {
  const w = world();
  const modes = ["busy", "timedOut", "uncertain"];
  w.state.fundMode = modes[0];
  const first = await begin(w);
  assert.equal(first.success, false, "a transient answer does not proceed");
  assert.equal(first.errorMsg, "REPROCESSING_TAX_NOT_CREDITED", "a transient answer is not 'nothing paid'");
  let intent = w.reprocessor.pending(CORP);
  assert.notEqual(intent, null, "a transient answer keeps the intent");
  assert.ok(!(Number(intent.taxFundAttempts) >= 1), "a transient answer is never counted");
  for (let pass = 0; pass < 9; pass += 1) {
    w.state.fundMode = modes[(pass + 1) % modes.length];
    const done = await w.reprocessor.run(CORP, {}, w.reprocessor.pending(CORP));
    assert.equal(done.success, false, `pass ${pass}: a transient answer does not proceed`);
    intent = w.reprocessor.pending(CORP);
    assert.notEqual(intent, null, `pass ${pass}: the intent is kept`);
    assert.notEqual(intent.taxFundParked, true, `pass ${pass}: a transient answer never parks`);
    assert.ok(!(Number(intent.taxFundAttempts) >= CAP), `pass ${pass}: transient answers are not counted toward the cap`);
  }
  assert.equal(w.state.fundAnswers, 10, "ten fund attempts, one per pass");
  assert.deepEqual(balances(w), { corp: 1e6, member: 0 }, "transient answers moved no ISK");
  w.state.fundMode = "ok";
  w.state.reprocessMode = "ok";
  const done = await w.reprocessor.run(CORP, {}, w.reprocessor.pending(CORP));
  assert.equal(done.success, true, "the fund lands and the run proceeds once the wallet answers ok");
  assert.equal(w.reprocessor.pending(CORP), null, "the run completes and the intent is cleared, not parked");
  assert.equal(w.state.fundAnswers, 11, "one more fund attempt on the pass that answered ok");
  assert.deepEqual(balances(w), { corp: 1e6 - 501, member: 501 }, "the fund landed once, to the cent");
  assert.equal(parkedLines(w).length, 0, "nothing was parked");
});

test("R3: the abandon fund-completion branch parks at the cap, and a new run moves the park aside", async () => {
  const w = world();
  w.repo.write(TABLE, `/reprocessing/${CORP}`, savedUnfunded());
  const fresh = w.make(); // a fresh process reads the saved intent from the repo
  w.state.fundMode = "idem";
  const parkedAt = [];
  for (let pass = 1; pass <= CAP; pass += 1) {
    assert.equal(await fresh.abandon(CORP), false, `pass ${pass}: the intent is kept`);
    parkedAt.push(fresh.pending(CORP).taxFundParked === true);
  }
  assert.deepEqual(parkedAt, [false, false, false, false, true], "parked exactly on the 5th poisoned answer");
  assert.equal(w.state.fundAnswers, CAP, `no ${CAP + 1}th fund attempt`);
  assert.deepEqual(balances(w), { corp: 1e6, member: 0 }, "poisoned answers moved no ISK");
  assert.equal(await fresh.abandon(CORP), false, "a parked intent is still kept");
  assert.equal(w.state.fundAnswers, CAP, "a parked intent makes no new fund attempt");
  assert.equal(parkedLines(w).length, 1, "one park WARN");

  // The next run moves the fund park aside, like a reverse park, before it
  // writes its own intent.
  await begin(w);
  const settle = w.repo.rows[`/reprocessingSettle/${CORP}/reprocess-tax:${CORP}:900`];
  assert.ok(settle, "the fund park is kept as a settle record for the owner");
  assert.equal(settle.taxFundParked, true, "the settle record is the parked intent");
  assert.equal(settle.taxFundAttempts, CAP, "the settle record keeps its attempts");
  const next = w.reprocessor.pending(CORP);
  assert.notEqual(next, null, "the new run saved its own intent");
  assert.notEqual(next.taxKey, settle.taxKey, "the new run has its own tax key");
});

test("R4: the fund park WARN prints the stored receipt result and never invites a new-key fund", async () => {
  // The receipt under the poisoned key holds a refusal: the fund is not known
  // to have landed, and the WARN says which receipt result it read.
  const w = world();
  w.repo.write(TABLE, `/reprocessing/${CORP}`, savedUnfunded());
  const key = savedUnfunded().taxKey;
  w.state.receipts[`${key}:fund`] = {
    commandID: `${key}:fund`,
    result: { success: false, errorMsg: "WALLET_AUTHORITY_STARTUP_PENDING" },
  };
  w.state.fundMode = "idem";
  const fresh = w.make();
  for (let pass = 0; pass < CAP; pass += 1) await fresh.abandon(CORP);
  assert.equal(fresh.pending(CORP).taxFundParked, true, "parked at the cap");
  const parks = parkedLines(w);
  assert.equal(parks.length, 1, `one park WARN (${JSON.stringify(w.warnings)})`);
  const line = parks[0];
  assert.match(line, new RegExp(`corp=${CORP} reprocessing tax 501 ISK`), "the WARN names the corp and the amount");
  assert.ok(line.includes(key), "the WARN names the tax key");
  assert.match(line, /not known to have landed/, "an unlanded fund is not asserted to have landed");
  assert.match(line, /stored receipt result is .*"errorMsg":"WALLET_AUTHORITY_STARTUP_PENDING"/, "the stored receipt result is printed");
  assert.match(line, /check the member credit under .*:fund/, "the settle hint names the member credit key");
  assert.match(line, /replay the fund under .*:fund/, "the settle hint is a same-key replay");
  assert.match(line, /never fund it under a new key/, "no blind new-key fund is invited");

  // The receipt under the poisoned key holds a success: the fund landed, so
  // the WARN says so and never calls it not landed.
  const s = world();
  s.repo.write(TABLE, `/reprocessing/${CORP}`, savedUnfunded());
  s.state.receipts[`${key}:fund`] = { commandID: `${key}:fund`, result: { success: true, amount: 501 } };
  s.state.fundMode = "fingerprint";
  const other = s.make();
  for (let pass = 0; pass < CAP; pass += 1) await other.abandon(CORP);
  assert.equal(other.pending(CORP).taxFundParked, true, "parked at the cap");
  const successParks = parkedLines(s);
  assert.equal(successParks.length, 1, `one park WARN (${JSON.stringify(s.warnings)})`);
  assert.match(successParks[0], /recorded as landed by its stored receipt/, "a stored success is reported as landed");
  assert.match(successParks[0], /"success":true/, "the stored success result is printed");
  assert.ok(!/has not landed|not known to have landed/.test(successParks[0]), "a stored success is never called not landed");
});

// The worker's side of a fund-parked intent, with the REAL member ledger and
// the REAL work queue (as the reverse park's R6): the intent itself is the
// real reprocessor's (pending()/active() read the planning table); only the
// run is stubbed, and it counts its attempts so a resumed parked intent shows.
const STATION = 60003760;
const HOLD = "reprocess:60003760";
const NEXT_STATION = 60003761;
const NEXT_ORDER = `reprocess:${NEXT_STATION}`;

function workerWorld(parkedIntent) {
  const repo = memRepo();
  repo.write(TABLE, `/reprocessing/${CORP}`, parkedIntent);
  const source = createReprocessForJobs({
    reprocessing: () => ({}),
    listItems: () => [],
    findItem: () => null,
    isMineral: () => true,
    repo,
    table: TABLE,
    log: { warn() {}, info() {} },
  });
  const state = { runAttempts: 0 };
  const reprocessor = {
    pending: (id) => source.pending(id),
    active: (id) => source.active(id),
    choose: () => null,
    // The fund is still poisoned: resuming it would answer NOT_CREDITED.
    run: async () => { state.runAttempts += 1; return { success: false, errorMsg: "REPROCESSING_TAX_NOT_CREDITED" }; },
  };
  const log = { warn() {}, info() {} };
  const claims = [];
  const ledger = createMemberLedger({ repo, table: TABLE, now: () => 1000, log, onClaim: (event) => claims.push(event) });
  const held = ledger.claim(CORP, MEMBER, { kind: "reprocess", ref: HOLD, label: "Reprocessing for the fund-parked run" });
  assert.equal(held.success, true, "the parked intent's hold is in the ledger");
  // What the worker registers in production (industryWorker, reprocessOnQueue).
  ledger.registerSource("reprocessing", (corpID) => source.active(corpID), ["reprocess"]);
  const members = () => [{ memberID: MEMBER, name: "Ind", career: "industrialist", docked: true, skills: {} }];
  const queue = createWorkQueue({ repo, table: TABLE, ledger, members, now: () => 1000, log });
  queue.consumer({
    type: "reprocess",
    roles: [],
    kind: "reprocess",
    ownForAll: true,
    fit: () => ({ cost: 0 }),
    start: (corporationID, order, member) => {
      state.starts = state.starts || [];
      state.starts.push({ corporationID, memberID: member.memberID, orderID: order.orderID });
      return { success: true, ref: order.orderID };
    },
    finished: () => false,
  });
  const reservations = createReservations({ repo, table: TABLE, ledger });
  const divisions = createDivisions({ getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: STATION } : null) });
  const industry = {
    resolveFacilityLocations: () => [{ itemID: 500, flagID: 115, ownerID: CORP }],
    getJobByID: () => null,
    getJobCountsByInstaller: () => null,
  };
  const worker = createIndustryWorker({
    planning: { refresh() {}, getBoard: () => ({ jobs: [] }) },
    reservations,
    divisions,
    standIn: {
      available: true,
      rolesFor: () => 7n,
      sessionFor: (characterID, options) => ({
        success: true,
        data: {
          session: { characterID, corporationID: CORP, stationID: STATION, solarsystemid2: 30000142, roles: options.roles },
          station: { stationID: STATION },
        },
      }),
    },
    readMembers: members,
    staticData: { getType: () => null, getBlueprintForProduct: () => null },
    ledger,
    queue,
    reprocessor,
    industry: () => industry,
    hqStationOf: () => STATION,
    now: () => 1000,
    log,
  });
  return { worker, ledger, queue, claims, state, repo };
}

test("R5: with the real ledger and queue, a fund-parked intent is not resumed, lets its member go, and the next run starts", async () => {
  const parked = {
    forJob: JOB.key, memberID: MEMBER, itemIDs: [21], locationID: LOCATION.inventoryLocationID, stationID: STATION,
    holdRef: HOLD, taxKey: `reprocess-tax:${CORP}:901`, taxISK: 501, startedAtMs: 901,
    taxTriedAttempt: 0, taxFundAttempts: CAP, taxFundParked: true,
  };
  const w = workerWorld(parked);
  const setupClaims = w.claims.length;
  // Pass 1: a parked intent is waiting for the owner, not a run in progress:
  // the worker must not resume it, and lets its in-place member go.
  await w.worker.tick(CORP);
  assert.equal(w.state.runAttempts, 0, `a fund-parked intent is not resumed (${w.state.runAttempts} attempt(s))`);
  assert.equal(w.ledger.isFree(CORP, MEMBER), true, "the parked intent's hold is let go");
  const saved = w.repo.rows[`/reprocessing/${CORP}`];
  assert.ok(saved, "the parked intent stays saved for the owner");
  assert.equal(saved.taxFundParked, true, "the saved intent is still the parked one");
  // Pass 2: the REAL reconcile must not claim the member back for the parked
  // intent (active() does not report it), so the member stays free.
  await w.worker.tick(CORP);
  assert.equal(w.state.runAttempts, 0, "no pass resumes the parked intent");
  assert.deepEqual(w.claims.slice(setupClaims).filter((event) => event.ref === HOLD), [],
    `no pass claims the member for the parked intent (${JSON.stringify(w.claims)})`);
  assert.equal(w.ledger.isFree(CORP, MEMBER), true, "the member stays free across two passes");
  // The next corp reprocessing run: the real dispatcher hands it to the freed member.
  w.queue.publish(CORP, "test", [{ orderID: NEXT_ORDER, type: "reprocess", label: "Reprocess ore", priority: "normal", reason: "test" }]);
  await w.worker.tick(CORP);
  assert.equal(w.state.starts.length, 1, `the next reprocessing run starts (${JSON.stringify(w.state.starts)})`);
  assert.equal(w.state.starts[0].corporationID, CORP, "the new run is the same corp's");
  assert.equal(w.state.starts[0].memberID, MEMBER, "the freed member takes it");
  assert.equal(w.ledger.holder(CORP, MEMBER).ref, NEXT_ORDER, "the new run, not the parked intent, holds the member");
});
