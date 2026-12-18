"use strict";

// R39 FINAL retained wage retry (queue item 27): when the owed-wage map at /wagesOwed/<corp> cannot be READ, saveOwed() refuses the map write
// (R36 b: rewriting the map from a failed read would drop the other owed wages) and pay() must not skip the wage for ever
// (PLAYER_CORP_WAGE_NOT_SAVED + the 'NOT saved' WARN). R39's finding on the first fix: a record kept at its own key UNDER the owed map relies on
// the store merging the child into the row that could not be read - a store that rebuilds an unreadable row with only the new key would drop every
// sibling (the very loss R36 b blocks). The record is therefore kept under its OWN root, /wagesRetained/<corp>/<key> - a write that needs no read
// and is not below that row - and retryOwed() folds it into /wagesOwed/<corp> on the first pass whose map read answers (then drops the retained
// row), settling it with the same frozen net, the same `${key}:wage` commandID and member key. No debit is sent from a pass whose map read failed.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createWages } = require("../src/_secondary/playerCorporations/jobs/wages");

const CORP = 98000001;
const CORP2 = 98000002;
const CEO = 1;
const CEO2 = 2;
const MEMBER = 2129000114;

const JOB = { corporationID: CORP, characterID: MEMBER, key: "job:710", what: "building Testhull" };
const owedPath = (corpID) => `/wagesOwed/${corpID}`;
const retainedPath = (corpID) => `/wagesRetained/${corpID}`;
const enc = (key) => encodeURIComponent(key);
const TABLE = "playerCorpPlanning";

// A repo shaped like the real gameStore: a write to a nested path creates its parents and lands INSIDE the object the parent path reads
// back, a missing path is ENTRY_NOT_FOUND, and read() hands back a detached copy. state.readError makes every /wagesOwed/... read fail with
// READ_ERROR - the R36 (b) failure this item is about. While that row cannot be read, a write BELOW it rebuilds the row from nothing: the row
// then holds only the new key and every sibling is gone (the R39 finding, modelled so the separate root is what the rows bite on).
function makeRepo() {
  const root = {};
  const state = { readError: false, writes: [], removes: [], reads: [] };
  const segmentsOf = (path) => String(path).split("/").filter(Boolean);
  const repo = {
    read: (table, path) => {
      state.reads.push(path);
      if (state.readError && String(path).startsWith("/wagesOwed/")) return { success: false, errorMsg: "READ_ERROR" };
      let current = root;
      for (const segment of segmentsOf(path)) {
        if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segment)) {
          return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
        }
        current = current[segment];
      }
      return { success: true, data: JSON.parse(JSON.stringify(current)) };
    },
    write: (table, path, value) => {
      state.writes.push(path);
      if (state.readError && String(path).startsWith("/wagesOwed/")) {
        // R39: the store could not read this row, so it rebuilds it with only this write's content.
        root.wagesOwed = {};
      }
      const segments = segmentsOf(path);
      let current = root;
      for (let i = 0; i < segments.length - 1; i += 1) {
        if (!(segments[i] in current) || current[segments[i]] === null || typeof current[segments[i]] !== "object") current[segments[i]] = {};
        current = current[segments[i]];
      }
      current[segments[segments.length - 1]] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      state.removes.push(path);
      const segments = segmentsOf(path);
      let current = root;
      for (let i = 0; i < segments.length - 1; i += 1) {
        if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segments[i])) {
          return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
        }
        current = current[segments[i]];
      }
      const finalKey = segments[segments.length - 1];
      if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, finalKey)) {
        return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
      }
      delete current[finalKey];
      return { success: true };
    },
  };
  // The stored state at a path, bypassing the readError fault: what the table holds, independent of what a read of it may answer.
  const inspect = (path) => {
    let current = root;
    for (const segment of segmentsOf(path)) {
      if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segment)) return { found: false, data: undefined };
      current = current[segment];
    }
    return { found: true, data: JSON.parse(JSON.stringify(current)) };
  };
  return { repo, state, readPath: (path) => repo.read(TABLE, path), inspect };
}

function ledgers({ taxRate = 0.1, balance = 1e9, retryMaxAgeMs = undefined } = {}) {
  const { repo, state, readPath, inspect } = makeRepo();
  const corp = { balance, calls: [], applied: new Set(), fault: [] };
  const corpWallet = {
    // No receiptOf reader: the retry horizon is the only guard, as in the R36 (a) rows.
    adjust: async (corporationID, division, delta, options, metadata) => {
      corp.calls.push({ corporationID, division, delta, commandID: metadata.commandID, idempotencyKey: options.idempotencyKey });
      const fault = corp.fault.shift();
      if (fault === "throw-before") throw new Error("WALLET_AUTHORITY_COMMIT_AMBIGUOUS (never landed)");
      if (!corp.applied.has(metadata.commandID)) {
        if (corp.balance + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
        corp.applied.add(metadata.commandID);
        corp.balance += delta;
      }
      return { success: true };
    },
  };
  const member = { posted: new Map(), calls: 0, fault: [], journal: [] };
  const wallets = {
    getWallet: (characterID) => ({ characterID, balance: 0, journal: [...member.journal] }),
    post: ({ characterID, key, amount, reason }) => {
      member.calls += 1;
      if (member.fault.shift()) return { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" };
      if (!member.posted.has(key)) member.posted.set(key, { characterID, amount, reason });
      return { success: true };
    },
  };
  const clock = { ms: 1_000_000 };
  const warns = [];
  const wages = createWages({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, taxRate } : id === CORP2 ? { corporationID: CORP2, ceoID: CEO2, taxRate } : null),
    corpWallet, wallets, repo, log: { warn: (line) => warns.push(line), info() {} }, now: () => clock.ms,
    ...(retryMaxAgeMs !== undefined ? { retryMaxAgeMs } : {}),
  });
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  wages.setWage({ corporationID: CORP2, characterID: CEO2, perJob: 5000 });
  return { wages, corp, member, repo, state, readPath, inspect, clock, warns };
}

