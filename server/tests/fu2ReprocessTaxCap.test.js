"use strict";

// W78-12 (R31 N2/N3): a reprocessing tax reversal that keeps answering
// retryable errors ("may have landed, retry under this key": IDEMPOTENCY_KEY_REUSED,
// fingerprintMismatch) is PARKED after MAX_REVERSE_ATTEMPTS instead of being
// retried under the poisoned key on every pass; the parked intent stays saved
// for the owner to settle by hand and no ISK is moved by further passes.
// The blueprintFund settle line says "before the restart" only on the restart path.
// Rows R1/R3/R4 are RED on 0f647220e (no cap, unconditional text); R2 is green both.
// Round 2 (RV20): only the poisoned answers (IDEMPOTENCY_KEY_REUSED,
// fingerprintMismatch) count toward the cap (R5, transient answers never park);
// a parked intent releases its in-place member and does not block the corp's
// next reprocessing run (R6); the park WARN names the leg that moved and the
// amount and how to settle it (R7). R5/R6/R7 are RED on 2ea565bc2.
// Round 3 (RV23): a parked intent is not a live ledger record, so the REAL
// reconcile never claims its member back and the REAL queue can hand the freed
// member the next run (R6, no stub reconcile); the park WARN prints the stored
// receipt result and never asserts the credit has not landed (R7); a settle
// record is keyed by taxKey so a second park keeps both (R8). R6/R7/R8 are RED
// on 46d8662ff.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createReprocessForJobs } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");
const { createReprocessTax } = require("../src/_secondary/playerCorporations/jobs/reprocessTax");
const { createBlueprintFund } = require("../src/_secondary/playerCorporations/jobs/blueprintFund");
const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");

const CORP = 98000001;
const MEMBER = 90000001;
const JOB = { key: "fu2/reprocap#0" };
const LOCATION = { inventoryLocationID: 7000, flagID: 115 };
const PER_STACK = 250.5;
const CAP = 5; // MAX_REVERSE_ATTEMPTS (jobs/reprocessForJobs), pinned
const M = 1_000_000;
const HOUR = 3_600_000;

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

