"use strict";

require("./helpers/testEnv")();

// The member wallet cap (playerCorporations/playerCorpWalletCap): the figure
// (twice the at-cost price of the dearest ship and fit a member flies), the pay
// gate every corp payment asks once before its debit, and the gates in wages,
// SRP and the reprocessing tax. The buyback's gate is in
// playerCorpSimulation.test.js and the op shares' in playerCorpCombatOps.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CAP_FACTOR, KEPT_AT_CAP, atWalletCap, createWalletCapGate, createWalletCaps, keptNote, savedWalletCap,
} = require("../src/_secondary/playerCorporations/playerCorpWalletCap");
const { createWages } = require("../src/_secondary/playerCorporations/jobs/wages");
const { createPrograms } = require("../src/_secondary/playerCorporations/playerCorpPrograms");
const { createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createReprocessForJobs } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");
const { createReprocessTax } = require("../src/_secondary/playerCorporations/jobs/reprocessTax");
const fakes = require("./helpers/playerCorp/piFakes");
const { replayingCorpWallet } = require("./helpers/playerCorp/replayingCorpWallet");

// Obviously synthetic IDs (ESI's example character ID style).
const CEO = 90000001;
const MEMBER = 90000002;
const OTHER = 90000003;
const CORP = 98000001;
const CORP_B = 98000002;
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);

// ---- the figure ----------------------------------------------------------------------------------------------------

// A ladder of three rungs (cheapest first) and a branch rung; `flown` names the rungs the member's skills fly.
const RUNGS = [
  { rungID: "r1", index: 0, label: "Rookie", hullName: "Hull One", hullTypeID: 1001 },
  { rungID: "r2", index: 1, label: "Pilot", hullName: "Hull Two", hullTypeID: 1002 },
  { rungID: "r3", index: 2, label: "Veteran", hullName: "Hull Three", hullTypeID: 1003 },
];
const BRANCH = { rungID: "b1", index: 0, label: "Branch", hullName: "Hull Branch", hullTypeID: 1101 };
const PRICES = { r1: 1_000_000, r2: 5_000_000, r3: 20_000_000, b1: 8_000_000 };

function caps({ flown = [], prices = PRICES, unread = new Set(), priced = () => true, rungsByCorp = null } = {}) {
  const calls = { estimate: 0, saved: [] };
  const members = new Map();
  const timers = [];
  const clock = { t: T0 };
  const walletCaps = createWalletCaps({
    rungsOf: (member) => (rungsByCorp ? rungsByCorp(member.corporationID) : { rungs: [...RUNGS, BRANCH], ladder: RUNGS }),
    flies: (member, skills, rung) => flown.includes(rung.rungID),
    estimate: (member, rung) => {
      calls.estimate += 1;
      return prices[rung.rungID] || 0;
    },
    read: (member, rung) => !unread.has(rung.rungID),
    priced,
    projectSkills: (member) => member.skills || {},
    levelOf: (skills, typeID) => skills[typeID] || 0,
    load: (id) => members.get(id) || null,
    save: (member) => { calls.saved.push(member); members.set(member.characterID, member); },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    now: () => clock.t,
  });
  return { walletCaps, calls, members, timers, clock };
}

const member = (extra = {}) => ({
  characterID: MEMBER, corporationID: CORP, state: "active", careerRole: "combat", skills: { 3300: 3 }, ...extra,
});

test("the cap is twice the dearest rung the member flies, branch rungs included", () => {
  const { walletCaps } = caps({ flown: ["r1", "r2", "b1"] });
  const figure = walletCaps.walletCap(member(), CORP, T0);
  assert.equal(CAP_FACTOR, 2);
  assert.equal(figure.rungKey, "b1", "the branch rung is dearer than r2, and r3 is not flown");
  assert.equal(figure.isk, 8_000_000);
  assert.equal(figure.cap, 16_000_000);
  assert.equal(figure.hullName, "Hull Branch");
});

test("a fresh recruit that flies nothing gets the cheapest rung of its own ladder", () => {
  const { walletCaps } = caps({ flown: [] });
  const figure = walletCaps.walletCap(member(), CORP, T0);
  assert.equal(figure.rungKey, "r1");
  assert.equal(figure.cap, 2_000_000);
});

