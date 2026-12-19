"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createWages } = require("../src/_secondary/playerCorporations/jobs/wages");

const CORP = 98000001;
const CEO = 1;
const MEMBER = 2129000114;

function setup({ taxRate = 0.1, balance = 1e9 } = {}) {
  const rows = {};
  const repo = {
    read: (table, path) => ({ success: true, data: rows[path] }),
    write: (table, path, value) => {
      rows[path] = value;
      return { success: true };
    },
  };
  const corp = { balance, adjusts: [], seen: new Set() };
  const corpWallet = {
    adjust: async (corporationID, division, delta, options, metadata) => {
      corp.adjusts.push({ corporationID, division, delta, options, metadata });
      if (corp.seen.has(metadata.commandID)) return { success: true, duplicate: true };
      if (corp.balance + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      corp.seen.add(metadata.commandID);
      corp.balance += delta;
      return { success: true };
    },
  };
  const posted = new Map();
  const wallets = {
    post: ({ characterID, key, amount, reason }) => {
      if (!posted.has(key)) posted.set(key, { characterID, amount, reason });
      return { success: true };
    },
  };
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, taxRate } : null);
  const make = () => createWages({ getCorporationRecord, corpWallet, wallets, repo });
  return { wages: make(), make, corp, posted, rows };
}

test("only the CEO sets the wage, it is saved, and 0 pays nothing", async () => {
  const { wages, make, corp, posted } = setup();
  assert.equal(wages.wageOf(CORP), 0);
  assert.deepEqual(await wages.pay({ corporationID: CORP, characterID: MEMBER, key: "job:1", what: "building X" }),
    { success: true, data: { net: 0, tax: 0 } });
  assert.equal(corp.adjusts.length, 0);
  assert.equal(posted.size, 0);
  assert.equal(wages.setWage({ corporationID: CORP, characterID: MEMBER, perJob: 5000 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(wages.setWage({ corporationID: CORP, characterID: CEO, perJob: -1 }).errorMsg, "PLAYER_CORP_WAGE_INVALID");
  assert.equal(wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 1.5 }).errorMsg, "PLAYER_CORP_WAGE_INVALID");
  assert.deepEqual(wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 }), { success: true, data: { perJob: 5000 } });
  assert.equal(make().wageOf(CORP), 5000, "read back after a restart");
});

test("the member gets the wage less corp tax from the master wallet, once per job", async () => {
  const { wages, corp, posted } = setup({ taxRate: 0.1 });
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  const first = await wages.pay({ corporationID: CORP, characterID: MEMBER, key: "job:900", what: "building Testhull" });
  assert.deepEqual(first, { success: true, data: { net: 4500, tax: 500 } });
  assert.equal(corp.adjusts[0].division, 1000);
  assert.equal(corp.adjusts[0].delta, -4500);
  assert.equal(corp.adjusts[0].metadata.commandID, "job:900:wage");
  assert.deepEqual(posted.get("job:900:wage"), { characterID: MEMBER, amount: 4500, reason: "Wage: building Testhull" });
  // Paid again after a restart: both sides are keyed.
  await wages.pay({ corporationID: CORP, characterID: MEMBER, key: "job:900", what: "building Testhull" });
  assert.equal(corp.balance, 1e9 - 4500);
  assert.equal(posted.size, 1);
});

test("a corp that cannot pay pays nothing and says so", async () => {
  const { wages, posted } = setup({ balance: 100 });
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  const result = await wages.pay({ corporationID: CORP, characterID: MEMBER, key: "job:900", what: "building Testhull" });
  assert.deepEqual(result, { success: false, errorMsg: "INSUFFICIENT_FUNDS" });
  assert.equal(posted.size, 0);
});

test("a job's wage costs the corp the wage less corp tax, what pay() debits (V-8)", () => {
  const { wages } = setup({ taxRate: 0.1 });
  assert.equal(wages.netOf(CORP), 0, "no wage set");
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  assert.equal(wages.netOf(CORP), 4500);
});

