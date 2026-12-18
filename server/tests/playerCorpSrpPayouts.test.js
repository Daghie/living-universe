"use strict";

require("./helpers/testEnv")();

// SRP payouts against a corp wallet that replays a command ID's first answer,
// a refusal too, as LU's wallet authority does in process mode
// (helpers/playerCorp/replayingCorpWallet). A claim refused for want of ISK is
// paid under a new command ID per attempt once the corp has the ISK; a try
// whose outcome is unknown, or that a restart interrupted, repeats its ID, so
// a debit that landed is never paid twice. Driven by a fake clock and
// runPayouts; no timer ever fires.

const test = require("node:test");
const assert = require("node:assert/strict");

const { attemptCommandID, createPrograms } = require("../src/_secondary/playerCorporations/playerCorpPrograms");
const { createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const fakes = require("./helpers/playerCorp/piFakes");
const { replayingCorpWallet } = require("./helpers/playerCorp/replayingCorpWallet");

// Obviously synthetic IDs (ESI's example character ID style).
const CEO = 90000001;
const PILOT_A = 90000002;
const CORP = 98000001;
const SYSTEM = 30000001;
const T0 = Date.UTC(2026, 10, 22, 12, 0, 0);
const AMOUNT = 3_000_000;
// playerCorpPrograms' waits: an unknown outcome, and a refusal for want of ISK.
const RETRY_MS = 60 * 1000;
const FUNDS_RETRY_MS = 5 * 60 * 1000;
const BASE = `pcp-srp:${CORP}:1`;
const LINE = `SRP: Pilot A, Rifter lost in Alpha System (100% of ${AMOUNT.toLocaleString("en-US")} ISK)`;

function srpWorld({ balance = 0 } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = createPlayerCorpMemberStore({ repo: { ...fakes.memoryRepo(), flushTableSync: () => ({ success: true }) } });
  // save.failNext: the next programs row write is refused (a lost save).
  const save = { failNext: false };
  const programsStore = {
    ...store,
    savePrograms: (row) => {
      if (save.failNext) {
        save.failNext = false;
        return { success: false, errorMsg: "WRITE_FAILED" };
      }
      return store.savePrograms(row);
    },
  };
  const wallets = createMemberWallets({ store, now });
  const corporations = { [CORP]: { corporationID: CORP, ceoID: CEO, isNPC: false, taxRate: 0.1 } };
  const getCorporationRecord = (id) => corporations[id] || null;
  const { corp, corpWallet } = replayingCorpWallet({ corps: [CORP], balance });
  const home = { resolve: () => ({ office: null }), officeFor: () => null, dropToHangar: () => ({ success: false }), releaseReceipt: () => {} };
  // systems: what world data names a system; a missing one falls back to the bare ID, as wiring.js does.
  const systems = { [SYSTEM]: "Alpha System" };
  const warnings = [];
  const make = () => createPrograms({
    store: programsStore, corpWallet, getCorporationRecord, home, wallets, now,
    hullValue: () => AMOUNT, hullClassOf: () => null,
    systemName: (id) => systems[id] || String(id),
    setTimer: () => null, clearTimer: () => {},
    log: { warn: (text) => warnings.push(text), info() {} },
  });
  const w = { clock, store, save, wallets, corp, corpWallet, systems, warnings, programs: make() };
  assert.equal(w.programs.setSrp({ corporationID: CORP, requestedByCharacterID: CEO, enabled: true }).success, true);
  w.advance = (ms) => { clock.t += ms; };
  w.run = () => w.programs.runPayouts(CORP);
  // A restart: the old instance stops, a new one over the same store and wallets resumes.
  w.restart = async () => {
    await w.programs.stop();
    w.programs = make();
    w.programs.start();
    await w.programs.idle();
  };
  w.claim = (serial = 1) => store.getPrograms(CORP).claims.find((claim) => claim.serial === serial);
  // Writes a claim back as a lost save would have left it.
  w.rewrite = (serial, patch, drop = []) => {
    const row = store.getPrograms(CORP);
    row.claims = row.claims.map((claim) => {
      if (claim.serial !== serial) return claim;
      const next = { ...claim, ...patch };
      for (const field of drop) delete next[field];
      return next;
    });
    store.savePrograms(row);
  };
  w.fund = (isk) => { corp.balance[CORP] += isk; };
  w.ids = () => corp.adjusts.map((entry) => entry.commandID);
  w.credits = (characterID = PILOT_A) => wallets.getWallet(characterID).journal.filter((entry) => String(entry.key).startsWith("pcp-srp:"));
  w.file = async ({ characterID = PILOT_A, name = "Pilot A", key = "loss:a:1" } = {}) => {
    const filed = w.programs.fileClaim({
      member: { corporationID: CORP, characterID, pilot: { characterName: name }, lossCount: 1, lastLoss: { key, solarSystemID: SYSTEM } },
      hull: { typeID: 587, name: "Rifter" },
      cause: "idle",
    });
    assert.equal(filed.success, true, JSON.stringify(filed));
    await filed.data.payout;
    return filed.data.claim;
  };
  return w;
}

function assertPaidOnce(w, { startBalance, ids }) {
  assert.deepEqual(w.ids(), ids, "the command IDs sent, in order");
  assert.equal(w.corp.balance[CORP], startBalance - AMOUNT, "the corp paid once");
  assert.equal(w.corp.seen.size, 1, "one command ID moved ISK");
  const credits = w.credits();
  assert.equal(credits.length, 1, "one member credit");
  assert.equal(credits[0].key, `${BASE}:member`);
  assert.equal(credits[0].amount, AMOUNT);
  assert.equal(w.claim().status, "paid");
}

test("attemptCommandID: attempt 0 (or none) is the base ID, attempt n is base:n", () => {
  assert.equal(attemptCommandID("pcp-srp:1:2", 0), "pcp-srp:1:2");
  assert.equal(attemptCommandID("pcp-srp:1:2", undefined), "pcp-srp:1:2");
  assert.equal(attemptCommandID("pcp-srp:1:2", -3), "pcp-srp:1:2");
  assert.equal(attemptCommandID("pcp-srp:1:2", 1), "pcp-srp:1:2:1");
  assert.equal(attemptCommandID("pcp-srp:1:2", "4"), "pcp-srp:1:2:4");
});

test("SRP: refused for want of ISK, then funded: a new command ID per attempt, paid exactly once", async () => {
  const w = srpWorld({ balance: 0 });
  const filed = await w.file();
  assert.equal(filed.attempt, 0, "a new claim starts at attempt 0");
  assert.deepEqual(w.ids(), [BASE]);
  let claim = w.claim();
  assert.equal(claim.status, "approved");
  assert.equal(claim.attempt, 1, "the refusal took the claim to the next attempt");
  assert.equal(claim.lastError, "the SRP division cannot cover it");
  assert.equal(claim.description, LINE, "the journal line is pinned at the first try");
  assert.match(w.warnings.at(-1), new RegExp(`under ${BASE}:`));

  // Not due yet: nothing sent.
  w.advance(FUNDS_RETRY_MS - 1);
  await w.run();
  assert.deepEqual(w.ids(), [BASE]);

  // Due, still no ISK: the next ID is refused too.
  w.advance(1);
  await w.run();
  assert.deepEqual(w.ids(), [BASE, `${BASE}:1`]);
  claim = w.claim();
  assert.equal(claim.status, "approved");
  assert.equal(claim.attempt, 2);
  assert.equal(w.credits().length, 0);

  w.fund(10_000_000);
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, `${BASE}:1`, `${BASE}:2`] });
  assert.equal(w.claim().attempt, 2, "the attempt that paid");

  // The regression: the wallet authority refuses the first ID for ever, funded or not.
  const replay = await w.corpWallet.adjust(CORP, 1000, -AMOUNT, { description: LINE }, { commandID: BASE });
  assert.equal(replay.errorMsg, "INSUFFICIENT_FUNDS");
  assert.equal(replay.duplicate, true);

  // Paid claims are left alone.
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assert.equal(w.ids().length, 4, "only the probe above was added");
});