test("nothing priced: no cap, and the gate pays (fail open)", () => {
  const { walletCaps } = caps({ flown: ["r3"], prices: {} });
  assert.equal(walletCaps.walletCap(member(), CORP, T0), null);
  // What is saved is a figure-less record, so the next ship review does not rescan within the hour; it reads as no cap.
  const record = walletCaps.refresh(member(), T0);
  assert.equal(record.cap, null);
  assert.equal(savedWalletCap(member({ walletCap: record })), null);
  const gate = createWalletCapGate({ memberOf: () => member(), balanceOf: () => 1e12, now: () => T0 });
  const decision = gate.check(MEMBER, CORP);
  assert.equal(decision.pay, true);
  assert.equal(decision.why, "nocap");
});

test("market not read yet: nothing is saved, the saved figure stays, and the member is tried again", () => {
  const w = caps({ flown: ["r3"], unread: new Set(["r2"]) });
  const saved = { cap: 4_000_000, rungKey: "r1", isk: 2_000_000, corporationID: CORP, atMs: T0 - 2 * 3600_000, stamp: "old" };
  w.members.set(MEMBER, member({ walletCap: saved }));
  w.walletCaps.update(MEMBER);
  assert.equal(w.calls.saved.length, 0);
  assert.deepEqual(w.members.get(MEMBER).walletCap, saved);
  assert.equal(w.timers.length, 1, "a retry is armed");
});

test("the saved figure is written only when it changes, and a new hour rescans without a write", () => {
  const w = caps({ flown: ["r2"] });
  w.members.set(MEMBER, member());
  w.walletCaps.update(MEMBER);
  assert.equal(w.calls.saved.length, 1);
  assert.equal(w.members.get(MEMBER).walletCap.cap, 10_000_000);
  // Same hour: no scan at all.
  const before = w.calls.estimate;
  w.walletCaps.update(MEMBER);
  assert.equal(w.calls.estimate, before);
  // Two hours on, the price cache spent: a rescan, unchanged, so no write.
  w.clock.t += 2 * 3600_000;
  w.walletCaps.update(MEMBER);
  assert.ok(w.calls.estimate > before, "rescanned");
  assert.equal(w.calls.saved.length, 1, "unchanged: not written again");
  // A skill change (the stamp) is worked out again the same hour, and saved with its new stamp.
  w.members.set(MEMBER, { ...w.members.get(MEMBER), skills: { 3300: 4 } });
  w.walletCaps.update(MEMBER);
  assert.equal(w.calls.saved.length, 2);
  assert.equal(w.members.get(MEMBER).walletCap.cap, 10_000_000);
});

test("savedWalletCap reads the figure only for the corp the member is in now", () => {
  const saved = { cap: 10, rungKey: "r1", isk: 5, corporationID: CORP, atMs: T0 };
  assert.equal(savedWalletCap(member({ walletCap: saved })).cap, 10);
  assert.equal(savedWalletCap(member({ corporationID: CORP_B, walletCap: saved })), null);
  assert.equal(atWalletCap(10, { cap: 10 }), true);
  assert.equal(atWalletCap(9.99, { cap: 10 }), false);
  assert.equal(keptNote({ pay: false, why: "cap" }), KEPT_AT_CAP);
  assert.equal(keptNote({ pay: true, why: "under" }), null);
});

// ---- the gate ------------------------------------------------------------------------------------------------------

// A real member store and wallets: the gate reads the row and the balance in place.
function gateWorld() {
  const store = createPlayerCorpMemberStore({ repo: { ...fakes.memoryRepo(), flushTableSync: () => ({ success: true }) } });
  const wallets = createMemberWallets({ store, now: () => T0 });
  const gate = createWalletCapGate({ memberOf: store.viewMember, balanceOf: wallets.peekBalance, now: () => T0 });
  const join = (characterID, corporationID, cap) => store.saveMember({
    characterID, corporationID, state: "active", careerRole: "combat",
    ...(cap ? { walletCap: { cap, rungKey: "r1", isk: cap / 2, corporationID, atMs: T0 } } : {}),
  });
  let serial = 0;
  const credit = (characterID, amount) => {
    serial += 1;
    assert.equal(wallets.post({ characterID, key: `test:${serial}`, amount, reason: "test" }).success, true);
  };
  return { store, wallets, gate, join, credit };
}

