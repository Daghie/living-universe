"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  TABLE_NAME,
  SCHEMA_VERSION,
  SAFE_RECORD_ID,
  XEveStateError,
  buildDefaultMeta,
  createMemoryRepository,
  createStateStore,
  normalizeRecordID,
} = require(path.join(__dirname, "../src/services/xEve/xEveState"));

// WHY THIS RUNS IN THE FAST LANE.
//
// xEveState.js requires the gameStore's tableRepository at load, but it never
// touches it unless createStateStore is called WITHOUT a repo -- the real store
// is only reached through the `options.repo || createTableRepository(...)`
// default. The module ships its own in-memory repository, createMemoryRepository,
// as the supported injection point, so `createStateStore({ repo:
// createMemoryRepository() })` is entirely hermetic: no SQLite file, no disk,
// no world load.
//
// getDefaultStateStore() is deliberately never called here. It would build the
// real database-backed store and drag the fast lane into the world lane.
//
// The asymmetry worth pinning is in readPath: ENTRY_NOT_FOUND means "absent",
// which returns the caller's fallback, and EVERY other repository failure must
// throw. If that ever collapses into a single "return the fallback" branch, a
// corrupt or unreadable table would read as an empty ledger -- silently, and
// with the ledger happily writing on top of it.

function store(seed = {}) {
  return createStateStore({ repo: createMemoryRepository(seed) });
}

function repoWith(overrides, seed = {}) {
  return Object.assign(createMemoryRepository(seed), overrides);
}

test("the table name and schema version are the ones the store advertises", () => {
  const subject = store();
  assert.equal(TABLE_NAME, "xEveRuntime");
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(subject.TABLE_NAME, TABLE_NAME);
  assert.equal(subject.SCHEMA_VERSION, SCHEMA_VERSION);
});

test("the state store handle is frozen, so no caller can swap an accessor out", () => {
  assert.ok(Object.isFrozen(store()));
});

test("a well-formed record id is accepted and trimmed", () => {
  assert.equal(normalizeRecordID("  corp:alpha-1.beta  "), "corp:alpha-1.beta");
  assert.equal(normalizeRecordID("A"), "A");
  assert.equal(normalizeRecordID(7), "7");
  assert.equal(normalizeRecordID("a".repeat(160)), "a".repeat(160));
});

test("a record id that could escape its own path segment is refused", () => {
  // These are path segments in the store. A leading dot or a slash would let a
  // record id address something other than itself, so the pattern is a
  // whitelist rather than an escape.
  for (const rejected of [".hidden", "a/b", "", "   ", null, undefined, "-leading", "_leading"]) {
    assert.throws(
      () => normalizeRecordID(rejected),
      (error) => error.code === "X_EVE_RECORD_ID_INVALID",
      `${JSON.stringify(rejected)} should have been refused`,
    );
  }
});

test("a record id one character past the limit is refused", () => {
  // 160 characters is the documented ceiling: one leading character plus 159.
  assert.equal(SAFE_RECORD_ID.test("a".repeat(160)), true);
  assert.equal(SAFE_RECORD_ID.test("a".repeat(161)), false);
  assert.throws(
    () => normalizeRecordID("a".repeat(161)),
    (error) => error.code === "X_EVE_RECORD_ID_INVALID",
  );
});

test("the caller chooses the error code a rejected id reports", () => {
  assert.throws(
    () => normalizeRecordID("/bad", "X_EVE_ACCOUNT_ID_INVALID"),
    (error) => error.code === "X_EVE_ACCOUNT_ID_INVALID",
  );
});

test("a rejected record id raises an XEveStateError with the original code and message", () => {
  assert.throws(() => normalizeRecordID(".hidden"), (error) =>
    error instanceof XEveStateError &&
    error.name === "XEveStateError" &&
    error.code === "X_EVE_RECORD_ID_INVALID" &&
    error.message === error.code &&
    error.details === null);
});

test("an XEveStateError carries its code and details alongside the message", () => {
  const error = new XEveStateError("X_EVE_BOOM", "it went bang", { path: "/meta" });
  assert.equal(error.name, "XEveStateError");
  assert.equal(error.code, "X_EVE_BOOM");
  assert.equal(error.message, "it went bang");
  assert.deepEqual(error.details, { path: "/meta" });
  assert.equal(new XEveStateError("X_EVE_BOOM").message, "X_EVE_BOOM");
});

test("default meta stamps the same instant on creation and update", () => {
  const meta = buildDefaultMeta(1_700_000_000_000);
  assert.deepEqual(meta, {
    schemaVersion: SCHEMA_VERSION,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  });
});

