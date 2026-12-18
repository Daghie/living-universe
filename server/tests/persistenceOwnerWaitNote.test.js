"use strict";

// #503: after a hard kill the next server waits for the old persistence-owner lease to run out
// (80-120 s with the 120 s lease) and used to say nothing for that whole time, which looks like a
// hang. While it waits, the acquire loop now logs one plain line at most every 10 s naming the old
// owner's pid and how long is left. Diagnosis: internal-docs DIAG-503 (lease wait, 81 s in the 16 Nov run).
//
//   node --test server/tests/persistenceOwnerWaitNote.test.js
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const sqliteStore = require("../src/gameStore/sqliteStore");
const persistenceWorker = require("../src/gameStore/persistenceWorker");
const logger = require("../src/utils/logger");

test("#503: a second owner waiting out a dead owner's live lease says so once, with the old pid and the seconds left", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-owner-wait-"));
  const dbPath = path.join(root, "wait.sqlite");
  sqliteStore.init(dbPath);
  // The "killed" server: it took the lease and never released it.
  sqliteStore.acquirePersistenceOwner("world", "world-supervisor:424242:dead-instance", { leaseMs: 1_500 });
  const notes = [];
  t.mock.method(logger, "warn", (text) => { notes.push(String(text)); });
  const controller = persistenceWorker._createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 1000 });
  t.after(async () => {
    try { await controller.shutdown(); } catch (_error) { /* test teardown */ }
    sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  controller.configureOwner({ role: "world", instanceId: "world-supervisor:515151:new-instance" });
  const startedAt = Date.now();
  const fence = controller.acquireOwner(dbPath, { leaseMs: 3_000, waitForAvailableMs: 4_000 });
  const waited = Date.now() - startedAt;
  assert.ok(fence && fence.epoch >= 2, "the new owner took the lease once the old one ran out");
  assert.ok(waited >= 1_000, `it really waited (${waited} ms)`);
  const waitNotes = notes.filter((text) => /previous persistence lease/.test(text));
  assert.equal(waitNotes.length, 1, `one note in a wait shorter than 10 s, got: ${JSON.stringify(notes)}`);
  assert.match(waitNotes[0], /waiting up to \d+ s for the previous persistence lease \(world, pid 424242\) to expire/);
  assert.match(waitNotes[0], /normal after a crash/);
});

test("#503: the note's words come from the refusal: role, pid and the seconds left, rounded up", () => {
  const { ownerWaitNote } = persistenceWorker._testing;
  const now = 1_000_000;
  const error = { code: "PERSISTENCE_OWNER_ACTIVE", ownerRole: "world", ownerInstanceId: "world-supervisor:1775974:c385",
    leaseExpiresAt: now + 82_100 };
  assert.equal(ownerWaitNote(error, now),
    "[DATABASE] waiting up to 83 s for the previous persistence lease (world, pid 1775974) to expire; normal after a crash");
  // A conflict refusal names no single owner: still one plain line, without a pid.
  assert.equal(ownerWaitNote({ code: "PERSISTENCE_OWNER_CONFLICT", leaseExpiresAt: now + 5_000 }, now),
    "[DATABASE] waiting up to 5 s for the previous persistence lease to expire; normal after a crash");
});