test("the gate: under pays in full, at or over holds, no row (a player, a crew pilot) is left", () => {
  const w = gateWorld();
  w.join(MEMBER, CORP, 1000);
  w.credit(MEMBER, 999);
  assert.deepEqual([w.gate.check(MEMBER, CORP).pay, w.gate.check(MEMBER, CORP).why], [true, "under"]);
  w.credit(MEMBER, 1);
  const held = w.gate.check(MEMBER, CORP);
  assert.deepEqual([held.pay, held.why, held.cap, held.balance], [false, "cap", 1000, 1000]);
  const player = w.gate.check(CEO, CORP);
  assert.deepEqual([player.pay, player.why], [false, "left"]);
  // An unreadable member row fails open.
  const broken = createWalletCapGate({ memberOf: () => { throw new Error("store down"); }, balanceOf: () => 0 });
  assert.deepEqual([broken.check(MEMBER, CORP).pay, broken.check(MEMBER, CORP).why], [true, "unread"]);
});

test("the gate reads without cloning the wallet (the cheap read the pay paths and polls rely on)", () => {
  const w = gateWorld();
  w.join(MEMBER, CORP, 1000);
  w.credit(MEMBER, 10);
  let clones = 0;
  const counting = { ...w.store, getWallet: (id) => { clones += 1; return w.store.getWallet(id); } };
  const wallets = createMemberWallets({ store: counting, now: () => T0 });
  const gate = createWalletCapGate({ memberOf: w.store.viewMember, balanceOf: wallets.peekBalance });
  assert.equal(gate.check(MEMBER, CORP).why, "under");
  assert.equal(clones, 0);
});

test("two players in one corp: each member's cap is its own, and a player is never held", () => {
  const w = gateWorld();
  w.join(MEMBER, CORP, 1000);
  w.join(OTHER, CORP, 50_000);
  w.credit(MEMBER, 2000);
  w.credit(OTHER, 2000);
  assert.equal(w.gate.check(MEMBER, CORP).why, "cap");
  assert.equal(w.gate.check(OTHER, CORP).why, "under");
  // Two real players of the corp (no member rows) are never held by the cap.
  for (const player of [CEO, 90000009]) assert.equal(w.gate.check(player, CORP).why, "left");
});

test("a member that changes corp: the old corp pays it nothing, the new one has no figure yet (pays) until it works out its own", () => {
  const w = gateWorld();
  w.join(MEMBER, CORP, 1000);
  w.credit(MEMBER, 5000);
  assert.equal(w.gate.check(MEMBER, CORP).why, "cap");
  // It moves to corp B: the saved figure was corp A's.
  w.store.saveMember({ ...w.store.getMember(MEMBER), corporationID: CORP_B });
  assert.equal(w.gate.check(MEMBER, CORP).why, "left", "the old corp pays nothing");
  assert.equal(w.gate.check(MEMBER, CORP_B).why, "nocap", "corp A's figure is not corp B's");
  // Corp B's ladder prices its own figure.
  const { walletCaps } = caps({
    flown: ["r1", "x1"],
    rungsByCorp: (corpID) => (corpID === CORP_B
      ? { rungs: [{ rungID: "x1", index: 0, hullTypeID: 2001 }], ladder: [{ rungID: "x1", index: 0, hullTypeID: 2001 }] }
      : { rungs: RUNGS, ladder: RUNGS }),
    prices: { ...PRICES, x1: 50_000 },
  });
  const record = walletCaps.refresh(w.store.getMember(MEMBER), T0);
  assert.equal(record.corporationID, CORP_B);
  assert.equal(record.cap, 100_000);
  w.store.saveMember({ ...w.store.getMember(MEMBER), walletCap: record });
  assert.equal(w.gate.check(MEMBER, CORP_B).why, "under");
});

// ---- wages ---------------------------------------------------------------------------------------------------------