// ---- W1 wages fix: a wage that is not known paid is OWED and retried under the same ids -----------------------------------------------------------------------------
// A programmable pair of ledgers: the corp wallet dedupes on commandID (like the wallet helper's receipts), the member wallet on key; `corpFault` / `memberFault` decide
// the next answer. 'throw-after' = the debit LANDED and the call threw (the helper's save timed out: COMMIT_AMBIGUOUS); 'throw-before' = it never landed.
function ledgers({ taxRate = 0.1, balance = 1e9, flush = null, retryMaxAgeMs = undefined, layout = null, noReceipts = false } = {}) {
  const rows = {};
  const writes = [];
  const repo = {
    read: (table, path) => ({ success: true, data: rows[path] }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); writes.push(path); return { success: true }; },
  };
  const corp = { balance, calls: [], applied: new Map(), fault: [], windowFull: false, unreadable: false, withReceipts: !noReceipts };
  const corpWallet = {
    // read-only receipt lookup + the eviction signal, as wiring.js exposes them
    ...{ get receiptOf() { return corp.withReceipts ? (corporationID, commandID) => { if (corp.unreadable) throw new Error("receipt unreadable"); return corp.applied.has(commandID) ? { commandID, result: { success: true } } : null; } : undefined; },
      get receiptWindowFull() { return corp.withReceipts ? () => corp.windowFull : undefined; } },
    adjust: async (corporationID, division, delta, options, metadata) => {
      corp.calls.push({ delta, commandID: metadata.commandID, idempotencyKey: options.idempotencyKey, division });
      const fault = corp.fault.shift();
      if (fault && typeof fault === "object") return { success: false, errorMsg: fault.answer };
      if (fault === "throw-before") throw new Error("WALLET_AUTHORITY_COMMIT_AMBIGUOUS (never landed)");
      if (!corp.applied.has(metadata.commandID)) {
        if (corp.balance + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
        corp.applied.set(metadata.commandID, delta);
        corp.balance += delta;
      }
      if (fault === "throw-after") throw new Error("WALLET_AUTHORITY_COMMIT_AMBIGUOUS (landed)");
      if (fault === "ambiguous-flag") return { success: false, ambiguous: true, errorMsg: "FLUSH_PENDING" };
      return { success: true };
    },
  };
  if (noReceipts) { delete corpWallet.receiptOf; delete corpWallet.receiptWindowFull; }   // a wallet WITHOUT the reader (the getters above were copied at spread time, so a later flag never removes it)
  const member = { posted: new Map(), calls: 0, fault: [], extraJournal: 0, fillerAtMs: 0 };
  const wallets = {
    // the member journal as playerCorpWallet exposes it: the posted entries (+ filler to model a journal at its cap)
    getWallet: (characterID) => ({ characterID, balance: 0, journal: [...Array.from({ length: member.extraJournal }, (_, i) => ({ key: `filler:${i}`, atMs: member.fillerAtMs })), ...[...member.posted.keys()].map(key => ({ key, atMs: 2_000_000 }))] }),
    post: ({ characterID, key, amount, reason }) => {
      member.calls += 1;
      if (member.fault.shift()) return { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" };
      if (!member.posted.has(key)) member.posted.set(key, { characterID, amount, reason });
      return { success: true };
    },
  };
  const tax = { rate: taxRate };
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, taxRate: tax.rate } : null);
  const warns = [];
  const clock = { ms: 1_000_000 };
  const fences = [];
  const make = () => createWages({ getCorporationRecord, corpWallet, wallets, repo, log: { warn: line => warns.push(line), info() {} }, now: () => clock.ms,
    ...(flush ? { syncWaitMs: () => 250, flushTable: (tableName, fence) => { fences.push([tableName, fence]); return flush(tableName); } } : {}),
    ...(retryMaxAgeMs !== undefined ? { retryMaxAgeMs } : {}), ...(layout ? { walletLayout: { keyFor: () => layout.key } } : {}) });
  const wages = make();
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  return { wages, make, corp, member, rows, tax, warns, clock, fences };
}
const JOB = { corporationID: CORP, characterID: MEMBER, key: "job:700", what: "building Testhull" };

test("W1: an ambiguous debit that LANDED (the call threw) is owed: the retry pays the member exactly once, the corp is debited once, every attempt used the same commandID", async () => {
  const { wages, corp, member } = ledgers();
  corp.fault.push("throw-after");
  const first = await wages.pay(JOB);
  assert.equal(first.success, false);
  assert.equal(first.retry, true, "owed, not failed");
  assert.equal(wages.owedCount(CORP), 1);
  assert.equal(member.posted.size, 0, "the member has not been credited yet");
  const done = await wages.retryOwed(CORP);
  assert.deepEqual(done, [{ key: "job:700", net: 4500, sale: false }]);
  assert.equal(member.posted.get("job:700:wage").amount, 4500);
  assert.equal(corp.balance, 1e9 - 4500, "the corp paid once");
  assert.ok(corp.calls.every(call => call.commandID === "job:700:wage"), "never re-keyed");
  assert.equal(wages.owedCount(CORP), 0);
  assert.deepEqual(await wages.retryOwed(CORP), [], "nothing left to retry");
});

test("W1: a debit that never landed (threw before) is retried and lands once; the member is credited once", async () => {
  const { wages, corp, member } = ledgers();
  corp.fault.push("throw-before");
  assert.equal((await wages.pay(JOB)).retry, true);
  assert.equal(corp.balance, 1e9, "nothing debited yet");
  assert.equal((await wages.retryOwed(CORP)).length, 1);
  assert.equal(corp.balance, 1e9 - 4500);
  assert.equal(member.posted.size, 1);
});

test("W1: an ambiguous/pending ANSWER (no throw) is owed as well", async () => {
  const { wages, corp, member } = ledgers();
  corp.fault.push("ambiguous-flag");
  assert.equal((await wages.pay(JOB)).retry, true);
  assert.equal((await wages.retryOwed(CORP)).length, 1);
  assert.equal(corp.balance, 1e9 - 4500, "the landed debit is not repeated");
  assert.equal(member.posted.size, 1);
});

