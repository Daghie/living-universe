"use strict";

// A read hands out the live cache object. Writing that same object back after
// mutating it in place is the commonest shape an owner module takes, and until
// 2026-09-04 the sub-path write treated it as "unchanged": success returned, no
// dirty mark, no flush, and the disk kept the old row. The root-path write had
// always handled the same reference correctly. Found while settling the read
// model for the ownership-repository migration
// (2026-09-04-runtime-table-writers-bypass-ownership-repository).

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));

const TABLE = "mail";

test.after(() => {
  gameStore._closeSqliteForTests();
});

test("writing a mutated live reference back at a sub-path marks the row dirty and persists it", () => {
  gameStore.ensureTable(TABLE);
  assert.equal(gameStore.write(TABLE, "/mailboxes/1", { unread: 0 }).success, true);
  gameStore.flushTableSync(TABLE);
  assert.equal(gameStore._isTableDirtyForTests(TABLE), false);
  const revisionBefore = gameStore.getTableMutationRevision(TABLE);

  const live = gameStore.read(TABLE, "/mailboxes/1").data;
  live.unread = 5;
  const result = gameStore.write(TABLE, "/mailboxes/1", live);

  assert.equal(result.success, true);
  assert.equal(gameStore._isTableDirtyForTests(TABLE), true, "same-reference write left the table clean");
  assert.equal(gameStore.getTableMutationRevision(TABLE), revisionBefore + 1);

  gameStore.flushTableSync(TABLE);
  assert.deepEqual(gameStore.readPersisted(TABLE, "/mailboxes/1").data, { unread: 5 });
});

test("writing an equal but distinct value at a sub-path is still a no-op", () => {
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/2", { unread: 3 });
  gameStore.flushTableSync(TABLE);
  const revisionBefore = gameStore.getTableMutationRevision(TABLE);

  const result = gameStore.write(TABLE, "/mailboxes/2", { unread: 3 });

  assert.equal(result.success, true);
  assert.equal(gameStore._isTableDirtyForTests(TABLE), false);
  assert.equal(gameStore.getTableMutationRevision(TABLE), revisionBefore);
});

test("the root-path write already treated the same reference as changed", () => {
  gameStore.ensureTable(TABLE);
  gameStore.flushTableSync(TABLE);
  const root = gameStore.read(TABLE, "/").data;
  root.mailboxes = { ...root.mailboxes, 3: { unread: 1 } };

  assert.equal(gameStore.write(TABLE, "/", root).success, true);
  assert.equal(gameStore._isTableDirtyForTests(TABLE), true);
});