function wageWorld(answer) {
  const rows = {};
  const repo = {
    read: (table, path) => ({ success: true, data: rows[path] }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
  const corp = { balance: 1e9, adjusts: 0 };
  const corpWallet = {
    adjust: async (corporationID, division, delta) => { corp.adjusts += 1; corp.balance += delta; return { success: true }; },
  };
  const posted = [];
  const wallets = {
    post: (request) => { posted.push(request); return { success: true }; },
    getWallet: (characterID) => ({ journal: posted.filter((entry) => entry.characterID === characterID) }),
  };
  const asks = [];
  const payGate = { check: (characterID, corporationID) => { asks.push(characterID); return answer.value(characterID, corporationID); } };
  const getCorporationRecord = (id) => ({ corporationID: id, ceoID: CEO, taxRate: 0.1 });
  const make = () => createWages({ getCorporationRecord, corpWallet, wallets, repo, payGate });
  const wages = make();
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 5000 });
  return { wages, make, corp, posted, asks, rows };
}

const HOLD = { pay: false, why: "cap", cap: 1000, balance: 5000, atMs: T0 };
const PAY = { pay: true, why: "under", cap: 1000, balance: 10, atMs: T0 };

test("wages: a member at its cap gets no wage, nothing is owed or debited, and the job stays held after a restart", async () => {
  const answer = { value: () => HOLD };
  const w = wageWorld(answer);
  const job = { corporationID: CORP, characterID: MEMBER, key: "job:1", what: "building X" };
  assert.deepEqual(await w.wages.pay(job), { success: true, data: { net: 0, tax: 0, held: "cap" } });
  assert.equal(w.corp.adjusts, 0);
  assert.equal(w.posted.length, 0);
  assert.equal(Object.keys(w.rows).some((path) => path.startsWith("/wagesOwed")), false, "no owed record");
  // The member is under its cap now, but job:1 was decided: held again, not asked.
  answer.value = () => PAY;
  const asked = w.asks.length;
  assert.equal((await w.make().pay(job)).data.held, "cap");
  assert.equal(w.asks.length, asked);
  assert.equal(w.corp.adjusts, 0);
  // A new job pays in full, even when that takes the member past its cap.
  assert.deepEqual(await w.wages.pay({ ...job, key: "job:2" }), { success: true, data: { net: 4500, tax: 500 } });
  assert.equal(w.posted.length, 1);
});

test("wages: a job paid before is never held when its caller asks again, even with the member at its cap by then", async () => {
  const answer = { value: () => PAY };
  const w = wageWorld(answer);
  const job = { corporationID: CORP, characterID: MEMBER, key: "job:7", what: "building X" };
  assert.equal((await w.wages.pay(job)).data.net, 4500);
  answer.value = () => HOLD;
  const again = await w.make().pay(job);
  assert.equal(again.data.held, undefined, "the member journal shows the credit: settled as before");
  assert.equal(again.data.net, 4500);
  assert.equal(w.posted.filter((entry) => entry.key === "job:7:wage").length >= 1, true);
});

// ---- SRP -----------------------------------------------------------------------------------------------------------

const AMOUNT = 3_000_000;

function srpWorld(answer, { fence = () => ({ success: true, durable: true }) } = {}) {
  const store = createPlayerCorpMemberStore({ repo: { ...fakes.memoryRepo(), flushTableSync: () => ({ success: true }) } });
  const wallets = createMemberWallets({ store, now: () => T0 });
  const { corp, corpWallet } = replayingCorpWallet({ corps: [CORP], balance: 100_000_000 });
  const asks = [];
  const payGate = { check: (characterID) => { asks.push(characterID); return answer.value(characterID); } };
  const clock = { t: T0 };
  const make = () => createPrograms({
    store, corpWallet, wallets, now: () => clock.t, payGate, durable: () => fence(),
    getCorporationRecord: (id) => ({ corporationID: id, ceoID: CEO, isNPC: false, taxRate: 0.1 }),
    home: { resolve: () => ({ office: null }), officeFor: () => null, dropToHangar: () => ({ success: false }), releaseReceipt: () => {} },
    hullValue: () => AMOUNT, hullClassOf: () => null, systemName: () => "Alpha System",
    setTimer: () => null, clearTimer: () => {}, log: { warn() {}, info() {} },
  });
  const w = { store, wallets, corp, asks, clock, programs: make(), make };
  assert.equal(w.programs.setSrp({ corporationID: CORP, requestedByCharacterID: CEO, enabled: true }).success, true);
  w.file = async (characterID = MEMBER) => {
    const filed = w.programs.fileClaim({
      member: { corporationID: CORP, characterID, pilot: { characterName: "Pilot" }, lossCount: 1, lastLoss: { key: `loss:${characterID}`, solarSystemID: 30000001 } },
      hull: { typeID: 587, name: "Rifter" },
      cause: "idle",
    });
    assert.equal(filed.success, true, JSON.stringify(filed));
    await filed.data.payout;
    return () => store.getPrograms(CORP).claims.find((claim) => claim.characterID === characterID);
  };
  w.srpCredits = (characterID) => wallets.getWallet(characterID).journal.filter((entry) => String(entry.key).startsWith("pcp-srp:"));
  return w;
}

