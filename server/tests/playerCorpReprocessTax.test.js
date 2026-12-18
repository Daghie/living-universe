"use strict";

require("./helpers/testEnv")();

// The corp pays the reprocessing tax (reprocessing plan R-3):
// playerCorporations/jobs/reprocessTax and its use in playerCorporations/jobs/reprocessForJobs.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createReprocessForJobs } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");
const { createReprocessTax } = require("../src/_secondary/playerCorporations/jobs/reprocessTax");
const { replayingCorpWallet } = require("./helpers/playerCorp/replayingCorpWallet");

const CORP = 98000001;
const MEMBER = 90000001;
const JOB = { key: "g1/600#0" };
const LOCATION = { inventoryLocationID: 7000, flagID: 115 };
const TAX_PER_STACK = 250.5;

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => (rows[path] !== undefined ? { success: true, data: rows[path] } : { success: true, data: null }),
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

// The member wallet (keyed, never below zero), the corp master wallet and a
// fake eve.js that debits the tax from the member's own wallet. replaying: the
// corp wallet replays a command ID's first answer, refusals too, as LU's
// wallet authority does (helpers/playerCorp/replayingCorpWallet, read back as
// `replay`; it starts with corpBalance).
function world({ corpBalance = 1e6, memberBalance = 0, items = [21, 22], offline = false, perStack = TAX_PER_STACK, replaying = false } = {}) {
  const repo = memRepo();
  const state = { dieOnce: false, corpThrow: null, memberFail: null };
  const corp = { balance: corpBalance, seen: new Set(), adjusts: 0 };
  const replay = replaying ? replayingCorpWallet({ corps: [CORP], balance: corpBalance }) : null;
  const corpWallet = replay ? replay.corpWallet : {
    adjust: async (corporationID, division, delta, options, metadata) => {
      if (state.corpThrow && state.corpThrow(metadata.commandID)) throw new Error("wallet store down");
      if (corp.seen.has(metadata.commandID)) return { success: true, duplicate: true };
      if (corp.balance + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      corp.seen.add(metadata.commandID);
      corp.balance += delta;
      corp.adjusts += 1;
      return { success: true };
    },
  };
  const member = { balance: memberBalance, keys: new Set() };
  const wallets = {
    getBalance: () => member.balance,
    post: ({ key, amount }) => {
      if (member.keys.has(key)) return { success: true, data: { duplicate: true } };
      if (state.memberFail && state.memberFail(key)) return { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" };
      if (member.balance + amount < 0) return { success: false, errorMsg: "PLAYER_CORP_WALLET_INSUFFICIENT" };
      member.keys.add(key);
      member.balance += amount;
      return { success: true, data: { duplicate: false, balance: member.balance } };
    },
  };
  const stock = Object.fromEntries(items.map((id) => [id, { itemID: id, ownerID: CORP, locationID: LOCATION.inventoryLocationID, quantity: 1050 }]));
  const calls = [];
  const reprocessing = {
    buildReprocessingQuotesForItems: (session, itemIDs) => ({
      success: true,
      data: { quotesByItemID: new Map(itemIDs.map((id) => [id, { itemID: id, portions: 10, totalISKCost: perStack, recoverables: [] }])) },
    }),
    // eve.js: the tax comes from the reprocessing character's own wallet.
    reprocessItems: async (session, options) => {
      calls.push(options);
      if (state.dieOnce) {
        state.dieOnce = false;
        throw new Error("server died");
      }
      if (offline) return { success: false, errorMsg: "REPROCESSING_OFFLINE" };
      const cost = perStack * options.itemIDs.length;
      if (member.balance < cost) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      member.balance = Math.round((member.balance - cost) * 100) / 100;
      for (const id of options.itemIDs) delete stock[id];
      return { success: true, data: { processedItemIDs: options.itemIDs } };
    },
  };
  const warnings = [];
  const log = { warn: (message) => warnings.push(message), info() {} };
  const make = (overrides = {}) => createReprocessForJobs({
    reprocessing: () => reprocessing,
    listItems: () => [],
    findItem: (id) => stock[id] || null,
    isMineral: () => true,
    repo,
    tax: createReprocessTax({ corpWallet, wallets }),
    balanceOf: (id) => wallets.getBalance(id),
    log,
    ...overrides,
  });
  return { repo, corp, corpWallet, replay: replay && replay.corp, member, stock, calls, state, warnings, make, reprocessing, reprocessor: make() };
}

const begin = (w, reprocessor = w.reprocessor, itemIDs = [21, 22]) =>
  reprocessor.start({ corporationID: CORP, memberID: MEMBER, session: {}, job: JOB, itemIDs, location: LOCATION });

test("the corp pays the quoted tax and a member with an empty wallet ends with the same balance", async () => {
  const w = world({ memberBalance: 0 });
  const done = await begin(w);
  assert.equal(done.success, true);
  assert.equal(w.member.balance, 0, "the member started at 0 and ends at 0");
  assert.equal(w.corp.balance, 1e6 - 501, "the corp paid exactly the quote (2 x 250.50)");
  assert.equal(w.calls.length, 1);
  assert.equal(w.reprocessor.pending(CORP), null);
  assert.deepEqual(w.warnings, []);
});

test("a member with ISK of its own is not charged either", async () => {
  const w = world({ memberBalance: 1000 });
  assert.equal((await begin(w)).success, true);
  assert.equal(w.member.balance, 1000);
  assert.equal(w.corp.balance, 1e6 - 501);
});

test("the tax is funded once across a restart: the saved intent carries the key and amount", async () => {
  const w = world();
  // The server dies inside reprocessItems, after the corp funded the member.
  w.state.dieOnce = true;
  await assert.rejects(() => begin(w), /server died/);
  const saved = w.repo.rows[`/reprocessing/${CORP}`];
  assert.equal(saved.taxISK, 501);
  assert.equal(saved.taxFunded, true);
  assert.match(saved.taxKey, new RegExp(`^reprocess-tax:${CORP}:\\d+$`));
  assert.equal(w.corp.balance, 1e6 - 501);
  assert.equal(w.member.balance, 501);
  // Restart: a fresh reprocessor resumes the same intent; nothing is paid again.
  const restarted = w.make();
  assert.equal((await restarted.run(CORP, {}, restarted.pending(CORP))).success, true);
  assert.equal(w.corp.balance, 1e6 - 501, "funded once");
  assert.equal(w.member.balance, 0, "eve.js took the funded tax; the member is back where it began");
  assert.equal(w.calls.length, 2);
});

test("funding twice under one key pays once", async () => {
  const w = world();
  const real = createReprocessTax({
    corpWallet: {
      adjust: async (corporationID, division, delta, options, metadata) => {
        if (w.corp.seen.has(metadata.commandID)) return { success: true, duplicate: true };
        w.corp.seen.add(metadata.commandID);
        w.corp.balance += delta;
        return { success: true };
      },
    },
    wallets: { post: ({ key, amount }) => {
      if (!w.member.keys.has(key)) {
        w.member.keys.add(key);
        w.member.balance += amount;
      }
      return { success: true };
    } },
  });
  await real.fund({ corporationID: CORP, memberID: MEMBER, key: "reprocess-tax:1:2", amount: 50 });
  await real.fund({ corporationID: CORP, memberID: MEMBER, key: "reprocess-tax:1:2", amount: 50 });
  assert.equal(w.corp.balance, 1e6 - 50);
  assert.equal(w.member.balance, 50);
});

test("an intent saved before the corp funded the tax is quoted and funded on resume", async () => {
  const w = world();
  w.repo.write("t", `/reprocessing/${CORP}`, { forJob: "x", memberID: MEMBER, itemIDs: [21, 22], locationID: 7000, startedAtMs: 1700 });
  const fresh = w.make();
  assert.equal((await fresh.run(CORP, {}, fresh.pending(CORP))).success, true);
  assert.equal(w.corp.balance, 1e6 - 501);
  assert.equal(w.member.balance, 0);
  assert.ok(w.corp.seen.has(`reprocess-tax:${CORP}:1700:fund`));
});

test("a corp that cannot pay reprocesses nothing, saves no intent for a fresh start, and tries again later", async () => {
  const w = world({ corpBalance: 100 });
  const refused = await begin(w);
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "REPROCESSING_TAX_UNFUNDED");
  assert.equal(w.calls.length, 0, "eve.js was never asked to reprocess");
  assert.equal(w.reprocessor.pending(CORP), null, "no intent for a corp that cannot fund it");
  assert.equal(w.repo.rows[`/reprocessing/${CORP}`], undefined);
  assert.equal(w.member.balance, 0);
  assert.equal(w.corp.balance, 100);
  assert.match(w.warnings.join("\n"), /cannot pay the reprocessing tax 501 ISK/);
  // The next pass, with the ISK there, goes through.
  w.corp.balance = 5000;
  assert.equal((await begin(w)).success, true);
  assert.equal(w.calls.length, 1);
  assert.equal(w.corp.balance, 5000 - 501);
});

test("a resumed intent the corp cannot fund yet is kept and retried", async () => {
  const w = world({ corpBalance: 100 });
  w.repo.write("t", `/reprocessing/${CORP}`, {
    forJob: "x", memberID: MEMBER, itemIDs: [21], locationID: 7000, startedAtMs: 5, taxISK: 250.5, taxKey: `reprocess-tax:${CORP}:5`,
  });
  const fresh = w.make();
  const first = await fresh.run(CORP, {}, fresh.pending(CORP));
  assert.equal(first.errorMsg, "REPROCESSING_TAX_UNFUNDED");
  assert.equal(w.calls.length, 0);
  assert.notEqual(fresh.pending(CORP), null, "kept for the next pass");
  w.corp.balance = 1000;
  assert.equal((await fresh.run(CORP, {}, fresh.pending(CORP))).success, true);
  assert.equal(w.corp.balance, 1000 - 250.5);
  assert.equal(w.member.balance, 0);
});

test("zero tax (high standings) posts nothing", async () => {
  const w = world({ perStack: 0, memberBalance: 0 });
  assert.equal((await begin(w)).success, true);
  assert.equal(w.corp.adjusts, 0);
  assert.equal(w.member.keys.size, 0);
  assert.equal(w.calls.length, 1);
  assert.equal(w.corp.balance, 1e6);
});

test("an intent dropped after funding, with nothing reprocessed, takes the funding back", async () => {
  const w = world({ offline: true });
  const done = await begin(w);
  assert.equal(done.success, false);
  assert.match(done.errorMsg, /OFFLINE/);
  assert.equal(w.member.balance, 501, "funded, then eve.js refused");
  assert.equal(w.reprocessor.pending(CORP).taxFunded, true);
  await w.reprocessor.abandon(CORP);
  assert.equal(w.reprocessor.pending(CORP), null);
  assert.equal(w.member.balance, 0, "the member does not keep corp ISK");
  assert.equal(w.corp.balance, 1e6, "the corp has it back");
  await w.reprocessor.abandon(CORP);
  assert.equal(w.corp.balance, 1e6);
});

test("an intent with some stacks already reprocessed is not reversed", async () => {
  const w = world({ offline: true });
  await begin(w);
  delete w.stock[21];
  await w.reprocessor.abandon(CORP);
  assert.equal(w.member.balance, 501);
  assert.equal(w.corp.balance, 1e6 - 501);
});

test("a debit that differs from the quote is logged", async () => {
  const w = world();
  const reprocessor = w.make({
    reprocessing: () => ({
      buildReprocessingQuotesForItems: (s, ids) => ({ success: true, data: { quotesByItemID: new Map(ids.map((id) => [id, { totalISKCost: 100 }])) } }),
      // eve.js charges 10 ISK less than it quoted.
      reprocessItems: async (s, o) => {
        w.member.balance -= 90;
        for (const id of o.itemIDs) delete w.stock[id];
        return { success: true, data: { processedItemIDs: o.itemIDs } };
      },
    }),
  });
  await reprocessor.start({ corporationID: CORP, memberID: MEMBER, session: {}, job: JOB, itemIDs: [21], location: LOCATION });
  assert.match(w.warnings.join("\n"), /eve\.js debited 90 ISK for reprocessing but the quote was 100/);
});

test("without a tax dependency the old behaviour is unchanged", async () => {
  const w = world();
  const plain = w.make({ tax: null, balanceOf: null, reprocessing: () => ({ reprocessItems: async (s, o) => ({ success: true, data: { processedItemIDs: o.itemIDs } }) }) });
  assert.equal((await begin(w, plain)).success, true);
  assert.equal(w.repo.rows[`/reprocessing/${CORP}`], undefined);
});

test("a stack eve.js reprocessed down to its leftover units counts as reprocessed, so the funding is not taken back", async () => {
  const w = world({ memberBalance: 1000 });
  // eve.js settled (debited the member, consumed whole portions) and then the
  // server died before the intent was cleared: 50 units stay under each itemID.
  w.reprocessing.reprocessItems = async (session, options) => {
    w.member.balance = Math.round((w.member.balance - TAX_PER_STACK * options.itemIDs.length) * 100) / 100;
    for (const id of options.itemIDs) w.stock[id].quantity = 50;
    throw new Error("server died");
  };
  await assert.rejects(() => begin(w), /server died/);
  assert.equal(w.member.balance, 1000);
  const restarted = w.make();
  assert.notEqual(await restarted.abandon(CORP), false);
  assert.equal(restarted.pending(CORP), null);
  assert.equal(w.member.balance, 1000, "the member is not charged the tax a second time");
  assert.equal(w.corp.balance, 1e6 - 501);
});

test("a resume finds the leftover stacks already reprocessed and finishes instead of retrying forever", async () => {
  const w = world();
  w.reprocessing.reprocessItems = async (session, options) => {
    w.member.balance = Math.round((w.member.balance - TAX_PER_STACK * options.itemIDs.length) * 100) / 100;
    for (const id of options.itemIDs) w.stock[id].quantity = 50;
    throw new Error("server died");
  };
  await assert.rejects(() => begin(w), /server died/);
  const restarted = w.make();
  const resumed = await restarted.run(CORP, {}, restarted.pending(CORP));
  assert.equal(resumed.success, true);
  assert.equal(restarted.pending(CORP), null);
  assert.equal(w.corp.balance, 1e6 - 501);
  assert.equal(w.member.balance, 0);
});

test("a member credit that fails after the corp paid keeps the intent, and the retry pays the corp side once", async () => {
  const w = world();
  w.state.memberFail = (key) => key.endsWith(":fund");
  const first = await begin(w);
  assert.equal(first.success, false);
  assert.equal(first.errorMsg, "REPROCESSING_TAX_NOT_CREDITED");
  assert.equal(w.corp.balance, 1e6 - 501, "the corp debit landed");
  assert.notEqual(w.reprocessor.pending(CORP), null, "kept so the same key is retried");
  w.state.memberFail = null;
  const resumed = await w.reprocessor.run(CORP, {}, w.reprocessor.pending(CORP));
  assert.equal(resumed.success, true);
  assert.equal(w.corp.balance, 1e6 - 501, "paid once");
  assert.equal(w.member.balance, 0);
});

test("dropping a half-funded intent completes the funding and takes it all back", async () => {
  const w = world();
  w.state.memberFail = (key) => key.endsWith(":fund");
  await begin(w);
  w.state.memberFail = null;
  assert.notEqual(await w.reprocessor.abandon(CORP), false);
  assert.equal(w.reprocessor.pending(CORP), null);
  assert.equal(w.corp.balance, 1e6, "the corp has its ISK back");
  assert.equal(w.member.balance, 0);
});

test("a corp credit that throws while taking the funding back keeps the intent, and the retry returns it once", async () => {
  const w = world({ offline: true });
  await begin(w);
  w.state.corpThrow = (commandID) => commandID.endsWith(":reverse");
  assert.equal(await w.reprocessor.abandon(CORP), false);
  assert.notEqual(w.reprocessor.pending(CORP), null);
  assert.equal(w.member.balance, 0, "the member side was taken");
  w.state.corpThrow = null;
  assert.notEqual(await w.reprocessor.abandon(CORP), false);
  assert.equal(w.reprocessor.pending(CORP), null);
  assert.equal(w.corp.balance, 1e6);
  assert.equal(w.member.balance, 0);
});

test("two starts in the same millisecond get different tax keys", async () => {
  const w = world({ offline: true, items: [21, 22, 23, 24] });
  const reprocessor = w.make({ now: () => 1234 });
  await begin(w, reprocessor, [21, 22]);
  const firstKey = reprocessor.pending(CORP).taxKey;
  await reprocessor.abandon(CORP);
  await begin(w, reprocessor, [23, 24]);
  const second = reprocessor.pending(CORP);
  assert.notEqual(second.taxKey, firstKey);
  assert.equal(second.taxFunded, true);
  assert.equal(w.member.balance, 501, "the second start was funded, not deduped away");
});

test("a quote refused by eve.js passes its own error through", async () => {
  const w = world();
  w.reprocessing.buildReprocessingQuotesForItems = () => ({ success: false, errorMsg: "REPROCESSING_OFFLINE" });
  const done = await begin(w);
  assert.equal(done.errorMsg, "REPROCESSING_OFFLINE");
  assert.equal(w.calls.length, 0);
});

// The wallet authority replays a command ID's first answer, a refusal too: a
// kept intent the corp could not fund is tried again under a new command ID.
const TAX_KEY = `reprocess-tax:${CORP}:5`;
function keptIntent(w) {
  w.repo.write("t", `/reprocessing/${CORP}`, {
    forJob: "x", memberID: MEMBER, itemIDs: [21], locationID: 7000, startedAtMs: 5, taxISK: 250.5, taxKey: TAX_KEY,
  });
}
const replayIDs = (w) => w.replay.adjusts.map((entry) => entry.commandID);

test("a kept intent refused for want of ISK is funded under the next command ID once the corp has the ISK", async () => {
  const w = world({ corpBalance: 100, replaying: true });
  keptIntent(w);
  const fresh = w.make();
  assert.equal((await fresh.run(CORP, {}, fresh.pending(CORP))).errorMsg, "REPROCESSING_TAX_UNFUNDED");
  assert.equal(fresh.pending(CORP).taxAttempt, 1, "the refusal is counted on the kept intent");
  assert.equal((await fresh.run(CORP, {}, fresh.pending(CORP))).errorMsg, "REPROCESSING_TAX_UNFUNDED");
  assert.equal(fresh.pending(CORP).taxAttempt, 2);
  assert.deepEqual(replayIDs(w), [`${TAX_KEY}:fund`, `${TAX_KEY}:fund:1`]);
  w.replay.balance[CORP] = 1000;
  // The refused first ID stays refused, whatever the balance says now.
  assert.equal(w.replay.results.get(`${TAX_KEY}:fund`).result.errorMsg, "INSUFFICIENT_FUNDS");
  // A restart in between: the counted attempt is on the saved intent.
  const restarted = w.make();
  assert.equal((await restarted.run(CORP, {}, restarted.pending(CORP))).success, true);
  assert.deepEqual(replayIDs(w), [`${TAX_KEY}:fund`, `${TAX_KEY}:fund:1`, `${TAX_KEY}:fund:2`]);
  assert.deepEqual([...w.replay.seen], [`${TAX_KEY}:fund:2`], "one command ID moved ISK");
  assert.equal(w.replay.balance[CORP], 1000 - 250.5, "funded once");
  assert.equal(w.member.balance, 0, "eve.js took the funded tax");
  assert.ok(w.member.keys.has(`${TAX_KEY}:fund`), "the member credit stays keyed once per intent");
  assert.equal(restarted.pending(CORP), null);
});

test("an intent saved before attempts keeps its first command ID; an unknown outcome repeats it", async () => {
  const w = world({ corpBalance: 1000, replaying: true });
  keptIntent(w);
  w.replay.loseNextAnswer = true;
  const fresh = w.make();
  assert.equal((await fresh.run(CORP, {}, fresh.pending(CORP))).errorMsg, "REPROCESSING_TAX_NOT_CREDITED");
  assert.equal(fresh.pending(CORP).taxAttempt, undefined, "an unknown outcome is not counted");
  assert.equal((await fresh.run(CORP, {}, fresh.pending(CORP))).success, true);
  assert.deepEqual(replayIDs(w), [`${TAX_KEY}:fund`, `${TAX_KEY}:fund`]);
  assert.equal(w.replay.balance[CORP], 1000 - 250.5, "the landed debit paid once");
  assert.equal(w.member.balance, 0);
});

test("dropping an intent after a counted refusal sends no debit for the untried attempt, funded meanwhile or not", async () => {
  for (const balanceAtDrop of [0, 1000]) {
    const w = world({ corpBalance: 0, replaying: true });
    keptIntent(w);
    const reprocessor = w.make();
    await reprocessor.run(CORP, {}, reprocessor.pending(CORP));
    const kept = reprocessor.pending(CORP);
    assert.deepEqual([kept.taxTriedAttempt, kept.taxAttempt], [0, 1], "attempt 0 tried and refused; attempt 1 never tried");
    w.replay.balance[CORP] = balanceAtDrop;
    assert.notEqual(await reprocessor.abandon(CORP), false);
    assert.equal(reprocessor.pending(CORP), null);
    assert.deepEqual(replayIDs(w), [`${TAX_KEY}:fund`], "no debit, and so no reversal to fail");
    assert.equal(w.replay.balance[CORP], balanceAtDrop, "the corp keeps its ISK");
    assert.equal(w.member.balance, 0);
  }
});

test("each attempt is saved as tried before its debit; dropping a tried attempt whose answer was lost completes it and takes it back", async () => {
  const w = world({ corpBalance: 0, replaying: true });
  keptIntent(w);
  const reprocessor = w.make();
  await reprocessor.run(CORP, {}, reprocessor.pending(CORP));
  w.replay.balance[CORP] = 1000;
  // Attempt 1's debit lands, its answer lost.
  w.replay.loseNextAnswer = true;
  assert.equal((await reprocessor.run(CORP, {}, reprocessor.pending(CORP))).errorMsg, "REPROCESSING_TAX_NOT_CREDITED");
  assert.deepEqual([reprocessor.pending(CORP).taxTriedAttempt, reprocessor.pending(CORP).taxAttempt], [1, 1]);
  assert.equal(w.replay.balance[CORP], 1000 - 250.5);
  assert.notEqual(await reprocessor.abandon(CORP), false);
  assert.deepEqual(replayIDs(w), [`${TAX_KEY}:fund`, `${TAX_KEY}:fund:1`, `${TAX_KEY}:fund:1`, `${TAX_KEY}:reverse`]);
  assert.equal(w.replay.balance[CORP], 1000, "the corp has its ISK back");
  assert.equal(w.member.balance, 0);
});

test("dropping an intent saved before tries were recorded still completes attempt 0", async () => {
  const w = world({ corpBalance: 1000, replaying: true });
  keptIntent(w);
  // Attempt 0 landed under the old code, the member side lost; nothing
  // recorded it as tried. Seeded through fund() itself, so the receipt holds
  // the payload fund sends and abandon's replay must match its fingerprint.
  const halfFund = createReprocessTax({ corpWallet: w.corpWallet, wallets: { post: () => ({ success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" }) } });
  const seeded = await halfFund.fund({ corporationID: CORP, memberID: MEMBER, key: TAX_KEY, amount: 250.5, what: "for x" });
  assert.equal(seeded.corpMayBeDebited, true);
  assert.equal(w.replay.balance[CORP], 1000 - 250.5, "the corp side landed");
  const answers = [];
  const adjust = w.corpWallet.adjust;
  w.corpWallet.adjust = async (...args) => {
    const answer = await adjust(...args);
    answers.push({ commandID: args[4].commandID, ...answer });
    return answer;
  };
  const reprocessor = w.make();
  assert.notEqual(await reprocessor.abandon(CORP), false);
  assert.equal(w.replay.balance[CORP], 1000, "completed and taken back");
  assert.equal(w.member.balance, 0);
  const replayed = answers.find((entry) => entry.commandID === `${TAX_KEY}:fund`);
  assert.equal(replayed.duplicate, true, "abandon replayed the seeded debit");
  assert.equal(replayed.fingerprintMismatch, undefined, "with the same payload, fingerprint and all");
});

test("a fresh start refused for want of ISK leaves no intent; the next start pays under its own key", async () => {
  const w = world({ corpBalance: 100, replaying: true });
  let clockMs = 1000;
  const reprocessor = w.make({ now: () => (clockMs += 1000) });
  assert.equal((await begin(w, reprocessor)).errorMsg, "REPROCESSING_TAX_UNFUNDED");
  assert.equal(reprocessor.pending(CORP), null);
  w.replay.balance[CORP] = 5000;
  assert.equal((await begin(w, reprocessor)).success, true);
  const ids = replayIDs(w);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1], "a new start has a new key");
  assert.equal(w.replay.balance[CORP], 5000 - 501);
});

test("fund: attempt 0 debits under <key>:fund, attempt n under <key>:fund:<n>; the member credit stays <key>:fund", async () => {
  const { corp, corpWallet } = replayingCorpWallet({ corps: [CORP], balance: 100 });
  const posted = [];
  const tax = createReprocessTax({ corpWallet, wallets: { post: (entry) => { posted.push(entry.key); return { success: true }; } } });
  const refused = await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "k", amount: 500 });
  assert.equal(refused.noFunds, true);
  corp.balance[CORP] = 1000;
  assert.equal((await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "k", amount: 500 })).noFunds, true, "the refused ID is refused for ever");
  assert.equal((await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "k", amount: 500, attempt: 1 })).success, true);
  assert.deepEqual(corp.adjusts.map((entry) => entry.commandID), ["k:fund", "k:fund", "k:fund:1"]);
  assert.deepEqual(posted, ["k:fund"]);
  corp.throwNext = true;
  const unknown = await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "j", amount: 1 });
  assert.equal(unknown.noFunds, undefined, "a throw is not a refusal");
  assert.equal(unknown.corpMayBeDebited, true);
});

