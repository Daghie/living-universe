"use strict";

// Port 261130.2 P17 crash rows (Opus final F-A): the installed 261126.2 build
// handed a money saga's pending row to the persistence worker before the wallet
// moved (flushTableAsync); stock 261130.2 lost those handoffs, so the row only
// reaches disk on the 2 s debounce. A hard kill inside that window charges the
// buyer and loses the pending row: restart reconcile finds nothing.
//
// Each row runs the real saga in a child process on an attested scratch store
// with the production world owner role, SIGKILLs the process the instant the
// payment leg has succeeded (kill rights) or the saga has returned (bills,
// office rental), and a fresh process must load the saga row back from disk.
// Without the restored handoff the row is memory-only and the verify stage
// exits 2; with it the row is present. This file doubles as its own worker:
// `node portP17MoneySagaCrash.test.js <stage>` are the child stages.

require("./helpers/testEnv")();

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const stage = process.argv[2];

const BUYER = 980000017001;
const SELLER = 980000017002;
const TARGET = 980000017003;
const CREDITOR = 980000017004;
const FOUNDER = 980000017005;
const STATION = 60003760; // Jita IV-4 Caldari Navy Assembly Plant (the rented office)
const HQ_STATION = 60000361; // Jita IV - Moon 6 - Ytiri Storage (the corporation HQ)
const KILLRIGHT_PRICE = 5_000_000;
const BILL_AMOUNT = 2_500_000;
const RENTAL_COST = 1_000_000;

const LIVE_DATA_DIR = path.join(__dirname, "..", "..", "_local", "gameStore", "data");
// The office saga resolves the station through worldData; the scratch store is
// empty, so the static tables it reads have to be linked in like referenceData does.
const STATIC_TABLES = ["npcOwnerDirectory", "stations", "stationTypes", "solarSystems", "itemTypes"];

function requireStore() {
  return require("../src/gameStore");
}

function seedCharacter(characterState, id, balance, name) {
  const write = characterState.writeCharacterRecord(id, {
    characterID: id,
    characterName: name,
    corporationID: 1000009,
    homeStationID: STATION,
    cloneStationID: STATION,
    securityStatus: 0,
    securityRating: 0,
    balance,
    implants: [],
    boosters: [],
  });
  if (!write || write.success !== true) {
    throw new Error(`character seed ${id} failed: ${JSON.stringify(write)}`);
  }
}

function mustFlush(database, table) {
  const flush = database.flushTableSync(table);
  if (!flush || flush.success !== true) {
    throw new Error(`seed flush of ${table} failed: ${JSON.stringify(flush)}`);
  }
}

// ── kill-right stage ────────────────────────────────────────────────────────
async function killrightAck() {
  const database = requireStore();
  const characterState = require("../src/services/character/characterState");
  database.ensureTable("characters");
  seedCharacter(characterState, BUYER, 100_000_000, "P17 buyer");
  seedCharacter(characterState, SELLER, 0, "P17 seller");
  mustFlush(database, "characters");

  const killRightState = require("../src/services/bounty/killRightState");
  const created = killRightState.createKillRight({ fromID: SELLER, toID: TARGET });
  if (!created.success) throw new Error(`createKillRight: ${created.errorMsg}`);
  const sold = killRightState.sellKillRight(created.data.killRightID, SELLER, KILLRIGHT_PRICE);
  if (!sold.success) throw new Error(`sellKillRight: ${sold.errorMsg}`);
  mustFlush(database, "killRights");
  const prepared = killRightState._testing.prepareKillRightPurchase(
    created.data.killRightID, BUYER, [SELLER], KILLRIGHT_PRICE);
  if (!prepared.success) throw new Error(`prepareKillRightPurchase: ${prepared.errorMsg}`);
  console.log("PREPARED " + JSON.stringify({
    killRightID: created.data.killRightID,
    purchaseID: prepared.data.purchaseID,
  }));

  // The wallet leg is the money boundary: the transfer has committed when the
  // promise resolves, and the checkpoint/finalize writes (and their debounce)
  // have not run yet. Killing inside this window is exactly F-A's crash.
  const walletState = require("../src/services/account/walletState");
  const realTransfer = walletState.transferCharacterBalanceAsync;
  walletState.transferCharacterBalanceAsync = async (...args) => {
    const result = await realTransfer(...args);
    if (!result || result.success !== true) {
      console.log("PAYMENT-FAILED " + JSON.stringify({ errorMsg: result && result.errorMsg }));
      process.exit(5);
    }
    console.log("PAYMENT-COMMITTED " + String(result.amount));
    process.kill(process.pid, "SIGKILL");
    return new Promise(() => {});
  };
  const settled = await killRightState.settlePendingKillRightPurchase(prepared.data.purchaseID);
  console.log("SETTLED-UNEXPECTED " + JSON.stringify({ success: settled && settled.success }));
  process.exit(6);
}