// The reprocess-tax world of playerCorpReprocessTax.test.js, with the corp
// credit of a `<key>:reverse` command able to answer poisoned (mode) and
// counted (state.reverseAnswers).
function world() {
  const repo = memRepo();
  // receipts: walletAuthorityReceiptState's read-only lookup, commandID -> the
  // receipt a poisoned answer replays ({ commandID, result }).
  const state = { reverseMode: "ok", reverseAnswers: 0, receipts: {} };
  const corp = { balance: 1e6, seen: new Set() };
  const member = { balance: 0, keys: new Set() };
  const corpWallet = {
    // walletAuthorityReceiptState.findOwnerReceipt, wired as corpWallet.receiptOf.
    receiptOf: (corporationID, commandID) => (state.receipts[commandID] ? JSON.parse(JSON.stringify(state.receipts[commandID])) : null),
    adjust: async (corporationID, division, delta, options, metadata) => {
      const commandID = String(metadata.commandID);
      if (commandID.endsWith(":reverse")) {
        state.reverseAnswers += 1;
        if (state.reverseMode === "idem") return { success: false, errorMsg: "IDEMPOTENCY_KEY_REUSED" };
        if (state.reverseMode === "fingerprint") return { success: false, fingerprintMismatch: true };
        // A passing outage: the key is fine, the answer is not a refusal.
        if (state.reverseMode === "busy") return { success: false, busy: true };
        if (state.reverseMode === "timedOut") return { success: false, timedOut: true };
        if (state.reverseMode === "uncertain") return { success: false, uncertain: true };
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
    // eve.js refuses: the intent is held funded, and dropping it must take the tax back.
    reprocessItems: async () => ({ success: false, errorMsg: "REPROCESSING_OFFLINE" }),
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

// The worker's side of a parked intent, with the REAL member ledger and the
// REAL work queue: reconcile() is the one that must not claim the member back,
// and the dispatcher's freeMembers() is where a held member is skipped. The
// intent itself is the real reprocessor's (its pending()/active() read the
// planning table); only the run is out of scope here.
const STATION = 60003760;
const HOLD = "reprocess:60003760";
const NEXT_STATION = 60003761;
const NEXT_ORDER = `reprocess:${NEXT_STATION}`;
const TABLE = "playerCorpPlanning";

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
  const reprocessor = { pending: (id) => source.pending(id), active: (id) => source.active(id), choose: () => null };
  const log = { warn() {}, info() {} };
  const claims = [];
  const ledger = createMemberLedger({ repo, table: TABLE, now: () => 1000, log, onClaim: (event) => claims.push(event) });
  const held = ledger.claim(CORP, MEMBER, { kind: "reprocess", ref: HOLD, label: "Reprocessing for the parked run" });
  assert.equal(held.success, true, "the parked intent's hold is in the ledger");
  // What the worker registers in production (industryWorker, reprocessOnQueue).
  ledger.registerSource("reprocessing", (corpID) => source.active(corpID), ["reprocess"]);
  const members = () => [{ memberID: MEMBER, name: "Ind", career: "industrialist", docked: true, skills: {} }];
  const queue = createWorkQueue({ repo, table: TABLE, ledger, members, now: () => 1000, log });
  const state = { starts: [] };
  queue.consumer({
    type: "reprocess",
    roles: [],
    kind: "reprocess",
    ownForAll: true,
    fit: () => ({ cost: 0 }),
    start: (corporationID, order, member) => {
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
  return { worker, ledger, queue, claims, state };
}

test("R1: a poisoned reverse key is parked after 5 retryable answers, one loud WARN, no further ISK move", async () => {
  for (const mode of ["idem", "fingerprint"]) {
    const w = world();
    w.state.reverseMode = mode;
    const done = await begin(w);
    assert.equal(done.success, false);
    assert.match(done.errorMsg, /OFFLINE/);
    assert.deepEqual(balances(w), { corp: 1e6 - 501, member: 501 }, `${mode}: the corp funded the member`);

    const parkedAt = [];
    for (let pass = 1; pass <= CAP; pass += 1) {
      assert.equal(await w.reprocessor.abandon(CORP), false, `${mode}: pass ${pass} keeps the intent`);
      parkedAt.push(w.reprocessor.pending(CORP).taxReverseParked === true);
      if (pass < CAP) assert.deepEqual(balances(w), { corp: 1e6 - 501, member: 0 }, `${mode}: pass ${pass} moved no more ISK`);
    }
    assert.deepEqual(parkedAt, [false, false, false, false, true], `${mode}: parked exactly on the ${CAP}th retryable answer`);
    const intent = w.reprocessor.pending(CORP);
    assert.equal(intent.taxReverseParked, true, `${mode}: the intent is parked, not dropped`);
    assert.equal(intent.taxReverseAttempts, CAP, `${mode}: the attempts are counted`);
    assert.equal(w.state.reverseAnswers, CAP, `${mode}: no ${CAP + 1}th reverse attempt`);
    assert.deepEqual(balances(w), { corp: 1e6 - 501, member: 0 }, `${mode}: every retry was a no-op on both wallets`);

    const settled = balances(w);
    assert.equal(await w.reprocessor.abandon(CORP), false, `${mode}: a parked intent is still kept`);
    assert.equal(w.state.reverseAnswers, CAP, `${mode}: a parked intent makes no new reverse attempt`);
    assert.deepEqual(balances(w), settled, `${mode}: no ISK moved after parking`);
    const parks = parkedLines(w);
    assert.equal(parks.length, 1, `${mode}: one loud WARN (${JSON.stringify(parks)})`);
    assert.ok(parks[0].includes(`corp=${CORP}`) && parks[0].includes(intent.taxKey), `${mode}: the WARN names corp and key`);
  }
});

test("R2: a transient reverse error that clears before the cap reverses, nothing parked, ISK exact", async () => {
  const w = world();
  w.state.reverseMode = "idem";
  await begin(w);
  assert.equal(await w.reprocessor.abandon(CORP), false, "first retryable answer keeps the intent");
  assert.equal(await w.reprocessor.abandon(CORP), false, "second retryable answer keeps the intent");
  assert.notEqual(w.reprocessor.pending(CORP), null, "still kept below the cap");
  w.state.reverseMode = "ok";
  assert.notEqual(await w.reprocessor.abandon(CORP), false, "the reversal lands");
  assert.equal(w.reprocessor.pending(CORP), null, "the intent is cleared, not parked");
  assert.equal(w.state.reverseAnswers, 3, "three reverse attempts, not five");
  assert.deepEqual(balances(w), { corp: 1e6, member: 0 }, "the corp has its ISK back, the member keeps none");
  assert.equal(parkedLines(w).length, 0, "nothing was parked");
});

test("R3: a restart with a parked intent stays parked, makes no reverse attempt, moves no ISK", async () => {
  const w = world();
  w.state.reverseMode = "idem";
  await begin(w);
  for (let pass = 0; pass < CAP; pass += 1) await w.reprocessor.abandon(CORP);
  assert.equal(w.reprocessor.pending(CORP).taxReverseParked, true, "parked before the restart");
  assert.equal(w.state.reverseAnswers, CAP);
  const settled = balances(w);

  const restarted = w.make(); // a fresh process: the intent comes back from the repo
  assert.equal(restarted.pending(CORP).taxReverseParked, true, "the parked intent survived the restart");
  assert.equal(await restarted.abandon(CORP), false, "a restarted pass keeps it");
  assert.equal(w.state.reverseAnswers, CAP, "the restarted process makes no reverse attempt");
  assert.deepEqual(balances(w), settled, "no ISK moved across the restart");
  assert.equal(parkedLines(w).length, 1, "no second park WARN after the restart");
  assert.equal(await restarted.abandon(CORP), false);
  assert.equal(w.state.reverseAnswers, CAP, "still no attempt on the next pass");
});

// The blueprint-fund side of R31 N3: the settle line's "before the restart"
// must only describe a row an earlier process left.
function fundWorld() {
  const wallets = { 1000: 500 * M, 1001: 0 };
  const state = { now: 10 * HOUR, mode: "ok", transfers: [] };
  const rows = {};
  const repo = {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : {} }),
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
  const apply = (from, to, amount) => {
    wallets[from] -= amount;
    wallets[to] += amount;
  };
  const warnings = [];
  const make = () => createBlueprintFund({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: 1 } : null),
    corpWallet: {
      getBalance: (corp, key) => wallets[key] || 0,
      transfer: async (corp, from, to, amount) => {
        state.transfers.push([from, to, amount]);
        // An error thrown after the batch may have committed: unsure, pending kept.
        if (state.mode === "throw-lost") throw new Error("FLUSH_ERROR");
        apply(from, to, amount);
        return { success: true };
      },
    },
    floorOf: () => 0,
    blueprintsToBuy: () => ({ items: [{ blueprintTypeID: 1500, name: "Plate Blueprint", price: 100 * M, goals: [] }], total: 100 * M }),
    repo,
    now: () => state.now,
    defaultReserve: 0,
    fillShare: 1,
    fillIntervalMs: HOUR,
    log: { warn: (line) => warnings.push(String(line)), info() {} },
  });
  return { wallets, state, repo, warnings, make };
}

test("R4: the fund settle line says 'before the restart' only on the restart path", async () => {
  // Same process: the wallet threw, nothing committed, the grace passes on a later tick.
  const same = fundWorld();
  same.state.mode = "throw-lost";
  const sameFund = same.make();
  assert.equal(await sameFund.tick(CORP), null);
  assert.ok(same.repo.rows[`/blueprintFund/${CORP}/pending`], "pending kept after the unsure answer");
  same.state.mode = "ok";
  same.state.now += 200_000; // past UNSURE_GRACE_MS (120 s), inside the fill hour
  await sameFund.tick(CORP);
  const sameSettle = same.warnings.filter((line) => line.includes("was not made"));
  assert.equal(sameSettle.length, 1, `one same-process settle line (${JSON.stringify(same.warnings)})`);
  assert.ok(!sameSettle[0].includes("before the restart"), "an unsure answer from this run is not called a restart");

  // Restart: the row was written by the earlier process, which then died.
  const restarted = fundWorld();
  restarted.state.mode = "throw-lost";
  await restarted.make().tick(CORP);
  assert.ok(restarted.repo.rows[`/blueprintFund/${CORP}/pending`], "pending kept for the restart");
  restarted.state.mode = "ok";
  restarted.state.now += 200_000;
  const fresh = restarted.make(); // the restarted process
  await fresh.tick(CORP);
  const restartSettle = restarted.warnings.filter((line) => line.includes("was not made"));
  assert.equal(restartSettle.length, 1, `one restart settle line (${JSON.stringify(restarted.warnings)})`);
  assert.ok(restartSettle[0].includes("before the restart"), "a row an earlier process left is a restart");
});

test("R5: ten transient reverse answers (busy/timedOut/uncertain) never park; the reverse lands when the wallet answers ok, ISK exact", async () => {
  const w = world();
  await begin(w);
  assert.deepEqual(balances(w), { corp: 1e6 - 501, member: 501 }, "the corp funded the member");
  const modes = ["busy", "timedOut", "uncertain"];
  for (let pass = 0; pass < 10; pass += 1) {
    w.state.reverseMode = modes[pass % modes.length];
    assert.equal(await w.reprocessor.abandon(CORP), false, `pass ${pass + 1}: a transient answer keeps the intent`);
    const intent = w.reprocessor.pending(CORP);
    assert.notEqual(intent, null, `pass ${pass + 1}: the intent is kept, not parked`);
    assert.notEqual(intent.taxReverseParked, true, `pass ${pass + 1}: a transient answer never parks the intent`);
    assert.ok(!(Number(intent.taxReverseAttempts) >= CAP), `pass ${pass + 1}: transient answers are not counted toward the cap`);
  }
  assert.equal(w.state.reverseAnswers, 10, "ten reverse attempts, one per pass");
  assert.deepEqual(balances(w), { corp: 1e6 - 501, member: 0 }, "the member leg moved once, the corp credit never landed");
  w.state.reverseMode = "ok";
  assert.notEqual(await w.reprocessor.abandon(CORP), false, "the reverse lands once the wallet answers ok");
  assert.equal(w.reprocessor.pending(CORP), null, "the intent is cleared, not parked");
  assert.equal(w.state.reverseAnswers, 11, "one more attempt on the pass that answered ok");
  assert.deepEqual(balances(w), { corp: 1e6, member: 0 }, "ISK exact: the corp has its tax back, the member keeps none");
  assert.equal(parkedLines(w).length, 0, "nothing was parked");
});

test("R6: with the real ledger and queue, a parked intent lets its member go, reconcile never re-claims it, and the next run starts", async () => {
  const parked = {
    forJob: JOB.key, memberID: MEMBER, itemIDs: [21], locationID: LOCATION.inventoryLocationID, stationID: STATION,
    holdRef: HOLD, taxKey: "reprocess-tax:98000001:900", taxISK: 501, startedAtMs: 900, taxFunded: true,
    taxReverseAttempts: CAP, taxReverseParked: true,
  };
  const w = workerWorld(parked);
  const setupClaims = w.claims.length;
  // Pass 1: the worker lets the parked intent's member go (the release moves no ISK).
  await w.worker.tick(CORP);
  assert.equal(w.ledger.isFree(CORP, MEMBER), true, "the parked intent's hold is let go");
  // Pass 2: the REAL reconcile must not claim the member back for the parked
  // intent (active() does not report it), so the member stays free.
  await w.worker.tick(CORP);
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

test("R7: the parked WARN prints the stored receipt result and never says the credit has not landed", async () => {
  // The receipt under the poisoned key holds a refusal: the credit is not known
  // to have landed, and the WARN says which receipt result it read.
  const w = world();
  w.state.reverseMode = "idem";
  await begin(w);
  const key = w.reprocessor.pending(CORP).taxKey;
  w.state.receipts[`${key}:reverse`] = {
    commandID: `${key}:reverse`,
    result: { success: false, errorMsg: "REPROCESSING_OFFLINE" },
  };
  for (let pass = 0; pass < CAP; pass += 1) await w.reprocessor.abandon(CORP);
  assert.equal(w.reprocessor.pending(CORP).taxReverseParked, true, "parked at the cap");
  const parks = parkedLines(w);
  assert.equal(parks.length, 1, `one park WARN (${JSON.stringify(w.warnings)})`);
  const line = parks[0];
  assert.match(line, new RegExp(`member ${MEMBER} debited 501 ISK`), "the WARN names the member leg that moved and its amount");
  assert.match(line, /not known to have landed/, "the WARN does not assert the credit failed");
  assert.ok(!/has not landed/.test(line), "the old 'has not landed' claim is gone");
  assert.match(line, /stored receipt result is .*"errorMsg":"REPROCESSING_OFFLINE"/, "the stored receipt result is printed");
  assert.ok(!/no ISK is moved/.test(line), "the WARN never claims no ISK moved when the member leg did");
  assert.match(line, /replay the reverse under .*:reverse/, "the settle hint is a same-key replay");
  assert.match(line, /never credit it under a new key/, "no blind re-credit is invited");

  // The receipt under the poisoned key holds a success: the credit landed, so
  // the WARN says so and never calls it not landed.
  const s = world();
  s.state.reverseMode = "fingerprint";
  await begin(s);
  const other = s.reprocessor.pending(CORP).taxKey;
  s.state.receipts[`${other}:reverse`] = {
    commandID: `${other}:reverse`,
    result: { success: true, amount: 501 },
  };
  for (let pass = 0; pass < CAP; pass += 1) await s.reprocessor.abandon(CORP);
  assert.equal(s.reprocessor.pending(CORP).taxReverseParked, true, "parked at the cap");
  const successParks = parkedLines(s);
  assert.equal(successParks.length, 1, `one park WARN (${JSON.stringify(s.warnings)})`);
  assert.match(successParks[0], /recorded as landed by its stored receipt/, "a stored success is reported as landed");
  assert.match(successParks[0], /"success":true/, "the stored success result is printed");
  assert.ok(!/has not landed|not known to have landed/.test(successParks[0]), "a stored success is never called not landed");
});

test("R8: two parks in one corp keep two settle records, and an old per-corp record is left readable", async () => {
  const w = world();
  w.state.reverseMode = "idem";
  // A settle record an older build wrote at the per-corp path: it stays as it is.
  const legacy = {
    forJob: "fu2/old#0", memberID: MEMBER, itemIDs: [21], taxKey: "reprocess-tax:98000001:700",
    taxISK: 40, taxReverseAttempts: CAP, taxReverseParked: true,
  };
  w.repo.write("playerCorpPlanning", `/reprocessingSettle/${CORP}`, legacy);
  await begin(w);
  const key1 = w.reprocessor.pending(CORP).taxKey;
  for (let pass = 0; pass < CAP; pass += 1) await w.reprocessor.abandon(CORP);
  assert.equal(w.reprocessor.pending(CORP).taxReverseParked, true, "the first intent is parked");
  await begin(w); // a new run moves the first park aside and starts
  const key2 = w.reprocessor.pending(CORP).taxKey;
  assert.notEqual(key2, key1, "the next run has its own tax key");
  for (let pass = 0; pass < CAP; pass += 1) await w.reprocessor.abandon(CORP);
  assert.equal(w.reprocessor.pending(CORP).taxReverseParked, true, "the second intent is parked");
  await begin(w); // a third run moves the second park aside too
  const settlePaths = Object.keys(w.repo.rows).filter((path) => path.startsWith(`/reprocessingSettle/${CORP}/`));
  assert.equal(settlePaths.length, 2, `two settle records, one per park (${JSON.stringify(settlePaths)})`);
  assert.deepEqual(settlePaths.map((path) => w.repo.rows[path].taxKey).sort(), [key1, key2].sort(),
    "each record is keyed by its park's tax key");
  assert.equal(w.repo.rows[`/reprocessingSettle/${CORP}`].taxKey, legacy.taxKey,
    "the old per-corp record is still readable");
});
