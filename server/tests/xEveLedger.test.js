"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  createMemoryRepository,
  createStateStore,
} = require(path.join(__dirname, "../src/services/xEve/xEveState"));
const {
  CURRENCY,
  LEDGER_SCHEMA_VERSION,
  SYSTEM_ACCOUNTS,
  SYSTEM_ACCOUNT_DEFINITIONS,
  XEveLedgerError,
  createLedger,
  fingerprint,
  normalizeCents,
  validateMoneySupplyChange,
  validateSystemBoundaryPostings,
} = require(path.join(__dirname, "../src/services/xEve/xEveLedger"));

// WHY THIS RUNS IN THE FAST LANE.
//
// xEveLedger.js requires only node's crypto and xEveState. It reaches the real
// database exactly once, through getDefaultStateStore(), and only when
// createLedger is called with no stateStore. Passing one in -- built over
// xEveState's own exported createMemoryRepository -- makes the whole ledger
// hermetic: no SQLite, no disk, no world load. The clock is injected too, so
// every timestamp below is a constant.
//
// getDefaultStateStore() is deliberately never called here.
//
// Four of the exports are pure and need no ledger at all: normalizeCents,
// fingerprint, and the two double-entry invariants. Those come first, because
// they are the rules the rest of the module is built on. ISK is held as integer
// cents in decimal STRINGS and summed as BigInt precisely so that no balance is
// ever a float; normalizeCents is the gate that keeps a float from getting in.

const FIXED_NOW_MS = 1_700_000_000_000;

function ledgerFixture() {
  const repo = createMemoryRepository();
  const stateStore = createStateStore({ repo });
  const ledger = createLedger({ stateStore, clock: () => FIXED_NOW_MS });
  return { repo, stateStore, ledger };
}

function transaction(kind, postings) {
  return { kind, postings };
}

// ---------------------------------------------------------------------------
// The pure exports.
// ---------------------------------------------------------------------------

test("the ledger's currency and schema version are the ones it stamps on records", () => {
  assert.equal(CURRENCY, "ISK");
  assert.equal(LEDGER_SCHEMA_VERSION, 1);
});

test("the three system accounts are the only declared money-supply boundaries", () => {
  assert.deepEqual(Object.values(SYSTEM_ACCOUNTS).sort(), [
    "system:external-issuance",
    "system:external-retirement",
    "system:opening-equity",
  ]);
  // None of them counts toward the tracked supply, and all of them may go
  // negative -- they are the outside of the closed system, not part of it.
  for (const definition of SYSTEM_ACCOUNT_DEFINITIONS) {
    assert.equal(definition.countsTowardMoneySupply, false, definition.accountID);
    assert.equal(definition.allowNegative, true, definition.accountID);
    assert.equal(definition.ownerType, "system");
  }
  assert.ok(Object.isFrozen(SYSTEM_ACCOUNT_DEFINITIONS));
});

test("normalizeCents accepts integer cents as decimal strings, numbers and bigints", () => {
  assert.equal(normalizeCents("1234"), "1234");
  assert.equal(normalizeCents(1234), "1234");
  assert.equal(normalizeCents(1234n), "1234");
  assert.equal(normalizeCents("  1234  "), "1234", "surrounding whitespace is trimmed");
  assert.equal(normalizeCents("0"), "0");
});

test("normalizeCents keeps negative amounts, and collapses negative zero", () => {
  assert.equal(normalizeCents("-1234"), "-1234");
  assert.equal(normalizeCents(-1234), "-1234");
  assert.equal(normalizeCents("-0"), "0");
});

test("normalizeCents preserves amounts past the safe integer range exactly", () => {
  // This is why amounts are strings and not numbers. 9007199254740993 is not
  // representable as a double; through Number it would come back one cent short.
  assert.equal(normalizeCents("9007199254740993"), "9007199254740993");
  assert.equal(normalizeCents("-9007199254740993"), "-9007199254740993");
});