test("W1: a crash between the corp debit and the member credit: a restarted instance over the same repo pays the member once and does not debit again", async () => {
  const { wages, make, corp, member } = ledgers();
  member.fault.push(true);                                      // the member credit fails after the debit succeeded
  const first = await wages.pay(JOB);
  assert.equal(first.retry, true);
  assert.equal(corp.calls.length, 1);
  const restarted = make();                                      // a new process: the owed record is in the repo
  assert.equal(restarted.owedCount(CORP), 1);
  assert.equal((await restarted.retryOwed(CORP)).length, 1);
  assert.equal(corp.calls.length, 1, "the debit is known: not repeated");
  assert.equal(corp.balance, 1e9 - 4500);
  assert.equal(member.posted.size, 1);
  assert.equal(restarted.owedCount(CORP), 0);
});

test("W1: the retry pays the FROZEN amount whatever the wage or tax setting does in between (debit and credit stay paired)", async () => {
  const { wages, corp, member, tax } = ledgers({ taxRate: 0.1 });
  corp.fault.push("throw-after");
  await wages.pay(JOB);                                          // frozen: net 4500
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 9999 });
  tax.rate = 0.5;
  assert.equal((await wages.retryOwed(CORP)).length, 1);
  assert.equal(member.posted.get("job:700:wage").amount, 4500, "the credit equals the frozen debit");
  assert.equal(corp.applied.get("job:700:wage"), -4500);
  // a NEW job takes the new setting
  const next = await wages.pay({ ...JOB, key: "job:701" });
  assert.deepEqual(next, { success: true, data: { net: 4999.5, tax: 4999.5 } });
});

test("W1: a definite refusal of the debit leaves no owed record and nothing is retried (nothing was debited)", async () => {
  const { wages, corp, member } = ledgers({ balance: 100 });
  const result = await wages.pay(JOB);
  assert.deepEqual(result, { success: false, errorMsg: "INSUFFICIENT_FUNDS" });
  assert.equal(wages.owedCount(CORP), 0);
  assert.deepEqual(await wages.retryOwed(CORP), []);
  assert.equal(corp.calls.length, 1);
  assert.equal(member.posted.size, 0);
});

test("W1: the same job paid again while owed keeps its frozen record (one debit id, one member key); an owed record is saved BEFORE the debit", async () => {
  const { wages, corp, member, rows } = ledgers();
  corp.fault.push("throw-before");
  await wages.pay(JOB);
  assert.ok(rows[`/wagesOwed/${CORP}`] && rows[`/wagesOwed/${CORP}`][encodeURIComponent("job:700")], "the intent is on disk");
  assert.equal((await wages.pay(JOB)).success, true, "a second pay() of the same job finishes it");
  assert.equal(member.posted.size, 1);
  assert.equal(corp.balance, 1e9 - 4500);
});

test("W1 (R34 W-c): at the cap nothing is deleted and a NEW wage is refused before any debit; backlogged() tells the worker to stop claiming work", async () => {
  const { wages, corp, warns } = ledgers();
  for (let i = 0; i < 200; i += 1) { corp.fault.push("throw-before"); await wages.pay({ ...JOB, key: `job:${1000 + i}` }); }
  assert.equal(wages.owedCount(CORP), 200);
  assert.equal(wages.backlogged(CORP), true);
  const calls = corp.calls.length;
  const refused = await wages.pay({ ...JOB, key: "job:9999" });
  assert.deepEqual([refused.success, refused.errorMsg], [false, "PLAYER_CORP_WAGE_BACKLOG"]);
  assert.equal(corp.calls.length, calls, "no debit for a refused wage");
  assert.equal(wages.owedCount(CORP), 200, "nothing deleted, nothing added");
  assert.equal(wages.counters().backlogRefused, 1);
  assert.ok(warns.some(line => /owed wages: new wages are refused/.test(line)));
  // the oldest owed wage is still there and still retried
  assert.ok((await wages.retryOwed(CORP, 1)).length === 1);
  assert.equal(wages.owedCount(CORP), 199);
  assert.equal(wages.backlogged(CORP), false);
});

// A2.1: dead-lettered wages are kept forever (never retried, never deleted) but must not count toward the 200 cap.
async function deadLetter(env, n, prefix) {
  for (let i = 0; i < n; i += 1) { env.corp.fault.push("throw-before"); await env.wages.pay({ ...JOB, key: `${prefix}${i}` }); }
  env.clock.ms += 61_000;                                         // past the 60 s window: every one of them is dead-lettered
  await env.wages.retryOwed(CORP, n);
  assert.equal(env.wages.counters().deadLettered, n, "fixture: all dead-lettered");
}

