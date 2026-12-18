"use strict";

// W83 wages hardening (queue W78-11, from the R36 notes a-c on the installed W1 fix): three money-safety holes in wages.js, one row each.
// Ra (a): intentDurable is written AFTER the fence, so a crash copy can say false while the debit it guarded was sent; a restart past the
//         horizon must not re-send (the receipts that would answer a replay may be gone).
// Rb (b): a FAILED owed read used to look like an empty map, and saveOwed then rewrote /wagesOwed/<corp> with the one new record (every
//         other owed wage lost). A failed read must refuse the write; ENTRY_NOT_FOUND (no entry yet) must still write.
// Rc (c): the N1 member-journal cap proof assumes a monotone wall clock. A backward jump can make an entry posted AFTER the wage look older
//         than it, which used to post a blind second credit; the record's max-seen timestamp now catches the jump and dead-letters instead.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createWages } = require("../src/_secondary/playerCorporations/jobs/wages");

const CORP = 98000001;
const CORP2 = 98000002;
const CEO = 1;
const CEO2 = 2;
const MEMBER = 2129000114;

const JOB = { corporationID: CORP, characterID: MEMBER, key: "job:700", what: "building Testhull" };
const owedPath = (corpID) => `/wagesOwed/${corpID}`;
const enc = (key) => encodeURIComponent(key);

// A repo that answers the way gameStore does (R36 note b): ENTRY_NOT_FOUND = no entry yet; success + data = the entry; READ_ERROR = the
// read itself failed. state.readError makes every owed-map read fail; writes are deep-copied so on-disk copies are independent of memory.
function makeRepo() {
  const rows = {};
  const state = { readError: false, writes: [] };
  return {
    rows,
    state,
    repo: {
      read: (table, path) => {
        if (state.readError && path.startsWith("/wagesOwed/")) return { success: false, errorMsg: "READ_ERROR" };
        if (!Object.prototype.hasOwnProperty.call(rows, path)) return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
        return { success: true, data: rows[path] };
      },
      write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); state.writes.push(path); return { success: true }; },
    },
  };
}