test("a negative or fractional timestamp is floored into a whole non-negative instant", () => {
  assert.equal(buildDefaultMeta(-5).createdAtMs, 0);
  assert.equal(buildDefaultMeta(12.9).createdAtMs, 12);
  const fallback = buildDefaultMeta("not a time");
  assert.ok(Number.isInteger(fallback.createdAtMs) && fallback.createdAtMs > 0);
});

test("initialising an empty store writes the meta row exactly once", () => {
  const repo = createMemoryRepository();
  const subject = createStateStore({ repo });
  const first = subject.ensureInitialized(1_000);
  assert.equal(first.success, true);
  assert.deepEqual(first.data, buildDefaultMeta(1_000));
  assert.deepEqual(repo.snapshot().meta, buildDefaultMeta(1_000));

  // A second initialisation must not reset createdAtMs; the store is already
  // there and its birth timestamp is the one fact it cannot be given twice.
  const second = subject.ensureInitialized(9_999);
  assert.equal(second.data.createdAtMs, 1_000);
});

test("initialising over a scalar meta row refuses rather than overwriting it", () => {
  const subject = store({ meta: 42 });
  assert.throws(
    () => subject.ensureInitialized(1_000),
    (error) => error instanceof XEveStateError &&
      error.code === "X_EVE_STATE_SHAPE_INVALID",
  );
});

test("saving meta always restamps the schema version the code understands", () => {
  const subject = store();
  subject.ensureInitialized(1_000);
  subject.saveMeta({ schemaVersion: 99, createdAtMs: 500, updatedAtMs: 2_000, accountCount: 3 });
  const meta = subject.getMeta();
  assert.equal(meta.schemaVersion, SCHEMA_VERSION);
  assert.equal(meta.createdAtMs, 500);
  assert.equal(meta.updatedAtMs, 2_000);
  assert.equal(meta.accountCount, 3);
});

test("meta that is not an object is refused on the way in as well as out", () => {
  const subject = store();
  for (const rejected of [null, [], "meta", 7]) {
    assert.throws(
      () => subject.saveMeta(rejected),
      (error) => error.code === "X_EVE_STATE_SHAPE_INVALID",
    );
  }
});

test("autoflush is disabled once and only once, however many writes follow", () => {
  // The unordered debounce flush is what X-Eve's durability contract cannot
  // tolerate. Disabling it per write would be noise; failing to disable it at
  // all would be silent corruption, so the latch is worth pinning.
  const calls = [];
  const repo = repoWith({
    setTableAutoFlush(table, enabled) {
      calls.push([table, enabled]);
      return { success: true, autoFlush: false };
    },
  });
  const subject = createStateStore({ repo });
  subject.ensureInitialized(1_000);
  subject.saveMeta({ createdAtMs: 1_000, updatedAtMs: 2_000 });
  subject.saveAccount({ accountID: "corp:alpha" });
  subject.ensureInitialized(3_000);
  assert.deepEqual(calls, [[TABLE_NAME, false]]);
});

test("a repository that will not disable autoflush stops the store dead", () => {
  const subject = createStateStore({
    repo: repoWith({
      setTableAutoFlush: () => ({ success: false, errorMsg: "TABLE_LOCKED" }),
    }),
  });
  assert.throws(
    () => subject.ensureInitialized(1_000),
    (error) => error instanceof XEveStateError &&
      error.code === "X_EVE_PERSISTENCE_POLICY_FAILED" &&
      error.details.storeError === "TABLE_LOCKED",
  );
});

test("a repository with no autoflush control at all is accepted", () => {
  // Migrations and focused tests inject repositories that predate the API.
  const repo = createMemoryRepository();
  delete repo.setTableAutoFlush;
  assert.equal(createStateStore({ repo }).ensureInitialized(1_000).success, true);
});

test("a missing entry returns the caller's fallback rather than throwing", () => {
  assert.equal(store().getMeta(), null);
  assert.equal(store().getAccount("corp:alpha"), null);
  assert.deepEqual(store().listAccounts(), []);
});

test("any read failure other than a missing entry throws instead of reading as empty", () => {
  // This asymmetry is the whole point. An unreadable table that returned the
  // fallback would present as an empty ledger, and the ledger would then
  // cheerfully write a fresh set of balances over the top of the real ones.
  const subject = createStateStore({
    repo: repoWith({ read: () => ({ success: false, errorMsg: "TABLE_CORRUPT" }) }),
  });
  assert.throws(
    () => subject.getMeta(),
    (error) => error instanceof XEveStateError &&
      error.code === "X_EVE_STATE_READ_FAILED" &&
      error.details.path === "/meta" &&
      error.details.storeError === "TABLE_CORRUPT",
  );
});