// P8 (boot pin 'wallet/scheduler non-ok outcome handled', money path): a wallet answer that may have committed the tax debit (a throw)
// or the reversal credit must log the fixed 'fund move of N ISK unsure:' text the install pin's regex takes: whole ISK, no decimal
// point. RED without the fixed text (the pin sees the caller line only).
test("P8: a reprocess-tax debit or reversal the wallet answers non-ok on logs the fixed 'fund move of N ISK unsure' text (whole ISK), and the retry posts once under the same command ID", async () => {
  const lines = [];
  const log = { warn: (line) => lines.push(String(line)), info: (line) => lines.push(String(line)) };
  // The wallet authority commits the move, then its save times out (an error answer, the receipt kept): the retry answers from it.
  const calls = [];
  const journal = [];
  const seen = new Set();
  const tax = createReprocessTax({
    corpWallet: {
      adjust: async (corporationID, division, delta, options, metadata) => {
        calls.push(metadata.commandID);
        if (seen.has(metadata.commandID)) return { success: true, duplicate: true };
        seen.add(metadata.commandID);
        journal.push({ delta, commandID: metadata.commandID });
        throw new Error("FLUSH_ERROR");
      },
    },
    wallets: { post: () => ({ success: true }) },
    log,
  });
  const PIN = /fund move of [0-9]+ ISK unsure: /;
  const funded = await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "p8", amount: 250.5, what: "a P8 stack" });
  assert.equal(funded.corpMayBeDebited, true);
  assert.ok(lines.some((line) => PIN.test(line) && line.includes("p8:fund")), `the tax debit line matches the pin regex (${JSON.stringify(lines.slice(0, 4))})`);
  assert.ok(lines.some((line) => line.includes("fund move of 251 ISK unsure:")), "the amount prints whole ISK (250.5 -> 251)");
  const retriedFund = await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "p8", amount: 250.5, what: "a P8 stack" });
  assert.equal(retriedFund.success, true, "the retry answered from the receipt");
  assert.equal(calls[1], calls[0], "the retry reused the same command ID");
  assert.equal(journal.filter((line) => line.commandID === calls[0]).length, 1, "the tax debit posted exactly once");
  lines.length = 0;
  calls.length = 0;
  journal.length = 0;
  seen.clear();
  const reversed = await tax.reverse({ corporationID: CORP, memberID: MEMBER, key: "p8r", amount: 250.5, what: "a P8 stack" });
  assert.equal(reversed.retry, true);
  assert.ok(lines.some((line) => PIN.test(line) && line.includes("p8r:reverse")), `the reversal line matches the pin regex (${JSON.stringify(lines.slice(0, 4))})`);
  const retriedReverse = await tax.reverse({ corporationID: CORP, memberID: MEMBER, key: "p8r", amount: 250.5, what: "a P8 stack" });
  assert.equal(retriedReverse.success, true, "the retry answered from the receipt");
  assert.equal(calls[1], calls[0], "the reversal retry reused the same command ID");
  assert.equal(journal.filter((line) => line.commandID === calls[0]).length, 1, "the reversal posted exactly once");
});