test("A2.1: 200 dead-lettered wages do not fill the cap - backlogged() is false and a new wage is accepted and paid; the dead records stay untouched", async () => {
  const env = ledgers({ retryMaxAgeMs: 60_000, noReceipts: true });
  const { wages, corp, rows } = env;
  await deadLetter(env, 200, "job:dead");
  const mapKey = `/wagesOwed/${CORP}`;
  const before = JSON.stringify(rows[mapKey]);
  assert.equal(Object.keys(rows[mapKey]).length, 200);
  assert.equal(wages.backlogged(CORP), false, "dead records are not owed work");
  assert.equal(wages.owedCount(CORP, true), 0);
  assert.equal(wages.owedCount(CORP), 200, "owedCount() with no flag still lists every kept record");
  const result = await wages.pay({ ...JOB, key: "job:fresh" });
  assert.deepEqual(result, { success: true, data: { net: 4500, tax: 500 } }, "a new wage is not refused at 200 dead");
  assert.equal(wages.counters().backlogRefused, 0);
  assert.equal(corp.balance, 1e9 - 4500, "and it is debited");
  const after = rows[mapKey];
  assert.equal(Object.keys(after).length, 200, "the 200 dead records are all still there (the paid one was dropped as usual)");
  assert.equal(JSON.stringify(after), before, "byte-identical: no delete, no retry, no rewrite");
  assert.ok(Object.values(after).every(record => record.dead === true));
  assert.deepEqual(await wages.retryOwed(CORP, 200), [], "still never retried");
});

test("A2.1 guard: dead records do not lower the cap - 199 live + dead is not backlogged, 200 live + dead IS and refuses a new wage before any debit", async () => {
  const env = ledgers({ retryMaxAgeMs: 60_000, noReceipts: true });
  const { wages, corp } = env;
  await deadLetter(env, 5, "job:dead");
  for (let i = 0; i < 199; i += 1) { corp.fault.push("throw-before"); await wages.pay({ ...JOB, key: `job:live${i}` }); }
  assert.equal(wages.owedCount(CORP, true), 199, "only live records count");
  assert.equal(wages.backlogged(CORP), false, "199 live + 5 dead (204 keys) is under the cap");
  corp.fault.push("throw-before");
  await wages.pay({ ...JOB, key: "job:live199" });                 // the 200th live wage: still accepted (owed, not refused)
  assert.equal(wages.owedCount(CORP, true), 200);
  assert.equal(wages.counters().backlogRefused, 0, "the 200th live wage was not refused");
  assert.equal(wages.backlogged(CORP), true, "200 live + 5 dead: the cap still bites");
  const calls = corp.calls.length;
  const refused = await wages.pay({ ...JOB, key: "job:over" });
  assert.deepEqual([refused.success, refused.errorMsg], [false, "PLAYER_CORP_WAGE_BACKLOG"]);
  assert.equal(corp.calls.length, calls, "no debit for a refused wage");
});

test("W1: an intent that cannot be saved debits nothing", async () => {
  const failing = createWages({ getCorporationRecord: (id) => ({ corporationID: id, ceoID: CEO, taxRate: 0 }),
    corpWallet: { adjust: async () => { throw new Error("must not debit"); } }, wallets: { post: () => ({ success: true }) },
    repo: { read: () => ({ success: true, data: { perJob: 1000 } }), write: (table, path) => (path.startsWith("/wagesOwed") ? { success: false } : { success: true }) } });
  const refused = await failing.pay(JOB);
  assert.deepEqual([refused.success, refused.errorMsg], [false, "PLAYER_CORP_WAGE_NOT_SAVED"]);
});

test("W1 (R34 W-a): the owed record is DURABLE before the debit is sent - a pending fence on the planning table means no debit this pass", async () => {
  let planningOk = false;
  const { wages, corp, fences, member } = ledgers({ flush: () => ({ success: planningOk, ...(planningOk ? {} : { pending: true }) }) });
  const first = await wages.pay(JOB);
  assert.equal(first.retry, true);
  assert.equal(corp.calls.length, 0, "no debit while the intent is not durable");
  assert.deepEqual(fences[0], ["playerCorpPlanning", { syncWaitMs: 250, caller: "playerCorp.wage" }]);
  assert.deepEqual(await wages.retryOwed(CORP), [], "still pending: still no debit");
  assert.equal(corp.calls.length, 0);
  planningOk = true;
  assert.equal((await wages.retryOwed(CORP)).length, 1);
  assert.equal(corp.calls.length, 1);
  assert.equal(member.posted.size, 1);
  // R35 T3: the fence count and the wait it was given are visible: one planning fence per attempt + one members fence, every one bounded (never options-less)
  assert.ok(fences.length >= 3, `${fences.length} fences`);
  assert.ok(fences.every(([, fence]) => fence && fence.syncWaitMs === 250), "every fence carried the bounded wait");
});