test("R1: a wage whose owed-map read fails is kept under /wagesRetained - not below the unreadable owed row - and paid once the map reads again", async () => {
  const { wages, corp, member, state, readPath, inspect } = ledgers();
  state.readError = true;                               // every owed-map read fails (READ_ERROR, not ENTRY_NOT_FOUND)
  const result = await wages.pay({ ...JOB, key: "job:710" });
  assert.deepEqual(result, { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" }, "the pay answer is unchanged: no debit from a pass that could not read the map");
  assert.equal(corp.calls.length, 0, "fail closed: the wallet is not touched");
  assert.deepEqual(state.writes.filter((path) => String(path).startsWith("/wagesOwed/")), [], "nothing is written below the owed row whose read just failed (R39)");
  assert.deepEqual(state.removes.filter((path) => String(path).startsWith("/wagesOwed/")), [], "and nothing is removed below it either");
  const held = inspect(`${retainedPath(CORP)}/${enc("job:710")}`);
  assert.equal(held.found, true, "the wage is kept at its own key under the retained root");
  assert.equal(held.data.key, "job:710");
  assert.equal(held.data.net, 4500, "the frozen net is kept with the record");
  assert.equal(held.data.atMs, 1_000_000);
  const retained = inspect(retainedPath(CORP));
  assert.equal(retained.found && Object.keys(retained.data).length, 1, "exactly one retained record");

  state.readError = false;                              // the map is readable again; tickNow's retryWages runs retryOwed
  const done = await wages.retryOwed(CORP);
  assert.deepEqual(done, [{ key: "job:710", net: 4500, sale: false }], "the retained wage settles on the first readable pass");
  assert.equal(corp.calls.length, 1, "exactly one corp debit");
  assert.equal(corp.calls[0].commandID, "job:710:wage", "the same commandID an ordinary owed wage uses");
  assert.equal(corp.balance, 1e9 - 4500);
  assert.equal(member.posted.get("job:710:wage").amount, 4500, "the member is credited once, under the same key");
  assert.equal(member.calls, 1);
  assert.equal(wages.owedCount(CORP), 0);
  assert.deepEqual(readPath(owedPath(CORP)).data, {}, "the owed map is empty again (the record was dropped after the credit)");
  const after = inspect(retainedPath(CORP));
  assert.equal(after.found ? Object.keys(after.data).length : 0, 0, "the retained row was dropped after the fold");
});

test("R2: retaining a wage during a failed read drops no sibling owed record; the retry settles all three", async () => {
  const { wages, corp, member, state, readPath, inspect } = ledgers();
  corp.fault.push("throw-before");                      // ambiguous debit: the wage stays owed
  await wages.pay({ ...JOB, key: "job:711" });
  corp.fault.push("throw-before");
  await wages.pay({ ...JOB, key: "job:712" });
  const before = inspect(owedPath(CORP)).data;
  assert.deepEqual(Object.keys(before).sort(), [enc("job:711"), enc("job:712")]);

  state.readError = true;
  const refused = await wages.pay({ ...JOB, key: "job:713" });
  assert.deepEqual(refused, { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" });
  assert.equal(corp.calls.length, 2, "no debit for the refused wage");
  const after = inspect(owedPath(CORP)).data;           // bypasses the read fault: what the store actually holds
  assert.deepEqual(after, before, "the owed row is intact, not rebuilt with only the new key (R39)");
  const held = inspect(retainedPath(CORP));
  assert.equal(held.found && Object.keys(held.data).length, 1, "the refused wage is kept under the retained root instead of being lost; nothing else appeared");

  state.readError = false;
  const done = await wages.retryOwed(CORP, 4);
  assert.deepEqual(done.map((wage) => wage.key), ["job:711", "job:712", "job:713"], "all three owed wages settle, the retained one folded in before settling");
  assert.equal(corp.balance, 1e9 - 3 * 4500, "exactly three net wages paid");
  assert.equal(member.posted.size, 3);
  assert.equal(wages.owedCount(CORP), 0);
});

test("R3: a retained wage past the retry horizon is dead-lettered on the first readable pass, never re-sent", async () => {
  const { wages, corp, state, readPath, inspect, clock, warns } = ledgers({ retryMaxAgeMs: 60_000 });
  state.readError = true;
  await wages.pay({ ...JOB, key: "job:714" });
  assert.equal(corp.calls.length, 0);
  assert.equal(inspect(`${retainedPath(CORP)}/${enc("job:714")}`).found, true, "retained under the retained root while the map is unreadable");

  clock.ms += 120_000;                                  // the map stays unreadable past the horizon
  state.readError = false;
  const done = await wages.retryOwed(CORP);
  assert.deepEqual(done, [], "nothing is paid");
  assert.equal(corp.calls.length, 0, "no re-send past the horizon");
  assert.equal(wages.counters().deadLettered, 1);
  assert.equal(wages.owedCount(CORP), 1, "kept durable, never deleted");
  assert.equal(readPath(owedPath(CORP)).data[enc("job:714")].dead, true, "folded into the map and dead-lettered there");
  const held = inspect(retainedPath(CORP));
  assert.equal(held.found ? Object.keys(held.data).length : 0, 0, "the retained row is gone");
  assert.ok(warns.some((line) => /DEAD LETTER: wage job:714/.test(line)), warns.join(" | "));
});

test("R4: a failed-read retain never writes below the owed root - a store that rebuilds an unreadable row cannot drop siblings", async () => {
  const { wages, corp, state, inspect } = ledgers();
  corp.fault.push("throw-before");                      // two owed siblings already on the owed row
  await wages.pay({ ...JOB, key: "job:715" });
  corp.fault.push("throw-before");
  await wages.pay({ ...JOB, key: "job:716" });
  const before = inspect(owedPath(CORP)).data;
  assert.deepEqual(Object.keys(before).sort(), [enc("job:715"), enc("job:716")]);
  const writeMark = state.writes.length;
  const removeMark = state.removes.length;

  state.readError = true;
  await wages.pay({ ...JOB, key: "job:717" });
  const outageWrites = state.writes.slice(writeMark);
  const outageRemoves = state.removes.slice(removeMark);
  assert.deepEqual(outageWrites.filter((path) => String(path).startsWith("/wagesOwed/")), [], `no write below the unreadable owed row (${outageWrites.join(", ")})`);
  assert.deepEqual(outageRemoves.filter((path) => String(path).startsWith("/wagesOwed/")), [], `no remove below the unreadable owed row (${outageRemoves.join(", ")})`);
  assert.deepEqual(inspect(owedPath(CORP)).data, before, "the store's owed row still holds both siblings (the R39 rebuild did not happen)");
  assert.equal(corp.calls.length, 2, "no debit for the refused wage");

  state.readError = false;
  const done = await wages.retryOwed(CORP);
  assert.deepEqual(done.map((wage) => wage.key), ["job:715", "job:716", "job:717"], "all three settle; the siblings were never lost");
  assert.equal(corp.balance, 1e9 - 3 * 4500);
  assert.equal(wages.owedCount(CORP), 0);
});

test("R5 (MAX_OWED finding): while the owed map is unreadable the retained wages count toward the cap - a new wage is refused before any debit", async () => {
  const { wages, corp, repo, state } = ledgers();
  const full = {};
  for (let i = 0; i < 200; i += 1) full[enc(`job:held:${i}`)] = { key: `job:held:${i}`, corporationID: CORP, net: 4500, atMs: 1 };
  repo.write(TABLE, retainedPath(CORP), full);         // 200 wages already kept during the outage
  const writeMark = state.writes.length;

  state.readError = true;
  const refused = await wages.pay({ ...JOB, key: "job:718" });
  assert.deepEqual(refused, { success: false, errorMsg: "PLAYER_CORP_WAGE_BACKLOG" }, "the retained root counts toward MAX_OWED");
  assert.equal(corp.calls.length, 0, "no debit for a refused wage");
  assert.deepEqual(state.writes.slice(writeMark).filter((path) => String(path).includes(enc("job:718"))), [], "nothing was written for the refused wage");
  assert.equal(wages.counters().backlogRefused, 1);
});

test("R6: a second pay() of the same job during the outage keeps the frozen retained record - no rewrite, no new amount", async () => {
  const { wages, corp, state, inspect } = ledgers();
  state.readError = true;
  await wages.pay({ ...JOB, key: "job:719" });          // kept with the net of the then-current wage (4500)
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 9999 });
  const first = inspect(`${retainedPath(CORP)}/${enc("job:719")}`);
  assert.equal(first.found, true, "kept under the retained root");
  const again = await wages.pay({ ...JOB, key: "job:719" });
  assert.deepEqual(again, { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" });
  assert.deepEqual(inspect(`${retainedPath(CORP)}/${enc("job:719")}`), first, "the retained record is untouched (the frozen net stays)");
  assert.equal(corp.calls.length, 0);

  state.readError = false;
  const done = await wages.retryOwed(CORP);
  assert.deepEqual(done, [{ key: "job:719", net: 4500, sale: false }], "the retry pays the frozen net, not the wage set during the outage");
  assert.equal(corp.balance, 1e9 - 4500);
});
