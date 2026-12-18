"use strict";

// The ownership-aware repository's write policy.
//
// tableRepository.js is the seam that decides, for every mutation, whether the
// calling domain is allowed to touch the table. Its header has claimed since
// Phase 0 that it "shipped with a pure policy test (server/tests/
// tableRepository.test.js)" -- and that file did not exist, so ~33 owner
// modules were routed through a guard nothing was watching. This is that test.
//
// It is pure: the gameStore backend is injected through `options.store`, so
// nothing here opens a database and the whole file runs in the fast lane. The
// fake records every call it receives, which is how the passthrough cases prove
// the wrapper forwarded rather than swallowed.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const repository = require(path.join(repoRoot, "server/src/gameStore/tableRepository"));
const ownership = require(path.join(repoRoot, "server/src/gameStore/tableOwnership"));

const {
  OwnershipViolationError,
  domainOwns,
  isSharedSeam,
  evaluateWrite,
  createTableRepository,
} = repository;

// Two real classifications, read off the map rather than hard-coded, so a
// reclassification moves this test instead of quietly making it vacuous.
const MAIL_TABLE = "mail";
const MAIL_DOMAIN = ownership.getTableOwnership(MAIL_TABLE).domain;
const KILLMAIL_TABLE = "killmails";
const KILLMAIL_DOMAIN = ownership.getTableOwnership(KILLMAIL_TABLE).domain;

// A table name the map has never heard of. Guards the "no classified owner"
// branch, which is the one a newly added table lands in.
const UNCLASSIFIED_TABLE = "tableRepositoryTestUnclassifiedTable";

function createFakeStore() {
  const calls = [];
  const record = (op) => (...args) => {
    calls.push({ op, args });
    return { op, args };
  };
  return {
    calls,
    callsFor: (op) => calls.filter((entry) => entry.op === op),
    read: record("read"),
    tableExists: record("tableExists"),
    write: record("write"),
    remove: record("remove"),
    ensureTable: record("ensureTable"),
    flushTableAsync: record("flushTableAsync"),
    flushTableSync: record("flushTableSync"),
    flushTablesSync: record("flushTablesSync"),
    flushAllSync: record("flushAllSync"),
    registerTableFlushPrerequisite: record("registerTableFlushPrerequisite"),
    unregisterTableFlushPrerequisite: record("unregisterTableFlushPrerequisite"),
    setTableAutoFlush: record("setTableAutoFlush"),
    suspendTableFlush: record("suspendTableFlush"),
    resumeTableFlush: record("resumeTableFlush"),
    setTransientPath: record("setTransientPath"),
    setTransientPaths: record("setTransientPaths"),
    isTransientPath: record("isTransientPath"),
  };
}

// ── The pure policy functions ────────────────────────────────────────

test("domainOwns is true only for the classified owner", () => {
  assert.equal(domainOwns(MAIL_DOMAIN, MAIL_TABLE), true);
  assert.equal(domainOwns(KILLMAIL_DOMAIN, MAIL_TABLE), false);
  assert.equal(domainOwns(MAIL_DOMAIN, UNCLASSIFIED_TABLE), false);
});

test("evaluateWrite reports the owner alongside the verdict", () => {
  assert.deepEqual(evaluateWrite(MAIL_DOMAIN, MAIL_TABLE), {
    allowed: true,
    shared: false,
    ownerDomain: MAIL_DOMAIN,
  });
  // A denial still names the owner -- that string is what makes the thrown
  // error tell a caller where to route the write instead.
  assert.deepEqual(evaluateWrite(KILLMAIL_DOMAIN, MAIL_TABLE), {
    allowed: false,
    shared: false,
    ownerDomain: MAIL_DOMAIN,
  });
  assert.deepEqual(evaluateWrite(MAIL_DOMAIN, UNCLASSIFIED_TABLE), {
    allowed: false,
    shared: false,
    ownerDomain: null,
  });
});

test("no table is classified as a shared seam today", () => {
  // The header calls the shared-seam branch a dormant capability. This case is
  // what keeps that claim honest: if a table is ever classified "shared" it
  // goes red, and whoever did it has to say so deliberately.
  assert.deepEqual(ownership.listSharedSeams(), []);
  for (const table of ownership.listTables()) {
    assert.equal(isSharedSeam(table), false, `${table} is classified shared`);
  }
});

// ── Reads are unrestricted ───────────────────────────────────────────

test("reads pass through for a domain that owns nothing relevant", () => {
  const store = createFakeStore();
  const repo = createTableRepository(KILLMAIL_DOMAIN, { store });

  repo.read(MAIL_TABLE, "somePath");
  repo.tableExists(MAIL_TABLE);

  assert.equal(store.callsFor("read").length, 1);
  assert.deepEqual(store.callsFor("read")[0].args, [MAIL_TABLE, "somePath"]);
  assert.equal(store.callsFor("tableExists").length, 1);
});

// ── Writes are gated by ownership ────────────────────────────────────