test("SRP: a debit that landed with its answer lost is replayed under the same ID and never paid twice", async () => {
  const w = srpWorld({ balance: 10_000_000 });
  w.corp.loseNextAnswer = true;
  await w.file();
  const claim = w.claim();
  assert.equal(claim.status, "approved", "an unknown outcome goes back to approved");
  assert.equal(claim.attempt, 0, "an unknown outcome keeps the attempt");
  assert.equal(claim.nextAttemptAtMs, T0 + RETRY_MS);
  assert.equal(w.corp.balance[CORP], 10_000_000 - AMOUNT, "the debit landed");

  w.advance(RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE] });

  // A restart finds the claim paying again (its paid save lost): the same ID, nothing more.
  w.rewrite(1, { status: "paying", nextAttemptAtMs: 0 });
  await w.restart();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE, BASE] });
});

test("SRP: a wallet that throws before acting keeps the attempt; the same ID pays once a minute later", async () => {
  const w = srpWorld({ balance: 10_000_000 });
  w.corp.throwNext = true;
  await w.file();
  assert.equal(w.claim().attempt, 0);
  assert.equal(w.claim().lastError, "PLAYER_CORP_PROGRAMS_WALLET_FAILED");
  w.advance(RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE] });
});

test("SRP: a restart replaying a refused attempt counts the refusal and pays under the next ID", async () => {
  const w = srpWorld({ balance: 0 });
  await w.file();
  assert.equal(w.claim().attempt, 1);
  // As if the refusal's save was lost: still paying under attempt 0.
  w.rewrite(1, { status: "paying", attempt: 0, nextAttemptAtMs: 0 });
  w.fund(10_000_000);
  await w.restart();
  assert.deepEqual(w.ids(), [BASE, BASE], "the restart repeats the try's ID");
  assert.equal(w.claim().status, "approved");
  assert.equal(w.claim().attempt, 1, "the replayed refusal is counted");
  assert.equal(w.credits().length, 0, "nothing paid");
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE, `${BASE}:1`] });
});