test("normalizeCents refuses anything that is not an exact integer of cents", () => {
  // It does NOT round. A fractional value means the caller has already done
  // float arithmetic on money somewhere upstream, and rounding it here would
  // hide that rather than surface it.
  for (const rejected of [
    "1.5", "1.0", 1.5, "1e3", 1e21, "0x10", "007", "+7", "", "  ", null, undefined,
    Number.NaN, Infinity, "twelve", "1,234",
  ]) {
    assert.throws(
      () => normalizeCents(rejected),
      (error) => error instanceof XEveLedgerError &&
        error.code === "X_EVE_AMOUNT_INVALID",
      `${String(rejected)} should have been refused`,
    );
  }
});

test("normalizeCents reports the caller's own error code when given one", () => {
  assert.throws(
    () => normalizeCents("1.5", "X_EVE_OPENING_AMOUNT_INVALID"),
    (error) => error.code === "X_EVE_OPENING_AMOUNT_INVALID",
  );
});

test("a fingerprint is stable across key order, at every level of nesting", () => {
  // Replay protection compares fingerprints of request payloads. If key order
  // mattered, the same request re-sent by a different serialiser would look
  // like a conflicting one and be rejected as a duplicate-ID collision.
  assert.equal(
    fingerprint({ a: 1, b: { c: 2, d: 3 } }),
    fingerprint({ b: { d: 3, c: 2 }, a: 1 }),
  );
  assert.match(fingerprint({ a: 1 }), /^[0-9a-f]{64}$/);
});

test("a fingerprint changes when any value changes", () => {
  const base = fingerprint({ amountCents: "100", accountID: "corp:alpha" });
  assert.notEqual(base, fingerprint({ amountCents: "101", accountID: "corp:alpha" }));
  assert.notEqual(base, fingerprint({ amountCents: "100", accountID: "corp:beta" }));
  assert.notEqual(base, fingerprint({ amountCents: 100, accountID: "corp:alpha" }),
    "a string amount and a numeric one are different requests");
});

test("a fingerprint respects array order, because posting order is part of the request", () => {
  assert.notEqual(
    fingerprint([{ accountID: "a" }, { accountID: "b" }]),
    fingerprint([{ accountID: "b" }, { accountID: "a" }]),
  );
});

test("an ordinary transfer touching no boundary account is allowed", () => {
  assert.equal(validateSystemBoundaryPostings(transaction("transfer", [
    { accountID: "corp:alpha", amountCents: "-100" },
    { accountID: "corp:beta", amountCents: "100" },
  ])), undefined);
});

test("a transaction that claims to create or destroy ISK must name a boundary", () => {
  for (const kind of ["opening_balance", "issuance", "retirement"]) {
    assert.throws(
      () => validateSystemBoundaryPostings(transaction(kind, [
        { accountID: "corp:alpha", amountCents: "-100" },
        { accountID: "corp:beta", amountCents: "100" },
      ])),
      (error) => error instanceof XEveLedgerError &&
        error.code === "X_EVE_REQUIRED_BOUNDARY_MISSING",
      kind,
    );
  }
});

test("one transaction may not straddle two boundaries", () => {
  assert.throws(
    () => validateSystemBoundaryPostings(transaction("issuance", [
      { accountID: SYSTEM_ACCOUNTS.EXTERNAL_ISSUANCE, amountCents: "-100" },
      { accountID: SYSTEM_ACCOUNTS.EXTERNAL_RETIREMENT, amountCents: "100" },
    ])),
    (error) => error.code === "X_EVE_MULTIPLE_BOUNDARIES_FORBIDDEN",
  );
});

