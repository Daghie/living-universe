"use strict";

// Access-group member changes must reach the disk. gameStore read() hands out
// its cached row by reference; accessGroupStore.readGroup shallow-copies the
// row, so the members array (and its member objects) are shared with the cache.
// addMembers / updateMembershipTypes changed them in place, so write() compared
// the cache with itself, saw no change, never marked the row dirty, and the
// change was lost on restart.
// Fix and test contributed by Coffee (Coffee Edition, 7 Nov 2026).
// Port 261108.1: stock writeGroup now flushes the table synchronously, so the
// table is clean again right after a write. The tests therefore check the
// persisted row directly (no explicit flush) instead of the dirty flag.

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const accessGroupStore = require(path.join(
  repoRoot,
  "server/src/services/character/accessGroupStore",
));

const TABLE = "accessGroups";

test.after(() => {
  gameStore._closeSqliteForTests();
});

function persistedMembers(groupID) {
  const persisted = gameStore.readPersisted(TABLE, `/${groupID}`);
  assert.equal(persisted.success, true);
  return persisted.data.members;
}

function createCleanGroup() {
  gameStore.ensureTable(TABLE);
  const group = accessGroupStore.createGroup(1001, "Coffee group", "test");
  gameStore.flushTableSync(TABLE);
  assert.equal(gameStore._isTableDirtyForTests(TABLE), false);
  return group.groupID;
}

test("addMembers persists the new member", () => {
  const groupID = createCleanGroup();

  const failed = accessGroupStore.addMembers(groupID, { 2002: 0, 2003: 1 });
  assert.deepEqual(failed, []);

  // No explicit flush: the write itself must reach the disk.
  const members = persistedMembers(groupID);
  assert.deepEqual(
    members.map((m) => [m.memberID, m.membershipType]).sort((a, b) => a[0] - b[0]),
    [[1001, accessGroupStore.MEMBERSHIP_TYPE_ADMIN], [2002, 0], [2003, 1]],
  );
});

test("updateMembershipTypes persists the new type", () => {
  const groupID = createCleanGroup();
  accessGroupStore.addMembers(groupID, { 2002: 0 });
  gameStore.flushTableSync(TABLE);
  assert.equal(gameStore._isTableDirtyForTests(TABLE), false);

  const failed = accessGroupStore.updateMembershipTypes(groupID, [2002], 2);
  assert.deepEqual(failed, []);

  // No explicit flush: the write itself must reach the disk.
  const member = persistedMembers(groupID).find((m) => m.memberID === 2002);
  assert.equal(member.membershipType, 2);
});

test("deleteMembers still persists (it already replaced the members array)", () => {
  const groupID = createCleanGroup();
  accessGroupStore.addMembers(groupID, { 2002: 0 });
  gameStore.flushTableSync(TABLE);

  accessGroupStore.deleteMembers(groupID, [2002]);
  assert.deepEqual(persistedMembers(groupID).map((m) => m.memberID), [1001]);
});

test("reads still hand out a shallow copy: getGroup does not copy the members array", () => {
  const groupID = createCleanGroup();
  const first = accessGroupStore.getGroup(groupID);
  const second = accessGroupStore.getGroup(groupID);
  assert.notEqual(first, second);
  assert.equal(first.members, second.members, "reads must stay cheap: no members copy");
});