test("SRP: a claim of a member at its cap closes kept, unpaid, with nothing debited", async () => {
  const w = srpWorld({ value: () => HOLD });
  const claim = await w.file();
  assert.equal(claim().status, "kept");
  assert.equal(claim().note, KEPT_AT_CAP);
  assert.equal(claim().walletCap.why, "cap");
  assert.equal(w.corp.adjusts.length, 0);
  assert.equal(w.srpCredits(MEMBER).length, 0);
  // Run again: a kept claim is closed, never asked or paid.
  await w.programs.runPayouts(CORP);
  assert.equal(w.asks.length, 1);
  assert.equal(w.corp.adjusts.length, 0);
});

test("SRP: a decided claim waits for its decision to be on disk; a restart pays it without asking again", async () => {
  const answer = { value: () => PAY };
  const fenced = { pending: true };
  const w = srpWorld(answer, { fence: () => (fenced.pending ? { success: true, pending: true } : { success: true, durable: true }) });
  const claim = await w.file();
  assert.equal(claim().status, "paying");
  assert.equal(claim().walletCap.why, "under");
  assert.equal(w.corp.adjusts.length, 0, "no debit before the fence");
  // Restart, the member now at its cap: the saved decision stands.
  answer.value = () => HOLD;
  fenced.pending = false;
  w.programs = w.make();
  w.clock.t += 2 * 60 * 1000;
  await w.programs.runPayouts(CORP);
  assert.equal(claim().status, "paid");
  assert.equal(w.asks.length, 1, "not asked again");
  assert.equal(w.srpCredits(MEMBER).length, 1);
});

// ---- reprocessing tax ----------------------------------------------------------------------------------------------