test("a boundary account may only be used by the transaction kind that owns it", () => {
  // Otherwise an ordinary transfer could quietly print ISK by posting against
  // the issuance boundary, and the transaction would still sum to zero.
  assert.throws(
    () => validateSystemBoundaryPostings(transaction("transfer", [
      { accountID: SYSTEM_ACCOUNTS.EXTERNAL_ISSUANCE, amountCents: "-100" },
      { accountID: "corp:alpha", amountCents: "100" },
    ])),
    (error) => error.code === "X_EVE_BOUNDARY_KIND_FORBIDDEN" &&
      /may only be used by issuance transactions/.test(error.message),
  );
  assert.throws(
    () => validateSystemBoundaryPostings(transaction("issuance", [
      { accountID: SYSTEM_ACCOUNTS.OPENING_EQUITY, amountCents: "-100" },
      { accountID: "corp:alpha", amountCents: "100" },
    ])),
    (error) => error.code === "X_EVE_BOUNDARY_KIND_FORBIDDEN",
  );
});

test("issuance and opening boundaries may only be credited, retirement only debited", () => {
  // The sign is the direction of the boundary. Reversing it would let an
  // "issuance" destroy ISK, or a "retirement" mint it, under an honest name.
  for (const accountID of [SYSTEM_ACCOUNTS.OPENING_EQUITY, SYSTEM_ACCOUNTS.EXTERNAL_ISSUANCE]) {
    const kind = accountID === SYSTEM_ACCOUNTS.OPENING_EQUITY ? "opening_balance" : "issuance";
    assert.equal(validateSystemBoundaryPostings(transaction(kind, [
      { accountID, amountCents: "-100" },
      { accountID: "corp:alpha", amountCents: "100" },
    ])), undefined);
    assert.throws(
      () => validateSystemBoundaryPostings(transaction(kind, [
        { accountID, amountCents: "100" },
        { accountID: "corp:alpha", amountCents: "-100" },
      ])),
      (error) => error.code === "X_EVE_BOUNDARY_DIRECTION_FORBIDDEN",
      accountID,
    );
  }

  assert.equal(validateSystemBoundaryPostings(transaction("retirement", [
    { accountID: SYSTEM_ACCOUNTS.EXTERNAL_RETIREMENT, amountCents: "100" },
    { accountID: "corp:alpha", amountCents: "-100" },
  ])), undefined);
  assert.throws(
    () => validateSystemBoundaryPostings(transaction("retirement", [
      { accountID: SYSTEM_ACCOUNTS.EXTERNAL_RETIREMENT, amountCents: "-100" },
      { accountID: "corp:alpha", amountCents: "100" },
    ])),
    (error) => error.code === "X_EVE_BOUNDARY_DIRECTION_FORBIDDEN",
  );
});

test("an ordinary transfer may not change the tracked ISK supply by a single cent", () => {
  // This is the invariant the whole ledger exists to hold: money moves, it does
  // not appear. Only the three named boundaries may change the supply.
  assert.equal(validateMoneySupplyChange(transaction("transfer", []), 0n), undefined);
  assert.equal(validateMoneySupplyChange(transaction("bounty_payout", []), "0"), undefined);
  assert.throws(
    () => validateMoneySupplyChange(transaction("transfer", []), 1n),
    (error) => error instanceof XEveLedgerError &&
      error.code === "X_EVE_UNNAMED_MONEY_SUPPLY_CHANGE" &&
      error.details.moneySupplyDeltaCents === "1",
  );
  assert.throws(
    () => validateMoneySupplyChange(transaction("transfer", []), -1n),
    (error) => error.details.moneySupplyDeltaCents === "-1",
  );
});

test("issuance and opening balances must raise the supply, retirement must lower it", () => {
  for (const kind of ["opening_balance", "issuance"]) {
    assert.equal(validateMoneySupplyChange(transaction(kind, []), 100n), undefined);
    for (const delta of [0n, -100n]) {
      assert.throws(
        () => validateMoneySupplyChange(transaction(kind, []), delta),
        (error) => error.code === "X_EVE_MONEY_SUPPLY_DIRECTION_INVALID",
        `${kind} ${delta}`,
      );
    }
  }
  assert.equal(validateMoneySupplyChange(transaction("retirement", []), -100n), undefined);
  for (const delta of [0n, 100n]) {
    assert.throws(
      () => validateMoneySupplyChange(transaction("retirement", []), delta),
      (error) => error.code === "X_EVE_MONEY_SUPPLY_DIRECTION_INVALID",
    );
  }
});