test("the owning domain may write, remove and ensureTable", () => {
  const store = createFakeStore();
  const repo = createTableRepository(MAIL_DOMAIN, { store });

  repo.write(MAIL_TABLE, "1", { subject: "hi" }, { transient: true });
  repo.remove(MAIL_TABLE, "1");
  repo.ensureTable(MAIL_TABLE);

  assert.deepEqual(store.callsFor("write")[0].args, [
    MAIL_TABLE,
    "1",
    { subject: "hi" },
    { transient: true },
  ]);
  assert.deepEqual(store.callsFor("remove")[0].args, [MAIL_TABLE, "1"]);
  assert.deepEqual(store.callsFor("ensureTable")[0].args, [MAIL_TABLE]);
});

test("a non-owner mutation throws and never reaches the store", () => {
  const store = createFakeStore();
  const repo = createTableRepository(KILLMAIL_DOMAIN, { store });

  for (const attempt of [
    () => repo.write(MAIL_TABLE, "1", {}),
    () => repo.remove(MAIL_TABLE, "1"),
    () => repo.ensureTable(MAIL_TABLE),
  ]) {
    assert.throws(attempt, (error) => {
      assert.ok(error instanceof OwnershipViolationError);
      assert.equal(error.name, "OwnershipViolationError");
      assert.equal(error.domain, KILLMAIL_DOMAIN);
      assert.equal(error.table, MAIL_TABLE);
      assert.equal(error.ownerDomain, MAIL_DOMAIN);
      // The message has to be actionable on its own: the log line is all a
      // reader gets.
      assert.match(error.message, new RegExp(MAIL_DOMAIN.replace(":", "\\:")));
      assert.match(error.message, /tableOwnership\.js/);
      return true;
    });
  }

  assert.equal(store.calls.length, 0);
});

test("an unclassified table is denied, and says there is no owner", () => {
  const store = createFakeStore();
  const repo = createTableRepository(MAIL_DOMAIN, { store });

  assert.throws(() => repo.write(UNCLASSIFIED_TABLE, "1", {}), (error) => {
    assert.equal(error.ownerDomain, null);
    assert.match(error.message, /no classified owner/);
    return true;
  });
  assert.equal(store.calls.length, 0);
});

test("onViolation fires, and non-strict mode lets the mutation through", () => {
  const store = createFakeStore();
  const violations = [];
  const repo = createTableRepository(KILLMAIL_DOMAIN, {
    store,
    strict: false,
    onViolation: (domain, table, op, ownerDomain) =>
      violations.push({ domain, table, op, ownerDomain }),
  });

  repo.write(MAIL_TABLE, "1", {});
  repo.remove(MAIL_TABLE, "1");

  // Non-strict is the migration mode: it reports and proceeds, so the
  // mutations must actually have landed.
  assert.deepEqual(violations.map((entry) => entry.op), ["write", "remove"]);
  assert.deepEqual(violations[0], {
    domain: KILLMAIL_DOMAIN,
    table: MAIL_TABLE,
    op: "write",
    ownerDomain: MAIL_DOMAIN,
  });
  assert.equal(store.callsFor("write").length, 1);
  assert.equal(store.callsFor("remove").length, 1);
});

test("strict mode calls onViolation before it throws", () => {
  const store = createFakeStore();
  const violations = [];
  const repo = createTableRepository(KILLMAIL_DOMAIN, {
    store,
    onViolation: (domain, table, op) => violations.push(op),
  });

  assert.throws(() => repo.write(MAIL_TABLE, "1", {}), OwnershipViolationError);
  assert.deepEqual(violations, ["write"]);
});

test("createTableRepository refuses an empty domain", () => {
  for (const bad of [undefined, null, "", "   ", 7, {}]) {
    assert.throws(
      () => createTableRepository(bad, { store: createFakeStore() }),
      /non-empty domain string/,
    );
  }
});

test("the bound domain is readable off the repository", () => {
  const repo = createTableRepository(MAIL_DOMAIN, { store: createFakeStore() });
  assert.equal(repo.domain, MAIL_DOMAIN);
});

// ── mayMutateTable: the pre-check 0.12.8 puts on bootstrapping reads ─

test("mayMutateTable answers with the store's role AND the ownership map", () => {
  const store = createFakeStore();
  let roleAnswer = true;
  store.mayMutateTable = (table) => {
    store.calls.push({ op: "mayMutateTable", args: [table] });
    return roleAnswer;
  };
  const owner = createTableRepository(MAIL_DOMAIN, { store });
  const other = createTableRepository(KILLMAIL_DOMAIN, { store });

  // The owner may, when the role may. A non-owner may not even when the role
  // would allow it: a strict repository throws on the write this pre-check
  // guards, and a getter that asked first must not be told yes and then thrown at.
  assert.equal(owner.mayMutateTable(MAIL_TABLE), true);
  assert.equal(other.mayMutateTable(MAIL_TABLE), false);
  assert.equal(owner.mayMutateTable(UNCLASSIFIED_TABLE), false);

  // The role's no wins outright.
  roleAnswer = false;
  assert.equal(owner.mayMutateTable(MAIL_TABLE), false);

  // Non-strict mode lets a non-owner mutation through, so it answers yes there.
  roleAnswer = true;
  const migrating = createTableRepository(KILLMAIL_DOMAIN, { store, strict: false });
  assert.equal(migrating.mayMutateTable(MAIL_TABLE), true);

  // A store without the method (a fake, or an older gameStore) is read as
  // permitting everything, so ownership is the whole answer.
  delete store.mayMutateTable;
  assert.equal(owner.mayMutateTable(MAIL_TABLE), true);
  assert.equal(other.mayMutateTable(MAIL_TABLE), false);
});

