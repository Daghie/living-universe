"use strict";

// A bounty bucket must be payable the moment it is booked, and a payout that
// exhausted its retries must stay stopped.
//
// Both rules come from the same production failure. On 2026-09-01 six NPC
// bounty buckets were booked against ids 2120004165-2120004168. Those are not
// characters -- the world's characters are 140000001-140000006 and that range
// is the dynamic entity-id range. Killmail 2218 shows why: the victim had
// `victimCharacterID: null` and the final attacker was a Guristas pirate
// carrying `characterID: 2120004168`, its own entity id. The Living Universe
// had a pirate kill a rat, and the bounty was booked to the pirate.
//
// `resolveAttackerCharacterID` takes the first positive integer out of eleven
// candidate fields and never asks whether it names a character, so the bucket
// was created; `walletState.applyAdjustCharacterBalance` then answered
// CHARACTER_NOT_FOUND on every attempt, and `flushDuePayouts` only deletes a
// bucket on success. 630,000 ISK sat pending for 29 hours.
//
// The retry ceiling did not stop it either. The jobs dead-lettered twice, and
// both times the next startup's reconcile re-scheduled them, which resets
// `attempt` to 0 (durableSchedulerProcess.worker.js:210 -- reviving a
// dead-lettered job deliberately starts it on a clean budget). A ceiling that
// every restart resets is not a ceiling.

// Must precede every product import: gameStore refuses to load in a node:test
// process that has not attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const bountyRuntime = require(path.join(
  __dirname,
  "../src/services/bounty/bountyRuntime",
));

const REAL_CHARACTER_ID = 140000001;
// One of the six from the incident: a Living Universe pirate's entity id.
const NPC_ENTITY_ID = 2120004165;
const JITA = 30000142;

/** A character store that knows about exactly one pilot. */
function characterStateWith(knownIDs = [REAL_CHARACTER_ID]) {
  const known = new Set(knownIDs.map(String));
  return {
    getCharacterRecord(characterID) {
      return known.has(String(characterID))
        ? { characterID: Number(characterID) }
        : null;
    },
  };
}

function setUp(options = {}) {
  bountyRuntime._testing.resetForTests();
  bountyRuntime._testing.configureForTests({
    timerEnabled: false,
    nowProvider: () => 1_000,
    characterState: characterStateWith(options.knownIDs),
  });
}

function killBy(characterID) {
  return bountyRuntime.recordNpcBountyKill(
    { itemID: 900 + (characterID % 100), typeID: 16994, bounty: 90_000, systemID: JITA },
    { characterID },
    {},
  );
}

/** A scheduler double recording what reconcile did to it. */
function schedulerWith(jobs = []) {
  return {
    scheduled: [],
    cancelled: [],
    schedule(job) {
      this.scheduled.push(job.jobID);
      return Promise.resolve(job);
    },
    cancel(jobID) {
      this.cancelled.push(jobID);
      return Promise.resolve(true);
    },
    list() {
      return Promise.resolve(jobs);
    },
  };
}

test("a kill credited to something that is not a character books nothing", () => {
  setUp();
  assert.equal(killBy(NPC_ENTITY_ID), null, "the kill is not recorded");
  assert.equal(
    bountyRuntime.listPendingBuckets().length,
    0,
    "and no bucket is left behind to retry forever",
  );
});

test("a kill credited to a real character is unaffected", () => {
  setUp();
  const recorded = killBy(REAL_CHARACTER_ID);
  assert.ok(recorded, "the kill is recorded");
  assert.equal(recorded.characterID, REAL_CHARACTER_ID);
  const [bucket] = bountyRuntime.listPendingBuckets();
  assert.equal(bucket.characterID, REAL_CHARACTER_ID);
  assert.equal(bucket.amount, 90_000);
});

test("a character store that cannot answer books the bounty rather than dropping it", () => {
  // The distinction that matters: "this pilot does not exist" is a fact, and a
  // store that threw is not. Dropping the ISK on the second one would turn a
  // transient read failure into a silent loss.
  bountyRuntime._testing.resetForTests();
  bountyRuntime._testing.configureForTests({
    timerEnabled: false,
    nowProvider: () => 1_000,
    characterState: {
      getCharacterRecord() {
        throw new Error("CHARACTER_STORE_UNAVAILABLE");
      },
    },
  });
  assert.ok(killBy(REAL_CHARACTER_ID), "the kill is still recorded");
  assert.equal(bountyRuntime.listPendingBuckets().length, 1);
});

test("reconcile drops a bucket whose pilot no longer exists, and cancels its job", async () => {
  // The recovery half: buckets booked before the guard above existed are
  // already in the table, and nothing else would ever remove them.
  setUp();
  killBy(REAL_CHARACTER_ID);
  bountyRuntime._testing.configureForTests({
    characterState: characterStateWith([]),
  });

  const scheduler = schedulerWith();
  const result = await bountyRuntime.attachDurableScheduler(scheduler);

  assert.equal(result.dropped, 1, "the unpayable bucket is dropped");
  assert.equal(result.scheduled, 0, "and never re-armed");
  assert.equal(bountyRuntime.listPendingBuckets().length, 0);
  assert.deepEqual(scheduler.scheduled, []);
  assert.equal(scheduler.cancelled.length, 1, "its scheduler job is cancelled too");
});