// ---------------------------------------------------------------------------
// The ledger over an injected memory-backed state store.
// ---------------------------------------------------------------------------

test("initialising the ledger creates exactly the three system accounts", () => {
  const { ledger } = ledgerFixture();
  const result = ledger.ensureInitialized();
  assert.equal(result.success, true);
  assert.equal(result.data.accountCount, 3);
  assert.equal(result.data.healthy, true);
  assert.equal(result.data.moneySupplyCents, "0");
  for (const { accountID } of SYSTEM_ACCOUNT_DEFINITIONS) {
    assert.equal(ledger.getAccount(accountID).balanceCents, "0");
  }
});

test("initialising twice is a replay, not a second set of accounts", () => {
  const { ledger } = ledgerFixture();
  ledger.ensureInitialized();
  assert.equal(ledger.ensureInitialized().data.accountCount, 3);
});

test("a system account cannot be created by an ordinary caller", () => {
  // Only the bootstrap holds the token. Anyone else recreating a boundary could
  // give it different money-supply flags and silently open a hole.
  const { ledger } = ledgerFixture();
  ledger.ensureInitialized();
  assert.deepEqual(ledger.createAccount({ accountID: SYSTEM_ACCOUNTS.EXTERNAL_ISSUANCE }), {
    success: false,
    errorMsg: "X_EVE_SYSTEM_ACCOUNT_RESERVED",
    details: null,
  });
});

test("a new account is stamped with the injected clock and the ledger's currency", () => {
  const { ledger } = ledgerFixture();
  const { data } = ledger.createAccount({ accountID: "corp:alpha", name: "Alpha Holdings" });
  assert.equal(data.currency, CURRENCY);
  assert.equal(data.schemaVersion, LEDGER_SCHEMA_VERSION);
  assert.equal(data.balanceCents, "0");
  assert.equal(data.createdAtMs, FIXED_NOW_MS);
  assert.equal(data.updatedAtMs, FIXED_NOW_MS);
  assert.equal(data.countsTowardMoneySupply, true, "accounts count toward supply unless opted out");
  assert.equal(data.allowNegative, false);
});

test("creating the same account twice replays instead of creating a second one", () => {
  const { ledger } = ledgerFixture();
  ledger.ensureInitialized();
  ledger.createAccount({ accountID: "corp:alpha", name: "Alpha" });
  const again = ledger.createAccount({ accountID: "corp:alpha", name: "Alpha" });
  assert.equal(again.success, true);
  assert.equal(again.replayed, true);
  assert.equal(ledger.getStatus().accountCount, 4, "three system accounts plus one");
});

test("reusing an account id with a different definition is refused", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha", name: "Alpha" });
  assert.equal(
    ledger.createAccount({ accountID: "corp:alpha", name: "Something Else" }).errorMsg,
    "X_EVE_ACCOUNT_CONFLICT",
  );
});

test("an account id that is not a safe path segment is refused", () => {
  const { ledger } = ledgerFixture();
  assert.equal(ledger.createAccount({ accountID: "../escape" }).errorMsg,
    "X_EVE_ACCOUNT_ID_INVALID");
  assert.equal(ledger.createAccount({}).errorMsg, "X_EVE_ACCOUNT_ID_INVALID");
});

test("an opening balance moves ISK across the opening-equity boundary", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  const result = ledger.openBalance({
    transactionID: "tx-open-alpha",
    accountID: "corp:alpha",
    amountCents: "1000000",
  });
  assert.equal(result.success, true);
  assert.equal(result.data.kind, "opening_balance");
  assert.equal(ledger.getAccount("corp:alpha").balanceCents, "1000000");
  assert.equal(ledger.getAccount(SYSTEM_ACCOUNTS.OPENING_EQUITY).balanceCents, "-1000000");
  // The equity boundary does not count toward the supply, so the supply rose by
  // the full amount rather than netting to zero.
  assert.equal(ledger.getStatus().moneySupplyCents, "1000000");
});