function reprocessWorld(answer, { memberBalance = 0 } = {}) {
  const rows = {};
  const repo = {
    read: (table, path) => ({ success: true, data: rows[path] !== undefined ? rows[path] : null }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
  const corp = { adjusts: 0 };
  const corpWallet = { adjust: async () => { corp.adjusts += 1; return { success: true }; } };
  const memberWallet = { balance: memberBalance, keys: new Set() };
  const wallets = {
    getBalance: () => memberWallet.balance,
    post: ({ key, amount }) => {
      if (memberWallet.keys.has(key)) return { success: true, data: { duplicate: true } };
      memberWallet.keys.add(key);
      memberWallet.balance += amount;
      return { success: true, data: { duplicate: false, balance: memberWallet.balance } };
    },
  };
  const stock = { 21: { itemID: 21, ownerID: CORP, locationID: 7000, quantity: 1000 } };
  const runs = [];
  const reprocessing = {
    buildReprocessingQuotesForItems: (session, itemIDs) => ({
      success: true,
      data: { quotesByItemID: new Map(itemIDs.map((id) => [id, { itemID: id, portions: 10, totalISKCost: 500, recoverables: [] }])) },
    }),
    reprocessItems: async (session, options) => {
      runs.push(options);
      if (memberWallet.balance < 500) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      memberWallet.balance -= 500;
      for (const id of options.itemIDs) delete stock[id];
      return { success: true, data: { processedItemIDs: options.itemIDs } };
    },
  };
  const payGate = { check: () => answer.value() };
  const reprocessor = createReprocessForJobs({
    reprocessing: () => reprocessing, listItems: () => [], findItem: (id) => stock[id] || null, isMineral: () => true, repo,
    tax: createReprocessTax({ corpWallet, wallets }), balanceOf: () => wallets.getBalance(), payGate, log: { warn() {}, info() {} },
  });
  const start = () => reprocessor.start({
    corporationID: CORP, memberID: MEMBER, session: {}, job: { key: "g1/600#0" }, itemIDs: [21],
    location: { inventoryLocationID: 7000, flagID: 115 },
  });
  return { reprocessor, start, corp, memberWallet, runs, rows };
}

test("reprocessing tax: a member at its cap pays the tax itself; the corp funds nothing", async () => {
  const w = reprocessWorld({ value: () => HOLD }, { memberBalance: 2000 });
  const done = await w.start();
  assert.equal(done.success, true, JSON.stringify(done));
  assert.equal(w.corp.adjusts, 0, "no corp funding");
  assert.equal(w.memberWallet.balance, 1500, "the member's own ISK paid the tax");
});

test("reprocessing tax: a member at its cap that cannot pay the tax does not start, and is passed over", async () => {
  const w = reprocessWorld({ value: () => HOLD }, { memberBalance: 100 });
  assert.match(w.reprocessor.refinerRefusal(CORP, MEMBER, 500), /at the cap/);
  const done = await w.start();
  assert.deepEqual(done, { success: false, errorMsg: "REPROCESSING_TAX_AT_CAP" });
  assert.equal(w.runs.length, 0);
  assert.equal(w.corp.adjusts, 0);
  // Under its cap the corp funds it as before.
  const under = reprocessWorld({ value: () => PAY });
  assert.equal(under.reprocessor.refinerRefusal(CORP, MEMBER, 500), null);
  assert.equal((await under.start()).success, true);
  assert.equal(under.corp.adjusts, 1);
  assert.equal(under.memberWallet.balance, 0);
});

test("an unreadable member row or wallet is paid (fail open), never taken for a member that left", async () => {
  const base = { ...fakes.memoryRepo(), flushTableSync: () => ({ success: true }) };
  const broken = new Set();
  const repo = { ...base, read: (table, path) => (broken.has(path) ? { success: false, errorMsg: "DATABASE_LOCKED" } : base.read(table, path)) };
  const store = createPlayerCorpMemberStore({ repo });
  const wallets = createMemberWallets({ store, now: () => T0 });
  const warnings = [];
  const gate = createWalletCapGate({ memberOf: store.viewMember, balanceOf: wallets.peekBalance, now: () => T0, log: { warn: (line) => warnings.push(line) } });
  store.saveMember({ characterID: MEMBER, corporationID: CORP, state: "active", walletCap: { cap: 1000, rungKey: "r1", isk: 500, corporationID: CORP, atMs: T0 } });
  assert.equal(wallets.post({ characterID: MEMBER, key: "test:1", amount: 5000, reason: "test" }).success, true);
  assert.equal(gate.check(MEMBER, CORP).why, "cap");
  // A row that is not there is "left"; one that cannot be read is paid.
  assert.equal(gate.check(OTHER, CORP).why, "left");
  broken.add(`/members/${MEMBER}`);
  const unreadRow = gate.check(MEMBER, CORP);
  assert.deepEqual([unreadRow.pay, unreadRow.why], [true, "unread"]);
  broken.clear();
  broken.add(`/wallets/${MEMBER}`);
  const unreadWallet = gate.check(MEMBER, CORP);
  assert.deepEqual([unreadWallet.pay, unreadWallet.why], [true, "unread"]);
  assert.equal(warnings.length, 1, "logged once per member and hour");
  // The SRP claim of a member whose row cannot be read is paid, not closed kept.
  broken.clear();
  broken.add(`/members/${MEMBER}`);
  const w = srpWorld({ value: (characterID) => gate.check(characterID, CORP) });
  const claim = await w.file();
  assert.equal(claim().status, "paid");
  assert.equal(claim().walletCap.why, "unread");
});