function killrightVerify(purchaseID) {
  const killRightState = require("../src/services/bounty/killRightState");
  const state = killRightState.readState();
  const purchase = state.purchases[String(purchaseID)] || null;
  const right = purchase ? state.rights[String(purchase.killRightID)] || null : null;
  const evidence = {
    purchasePresent: Boolean(purchase),
    killRightID: purchase ? purchase.killRightID : null,
    paymentApplied: Boolean(purchase && purchase.paymentApplied),
    rightPendingPurchaseID: right ? right.pendingPurchaseID : null,
  };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  if (!evidence.purchasePresent) {
    console.log("MISSING pending kill-right purchase row after reload");
    process.exit(2);
  }
  if (!right || Number(right.pendingPurchaseID) !== Number(purchaseID)) {
    console.log("MISSING kill-right pending-purchase marker after reload");
    process.exit(2);
  }
  console.log("VERIFY-OK");
}

// ── bill stage ──────────────────────────────────────────────────────────────
async function billAck() {
  const database = requireStore();
  const characterState = require("../src/services/character/characterState");
  database.ensureTable("characters");
  seedCharacter(characterState, BUYER, 100_000_000, "P17 bill payer");
  seedCharacter(characterState, CREDITOR, 0, "P17 bill creditor");
  mustFlush(database, "characters");

  const bills = require("../src/services/account/billRuntimeState");
  const bill = bills.createBill({
    billTypeID: bills.BILL_TYPE_MARKET_FINE,
    amount: BILL_AMOUNT,
    debtorID: BUYER,
    creditorID: CREDITOR,
    emitBillReceived: false,
    creationKey: "port-p17-crash-bill",
  });
  if (!bill) throw new Error("createBill returned null");
  mustFlush(database, "corporationBills");

  const paid = await bills.payBillFromCharacter(bill.billID, BUYER);
  if (!paid || paid.success !== true) {
    console.log("PAYMENT-FAILED " + JSON.stringify({ errorMsg: paid && paid.errorMsg }));
    process.exit(5);
  }
  console.log("PAID " + JSON.stringify({ billID: bill.billID, success: true }));
  process.kill(process.pid, "SIGKILL");
  process.exit(6);
}

function billVerify(billID) {
  const bills = require("../src/services/account/billRuntimeState");
  const bill = bills.getBillRecord(Number(billID));
  const saga = bill && bill.paymentSaga;
  const evidence = {
    present: Boolean(bill),
    paid: Boolean(bill && bill.paid),
    paymentSaga: saga ? saga.paymentID : null,
    debitApplied: Boolean(saga && saga.debitApplied),
  };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  if (!evidence.present) {
    console.log("MISSING bill row after reload");
    process.exit(2);
  }
  // The row the restart needs is the pending payment saga: from it the settle
  // path resumes with the idempotent debit/credit commands. The final paid flag
  // may legitimately lag one worker batch (a later handoff coalesces with an
  // in-flight one), so either durable form proves the payment is recoverable.
  if (!evidence.paid && !evidence.paymentSaga) {
    console.log("MISSING pending bill payment row after reload");
    process.exit(2);
  }
  console.log("VERIFY-OK");
}