test("an opening balance of zero or less is refused", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  for (const amountCents of ["0", "-1"]) {
    assert.equal(
      ledger.openBalance({ transactionID: "tx-1", accountID: "corp:alpha", amountCents })
        .errorMsg,
      "X_EVE_AMOUNT_MUST_BE_POSITIVE",
    );
  }
});

test("a transfer moves ISK between accounts and leaves the supply untouched", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  ledger.openBalance({
    transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000",
  });
  const result = ledger.transfer({
    transactionID: "tx-pay-1",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "1500",
    memo: "contract payout",
  });
  assert.equal(result.success, true);
  assert.equal(ledger.getAccount("corp:alpha").balanceCents, "3500");
  assert.equal(ledger.getAccount("corp:beta").balanceCents, "1500");
  assert.equal(ledger.getStatus().moneySupplyCents, "5000");
});

test("an account without an overdraft licence cannot be driven negative", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  const result = ledger.transfer({
    transactionID: "tx-overdraw",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "1",
  });
  assert.equal(result.errorMsg, "X_EVE_INSUFFICIENT_FUNDS");
  assert.equal(result.details.accountID, "corp:alpha");
  // The refusal must leave nothing behind.
  assert.equal(ledger.getAccount("corp:beta").balanceCents, "0");
  assert.equal(ledger.getTransaction("tx-overdraw"), null);
});

test("posting to an account that does not exist is refused", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "100" });
  assert.equal(ledger.transfer({
    transactionID: "tx-ghost",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:nobody",
    amountCents: "10",
  }).errorMsg, "X_EVE_ACCOUNT_NOT_FOUND");
});

test("postings that do not sum to zero are refused before anything is written", () => {
  const { ledger } = ledgerFixture();
  ledger.ensureInitialized();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  const result = ledger.commit({
    transactionID: "tx-unbalanced",
    postings: [
      { accountID: "corp:alpha", amountCents: "-100" },
      { accountID: "corp:beta", amountCents: "99" },
    ],
  });
  assert.equal(result.errorMsg, "X_EVE_UNBALANCED_TRANSACTION");
  assert.equal(result.details.imbalanceCents, "-1");
});

test("a transaction needs at least two postings against two distinct accounts", () => {
  const { ledger } = ledgerFixture();
  ledger.ensureInitialized();
  ledger.createAccount({ accountID: "corp:alpha" });
  assert.equal(ledger.commit({
    transactionID: "tx-single",
    postings: [{ accountID: "corp:alpha", amountCents: "100" }],
  }).errorMsg, "X_EVE_POSTINGS_REQUIRED");
  assert.equal(ledger.commit({
    transactionID: "tx-self",
    postings: [
      { accountID: "corp:alpha", amountCents: "100" },
      { accountID: "corp:alpha", amountCents: "-100" },
    ],
  }).errorMsg, "X_EVE_DISTINCT_ACCOUNTS_REQUIRED");
});

test("a zero-amount posting is refused, because it records nothing", () => {
  const { ledger } = ledgerFixture();
  ledger.ensureInitialized();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  assert.equal(ledger.commit({
    transactionID: "tx-zero",
    postings: [
      { accountID: "corp:alpha", amountCents: "0" },
      { accountID: "corp:beta", amountCents: "0" },
    ],
  }).errorMsg, "X_EVE_ZERO_POSTING");
});

test("committing the same transaction id with the same payload replays it once", () => {
  // The caller may retry after a lost response. The second attempt must report
  // success without moving the money a second time.
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  const request = {
    transactionID: "tx-pay-1",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "1500",
  };
  ledger.transfer(request);
  const replay = ledger.transfer(request);
  assert.equal(replay.success, true);
  assert.equal(replay.replayed, true);
  assert.equal(ledger.getAccount("corp:beta").balanceCents, "1500");
  assert.equal(ledger.getStatus().transactionCount, 2);
});