test("W1 (R35 T1): without a FINITE bounded wait the fence FAILS CLOSED - no options-less (FULL, multi-second) flushTableSync is ever issued, and no debit is sent", async () => {
  for (const syncWaitMs of [() => undefined, () => NaN, () => Infinity]) {
    const flushCalls = [], kept = {};
    const base = ledgers({ flush: () => ({ success: true }) });
    const wages = base.make();                                    // (the helper's own wiring is replaced below by one with a non-finite wait)
    const bare = createWages({
      getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, taxRate: 0.1 } : null),
      corpWallet: { adjust: async () => { base.corp.calls.push({}); return { success: true }; } }, wallets: { getWallet: () => ({ journal: [] }), post: () => ({ success: true }) },
      repo: { read: (_table, at) => ({ success: true, data: kept[at] }), write: (_table, at, value) => { kept[at] = JSON.parse(JSON.stringify(value)); return { success: true }; } }, log: { warn() {}, info() {} }, now: () => 1_000_000,
      syncWaitMs, flushTable: (...args) => { flushCalls.push(args); return { success: true }; },
    });
    bare.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
    const result = await bare.pay(JOB);
    assert.equal(result.retry, true, "owed, retryable: no debit this pass");
    assert.deepEqual(flushCalls, [], "flushTable was never called without a finite wait");
    assert.equal(base.corp.calls.length, 0, "and nothing was debited");
    assert.equal(bare.owedCount(CORP), 1, "the owed record is kept (retried next pass), not dropped");
    assert.ok(wages);
  }
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/_secondary/playerCorporations/jobs/wages.js"), "utf8");
  assert.match(source, /if \(!Number\.isFinite\(wait\)\) return false;/, "the fail-closed guard is in tableDurable");
  assert.doesNotMatch(source, /Number\.isFinite\(wait\) \? \{ syncWaitMs: wait, caller \} : undefined/, "the options-less fallback is gone");
});

test("W1 (R34 W-b): the record goes only when the member credit is known durable; until then it stays (credited), the debit and the post are not repeated", async () => {
  let memberOk = false;
  const { wages, corp, member } = ledgers({ flush: (tableName) => (tableName === "playerCorpMembers" ? { success: memberOk, ...(memberOk ? {} : { pending: true }) } : { success: true }) });
  const first = await wages.pay(JOB);
  assert.equal(first.retry, true, "credited in memory, not yet durable");
  assert.equal(wages.owedCount(CORP), 1);
  assert.equal(member.posted.size, 1);
  assert.equal(corp.calls.length, 1);
  assert.deepEqual(await wages.retryOwed(CORP), []);
  assert.equal(corp.calls.length, 1, "no second debit");
  assert.equal(member.calls, 1, "no second post");
  memberOk = true;
  assert.equal((await wages.retryOwed(CORP)).length, 1);
  assert.equal(wages.owedCount(CORP), 0);
  assert.equal(corp.balance, 1e9 - 4500);
});

test("W1 (R34 W-d): only whitelisted DEFINITE refusals are final; every other answer is owed and retried under the same id (IDEMPOTENCY_KEY_REUSED never final)", async () => {
  for (const code of ["INSUFFICIENT_FUNDS", "WALLET_LIMIT", "INVALID_AMOUNT", "WALLET_DIVISION_INVALID", "KEY_REQUIRED", "CORPORATION_NOT_FOUND"]) {
    const { wages, corp } = ledgers();
    corp.fault.push({ answer: code });
    const result = await wages.pay(JOB);
    assert.deepEqual([result.success, result.errorMsg, wages.owedCount(CORP)], [false, code, 0], `${code} is final`);
  }
  for (const code of ["SOMETHING_ODD", "IDEMPOTENCY_KEY_REUSED", "WALLET_AUTHORITY_UNAVAILABLE", undefined]) {
    const { wages, corp, member } = ledgers();
    corp.fault.push({ answer: code });
    const result = await wages.pay(JOB);
    assert.equal(result.retry, true, `${code} is owed, not final`);
    assert.equal(wages.owedCount(CORP), 1);
    assert.equal((await wages.retryOwed(CORP)).length, 1, `${code}: the retry lands`);
    assert.equal(member.posted.size, 1);
  }
});

test("W1 (R34 W-e): the receipt windows EVICT, so a wage owed past the retry window is DEAD-LETTERED - kept durable, loud WARN, never retried or deleted; every debit carries the keyed second guard", async () => {
  const { wages, corp, warns, clock, make, member } = ledgers({ retryMaxAgeMs: 60_000, noReceipts: true });   // no receipt reader: the retry window is the only horizon
  corp.fault.push("throw-after");
  await wages.pay(JOB);                                           // the debit may have landed
  assert.equal(corp.calls[0].idempotencyKey, "job:700:wage", "the keyed second guard rides on the debit");
  clock.ms += 61_000;                                             // past the window: the receipts that answer a replay may be gone
  const callsBefore = corp.calls.length;
  assert.deepEqual(await wages.retryOwed(CORP), []);
  assert.equal(corp.calls.length, callsBefore, "NOT re-run blindly");
  assert.equal(wages.owedCount(CORP), 1, "never deleted");
  assert.ok(warns.some(line => /DEAD LETTER: wage job:700/.test(line)), warns.join(" | "));
  assert.equal(wages.counters().deadLettered, 1);
  assert.deepEqual(await wages.retryOwed(CORP), [], "and not retried again");
  assert.equal(member.posted.size, 0);
  assert.equal(make().owedCount(CORP), 1, "durable across a restart");
  // a debit KNOWN to have landed is never dead-lettered: its member credit keeps being retried (idempotent by key)
  const known = ledgers({ retryMaxAgeMs: 60_000 });
  known.member.fault.push(true, true);
  await known.wages.pay(JOB);
  known.clock.ms += 61_000;
  assert.equal((await known.wages.retryOwed(CORP)).length, 0, "the credit fails once more: still owed, NOT dead-lettered (the debit is known)");
  assert.equal((await known.wages.retryOwed(CORP)).length, 1, "and it lands");
  assert.equal(known.member.posted.size, 1);
  assert.equal(known.wages.counters().deadLettered, 0);
});

