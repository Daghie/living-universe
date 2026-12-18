"use strict";

// The lost-write detector.
//
// gameStore.read hands back the LIVE cache object, and every owner module is
// written against that: mutate it in place, write the same root or row back.
// The write half is what makes the change durable, and it is easy to forget --
// the process keeps the new value, the disk keeps the old one, and the change
// reappears as missing after a restart. Nothing catches that today.
//
// Detached reads would clone whole tables on hot paths and frozen reads would
// throw inside every in-place owner, so neither fits this cache
// (gameStore/tableRepository.js says so at length). What does fit is an
// instrument: fingerprint a table when it is read, check the fingerprint the
// next time anything touches that table, and if it changed while the mutation
// revision did not, somebody edited the cache and never wrote it back.
//
// Both test env files arm it by default. These cases toggle it explicitly to
// exercise detection and the opt-out independently of the invoking command.
//
// Tracker item 2026-09-04-test-lane-detector-for-in-place-store-mutations.

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));

const TABLE = "mail";

test.beforeEach(() => {
  assert.equal(
    gameStore.setMutationDetectorEnabled(true),
    true,
    "the detector refused to arm -- it only arms inside a node:test process",
  );
});

test.afterEach(() => {
  gameStore.setMutationDetectorEnabled(false);
});

test.after(() => {
  gameStore._closeSqliteForTests();
});

test("a live read that is mutated and never written back is caught on the next read", () => {
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/10", { unread: 0 });

  const live = gameStore.read(TABLE, "/mailboxes/10").data;
  live.unread = 7; // the write that should follow this never happens

  assert.throws(
    () => gameStore.read(TABLE, "/mailboxes/10"),
    (error) => {
      assert.match(error.message, /mail/, "the failure should name the table");
      assert.match(error.message, /mailboxes\/10/, "the failure should name the path");
      return true;
    },
  );
});

test("the ordinary read-mutate-write-back shape is not reported", () => {
  // This is what almost every owner module does, and if the detector called it
  // a fault it would be unusable. The write is what makes it fine, and the
  // revision bump is how the detector knows.
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/11", { unread: 0 });

  const live = gameStore.read(TABLE, "/mailboxes/11").data;
  live.unread = 3;
  gameStore.write(TABLE, "/mailboxes/11", live);

  assert.equal(gameStore.read(TABLE, "/mailboxes/11").data.unread, 3);
});

test("a write to another path in the table also clears the suspicion", () => {
  // The watch is per table, not per path: a write anywhere in the table bumps
  // the revision, and the detector will not claim a change it cannot attribute.
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/12", { unread: 0 });

  const live = gameStore.read(TABLE, "/mailboxes/12").data;
  live.unread = 9;
  gameStore.write(TABLE, "/mailboxes/13", { unread: 0 });

  assert.equal(gameStore.read(TABLE, "/mailboxes/12").data.unread, 9);
});

test("with the detector off, the same lost write goes unreported", () => {
  gameStore.setMutationDetectorEnabled(false);
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/14", { unread: 0 });

  const live = gameStore.read(TABLE, "/mailboxes/14").data;
  live.unread = 4;

  assert.equal(gameStore.read(TABLE, "/mailboxes/14").data.unread, 4);
});

test("a lost write is caught by a flush as well as by a read", () => {
  // A table that is read, mutated and then flushed writes the mutated value to
  // disk without ever being marked dirty for it -- so the flush is the other
  // moment worth checking, and the last one before the evidence is gone.
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/15", { unread: 0 });
  gameStore.flushTableSync(TABLE);

  const live = gameStore.read(TABLE, "/mailboxes/15").data;
  live.unread = 6;

  assert.throws(
    () => gameStore.flushTableSync(TABLE),
    (error) => {
      assert.equal(error.name, "LostWriteError");
      return true;
    },
  );
});