test("reusing a transaction id with a different payload is refused", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  ledger.transfer({
    transactionID: "tx-pay-1",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "1500",
  });
  assert.equal(ledger.transfer({
    transactionID: "tx-pay-1",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "1501",
  }).errorMsg, "X_EVE_TRANSACTION_CONFLICT");
  assert.equal(ledger.getAccount("corp:beta").balanceCents, "1500");
});

test("a source event is indexed once and cannot be claimed by a second transaction", () => {
  // The source event is the authoritative game event. Two ledger transactions
  // claiming one event is a double-spend of that event.
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  ledger.transfer({
    transactionID: "tx-pay-1",
    sourceEventID: "evt-42",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "100",
  });
  assert.equal(ledger.transfer({
    transactionID: "tx-pay-2",
    sourceEventID: "evt-42",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "100",
  }).errorMsg, "X_EVE_SOURCE_EVENT_CONFLICT");
});

test("issuing ISK raises the tracked supply through the issuance boundary", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  const result = ledger.issue({
    transactionID: "tx-issue-1",
    toAccountID: "corp:alpha",
    amountCents: "750",
  });
  assert.equal(result.success, true);
  assert.equal(result.data.kind, "issuance");
  assert.equal(result.data.metadata.boundary, "external-issuance");
  assert.equal(ledger.getStatus().moneySupplyCents, "750");
  assert.equal(ledger.getAccount(SYSTEM_ACCOUNTS.EXTERNAL_ISSUANCE).balanceCents, "-750");
});

test("retiring ISK lowers the tracked supply through the retirement boundary", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.issue({ transactionID: "tx-issue-1", toAccountID: "corp:alpha", amountCents: "750" });
  const result = ledger.retire({
    transactionID: "tx-retire-1",
    fromAccountID: "corp:alpha",
    amountCents: "250",
  });
  assert.equal(result.success, true);
  assert.equal(result.data.kind, "retirement");
  assert.equal(ledger.getStatus().moneySupplyCents, "500");
  assert.equal(ledger.getAccount("corp:alpha").balanceCents, "500");
});

test("an ordinary transfer into an off-supply account is refused as unnamed creation", () => {
  // Moving ISK from a tracked account into one that does not count toward the
  // supply destroys tracked money without saying so. It has to be a retirement.
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "sink:offbook", countsTowardMoneySupply: false });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  const result = ledger.transfer({
    transactionID: "tx-leak",
    fromAccountID: "corp:alpha",
    toAccountID: "sink:offbook",
    amountCents: "100",
  });
  assert.equal(result.errorMsg, "X_EVE_UNNAMED_MONEY_SUPPLY_CHANGE");
  // The invariant is checked before anything is written, so nothing has to be
  // rolled back and no failed transaction record is left behind.
  assert.equal(ledger.getAccount("corp:alpha").balanceCents, "5000");
  assert.equal(ledger.getStatus().moneySupplyCents, "5000");
  assert.equal(ledger.getTransaction("tx-leak"), null);
});

// A commit that fails BEFORE preparation writes nothing and leaves no record.
// A commit that fails AFTER preparation has already moved balances, and must
// put them back. The seam used to reach that second path is a state store whose
// source-event index write refuses -- the last write in the commit sequence.
function brittleFixture() {
  const base = createStateStore({ repo: createMemoryRepository() });
  let sourceIndexWritable = true;
  const stateStore = {
    ...base,
    saveSourceEvent(record) {
      return sourceIndexWritable
        ? base.saveSourceEvent(record)
        : { success: false, errorMsg: "DISK_FULL" };
    },
  };
  return {
    stateStore,
    ledger: createLedger({ stateStore, clock: () => FIXED_NOW_MS }),
    breakSourceIndex() { sourceIndexWritable = false; },
    healSourceIndex() { sourceIndexWritable = true; },
  };
}