test("a read failure with no error message still names the failure", () => {
  const subject = createStateStore({ repo: repoWith({ read: () => null }) });
  assert.throws(
    () => subject.getMeta(),
    (error) => error.code === "X_EVE_STATE_READ_FAILED" &&
      error.details.storeError === "UNKNOWN",
  );
});

test("a collection read failure is reported against the collection path", () => {
  const subject = createStateStore({
    repo: repoWith({ read: () => ({ success: false, errorMsg: "IO_ERROR" }) }),
  });
  assert.throws(
    () => subject.listAccounts(),
    (error) => error.code === "X_EVE_STATE_READ_FAILED" &&
      error.details.path === "/accountsByID",
  );
});

test("a record round-trips through its collection and comes back detached", () => {
  const subject = store();
  const saved = subject.saveAccount({ accountID: "corp:alpha", balanceCents: "100" });
  assert.equal(saved.success, true);
  const read = subject.getAccount("corp:alpha");
  assert.deepEqual(read, { accountID: "corp:alpha", balanceCents: "100" });
  read.balanceCents = "999";
  assert.equal(subject.getAccount("corp:alpha").balanceCents, "100");
});

test("saving normalises the id field to the trimmed form used as the key", () => {
  const repo = createMemoryRepository();
  createStateStore({ repo }).saveAccount({ accountID: "  corp:alpha  " });
  assert.deepEqual(repo.snapshot().accountsByID, { "corp:alpha": { accountID: "corp:alpha" } });
});

test("listing a collection sorts by id rather than by insertion order", () => {
  const subject = store();
  subject.saveAccount({ accountID: "corp:zulu" });
  subject.saveAccount({ accountID: "corp:alpha" });
  subject.saveAccount({ accountID: "corp:mike" });
  assert.deepEqual(
    subject.listAccounts().map(({ accountID }) => accountID),
    ["corp:alpha", "corp:mike", "corp:zulu"],
  );
});

test("each collection rejects a bad id with its own error code", () => {
  const subject = store();
  const cases = [
    [() => subject.getAccount("/bad"), "X_EVE_ACCOUNT_ID_INVALID"],
    [() => subject.saveAccount({ accountID: "/bad" }), "X_EVE_ACCOUNT_ID_INVALID"],
    [() => subject.removeAccount("/bad"), "X_EVE_ACCOUNT_ID_INVALID"],
    [() => subject.getTransaction("/bad"), "X_EVE_TRANSACTION_ID_INVALID"],
    [() => subject.getInboxMessage("/bad"), "X_EVE_MESSAGE_ID_INVALID"],
    [() => subject.getOutboxOperation("/bad"), "X_EVE_OPERATION_ID_INVALID"],
    [() => subject.getWorkOrder("/bad"), "X_EVE_WORK_ORDER_ID_INVALID"],
    [() => subject.getReceipt("/bad"), "X_EVE_OPERATION_ID_INVALID"],
    [() => subject.getSourceEvent("/bad"), "X_EVE_SOURCE_EVENT_ID_INVALID"],
  ];
  for (const [run, code] of cases) {
    assert.throws(run, (error) => error instanceof XEveStateError && error.code === code, code);
  }
});

test("a record whose id disagrees with its collection key is refused on read", () => {
  // The key and the field are two copies of the same fact. If they diverge, a
  // later save under the field's value would create a second row for one
  // account, so the read fails loudly instead.
  const subject = store({ accountsByID: { "corp:alpha": { accountID: "corp:beta" } } });
  assert.throws(
    () => subject.getAccount("corp:alpha"),
    (error) => error instanceof XEveStateError &&
      error.code === "X_EVE_STATE_SHAPE_INVALID" &&
      error.details.path === "/accountsByID/corp:alpha" &&
      error.details.reason === "accountID does not match its collection key",
  );
});

test("a record stored as a scalar is refused rather than handed back", () => {
  const subject = store({ accountsByID: { "corp:alpha": 5 } });
  assert.throws(
    () => subject.getAccount("corp:alpha"),
    (error) => error.code === "X_EVE_STATE_SHAPE_INVALID" &&
      error.details.reason === "record must be an object",
  );
});

test("a missing record under a corrupt scalar collection is not read as merely absent", () => {
  // The repository reports both "no such child" and "the parent is a number"
  // as ENTRY_NOT_FOUND. The store validates the parent before believing the
  // miss, which is what stops a corrupt table presenting as an empty one.
  const subject = store({ accountsByID: 5 });
  assert.throws(
    () => subject.getAccount("corp:alpha"),
    (error) => error.code === "X_EVE_STATE_SHAPE_INVALID" &&
      error.details.path === "/accountsByID" &&
      error.details.reason === "collection must be an object",
  );
});

test("a collection stored as an array is refused, because keys are not indices", () => {
  assert.throws(
    () => store({ accountsByID: [] }).listAccounts(),
    (error) => error.code === "X_EVE_STATE_SHAPE_INVALID",
  );
});