// ── Persistence lifecycle is deliberately NOT gated ──────────────────

test("flush and transient-path calls pass through without owning the table", () => {
  const store = createFakeStore();
  const repo = createTableRepository(KILLMAIL_DOMAIN, { store });

  // Every one of these targets a table this domain does not own. Flushing
  // persists cache that is already written; it is policy, not mutation.
  repo.flushTableAsync(MAIL_TABLE);
  repo.flushTableSync(MAIL_TABLE);
  repo.flushTablesSync([MAIL_TABLE]);
  repo.flushAllSync();
  repo.registerTableFlushPrerequisite(MAIL_TABLE, "key", () => {});
  repo.unregisterTableFlushPrerequisite(MAIL_TABLE, "key");
  repo.setTableAutoFlush(MAIL_TABLE, false);
  repo.suspendTableFlush(MAIL_TABLE, "reason");
  repo.resumeTableFlush(MAIL_TABLE);
  repo.setTransientPath(MAIL_TABLE, "1", true);
  repo.setTransientPaths(MAIL_TABLE, ["1", "2"], true);
  repo.isTransientPath(MAIL_TABLE, "1");

  for (const op of [
    "flushTableAsync",
    "flushTableSync",
    "flushTablesSync",
    "flushAllSync",
    "registerTableFlushPrerequisite",
    "unregisterTableFlushPrerequisite",
    "setTableAutoFlush",
    "suspendTableFlush",
    "resumeTableFlush",
    "setTransientPath",
    "setTransientPaths",
    "isTransientPath",
  ]) {
    assert.equal(store.callsFor(op).length, 1, `${op} did not reach the store`);
  }
});

test("optional store methods degrade instead of throwing", () => {
  // A gameStore-shaped backend that predates the optional methods. The wrapper
  // promises a stated fallback for each, and a TypeError here would surface as
  // an owner module crashing on shutdown.
  const store = createFakeStore();
  delete store.flushTableAsync;
  delete store.registerTableFlushPrerequisite;
  delete store.unregisterTableFlushPrerequisite;
  delete store.setTableAutoFlush;
  delete store.setTransientPaths;
  delete store.isTransientPath;
  const repo = createTableRepository(MAIL_DOMAIN, { store });

  assert.equal(repo.flushTableAsync(MAIL_TABLE), undefined);
  assert.deepEqual(repo.registerTableFlushPrerequisite(MAIL_TABLE, "k", () => {}), {
    success: false,
    errorMsg: "FLUSH_PREREQUISITE_UNSUPPORTED",
  });
  assert.deepEqual(repo.unregisterTableFlushPrerequisite(MAIL_TABLE, "k"), {
    success: true,
    unsupported: true,
  });
  assert.deepEqual(repo.setTableAutoFlush(MAIL_TABLE, true), {
    success: true,
    unsupported: true,
  });
  assert.equal(repo.isTransientPath(MAIL_TABLE, "1"), false);

  // setTransientPaths falls back to one setTransientPath per path.
  repo.setTransientPaths(MAIL_TABLE, ["1", "2"], true);
  assert.deepEqual(
    store.callsFor("setTransientPath").map((entry) => entry.args[1]),
    ["1", "2"],
  );
  // …and accepts a bare path as well as an array.
  repo.setTransientPaths(MAIL_TABLE, "3", false);
  assert.equal(store.callsFor("setTransientPath").length, 3);
});

// Stock 261126.2 owner modules (crimewatchRuntimeState) call these on the repository
// they were routed through; without a passthrough the first call is a TypeError.
test("durable read, durable flush and shutdown flag pass through, and degrade without a backend", async () => {
  const forwarded = createTableRepository(MAIL_DOMAIN, {
    store: {
      readDurable: (table, pathArg) => ({ success: true, data: { table, pathArg } }),
      flushTableDurable: async (table) => ({ success: true, table }),
      isShutdownInProgress: () => true,
    },
  });
  assert.deepEqual(forwarded.readDurable(MAIL_TABLE, "/1").data, { table: MAIL_TABLE, pathArg: "/1" });
  assert.equal((await forwarded.flushTableDurable(MAIL_TABLE)).table, MAIL_TABLE);
  assert.equal(forwarded.isShutdownInProgress(), true);

  const bare = createTableRepository(MAIL_DOMAIN, { store: createFakeStore() });
  assert.equal(bare.readDurable(MAIL_TABLE, "/1").success, false);
  assert.equal((await bare.flushTableDurable(MAIL_TABLE)).success, false);
  assert.equal(bare.isShutdownInProgress(), false);
});