function fundedRequest() {
  return {
    transactionID: "tx-pay-1",
    sourceEventID: "evt-42",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "100",
  };
}

test("a commit that fails after preparation puts every balance back", () => {
  const fixture = brittleFixture();
  fixture.ledger.createAccount({ accountID: "corp:alpha" });
  fixture.ledger.createAccount({ accountID: "corp:beta" });
  fixture.ledger.openBalance({
    transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000",
  });
  fixture.breakSourceIndex();

  const result = fixture.ledger.transfer(fundedRequest());
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "X_EVE_SOURCE_INDEX_WRITE_FAILED");
  assert.equal(fixture.ledger.getAccount("corp:alpha").balanceCents, "5000");
  assert.equal(fixture.ledger.getAccount("corp:beta").balanceCents, "0");
  assert.equal(fixture.ledger.getStatus().transactionCount, 1, "only the opening balance");
  assert.equal(fixture.ledger.audit().success, true, "the rollback left an auditable ledger");
});

test("a failed commit leaves a failed transaction record rather than nothing", () => {
  // The rollback path writes the transaction back as failed so the attempt is
  // still auditable. An erased attempt would look like it never happened.
  const fixture = brittleFixture();
  fixture.ledger.createAccount({ accountID: "corp:alpha" });
  fixture.ledger.createAccount({ accountID: "corp:beta" });
  fixture.ledger.openBalance({
    transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000",
  });
  fixture.breakSourceIndex();
  fixture.ledger.transfer(fundedRequest());

  const stored = fixture.ledger.getTransaction("tx-pay-1");
  assert.equal(stored.status, "failed");
  assert.equal(stored.failure, "X_EVE_SOURCE_INDEX_WRITE_FAILED");
  assert.equal(stored.failedAtMs, FIXED_NOW_MS);
});

test("retrying a previously failed transaction id reports the earlier failure", () => {
  // The record is the answer: the same id came back, the payload matches, and
  // the stored attempt says it failed. Silently retrying it would be a second
  // chance at moving money the caller may already have compensated for.
  const fixture = brittleFixture();
  fixture.ledger.createAccount({ accountID: "corp:alpha" });
  fixture.ledger.createAccount({ accountID: "corp:beta" });
  fixture.ledger.openBalance({
    transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000",
  });
  fixture.breakSourceIndex();
  fixture.ledger.transfer(fundedRequest());
  fixture.healSourceIndex();

  const retry = fixture.ledger.transfer(fundedRequest());
  assert.equal(retry.success, false);
  assert.equal(retry.replayed, true);
  assert.equal(retry.errorMsg, "X_EVE_TRANSACTION_PREVIOUSLY_FAILED");
  assert.equal(fixture.ledger.getAccount("corp:beta").balanceCents, "0");
});