// ── office rental stage ─────────────────────────────────────────────────────
async function officeAck() {
  const database = requireStore();
  const characterState = require("../src/services/character/characterState");
  database.ensureTable("characters");
  seedCharacter(characterState, FOUNDER, 0, "P17 founder");
  mustFlush(database, "characters");

  const corpRuntime = require("../src/services/corporation/corporationRuntimeState");
  const created = corpRuntime.createCorporationWithRuntime(FOUNDER, {
    name: "P17 Office Corp",
    tickerName: "P17O",
    stationID: HQ_STATION,
  });
  if (!created.success) throw new Error(`createCorporationWithRuntime: ${created.errorMsg}`);
  const corporationID = created.data.corporationID;

  const corpWallet = require("../src/services/corporation/corpWalletState");
  const seeded = await corpWallet.adjustCorporationWalletDivisionBalanceAsync(
    corporationID,
    corpWallet.CORPORATION_WALLET_KEY_START,
    5_000_000,
    { description: "P17 office seed" },
    { commandID: "port-p17-office-seed", idempotencyKey: "port-p17-office-seed", source: "port-p17-seed" },
  );
  if (!seeded || seeded.success !== true) {
    throw new Error(`corp wallet seed: ${JSON.stringify(seeded && seeded.errorMsg)}`);
  }
  for (const table of ["corporationRuntime", "corporations", "characters"]) {
    mustFlush(database, table);
  }

  const officeState = require("../src/services/corporation/officeRentalSettlementState");
  const prepared = officeState._testing.prepareOfficeRental({
    corporationID,
    stationID: STATION,
    rentalCost: RENTAL_COST,
  });
  if (!prepared.success) throw new Error(`prepareOfficeRental: ${prepared.errorMsg}`);
  if (prepared.alreadyRented || !prepared.data || !prepared.data.operationID) {
    throw new Error(`prepareOfficeRental did not start a settlement: ${JSON.stringify(prepared)}`);
  }
  console.log("PREPARED " + JSON.stringify({
    corporationID,
    operationID: prepared.data.operationID,
  }));

  const settled = await officeState.settlePendingOfficeRental(corporationID, prepared.data.operationID);
  if (!settled || settled.success !== true) {
    console.log("PAYMENT-FAILED " + JSON.stringify({ errorMsg: settled && settled.errorMsg }));
    process.exit(5);
  }
  console.log("PAID " + JSON.stringify({ corporationID, operationID: prepared.data.operationID }));
  process.kill(process.pid, "SIGKILL");
  process.exit(6);
}

function officeVerify(corporationID, operationID) {
  const corpRuntime = require("../src/services/corporation/corporationRuntimeState");
  const runtime = corpRuntime.getCorporationRuntime(Number(corporationID));
  const offices = Object.values((runtime && runtime.offices) || {});
  const applied = offices.some((office) => Number(office && office.stationID) === STATION);
  const pending = Boolean(
    runtime &&
    runtime.officeRentalSettlements &&
    runtime.officeRentalSettlements[String(operationID)],
  );
  const evidence = { officeApplied: applied, settlementStillPending: pending, offices: offices.length };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  // The restart needs one of the two saga forms: the pending settlement (resume
  // the idempotent debit/credit/apply steps) or the finalized office. As with
  // bills, the newest handoff can coalesce into an in-flight batch, so the
  // durable row may be an earlier step; either form proves the payment is
  // recoverable, and neither is what the base tree leaves behind.
  if (!pending && !applied) {
    console.log("MISSING office rental settlement row after reload");
    process.exit(2);
  }
  console.log("VERIFY-OK");
}

// ── child dispatch ──────────────────────────────────────────────────────────
async function runChildStage() {
  if (stage === "killright-ack") return killrightAck();
  if (stage === "killright-verify") return killrightVerify(process.argv[3]);
  if (stage === "bill-ack") return billAck();
  if (stage === "bill-verify") return billVerify(process.argv[3]);
  if (stage === "office-ack") return officeAck();
  if (stage === "office-verify") return officeVerify(process.argv[3], process.argv[4]);
  throw new Error(`unknown stage ${stage}`);
}