test("W1 (R34 w4): never silent - counters count owed / retries / paid-after-retry, and a wage still owed after 5 tries WARNs (rate-limited to one a minute)", async () => {
  const { wages, corp, warns } = ledgers();
  for (let i = 0; i < 6; i += 1) corp.fault.push("throw-before");
  await wages.pay(JOB);                                          // attempt 1 (owed)
  for (let i = 0; i < 5; i += 1) await wages.retryOwed(CORP);    // attempts 2-6
  assert.equal(wages.owedCount(CORP), 1, "still owed: never given up");
  assert.ok(warns.filter(line => /still owed after/.test(line)).length >= 1, warns.join(" | "));
  assert.equal(warns.filter(line => /still owed after/.test(line)).length, 1, "one WARN a minute per corp, not one per attempt");
  assert.equal(wages.counters().owed, 1);
  assert.ok(wages.counters().retries >= 6);
  assert.equal((await wages.retryOwed(CORP)).length, 1, "and it still lands once the wallet answers");
  assert.equal(wages.counters().paidAfterRetry, 1);
});

test("W1 (R34 W-e + R35 N1, member side): a credit RETRY skips the post when the key is in the journal; at the journal cap it is dead-lettered ONLY when the journal no longer reaches back before the wage", async () => {
  // key already in the journal (the credit landed, only its durability was unknown): no second post
  const seen = ledgers({ retryMaxAgeMs: 3_600_000 });
  seen.member.fault.push(true);
  await seen.wages.pay(JOB);                                    // debit ok, credit failed -> owed (attempts 1)
  seen.member.posted.set("job:700:wage", { characterID: MEMBER, amount: 4500 });   // it was in fact credited
  const before = seen.member.calls;
  assert.equal((await seen.wages.retryOwed(CORP)).length, 1);
  assert.equal(seen.member.calls, before, "no second post: the journal already shows the key");
  assert.equal(seen.wages.owedCount(CORP), 0);
  // an ESTABLISHED member: the journal sits at the 500 cap for ever, but its oldest entry predates the wage -> an absent key = never posted -> the retry posts, no dead letter
  const established = ledgers();
  established.member.fault.push(true);
  await established.wages.pay(JOB);
  established.member.extraJournal = 500;
  established.member.fillerAtMs = 500_000;                      // older than the wage (record.atMs = 1,000,000)
  assert.equal((await established.wages.retryOwed(CORP)).length, 1, "posted: the journal still reaches back before the wage");
  assert.equal(established.wages.counters().deadLettered, 0);
  assert.equal(established.member.posted.size, 1);
  // the journal has ROLLED PAST the wage (its oldest entry is not older than the wage): a posted credit may have been evicted -> dead letter, no blind second credit
  const rolled = ledgers();
  rolled.member.fault.push(true);
  await rolled.wages.pay(JOB);
  rolled.member.extraJournal = 500;
  rolled.member.fillerAtMs = 1_500_000;
  const posts = rolled.member.calls;
  assert.deepEqual(await rolled.wages.retryOwed(CORP), []);
  assert.equal(rolled.member.calls, posts, "no blind second credit");
  assert.equal(rolled.wages.counters().deadLettered, 1);
  assert.ok(rolled.warns.some(line => /DEAD LETTER: wage job:700.*member journal is at its 500-entry cap/.test(line)), rolled.warns.join(" | "));
  assert.equal(rolled.wages.owedCount(CORP), 1, "kept durable");
  // a FIRST post at a full journal is a new key: it posts normally
  const first = ledgers();
  first.member.extraJournal = 500;
  first.member.fillerAtMs = 1_500_000;
  assert.equal((await first.wages.pay(JOB)).success, true);
});