function ledgers({ taxRate = 0.1, balance = 1e9, retryMaxAgeMs = undefined } = {}) {
  const { repo, rows, state } = makeRepo();
  const corp = { balance, calls: [], applied: new Set(), fault: [] };
  const corpWallet = {
    // No receiptOf reader: the 12 h/rules horizon is the only guard in these rows, exactly the R36 (a) case (the receipt windows evict).
    adjust: async (corporationID, division, delta, options, metadata) => {
      corp.calls.push({ corporationID, division, delta, commandID: metadata.commandID, idempotencyKey: options.idempotencyKey });
      const fault = corp.fault.shift();
      if (fault === "throw-before") throw new Error("WALLET_AUTHORITY_COMMIT_AMBIGUOUS (never landed)");
      if (!corp.applied.has(metadata.commandID)) {
        if (corp.balance + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
        corp.applied.add(metadata.commandID);
        corp.balance += delta;
      }
      if (fault === "throw-after") throw new Error("WALLET_AUTHORITY_COMMIT_AMBIGUOUS (landed)");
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
  const make = () => createWages({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, taxRate } : id === CORP2 ? { corporationID: CORP2, ceoID: CEO2, taxRate } : null),
    corpWallet, wallets, repo, log: { warn: (line) => warns.push(line), info() {} }, now: () => clock.ms,
    ...(retryMaxAgeMs !== undefined ? { retryMaxAgeMs } : {}),
  });
  const wages = make();
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  wages.setWage({ corporationID: CORP2, characterID: CEO2, perJob: 5000 });
  return { wages, make, corp, member, rows, state, clock, warns };
}

test("Ra (R36 a): a crash between the durable intent and the debit - a restart past the horizon re-sends nothing", async () => {
  const { wages, make, corp, rows, clock } = ledgers({ retryMaxAgeMs: 60_000 });
  corp.fault.push("throw-after");                       // the debit LANDED and the wallet call threw: the wage is owed
  const first = await wages.pay(JOB);
  assert.equal(first.retry, true);
  assert.equal(corp.calls.length, 1);
  const onDisk = rows[owedPath(CORP)][enc("job:700")];
  assert.equal(onDisk.intentDurable, true, "the normal save does write the flag");
  // The crash copy: the flag is written AFTER the fence, so the copy on disk can still say false (and earlier attempts) while the debit it guarded was sent.
  onDisk.intentDurable = false;
  onDisk.attempts = 0;
  clock.ms += 120_000;                                  // a restart well past the horizon
  const restarted = make();
  const calls = corp.calls.length;
  assert.deepEqual(await restarted.retryOwed(CORP), []);
  assert.equal(corp.calls.length, calls, "no re-send past the horizon");
  assert.equal(restarted.counters().deadLettered, 1);
  assert.equal(restarted.owedCount(CORP), 1, "kept durable, never deleted");
});

test("Rb (R36 b): a failed owed read refuses the save - the other owed records are never rewritten away; ENTRY_NOT_FOUND still writes", async () => {
  const { wages, make, corp, member, rows, state } = ledgers();
  // Two owed wages already on disk: a failed read must never rewrite the map down to the newest record.
  corp.fault.push("throw-before");
  await wages.pay({ ...JOB, key: "job:701" });
  corp.fault.push("throw-before");
  await wages.pay({ ...JOB, key: "job:702" });
  const path = owedPath(CORP);
  assert.deepEqual(Object.keys(rows[path]).sort(), [enc("job:701"), enc("job:702")]);
  const snapshot = JSON.parse(JSON.stringify(rows[path]));
  state.readError = true;                               // every owed-map read now fails (READ_ERROR, not ENTRY_NOT_FOUND)
  const result = await wages.pay({ ...JOB, key: "job:703" });
  assert.deepEqual(result, { success: false, errorMsg: "PLAYER_CORP_WAGE_NOT_SAVED" }, "the write is refused before any debit");
  assert.equal(corp.calls.length, 2, "no debit for the refused wage");
  assert.deepEqual(rows[path], snapshot, "the map was NOT rewritten: both existing owed records intact");
  assert.deepEqual(await wages.retryOwed(CORP), [], "a failed read retries nothing (it cannot see the records)");
  assert.deepEqual(rows[path], snapshot, "and rewrites nothing either");
  assert.ok(!rows[owedPath(CORP)][enc("job:703")], "no partial record leaked in");
  // ENTRY_NOT_FOUND is the one non-success answer that still writes: a corp with no owed entry yet.
  state.readError = false;
  member.fault.push(true);                              // keep the new record owed, so it stays on disk to be seen
  const fresh = await wages.pay({ corporationID: CORP2, characterID: MEMBER, key: "job:800", what: "building Otherhull" });
  assert.equal(fresh.retry, true, JSON.stringify(fresh));
  assert.deepEqual(Object.keys(rows[owedPath(CORP2)]), [enc("job:800")], "the first owed record of a fresh corp was written");
  assert.equal(make().owedCount(CORP2), 1);
});

test("Rc (R36 c): a backward wall clock cannot pass the member-journal cap check - the max-seen timestamp is used, no blind second credit", async () => {
  const { wages, corp, member, clock, warns } = ledgers({ retryMaxAgeMs: 12 * 60 * 60 * 1000 });
  member.fault.push(true);                              // the debit lands, the member credit fails: owed (attempts 1), atMs = 1,000,000
  const first = await wages.pay(JOB);
  assert.equal(first.retry, true);
  assert.equal(wages.owedCount(CORP), 1);
  // 500 entries were posted after the wage while the clock ran backwards: they carry timestamps below the wage, so the old N1 test sees
  // journal[0].atMs (500,000) < record.atMs (1,000,000), calls the journal "still reaching back before the wage", and posts a second credit.
  member.journal = Array.from({ length: 500 }, (_, i) => ({ key: `filler:${i}`, atMs: 500_000 }));
  clock.ms = 600_000;                                   // the clock is now BEHIND the highest time this record has seen (1,000,000)
  const posts = member.calls;
  assert.deepEqual(await wages.retryOwed(CORP), []);
  assert.equal(member.calls, posts, "no blind second credit");
  assert.equal(wages.counters().deadLettered, 1);
  assert.equal(wages.owedCount(CORP), 1, "kept durable, never deleted");
  // The dead-letter WARN is the only place an operator sees why the wage stopped: it must name the backward clock, not the generic cap reason.
  assert.ok(warns.some((line) => /DEAD LETTER: wage job:700/.test(line) && /wall clock went backwards/.test(line)), warns.join(" | "));
});

test("Rc2 (R36 c): a clock that rose after the intent and then fell back between atMs and the max seen is still backwards - no blind second credit", async () => {
  const { wages, corp, member, rows, clock, warns } = ledgers({ retryMaxAgeMs: 12 * 60 * 60 * 1000 });
  member.fault.push(true);                              // the debit lands, the member credit fails: owed (attempts 1), atMs = maxSeenMs = 1,000,000
  const first = await wages.pay(JOB);
  assert.equal(first.retry, true);
  const path = owedPath(CORP);
  // The clock rises to 2,000,000 while the wage is still owed: a retry at that time records 2,000,000 as the highest time seen (and fails to post again).
  clock.ms = 2_000_000;
  member.fault.push(true);
  assert.deepEqual(await wages.retryOwed(CORP), []);
  assert.equal(rows[path][enc("job:700")].maxSeenMs, 2_000_000, "the record keeps the highest wall-clock time it has seen");
  // The clock then falls back to 1,500,000: ABOVE atMs (1,000,000) but BELOW the 2,000,000 this record has seen. Comparing only against atMs
  // would call this a FORWARD clock, let the 500k-era journal pass the N1 cap proof, and post a blind second credit.
  member.journal = Array.from({ length: 500 }, (_, i) => ({ key: `filler:${i}`, atMs: 500_000 }));
  clock.ms = 1_500_000;
  const posts = member.calls;
  assert.deepEqual(await wages.retryOwed(CORP), []);
  assert.equal(member.calls, posts, "no blind second credit");
  assert.equal(wages.counters().deadLettered, 1);
  assert.equal(wages.owedCount(CORP), 1, "kept durable, never deleted");
  assert.ok(warns.some((line) => /DEAD LETTER: wage job:700/.test(line) && /wall clock went backwards/.test(line)), warns.join(" | "));
});

test("normal pay cycle unchanged: exact ISK totals before and after the hardening", async () => {
  const { wages, corp, member } = ledgers({ taxRate: 0.1 });
  const paid = await wages.pay(JOB);
  assert.deepEqual(paid, { success: true, data: { net: 4500, tax: 500 } });
  assert.equal(corp.balance, 1e9 - 4500, "the corp pays the net exactly once");
  assert.equal(corp.calls.length, 1);
  assert.equal(corp.calls[0].delta, -4500);
  assert.equal(corp.calls[0].division, 1000);
  assert.equal(corp.calls[0].idempotencyKey, "job:700:wage");
  assert.deepEqual(member.posted.get("job:700:wage"), { characterID: MEMBER, amount: 4500, reason: "Wage: building Testhull" });
  assert.equal(wages.owedCount(CORP), 0);
  await wages.pay(JOB);                                 // a repeat of the same job pays neither side again
  assert.equal(corp.balance, 1e9 - 4500);
  assert.equal(member.posted.size, 1);
});