test("removing a record takes it out, and removing it twice reports the miss", () => {
  const subject = store();
  subject.saveAccount({ accountID: "corp:alpha" });
  assert.equal(subject.removeAccount("corp:alpha").success, true);
  assert.equal(subject.getAccount("corp:alpha"), null);
  assert.equal(subject.removeAccount("corp:alpha").errorMsg, "ENTRY_NOT_FOUND");
});

test("the seven collections are independent of one another", () => {
  const repo = createMemoryRepository();
  const subject = createStateStore({ repo });
  subject.saveAccount({ accountID: "corp:alpha" });
  subject.saveTransaction({ transactionID: "tx-1" });
  subject.saveInboxMessage({ messageID: "msg-1" });
  subject.saveOutboxOperation({ operationID: "op-1" });
  subject.saveWorkOrder({ workOrderID: "wo-1" });
  subject.saveReceipt({ operationID: "op-1" });
  subject.saveSourceEvent({ sourceEventID: "src-1" });
  assert.deepEqual(Object.keys(repo.snapshot()).sort(), [
    "accountsByID",
    "inboxByID",
    "outboxByID",
    "receiptsByOperationID",
    "sourceEventsByID",
    "transactionsByID",
    "workOrdersByID",
  ]);
  assert.equal(subject.listAccounts().length, 1);
  assert.equal(subject.listReceipts().length, 1);
});

test("a durable flush runs every registered prerequisite first", () => {
  const subject = store();
  const ran = [];
  subject.registerDurabilityPrerequisite("outbox", () => {
    ran.push("outbox");
    return { success: true };
  });
  assert.equal(subject.flushDurably().success, true);
  assert.deepEqual(ran, ["outbox"]);

  subject.unregisterDurabilityPrerequisite("outbox");
  subject.flushDurably();
  assert.deepEqual(ran, ["outbox"], "an unregistered prerequisite stops running");
});

test("a prerequisite that refuses stops the flush from claiming success", () => {
  const subject = store();
  subject.registerDurabilityPrerequisite("outbox", () => ({
    success: false,
    errorMsg: "OUTBOX_DRAINING",
  }));
  assert.deepEqual(subject.flushDurably(), { success: false, errorMsg: "OUTBOX_DRAINING" });
});

test("a repository without the newer durability APIs degrades rather than throwing", () => {
  const repo = createMemoryRepository();
  delete repo.flushTableAsync;
  delete repo.registerTableFlushPrerequisite;
  delete repo.unregisterTableFlushPrerequisite;
  delete repo.suspendTableFlush;
  delete repo.resumeTableFlush;
  const subject = createStateStore({ repo });

  // The asynchronous handoff falls back to the synchronous flush, which keeps
  // the same durability contract for older injected repositories.
  assert.equal(subject.requestDurableHandoff().flushed, true);
  assert.equal(
    subject.registerDurabilityPrerequisite("k", () => ({ success: true })).errorMsg,
    "X_EVE_DURABILITY_PREREQUISITE_UNSUPPORTED",
  );
  assert.equal(subject.unregisterDurabilityPrerequisite("k").unsupported, true);
  assert.equal(subject.suspendPersistence("reason").unsupported, true);
  assert.equal(subject.resumePersistence().unsupported, true);
});

test("a repository that offers the async handoff is used in preference to the sync flush", () => {
  assert.equal(store().requestDurableHandoff().handedOff, true);
});

test("persistence can be suspended and resumed for quarantine", () => {
  const subject = store();
  assert.deepEqual(subject.suspendPersistence("integrity"), { success: true, suspended: true });
  assert.deepEqual(subject.resumePersistence(), { success: true, suspended: false });
});

test("the memory repository is seeded by value, so the caller's seed is not aliased", () => {
  const seed = { accountsByID: { "corp:alpha": { accountID: "corp:alpha" } } };
  const subject = createStateStore({ repo: createMemoryRepository(seed) });
  subject.saveAccount({ accountID: "corp:beta" });
  assert.deepEqual(Object.keys(seed.accountsByID), ["corp:alpha"]);
});

test("the memory repository refuses paths for any other table", () => {
  const repo = createMemoryRepository();
  assert.deepEqual(repo.read("someOtherTable", "/meta"),
    { success: false, errorMsg: "TABLE_NOT_FOUND", data: null });
  assert.deepEqual(repo.write("someOtherTable", "/meta", {}),
    { success: false, errorMsg: "TABLE_NOT_FOUND" });
  assert.deepEqual(repo.remove("someOtherTable", "/meta"),
    { success: false, errorMsg: "TABLE_NOT_FOUND" });
});