test("W1 (R35 N2, corp side): the receipt lookup only ADDS 'landed' (no re-send); the 12 h horizon stays unconditional - an absent receipt does not extend it, and an unreadable receipt does not dead-letter inside it", async () => {
  // landed (the call threw after it applied): the receipt proves it, the retry does not debit again - even past the horizon
  const landed = ledgers({ retryMaxAgeMs: 60_000 });
  landed.corp.fault.push("throw-after");
  await landed.wages.pay(JOB);
  const calls = landed.corp.calls.length;
  landed.clock.ms += 120_000;
  assert.equal((await landed.wages.retryOwed(CORP)).length, 1, "a landed debit is never dead-lettered");
  assert.equal(landed.corp.calls.length, calls, "the receipt proved the debit: no second adjust call");
  assert.equal(landed.corp.balance, 1e9 - 4500);
  assert.equal(landed.member.posted.size, 1);
  assert.equal(landed.wages.counters().deadLettered, 0);
  // no receipt, INSIDE the horizon: never applied (or its flush still queued - the helper's live receipt + the keyed guard answer a replay): the retry sends it
  const never = ledgers();
  never.corp.fault.push("throw-before");
  await never.wages.pay(JOB);
  never.corp.windowFull = true;                                  // a full receipt list no longer changes anything (it is true for every busy corp)
  assert.equal((await never.wages.retryOwed(CORP)).length, 1);
  assert.equal(never.corp.balance, 1e9 - 4500);
  // no receipt, PAST the horizon: dead letter even though a receipt reader exists (the lookup never extends the horizon)
  const late = ledgers({ retryMaxAgeMs: 60_000 });
  late.corp.fault.push("throw-before");
  await late.wages.pay(JOB);
  late.clock.ms += 120_000;
  const lateCalls = late.corp.calls.length;
  assert.deepEqual(await late.wages.retryOwed(CORP), []);
  assert.equal(late.corp.calls.length, lateCalls, "no re-send past the horizon");
  assert.equal(late.wages.counters().deadLettered, 1);
  assert.equal(late.wages.owedCount(CORP), 1);
  // an unreadable receipt inside the horizon: no evidence of landing -> the re-send (inside the horizon) goes ahead
  const blind = ledgers();
  blind.corp.fault.push("throw-before");
  await blind.wages.pay(JOB);
  blind.corp.unreadable = true;
  assert.equal((await blind.wages.retryOwed(CORP)).length, 1);
  assert.equal(blind.wages.counters().deadLettered, 0);
  // a wallet without the receipt reader: the same horizon
  const plain = ledgers({ retryMaxAgeMs: 60_000, noReceipts: true });
  plain.corp.fault.push("throw-before");
  await plain.wages.pay(JOB);
  assert.equal((await plain.wages.retryOwed(CORP)).length, 1);
});

test("W1 (R35 B1): nothing says 'credited' before the member table is durable - planning landed, members batch lost (crash): the restart finds the wage owed and posts again, once, without a second debit", async () => {
  let memberOk = false;
  const { wages, make, corp, member, rows } = ledgers({ flush: (tableName) => (tableName === "playerCorpMembers" ? { success: memberOk, ...(memberOk ? {} : { pending: true }) } : { success: true }) });
  const first = await wages.pay(JOB);
  assert.equal(first.retry, true);
  assert.equal(member.posted.size, 1, "posted in memory");
  const record = Object.values(rows[`/wagesOwed/${CORP}`])[0];
  assert.ok(!record.credited, "the persisted record never claims the credit before the member fence");
  assert.equal(record.debited, true);
  member.posted.clear();                                          // the members batch was lost with the crash
  memberOk = true;
  const restarted = make();
  assert.equal((await restarted.retryOwed(CORP)).length, 1);
  assert.equal(member.posted.size, 1, "the member is paid (posted again, idempotent by key)");
  assert.equal(corp.calls.length, 1, "the debit is known: not repeated");
  assert.equal(corp.balance, 1e9 - 4500);
  assert.equal(restarted.owedCount(CORP), 0);
});

test("W1 (R35 B2): the debit's division is FROZEN in the record - a layout change between attempts never sends the retry to another division (keyed receipts are per division)", async () => {
  const layout = { key: 1000 };
  const { wages, corp } = ledgers({ layout });
  corp.fault.push("throw-before");
  await wages.pay(JOB);
  layout.key = 1003;                                              // the corp's wallet layout changed while the wage was owed
  assert.equal((await wages.retryOwed(CORP)).length, 1);
  assert.deepEqual(corp.calls.map(call => call.division), [1000, 1000], "both attempts used the first division");
  const next = await wages.pay({ ...JOB, key: "job:701" });
  assert.equal(next.success, true);
  assert.equal(corp.calls[corp.calls.length - 1].division, 1003, "a NEW wage follows the new layout");
});

// P8 (boot pin 'wallet/scheduler non-ok outcome handled'): a wage debit the wallet answers with a throw must log the fixed
// 'fund move of N ISK unsure:' text; the install pin's fixed-text regex takes whole ISK only ([0-9]+, no decimal point).
test("P8: a wage debit the wallet answers non-ok on logs the fixed 'fund move of N ISK unsure' text (whole ISK), and the retry pays once under the same command ID", async () => {
  const { wages, corp, member, warns } = ledgers();
  corp.fault.push("throw-after"); // the debit LANDED and the wallet's save timed out: an error answer, the receipt kept
  const paid = await wages.pay(JOB);
  assert.equal(paid.retry, true, "a throw is owed, never dropped");
  const PIN = /fund move of [0-9]+ ISK unsure: /;
  assert.ok(warns.some((line) => PIN.test(line) && line.includes("job:700:wage")), `the wage debit line matches the pin regex (${JSON.stringify(warns.slice(0, 4))})`);
  assert.ok(warns.some((line) => line.includes("fund move of 4500 ISK unsure:")), "the amount prints whole ISK (5000 less 10% tax)");
  // The owed retry reuses the frozen command ID and answers from the receipt: the corp pays once, the member is credited once.
  const done = await wages.retryOwed(CORP);
  assert.deepEqual(done, [{ key: "job:700", net: 4500, sale: false }]);
  assert.ok(corp.calls.every((call) => call.commandID === "job:700:wage"), "every attempt used the same command ID");
  assert.equal(corp.balance, 1e9 - 4500, "the corp paid exactly once");
  assert.equal(member.posted.get("job:700:wage").amount, 4500, "the member credited exactly once");
});