test("SRP: a restart in a later refused attempt moves on; the refused ID never pays", async () => {
  const w = srpWorld({ balance: 0 });
  await w.file();
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assert.deepEqual(w.ids(), [BASE, `${BASE}:1`]);
  assert.equal(w.claim().attempt, 2);
  w.rewrite(1, { status: "paying", attempt: 1, nextAttemptAtMs: 0 });
  w.fund(10_000_000);
  await w.restart();
  assert.deepEqual(w.ids(), [BASE, `${BASE}:1`, `${BASE}:1`]);
  assert.equal(w.claim().attempt, 2);
  assert.equal(w.claim().status, "approved");
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, `${BASE}:1`, `${BASE}:1`, `${BASE}:2`] });
  assert.equal(w.corp.seen.has(`${BASE}:1`), false);
});

test("SRP: a refusal whose save fails stays paying under its attempt and is counted on the next run", async () => {
  const w = srpWorld({ balance: 0 });
  // The first debit's refusal is not saved: the row write right after it fails.
  const adjust = w.corpWallet.adjust;
  let first = true;
  w.corpWallet.adjust = async (...args) => {
    if (first) w.save.failNext = true;
    first = false;
    return adjust(...args);
  };
  await w.file();
  assert.equal(w.claim().status, "paying", "the refusal was not saved");
  assert.equal(w.claim().attempt, 0);
  w.fund(10_000_000);
  await w.run();
  assert.equal(w.claim().attempt, 1, "the replayed refusal is counted");
  assert.equal(w.claim().status, "approved");
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE, `${BASE}:1`] });
});

test("SRP: a claim saved before attempts (no attempt, no line) stuck on a refused ID is paid once funded", async () => {
  const w = srpWorld({ balance: 0 });
  await w.file();
  // As the old code left it: approved, its base ID refused on record, no attempt and no pinned line.
  w.rewrite(1, { status: "approved", nextAttemptAtMs: 0 }, ["attempt", "description"]);
  w.fund(10_000_000);
  await w.run();
  assert.deepEqual(w.ids(), [BASE, BASE], "attempt 0 is the claim's own command ID");
  assert.equal(w.corp.adjusts[1].description, LINE, "the old code's line, so the receipt replays");
  assert.equal(w.claim().description, LINE, "the line is pinned on the old claim");
  assert.equal(w.claim().attempt, 1);
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE, `${BASE}:1`] });
});

test("SRP: a claim saved before attempts, paying, whose debit landed: only its own ID, paid once", async () => {
  const w = srpWorld({ balance: 10_000_000 });
  w.corp.loseNextAnswer = true;
  await w.file();
  w.rewrite(1, { status: "paying", nextAttemptAtMs: 0 }, ["attempt", "description"]);
  await w.restart();
  assert.equal(w.claim().description, LINE, "pinned before the debit");
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE] });
  assert.equal(w.ids().some((id) => id !== BASE), false, "no :1 ever");
});

test("SRP: the journal line is pinned, so a replay sends the same words when a system no longer resolves", async () => {
  const w = srpWorld({ balance: 10_000_000 });
  w.corp.loseNextAnswer = true;
  await w.file();
  // World data not loaded: the system's name falls back to its bare ID.
  delete w.systems[SYSTEM];
  w.advance(RETRY_MS);
  await w.run();
  assert.deepEqual([...new Set(w.corp.adjusts.map((entry) => entry.description))], [LINE], "one line across the claim's debits");
  assert.equal(w.claim().description, LINE);
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, BASE] });
});

test("SRP: the pinned line is sent for every attempt after a refusal", async () => {
  const w = srpWorld({ balance: 0 });
  await w.file();
  delete w.systems[SYSTEM];
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  w.fund(10_000_000);
  w.advance(FUNDS_RETRY_MS);
  await w.run();
  assertPaidOnce(w, { startBalance: 10_000_000, ids: [BASE, `${BASE}:1`, `${BASE}:2`] });
  assert.deepEqual([...new Set(w.corp.adjusts.map((entry) => entry.description))], [LINE]);
});