test("a clean ledger audits clean, with metadata matching the recomputed totals", () => {
  const { ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.createAccount({ accountID: "corp:beta" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  ledger.transfer({
    transactionID: "tx-pay-1",
    fromAccountID: "corp:alpha",
    toAccountID: "corp:beta",
    amountCents: "1500",
  });
  const audit = ledger.audit();
  assert.equal(audit.success, true);
  assert.equal(audit.data.accountCount, 5);
  assert.equal(audit.data.committedTransactionCount, 2);
  assert.equal(audit.data.postingCount, 4);
  assert.equal(audit.data.moneySupplyCents, "5000");
  assert.equal(audit.data.ledgerImbalanceCents, "0");
  assert.deepEqual(audit.data.balanceMismatches, []);
  assert.deepEqual(audit.data.metadataMismatches, []);
});

test("a balance edited behind the ledger's back is caught by the audit", () => {
  // The audit replays every committed posting and compares. This is what makes
  // an out-of-band write to the store detectable rather than permanent.
  const { repo, ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  repo.write("xEveRuntime", "/accountsByID/corp:alpha/balanceCents", "9999");

  const audit = ledger.audit();
  assert.equal(audit.success, false);
  assert.deepEqual(audit.data.balanceMismatches, [{
    accountID: "corp:alpha",
    expectedCents: "5000",
    actualCents: "9999",
  }]);
});

test("a system account redefined behind the ledger's back is caught by the audit", () => {
  const { repo, ledger } = ledgerFixture();
  ledger.ensureInitialized();
  repo.write(
    "xEveRuntime",
    `/accountsByID/${SYSTEM_ACCOUNTS.EXTERNAL_ISSUANCE}/countsTowardMoneySupply`,
    true,
  );
  const audit = ledger.audit();
  assert.equal(audit.success, false);
  assert.deepEqual(audit.data.systemAccountMismatches, [{
    accountID: SYSTEM_ACCOUNTS.EXTERNAL_ISSUANCE,
    problem: "definition_mismatch",
  }]);
});

test("a transaction left in prepared state is reported as interrupted", () => {
  const { repo, ledger } = ledgerFixture();
  ledger.ensureInitialized();
  repo.write("xEveRuntime", "/transactionsByID/tx-half", {
    transactionID: "tx-half",
    status: "prepared",
    postings: [],
  });
  const audit = ledger.audit();
  assert.equal(audit.success, false);
  assert.deepEqual(audit.data.interruptedTransactionIDs, ["tx-half"]);
});

test("recovery refuses to clear the ledger while the audit still fails", () => {
  const { repo, ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  repo.write("xEveRuntime", "/accountsByID/corp:alpha/balanceCents", "9999");

  const recovery = ledger.recover();
  assert.equal(recovery.success, false);
  assert.equal(recovery.errorMsg, "X_EVE_RECOVERY_AUDIT_FAILED");
  // Recovery failing poisons the ledger, and a poisoned ledger refuses commits.
  const status = ledger.getStatus();
  assert.equal(status.healthy, false);
  assert.equal(ledger.createAccount({ accountID: "corp:beta" }).errorMsg,
    "X_EVE_LEDGER_UNHEALTHY");
});

test("recovery clears the unhealthy latch once the audit passes again", () => {
  const { repo, ledger } = ledgerFixture();
  ledger.createAccount({ accountID: "corp:alpha" });
  ledger.openBalance({ transactionID: "tx-open", accountID: "corp:alpha", amountCents: "5000" });
  repo.write("xEveRuntime", "/accountsByID/corp:alpha/balanceCents", "9999");
  ledger.recover();
  assert.equal(ledger.getStatus().healthy, false);

  repo.write("xEveRuntime", "/accountsByID/corp:alpha/balanceCents", "5000");
  const recovery = ledger.recover();
  assert.equal(recovery.success, true);
  assert.equal(ledger.getStatus().healthy, true);
  assert.equal(ledger.getStatus().lastIntegrityError, null);
});

test("an unreadable state store poisons the ledger rather than reading as empty", () => {
  const stateStore = createStateStore({
    repo: Object.assign(createMemoryRepository(), {
      read: () => ({ success: false, errorMsg: "TABLE_CORRUPT" }),
    }),
  });
  const ledger = createLedger({ stateStore, clock: () => FIXED_NOW_MS });
  assert.equal(ledger.ensureInitialized().errorMsg, "X_EVE_STATE_READ_FAILED");
  assert.equal(ledger.createAccount({ accountID: "corp:alpha" }).errorMsg,
    "X_EVE_LEDGER_UNHEALTHY");
});

test("the ledger handle is frozen and exposes only its declared operations", () => {
  const { ledger } = ledgerFixture();
  assert.ok(Object.isFrozen(ledger));
  assert.deepEqual(Object.keys(ledger).sort(), [
    "audit",
    "commit",
    "createAccount",
    "ensureInitialized",
    "getAccount",
    "getStatus",
    "getTransaction",
    "issue",
    "openBalance",
    "recover",
    "retire",
    "transfer",
  ]);
});