// ---- Corp economy step 3a (E9): a wage repays the member's debt to its corp first -------------------------------------------------
// A real member wallet (playerCorpWallet) over an in-memory row, so the repayment, the journal key and the debt are the real ones.
function repaySetup() {
  const { createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
  const rows = {};
  const repo = {
    read: (table, path) => ({ success: true, data: rows[path] }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
  const walletRows = new Map();
  const store = {
    getWallet: (id) => (walletRows.has(id) ? JSON.parse(JSON.stringify(walletRows.get(id))) : null),
    saveWallet: (row) => { walletRows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const deferred = [];
  const clock = { ms: 1_000_000 };
  const wallets = createMemberWallets({ store, now: () => clock.ms, defer: (fn) => deferred.push(fn) });
  const memberFault = [];
  const memberWallets = { ...wallets, post: (request) => (memberFault.shift() ? { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" } : wallets.post(request)) };
  const corp = { balance: 1e9, calls: [], applied: new Map(), fault: [] };
  const corpWallet = {
    adjust: async (corporationID, division, delta, options, metadata) => {
      corp.calls.push({ delta, commandID: metadata.commandID });
      const fault = corp.fault.shift();
      if (!corp.applied.has(metadata.commandID)) {
        corp.applied.set(metadata.commandID, delta);
        corp.balance += delta;
      }
      if (fault === "throw-after") throw new Error("WALLET_AUTHORITY_COMMIT_AMBIGUOUS (landed)");
      return { success: true };
    },
  };
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, taxRate: 0.1 } : null);
  const make = () => createWages({ getCorporationRecord, corpWallet, wallets: memberWallets, repo, now: () => clock.ms, log: { warn() {}, info() {} } });
  const wages = make();
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  // A kit on loan: the member owes the corp 3,000.
  wallets.buy({ characterID: MEMBER, corporationID: CORP, key: "buy:kit:1", price: 3000, spendable: 0, what: "Testhull kit", kind: "starter" });
  return { wages, make, wallets, walletRows, corp, memberFault, deferred };
}

test("step 3a: a wage repays the member's debt first; the corp still pays the full net and the journal keeps the wage key", async () => {
  const { wages, wallets, walletRows, corp } = repaySetup();
  assert.deepEqual(await wages.pay(JOB), { success: true, data: { net: 4500, tax: 500, repaid: 3000 } });
  assert.equal(corp.balance, 1e9 - 4500, "the corp paid the whole net");
  const row = walletRows.get(MEMBER);
  assert.equal(row.balance, 1500, "the member keeps what is left of the wage");
  assert.equal(row.debt.owed, 0);
  const entry = row.journal.find((line) => line.key === "job:700:wage");
  assert.equal(entry.amount, 4500, "the credit is journaled whole under the wage key");
  assert.equal(entry.repaid, 3000);
  assert.equal(wallets.debtOf(MEMBER).repaid7d, 3000);
});

test("step 3a: a wage that went owed (the debit threw after landing) repays the debt once when it settles", async () => {
  const { wages, walletRows, corp } = repaySetup();
  corp.fault.push("throw-after");
  assert.equal((await wages.pay(JOB)).retry, true);
  assert.equal(walletRows.get(MEMBER).debt.owed, 3000, "nothing credited or repaid yet");
  assert.deepEqual(await wages.retryOwed(CORP), [{ key: "job:700", net: 4500, sale: false }]);
  const row = walletRows.get(MEMBER);
  assert.equal(row.debt.owed, 0);
  assert.equal(row.balance, 1500);
  assert.equal(row.journal.filter((line) => line.key === "job:700:wage").length, 1, "one credit under the wage key");
  assert.equal(row.debt.pending.filter((line) => line.key === "job:700:wage:repay").length, 1, "one repayment owed to the corp");
  assert.equal(corp.balance, 1e9 - 4500, "debited once");
});

test("step 3a: a wage whose member credit failed is retried under the same key and repays once", async () => {
  const { wages, make, walletRows, memberFault } = repaySetup();
  memberFault.push(true);
  assert.equal((await wages.pay(JOB)).retry, true);
  const restarted = make();
  assert.equal((await restarted.retryOwed(CORP)).length, 1);
  // The same job again answers with the first credit's repaid; nothing moves twice.
  assert.deepEqual(await restarted.pay(JOB), { success: true, data: { net: 4500, tax: 500, repaid: 3000 } });
  const row = walletRows.get(MEMBER);
  assert.equal(row.debt.owed, 0);
  assert.equal(row.balance, 1500, "repaid once, credited once");
  assert.equal(row.journal.filter((line) => line.key === "job:700:wage").length, 1);
});