test("reconcile leaves a dead-lettered job parked instead of reviving it", async () => {
  setUp();
  const recorded = killBy(REAL_CHARACTER_ID);
  const jobID = bountyRuntime._testing.buildDurablePayoutJobID(recorded.bucketKey);

  const scheduler = schedulerWith([
    { jobID, type: bountyRuntime.DURABLE_PAYOUT_JOB_TYPE, state: "dead-letter" },
  ]);
  const result = await bountyRuntime.attachDurableScheduler(scheduler);

  assert.equal(result.parked, 1, "the exhausted job is reported");
  assert.equal(result.scheduled, 0, "and not re-scheduled");
  assert.deepEqual(scheduler.scheduled, [], "so its attempt budget is not reset");
  assert.equal(
    bountyRuntime.listPendingBuckets().length,
    1,
    "the bucket survives, because a payable bounty is still owed",
  );
});

test("reconcile still arms a healthy bucket", async () => {
  setUp();
  const recorded = killBy(REAL_CHARACTER_ID);
  const scheduler = schedulerWith();
  const result = await bountyRuntime.attachDurableScheduler(scheduler);

  assert.equal(result.scheduled, 1);
  assert.equal(result.dropped, 0);
  assert.equal(result.parked, 0);
  assert.deepEqual(scheduler.scheduled, [
    bountyRuntime._testing.buildDurablePayoutJobID(recorded.bucketKey),
  ]);
});

test("a scheduler with no list() reconciles as it always did", async () => {
  // bindDurableScheduler only requires schedule(), so the dead-letter read has
  // to be optional rather than a new requirement on the seam.
  setUp();
  killBy(REAL_CHARACTER_ID);
  const scheduler = {
    scheduled: [],
    schedule(job) {
      this.scheduled.push(job.jobID);
      return Promise.resolve(job);
    },
  };
  const result = await bountyRuntime.attachDurableScheduler(scheduler);
  assert.equal(result.scheduled, 1);
  assert.equal(scheduler.scheduled.length, 1);
});

// Synthetic LU pilots have character records too, but the player wallet cannot pay them.
for (const pilotID of [2120003490, 2140000500]) {
  test(`B1: an LU pilot record (${pilotID}) books neither bounty nor job`, async () => {
    setUp({ knownIDs: [REAL_CHARACTER_ID, pilotID] });
    const scheduler = schedulerWith();
    await bountyRuntime.attachDurableScheduler(scheduler);
    assert.equal(killBy(pilotID), null);
    assert.equal(bountyRuntime.listPendingBuckets().length, 0);
    await Promise.resolve();
    assert.deepEqual(scheduler.scheduled, []);
  });

  test(`B2: reconcile drops an old LU pilot bucket (${pilotID}) and cancels its parked job`, async t => {
    setUp({ knownIDs: [REAL_CHARACTER_ID, pilotID] });
    const { createTableRepository } = require("../src/gameStore/tableRepository");
    const repo = createTableRepository("service:bounty", { strict: true });
    const key = bountyRuntime._testing.buildBucketKey(pilotID, JITA, 1_201_000);
    repo.ensureTable(bountyRuntime.PENDING_TABLE_NAME);
    assert.equal(repo.write(bountyRuntime.PENDING_TABLE_NAME, "/", {
      [key]: { characterID: pilotID, solarSystemID: JITA, payoutAtMs: 1_201_000,
        amount: 90_000, kills: 1, npcTypes: {}, sourceReferences: [] },
    }).success, true);
    t.after(() => {
      repo.write(bountyRuntime.PENDING_TABLE_NAME, "/", {});
      bountyRuntime._testing.resetForTests();
    });
    bountyRuntime._testing.configureForTests({ persistenceEnabled: true });
    const jobID = bountyRuntime._testing.buildDurablePayoutJobID(key);
    const scheduler = schedulerWith([
      { jobID, type: bountyRuntime.DURABLE_PAYOUT_JOB_TYPE, state: "dead-letter" },
    ]);
    const result = await bountyRuntime.attachDurableScheduler(scheduler);
    assert.equal(result.dropped, 1);
    assert.equal(result.parked, 0);
    assert.equal(result.scheduled, 0);
    assert.equal(bountyRuntime.listPendingBuckets().length, 0);
    assert.deepEqual(scheduler.scheduled, []);
    assert.deepEqual(scheduler.cancelled, [jobID]);
    // EveJS 261028.1 keeps its recorded payout events under __events in the same table.
    const { __events: _events, ...buckets } = repo.read(bountyRuntime.PENDING_TABLE_NAME, "/").data;
    assert.deepEqual(buckets, {});
  });
}