if (stage) {
  runChildStage().then(() => {
    // The ack stages always end in SIGKILL; a verify stage that gets here
    // without printing VERIFY-OK has failed.
    process.exit(0);
  }).catch((error) => {
    console.error(error && error.stack || String(error));
    process.exit(7);
  });
} else {
  const test = require("node:test");
  const assert = require("node:assert/strict");
  const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
  const { stoppedByHardKill } = require("./helpers/hardKill");
  const SELF = path.join(__dirname, "portP17MoneySagaCrash.test.js");

  function makeStore(t, label) {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), `portp17-${label}-`));
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({
      schemaVersion: 1,
      kind: "evejs-test-store",
      createdBy: "server/tests/helpers/isolatedGameStore.js",
      storeRoot: root,
      dataDir,
      createdAtMs: Date.now(),
      pid: process.pid,
    }, null, 2));
    for (const table of STATIC_TABLES) {
      const from = path.join(LIVE_DATA_DIR, table);
      const to = path.join(dataDir, table);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.symlinkSync(from, to);
    }
    t.after(() => {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    });
    return root;
  }

  function runStage(root, ...args) {
    const env = {
      ...process.env,
      EVEJS_TEST_STORE_ISOLATED: "1",
      EVEJS_TEST_STORE_ROOT: root,
      EVEJS_GAMESTORE_DATA_DIR: path.join(root, "data"),
      EVEJS_GAMESTORE_OWNER_ROLE: "world",
      // A production owner holds a 120 s lease; the verify process must take
      // the store over after the hard kill without waiting that long.
      EVEJS_PERSISTENCE_OWNER_LEASE_MS: "3000",
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    return spawnSync(process.execPath, ["--max-old-space-size=768", SELF, ...args], {
      env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024,
    });
  }

  function expectKilled(stageResult, marker, label) {
    process.stdout.write(`P17-${label} exit=${stageResult.status} signal=${stageResult.signal}\n${stageResult.stdout || ""}`);
    if (stageResult.stderr) process.stderr.write(stageResult.stderr);
    assert.equal(stageResult.error, undefined);
    assert.ok(stoppedByHardKill(stageResult, marker),
      `the ${label} stage must be SIGKILLed after ${marker}\n${stageResult.stdout}\n${stageResult.stderr}`);
    assert.ok(!/VERIFY-OK/.test(stageResult.stdout));
  }

  function expectVerified(stageResult, label) {
    process.stdout.write(`P17-${label} exit=${stageResult.status}\n${stageResult.stdout || ""}`);
    if (stageResult.stderr) process.stderr.write(stageResult.stderr);
    assert.equal(stageResult.error, undefined);
    assert.equal(stageResult.status, 0, `a fresh process must find the ${label} row on disk`);
    assert.match(stageResult.stdout, /VERIFY-OK/);
  }

  const hasStaticTables = STATIC_TABLES.every((table) => fs.existsSync(path.join(LIVE_DATA_DIR, table)));
  const skipReason = `no generated static data at ${LIVE_DATA_DIR}`;

  test("a kill-right purchase charged before the debounce survives SIGKILL with its pending row on disk",
    { skip: hasStaticTables ? false : skipReason }, (t) => {
      const root = makeStore(t, "killright");
      const ack = runStage(root, "killright-ack");
      expectKilled(ack, "PAYMENT-COMMITTED", "KILLRIGHT-ACK");
      const prepared = /PREPARED (\{[^\n]*\})/.exec(ack.stdout || "");
      assert.ok(prepared, "the ack stage must print the prepared purchase");
      const purchaseID = JSON.parse(prepared[1]).purchaseID;
      const verify = runStage(root, "killright-verify", String(purchaseID));
      expectVerified(verify, "KILLRIGHT-VERIFY");
    });

  test("a bill paid before the debounce survives SIGKILL with its paid row on disk",
    { skip: hasStaticTables ? false : skipReason }, (t) => {
      const root = makeStore(t, "bill");
      const ack = runStage(root, "bill-ack");
      expectKilled(ack, "PAID", "BILL-ACK");
      const paid = /PAID (\{[^\n]*\})/.exec(ack.stdout || "");
      assert.ok(paid, "the ack stage must print the paid bill");
      const billID = JSON.parse(paid[1]).billID;
      const verify = runStage(root, "bill-verify", String(billID));
      expectVerified(verify, "BILL-VERIFY");
    });

  test("an office rental charged before the debounce survives SIGKILL with its settlement row on disk",
    { skip: hasStaticTables ? false : skipReason }, (t) => {
      const root = makeStore(t, "office");
      const ack = runStage(root, "office-ack");
      expectKilled(ack, "PAID", "OFFICE-ACK");
      const prepared = /PREPARED (\{[^\n]*\})/.exec(ack.stdout || "");
      assert.ok(prepared, "the ack stage must print the prepared settlement");
      const { corporationID, operationID } = JSON.parse(prepared[1]);
      const verify = runStage(root, "office-verify", String(corporationID), String(operationID));
      expectVerified(verify, "OFFICE-VERIFY");
    });
}
