"use strict";

// b26 P3: shortage-delivery missions. Faction money (economyPort), the generator's offer, reserve,
// settle, release and reconcile rules (review must-fixes 1, 2, 3 and 6), and one delivery end to end
// through the real stock mission runtime.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const { createEconomyPort } = require("../src/_secondary/luMissions/economyPort");
const { createShortageBoard } = require("../src/_secondary/luMissions/shortageBoard");
const { createShortageDelivery, BOARD_STREAK } = require("../src/_secondary/luMissions/shortageDelivery");
const shells = require("../src/_secondary/luMissions/shells");

const CALDARI = 500001;
const CORP = 1000035;
const STATION = 60003925;
const TRITANIUM = 34;
const SHELL_ID = shells.SHELL_IDS.SHORTAGE_DELIVERY;
const FILETIME_EPOCH = 116444736000000000n;
const toFileTime = (ms) => String(BigInt(ms) * 10000n + FILETIME_EPOCH);

function world({ cashISK = 1e9, ledger = true, requirements = [], jobs = {}, available = 0, pirate = false,
  knownCorporations = null } = {}) {
  const account = { factionID: CALDARI, cashISK, escrowISK: 0 };
  if (ledger) treasury.ensureLedger(account, 1);
  const credits = [];
  let commits = 0;
  const port = createEconomyPort({
    accounts: () => [account],
    // knownCorporations: only these corporations map to the account (the rest answer null, like an NPC agent corp).
    accountFor: (corporationID) => (!knownCorporations || knownCorporations.includes(corporationID) ? account : null),
    creditStock: (details) => { credits.push(details); return { success: true }; },
    commit: () => { commits += 1; },
    requirements: () => requirements,
    jobs: () => jobs,
    available: () => available,
    employerOf: () => ({ factionID: CALDARI, pirate }),
    priceOf: (typeID) => (typeID === TRITANIUM ? 5 : 0),
    nowMs: () => 1000,
  });
  return { account, port, credits, commits: () => commits };
}

const row = (overrides = {}) => ({
  key: "7:3001:1", kind: "shortageDelivery", characterID: 7, agentID: 3001, missionSequence: 1,
  factionID: CALDARI, corporationID: CORP, stationID: STATION, typeID: TRITANIUM, quantity: 1000,
  boardKey: `${CALDARI}:${STATION}:${TRITANIUM}`, rewardCents: 575000, bonusCents: 57500, bonusMinutes: 60,
  offeredAtMs: 1000, ...overrides,
});

function balanced(account) {
  const result = treasury.balance(account);
  return result ? result.balanced : null;
}

test("E1 reserve: cash moves to escrow (ledger unchanged), refused without spendable cash, replay is a no-op", () => {
  const { account, port } = world({ cashISK: 10000 });
  assert.equal(port.reserve(row()).success, true);
  assert.equal(account.cashISK, 10000 - 6325);
  assert.equal(account.escrowISK, 6325);
  assert.equal(balanced(account), true);
  assert.equal(port.reserve(row()).replayed, true);
  assert.equal(account.escrowISK, 6325, "no second reservation");
  const poor = world({ cashISK: 100 });
  assert.deepEqual(poor.port.reserve(row()), { success: false, errorMsg: "FACTION_CASH_UNAVAILABLE" });
  assert.equal(poor.account.cashISK, 100);
});

test("E2 settle with the bonus: the faction pays exactly what the pilot got, once; goods credited once", () => {
  const { account, port, credits } = world();
  port.reserve(row());
  const before = account.cashISK + account.escrowISK;
  const result = port.settle("7:3001:1", { paidCents: 632500, at: 2000 });
  assert.equal(result.paidCents, 632500);
  assert.equal(before - (account.cashISK + account.escrowISK), 6325, "cash + escrow fall by the payment");
  assert.equal(account.escrowISK, 0);
  assert.equal(balanced(account), true, "payment noted: treasury balanced");
  assert.equal(account.ledger.paymentsCents, 632500);
  assert.deepEqual(credits.map((c) => [c.typeID, c.quantity, c.token]), [[TRITANIUM, 1000, "lu-mission:7:3001:1"]]);
  assert.equal(port.settle("7:3001:1", { paidCents: 632500 }).replayed, true);
  assert.equal(account.ledger.paymentsCents, 632500, "a replayed settle pays nothing");
  assert.equal(credits.length, 1);
});

test("E3 settle without the bonus returns the bonus to cash; release returns everything", () => {
  const one = world();
  one.port.reserve(row());
  one.port.settle("7:3001:1", { paidCents: 575000 });
  assert.equal(one.account.cashISK, 1e9 - 5750);
  assert.equal(balanced(one.account), true);
  const two = world();
  two.port.reserve(row());
  two.port.release("7:3001:1", { outcome: "quit" });
  assert.equal(two.account.cashISK, 1e9);
  assert.equal(two.account.escrowISK, 0);
  assert.equal(balanced(two.account), true);
  assert.equal(two.port.release("7:3001:1").replayed, true);
});

test("E4 treasury off (no ledger): no ledger is created; cash + escrow fall by exactly the payment", () => {
  const { account, port } = world({ ledger: false });
  port.reserve(row());
  port.settle("7:3001:1", { paidCents: 632500 });
  assert.equal(account.ledger, undefined);
  assert.equal(account.cashISK + account.escrowISK, 1e9 - 6325);
});

test("E5 shortages: replacement needs per faction:station:type, minus stock and inbound freight; no pirates, no unpriced goods", () => {
  const requirements = [
    { corporationID: CORP, stationID: STATION, typeID: TRITANIUM, remainingQuantity: 600 },
    { corporationID: CORP, stationID: STATION, typeID: TRITANIUM, requiredQuantity: 400 },
    { corporationID: CORP, stationID: STATION, typeID: 99999, remainingQuantity: 5 },
  ];
  const jobs = { j1: { factionLogistics: true, status: "in_transit", factionID: CALDARI, destinationStationID: STATION,
    typeID: TRITANIUM, quantity: 150 }, j2: { factionLogistics: true, status: "delivered", factionID: CALDARI,
    destinationStationID: STATION, typeID: TRITANIUM, quantity: 999 } };
  const { port } = world({ requirements, jobs, available: 50 });
  assert.deepEqual(port.listShortages().map((s) => [s.key, s.needed, s.priceISK]),
    [[`${CALDARI}:${STATION}:${TRITANIUM}`, 800, 5]]);
  assert.deepEqual(world({ requirements, pirate: true }).port.listShortages(), []);
});

test("E5b a mining-refit row already net of stock (stockAlreadyNetted) is not netted again", () => {
  const requirements = [
    { corporationID: CORP, stationID: STATION, typeID: TRITANIUM, remainingQuantity: 300, stockAlreadyNetted: true },
    { corporationID: CORP, stationID: STATION, typeID: TRITANIUM, remainingQuantity: 500 },
  ];
  // Stock 600 covers the 500 gross need (none left); the 300 netted need stays: 300.
  const { port } = world({ requirements, available: 600 });
  assert.deepEqual(port.listShortages().map((s) => s.needed), [300]);
  // Inbound freight still counts against the total.
  const inbound = world({ requirements, available: 600, jobs: { j: { factionLogistics: true, status: "in_transit",
    factionID: CALDARI, destinationStationID: STATION, typeID: TRITANIUM, quantity: 100 } } });
  assert.deepEqual(inbound.port.listShortages().map((s) => s.needed), [200]);
});

test("E6 escrow check: LU reservations above the account's escrow are reported", () => {
  const { account, port } = world();
  port.reserve(row());
  assert.equal(port.escrowCheck().mismatch, false);
  account.escrowISK = 100;
  assert.equal(port.escrowCheck().mismatch, true);
});

// ---- the generator, with a fake stock runtime ----

function generatorWorld({ cashISK = 1e9, settings = {}, records = {}, history = {}, volume = 0.01, need = 5000,
  testShortage = undefined, knownCorporations = null, typeOf = undefined } = {}) {
  const base = world({ cashISK, knownCorporations, requirements: need > 0
    ? [{ corporationID: CORP, stationID: STATION, typeID: TRITANIUM, remainingQuantity: need }] : [] });
  const board = createShortageBoard();
  const removed = [];
  const runtime = {
    getMissionRecord: (characterID, agentID) => records[`${characterID}:${agentID}`] || null,
    removeOfferFromJournal: (characterID, agentID) => { removed.push(`${characterID}:${agentID}`); },
  };
  const generator = createShortageDelivery({
    board, economy: () => base.port, missionRuntime: runtime,
    readHistory: (characterID) => history[characterID] || [],
    agentOf: (agentID) => agent({ agentID }),
    ...(testShortage ? { testShortage } : {}),
    ...(typeOf ? { typeOf } : {}),
    itemVolume: () => volume,
    settings: () => ({ premiumPercent: 15, bonusPercent: 10, holdMinutes: 120,
      maxOpenPerFaction: 20, maxOpenPerCharacter: 2, ...settings }),
  });
  return { ...base, board, removed, runtime, generator, records, history };
}

const agent = (overrides = {}) => ({ agentID: 3001, level: 1, missionKind: "courier", stationID: STATION,
  factionID: CALDARI, corporationID: CORP, isInSpace: false, ...overrides });

async function fillBoard(w, nowMs = 1000) {
  for (let i = 0; i < BOARD_STREAK; i += 1) await w.generator.sweep(nowMs);
}

function stockRecord(w, characterID, agentID, offer, { sequence = 1, multiplier = 1 } = {}) {
  w.records[`${characterID}:${agentID}`] = {
    contentID: offer.missionID, missionSequence: sequence, runtimeStatus: "offered",
    cargo: { typeID: offer.courierMission.objectiveTypeID, quantity: offer.courierMission.objectiveQuantity },
    rewards: { isk: offer.missionRewards.reward.rewardQuantity * multiplier,
      bonusIsk: offer.missionRewards.bonusReward.rewardQuantity * multiplier, bonusTimeIntervalMinutes: 60 },
  };
}

test("G1 claims: only Distribution agents at a station on the board; never research or in-space agents", async () => {
  const w = generatorWorld();
  assert.equal(w.generator.claims(agent()), false, "board empty until the shortage held for 3 sweeps");
  await w.generator.sweep(1000);
  assert.equal(w.generator.claims(agent()), false);
  await fillBoard(w);
  assert.equal(w.generator.claims(agent()), true);
  assert.equal(w.generator.claims(agent({ missionKind: "research" })), false);
  assert.equal(w.generator.claims(agent({ missionKind: "encounter" })), false);
  assert.equal(w.generator.claims(agent({ isInSpace: true })), false);
  assert.equal(w.generator.claims(agent({ stationID: 60000004 })), false);
});

test("G2 offer: level caps size the delivery; reward = price x 1.15, bonus 10%", async () => {
  const w = generatorWorld();
  await fillBoard(w);
  const offer = w.generator.offer(agent(), 7, 1000);
  // L1: 500 m3 / 0.01 = 50,000 units, 1 M ISK / 5.75 = 173,913 units; need 5,000 -> 5,000.
  assert.equal(offer.missionID, SHELL_ID);
  assert.equal(offer.missionKind, "trade");
  assert.deepEqual([offer.courierMission.objectiveTypeID, offer.courierMission.objectiveQuantity], [TRITANIUM, 5000]);
  assert.equal(offer.missionRewards.reward.rewardQuantity, 28750);
  assert.equal(offer.missionRewards.bonusReward.rewardQuantity, 2875);
});

// Mission builder v1, design 12 C: a 0 or missing authored bonus would make the stock path pay the TABLE bonus
// (e.g. 176,000 ISK at level 4), so every offer authors at least 1 ISK and the record, the reservation and the
// offer agree.
test("G2b bonus never 0: 0 % and 1 % settings author >= 1 ISK; record bonus == authored; reserve == record (MF1)", async () => {
  for (const [bonusPercent, expected] of [[0, 1], [1, 288], [10, 2875]]) {
    const w = generatorWorld({ settings: { bonusPercent } });
    await fillBoard(w);
    const offer = w.generator.offer(agent(), 7, 1000);
    assert.equal(offer.missionRewards.bonusReward.rewardQuantity, expected, `bonus at ${bonusPercent} %`);
    stockRecord(w, 7, 3001, offer);
    assert.equal(w.records["7:3001"].rewards.bonusIsk, expected, "the record carries the authored bonus");
  }
  const tiny = generatorWorld({ settings: { bonusPercent: 1, premiumPercent: 0 }, need: 1 });
  await fillBoard(tiny);
  const small = tiny.generator.offer(agent(), 7, 1000);
  if (small) assert.ok(small.missionRewards.bonusReward.rewardQuantity >= 1, "a tiny reward still authors 1 ISK");
});

// Mission builder v1 (2.7): the good's group picks one of ten category shells; the money path takes any of them.
test("G2c category shell: Tritanium (Mineral) is offered as 'LU - Station Supply: Minerals' and reserves like the generic shell", async () => {
  const w = generatorWorld({ typeOf: () => ({ groupID: 18, categoryID: 4 }) });
  await fillBoard(w);
  const offer = w.generator.offer(agent(), 7, 1000);
  assert.equal(offer.missionID, 910110001);
  assert.equal(offer.localizedName.text, "LU - Freelance job: Station Supply: Minerals");
  stockRecord(w, 7, 3001, offer);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  assert.equal(w.account.escrowISK, 28750 + 2875, "reserved from the faction treasury, as for the generic shell");
  assert.equal(w.port.listRows().length, 1);
  const unknown = generatorWorld({ typeOf: () => ({ groupID: 280, categoryID: 17 }) });
  await fillBoard(unknown);
  assert.equal(unknown.generator.offer(agent(), 7, 1000).missionID, SHELL_ID, "no category: generic shell");
});

test("G3 MF1: the 'offered' event reserves exactly the record's rewards (multiplier included), not the offer's", async () => {
  const w = generatorWorld();
  await fillBoard(w);
  const offer = w.generator.offer(agent(), 7, 1000);
  stockRecord(w, 7, 3001, offer, { multiplier: 2 });
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  assert.equal(w.account.escrowISK, (28750 + 2875) * 2);
  assert.equal(w.port.listRows()[0].key, "7:3001:1", "keyed by missionSequence");
  assert.equal(w.board.stats().reservedUnits, 5000);
});

test("G4 no money at 'offered': the stock offer is withdrawn", async () => {
  const w = generatorWorld();
  await fillBoard(w);
  const offer = w.generator.offer(agent(), 7, 1000);
  stockRecord(w, 7, 3001, offer);
  w.account.cashISK = 10;
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  assert.deepEqual(w.removed, ["7:3001"]);
  assert.equal(w.port.listRows().length, 0);
});

test("G5 MF6 caps: two open per pilot; per-faction cap; at most a tenth of spendable cash set aside", async () => {
  // 0.25 m3 a unit: the L1 cap of 500 m3 splits the 20,000-unit need into 2,000-unit missions.
  const w = generatorWorld({ volume: 0.25, need: 20000 });
  await fillBoard(w);
  for (const agentID of [3001, 3002]) {
    const offer = w.generator.offer(agent({ agentID }), 7, 1000);
    stockRecord(w, 7, agentID, offer, { sequence: agentID });
    w.generator.onEvent({ characterID: 7, agentID, event: "offered", nowMs: 1000 });
  }
  assert.equal(w.port.listRows().length, 2);
  assert.equal(w.generator.offer(agent({ agentID: 3003 }), 7, 1000), null, "third open offer for one pilot");
  assert.ok(w.generator.offer(agent({ agentID: 3003 }), 8, 1000), "another pilot still gets one");
  const capped = generatorWorld({ settings: { maxOpenPerFaction: 1 }, volume: 0.25 });
  await fillBoard(capped);
  const offer = capped.generator.offer(agent(), 7, 1000);
  stockRecord(capped, 7, 3001, offer);
  capped.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  assert.equal(capped.generator.offer(agent({ agentID: 3002 }), 8, 1000), null, "faction cap");
  const poor = generatorWorld({ cashISK: 200000 });
  await fillBoard(poor);
  assert.equal(poor.generator.offer(agent(), 7, 1000), null, "31,625 ISK is more than 10% of 200,000");
});

async function acceptedMission(w, acceptedAtMs) {
  await fillBoard(w);
  const offer = w.generator.offer(agent(), 7, 1000);
  stockRecord(w, 7, 3001, offer);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  w.records["7:3001"].runtimeStatus = "accepted";
  w.records["7:3001"].acceptedAtFileTime = toFileTime(acceptedAtMs);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "accepted", nowMs: acceptedAtMs });
}

function complete(w, closedAtMs) {
  delete w.records["7:3001"];
  w.history[7] = [{ missionSequence: 1, agentID: 3001, contentID: SHELL_ID, runtimeStatus: "completed",
    completedAtFileTime: toFileTime(closedAtMs) }];
}

test("G6 completed inside the bonus time: reward + bonus paid; after it: reward only, bonus back to cash", async () => {
  const fast = generatorWorld();
  await acceptedMission(fast, 10000000);
  complete(fast, 10000000 + 59 * 60000);
  fast.generator.onEvent({ characterID: 7, agentID: 3001, event: "completed", nowMs: 10000000 + 59 * 60000 });
  assert.equal(fast.account.ledger.paymentsCents, (28750 + 2875) * 100);
  assert.equal(fast.account.escrowISK, 0);
  assert.equal(fast.board.stats().reservedUnits, 0);
  assert.equal(fast.credits.length, 1);
  const slow = generatorWorld();
  await acceptedMission(slow, 10000000);
  complete(slow, 10000000 + 61 * 60000);
  slow.generator.onEvent({ characterID: 7, agentID: 3001, event: "completed", nowMs: 10000000 + 61 * 60000 });
  assert.equal(slow.account.ledger.paymentsCents, 28750 * 100);
  assert.equal(slow.account.cashISK, 1e9 - 28750);
  assert.equal(balanced(slow.account), true);
});

test("MW6 the faction books the bonus exactly when the pilot's turn-in carries it, whatever the history time says", async () => {
  for (const [minutes, pilot, paid] of [[61, true, 28750 + 2875], [59, false, 28750]]) {
    const w = generatorWorld();
    await acceptedMission(w, 10000000);
    const asked = [];
    w.runtime.getPendingMissionBonusDecision = (...args) => { asked.push(args); return pilot; };
    complete(w, 10000000 + minutes * 60000);
    w.generator.onEvent({ characterID: 7, agentID: 3001, event: "completed", nowMs: 10000000 + minutes * 60000 });
    assert.deepEqual(asked, [[7, 3001, 1]], "asked for this mission sequence");
    assert.equal(w.account.ledger.paymentsCents, paid * 100, `closed after ${minutes} min, pilot bonus ${pilot}`);
    assert.equal(w.account.escrowISK, 0);
    assert.equal(balanced(w.account), true);
  }
});

test("G7 declined, quit and expiry release the whole reservation", async () => {
  for (const event of ["declined", "quit", "offer_expired", "offer_removed"]) {
    const w = generatorWorld();
    await acceptedMission(w, 10000000);
    w.generator.onEvent({ characterID: 7, agentID: 3001, event, nowMs: 10000001 });
    assert.equal(w.account.cashISK, 1e9, event);
    assert.equal(w.port.listRows().length, 0, event);
  }
});

test("G8 MF2 reconcile from history: completed settles, quit releases, unknown accepted row is held", async () => {
  const done = generatorWorld();
  await acceptedMission(done, 10000000);
  complete(done, 10000000 + 1000);
  assert.equal(done.generator._testing.reconcile(done.port.listRows()[0], 10000000 + 5000), "settled");
  assert.equal(done.account.ledger.paymentsCents, (28750 + 2875) * 100);
  const quit = generatorWorld();
  await acceptedMission(quit, 10000000);
  delete quit.records["7:3001"];
  quit.history[7] = [{ missionSequence: 1, agentID: 3001, runtimeStatus: "quit" }];
  assert.equal(quit.generator._testing.reconcile(quit.port.listRows()[0], 10000000), "released");
  assert.equal(quit.account.cashISK, 1e9);
  const lost = generatorWorld();
  await acceptedMission(lost, 10000000);
  delete lost.records["7:3001"];
  assert.equal(lost.generator._testing.reconcile(lost.port.listRows()[0], 10000000), "unresolved");
  assert.equal(lost.account.escrowISK, 28750 + 2875, "never released without evidence");
  const gone = generatorWorld();
  await fillBoard(gone);
  const offer = gone.generator.offer(agent(), 7, 1000);
  stockRecord(gone, 7, 3001, offer);
  gone.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  delete gone.records["7:3001"];
  assert.equal(gone.generator._testing.reconcile(gone.port.listRows()[0], 2000), "released", "offer never written");
});

// 101 MW-1: an accepted row whose stock record is gone and whose history entry rolled off the 128-row history
// stayed "unresolved" for ever (the reward sat in escrow). After a week with no evidence it is released
// (refund to the faction cash: cash + escrow unchanged, no ISK made or lost); inside the week it is still held.
const WEEK_MS = 7 * 24 * 3600 * 1000;
const fullHistory = () => Array.from({ length: 128 }, (_, i) => ({ missionSequence: 100 + i, agentID: 9000 + i,
  runtimeStatus: "completed" }));

test("MW1-a lost accepted row with the history rolled off: held inside a week, released after it, ISK conserved", async () => {
  const w = generatorWorld();
  await acceptedMission(w, 10000000);
  delete w.records["7:3001"];
  w.history[7] = fullHistory();
  const total = w.account.cashISK + w.account.escrowISK;
  assert.equal(w.generator._testing.reconcile(w.port.listRows()[0], 10000000 + WEEK_MS - 1), "unresolved", "inside the week: held");
  assert.equal(w.account.escrowISK, 28750 + 2875);
  assert.equal(w.generator._testing.reconcile(w.port.listRows()[0], 10000000 + WEEK_MS + 1), "released", "after the week: released");
  assert.equal(w.port.listRows().length, 0);
  assert.equal(w.account.escrowISK, 0);
  assert.equal(w.account.cashISK + w.account.escrowISK, total, "no ISK created or lost");
  assert.equal(w.account.cashISK, 1e9, "the whole reservation is back in the faction's cash");
  assert.equal(balanced(w.account), true);
  assert.equal(w.credits.length, 0, "a release credits no goods");
  assert.equal(w.board.stats().reservedUnits, 0);
});

test("MW1-b a sweep after the week releases the lost row; a sweep inside it keeps it", async () => {
  const w = generatorWorld();
  await acceptedMission(w, 10000000);
  delete w.records["7:3001"];
  w.history[7] = fullHistory();
  await w.generator.sweep(10000000 + 60000);
  assert.equal(w.port.listRows().length, 1, "inside the week the sweep keeps it");
  await w.generator.sweep(10000000 + WEEK_MS + 60000);
  assert.equal(w.port.listRows().length, 0, "the sweep after the week releases it");
  assert.equal(w.account.cashISK, 1e9);
  assert.equal(w.generator.stats().unresolved, 1, "counted unresolved once, inside the week");
});

test("MW1-c evidence still wins after the week: a completed history entry settles, never releases", async () => {
  const w = generatorWorld();
  await acceptedMission(w, 10000000);
  complete(w, 10000000 + 5 * 60000);
  assert.equal(w.generator._testing.reconcile(w.port.listRows()[0], 10000000 + WEEK_MS + 1), "settled");
  assert.equal(w.account.ledger.paymentsCents, (28750 + 2875) * 100);
});

// 101 MW-2: supply missions are permanently on; the sweep no longer reads a switch.
test("MW2-a the sweep and the claim work with no 'enabled' setting at all (no runtime switch left)", async () => {
  const w = generatorWorld({ settings: { enabled: undefined } });
  await fillBoard(w);
  assert.equal(w.generator.claims(agent()), true, "claims need no switch");
  const offer = w.generator.offer(agent(), 7, 1000);
  stockRecord(w, 7, 3001, offer);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  await w.generator.sweep(1000 + 121 * 60000);
  assert.deepEqual(w.removed, ["7:3001"], "the sweep ran its hold-time withdrawal");
});

test("G10 code-review MF: an LU offer whose row was lost is reserved late on 'accepted' and paid once", async () => {
  const w = generatorWorld();
  await fillBoard(w);
  const offer = w.generator.offer(agent(), 7, 1000);
  stockRecord(w, 7, 3001, offer);
  // The 'offered' event never reached LU (crash between the stock flush and the LU checkpoint).
  w.records["7:3001"].runtimeStatus = "accepted";
  w.records["7:3001"].acceptedAtFileTime = toFileTime(10000000);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "accepted", nowMs: 10000000 });
  assert.equal(w.port.listRows().length, 1, "reserved late from the record");
  assert.equal(w.account.escrowISK, 28750 + 2875);
  assert.equal(w.port.listRows()[0].corporationID, CORP, "the faction corporation from the board row");
  complete(w, 10000000 + 1000);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "completed", nowMs: 10000000 + 1000 });
  assert.equal(w.account.ledger.paymentsCents, (28750 + 2875) * 100, "one payment");
  assert.equal(w.account.escrowISK, 0);
  assert.equal(balanced(w.account), true);
  // No money for the late reservation: counted as unbacked, never a second attempt per event storm.
  const poor = generatorWorld();
  await fillBoard(poor);
  const second = poor.generator.offer(agent(), 7, 1000);
  stockRecord(poor, 7, 3001, second);
  poor.account.cashISK = 10;
  poor.records["7:3001"].runtimeStatus = "accepted";
  poor.generator.onEvent({ characterID: 7, agentID: 3001, event: "accepted", nowMs: 1000 });
  assert.equal(poor.port.listRows().length, 0);
  assert.equal(poor.generator.stats().unbacked, 1);
});

test("G11 TEST lever: one made-up shortage is on the board after ONE sweep; parser is null when unset or malformed", async () => {
  const service = require("../src/_secondary/luMissions/server");
  const parse = service._testing.parseTestShortage;
  assert.equal(parse(undefined), null);
  assert.equal(parse(""), null);
  assert.equal(parse("3001:34"), null);
  assert.equal(parse("3001:x:500"), null);
  assert.deepEqual(parse("3001:34:500"), { agentID: 3001, typeID: TRITANIUM, quantity: 500 });
  // 500 units at 50 ISK (+15%) = 28,750 ISK: above the 10,000 ISK minimum reward, so the lever row is offered.
  const lever = () => ({ key: `${CALDARI}:${STATION}:${TRITANIUM}`, factionID: CALDARI, corporationID: CORP,
    stationID: STATION, typeID: TRITANIUM, needed: 500, priceISK: 50 });
  // No real shortage at all: only the lever fills the board, and at the first sweep.
  const w = generatorWorld({ need: 0, testShortage: lever });
  await w.generator.sweep(1000);
  assert.equal(w.generator.claims(agent()), true);
  assert.equal(w.generator.offer(agent(), 7, 1000).courierMission.objectiveQuantity, 500);
  const off = generatorWorld({ need: 0 });
  await off.generator.sweep(1000);
  assert.equal(off.generator.claims(agent()), false, "without the lever: nothing");
});

test("G12 b26 live kit: a shortage row carrying the agent's NPC corporation still finds the faction's cash", async () => {
  // Live run 17 Nov: the lever row named the agent's corporation (not an LU employer); spendableCents found
  // no account, read 0 and refused, so stock offered its own courier. Reserve already fell back to the faction.
  const NPC_CORP = 1000002;
  const lever = () => ({ key: `${CALDARI}:${STATION}:${TRITANIUM}`, factionID: CALDARI, corporationID: NPC_CORP,
    stationID: STATION, typeID: TRITANIUM, needed: 500, priceISK: 50 });
  const w = generatorWorld({ need: 0, testShortage: lever, knownCorporations: [CORP] });
  await w.generator.sweep(1000);
  const offer = w.generator.offer(agent(), 7, 1000);
  assert.ok(offer, "offered from the faction's account");
  stockRecord(w, 7, 3001, offer);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  assert.equal(w.account.escrowISK, (28750 + 2875), "reserved from the faction's account");
  // A refusal says why (Monitor), never silently.
  const poor = generatorWorld({ need: 0, testShortage: lever, knownCorporations: [CORP], cashISK: 1000 });
  await poor.generator.sweep(1000);
  assert.equal(poor.generator.offer(agent(), 7, 1000), null);
  assert.equal(poor.generator.stats().lastRefusal.reason, "FACTION_CASH_UNAVAILABLE");
});

test("G9 sweep withdraws an offer after the hold time, and once the station is no longer short", async () => {
  const w = generatorWorld();
  await fillBoard(w);
  const offer = w.generator.offer(agent(), 7, 1000);
  stockRecord(w, 7, 3001, offer);
  w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  await w.generator.sweep(1000 + 119 * 60000);
  assert.deepEqual(w.removed, []);
  await w.generator.sweep(1000 + 121 * 60000);
  assert.deepEqual(w.removed, ["7:3001"]);
  const filled = generatorWorld();
  await fillBoard(filled);
  const second = filled.generator.offer(agent(), 7, 1000);
  stockRecord(filled, 7, 3001, second);
  filled.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
  filled.port.listShortages = () => [];
  await filled.generator.sweep(2000);
  assert.deepEqual(filled.removed, ["7:3001"]);
});

test("MW9 an offer whose intent was evicted (256 cap) is reserved from the record, or withdrawn if the faction cannot pay", async () => {
  for (const [cashISK, rows] of [[1e9, 1], [10, 0]]) {
    const w = generatorWorld();
    await fillBoard(w);
    const offer = w.generator.offer(agent(), 7, 1000);
    // 256 offers to other pilots that the stock never records push pilot 7's intent out.
    for (let pilot = 100; pilot < 356; pilot += 1) assert.ok(w.generator.offer(agent(), pilot, 1000));
    stockRecord(w, 7, 3001, offer);
    w.account.cashISK = cashISK;
    w.generator.onEvent({ characterID: 7, agentID: 3001, event: "offered", nowMs: 1000 });
    assert.equal(w.port.listRows().length, rows, `cash ${cashISK}: reservation rows`);
    assert.deepEqual(w.removed, rows ? [] : ["7:3001"], `cash ${cashISK}: withdrawn`);
    assert.equal(w.account.escrowISK, rows ? 28750 + 2875 : 0);
  }
});

// ---- end to end through the real stock mission runtime ----

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") &&
    reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agent/mission reference tables absent",
};

test("P3-E2E a real Distribution agent offers, the pilot delivers, the faction pays exactly what the wallet got", needsReference, async () => {
  const character = require("../src/services/character/characterState");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const missionState = require("../src/services/agent/missionRuntimeState");
  const runtime = require("../src/services/agent/agentMissionRuntime");
  const itemStore = require("../src/services/inventory/itemStore");
  const itemTypes = require("../src/services/inventory/itemTypeRegistry");
  const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
  const real = agentAuthority.listAgentsAsBuilt().find((candidate) => candidate.missionKind === "courier" &&
    candidate.level === 1 && candidate.isInSpace !== true && candidate.stationID > 0 && candidate.factionID > 0 &&
    candidate.agentID < 3990000);
  assert.ok(real);
  const account = { factionID: real.factionID, cashISK: 1e9, escrowISK: 0 };
  treasury.ensureLedger(account, 1);
  const credits = [];
  const port = createEconomyPort({
    accounts: () => [account], accountFor: () => account,
    creditStock: (details) => { credits.push(details); return { success: true }; }, commit: () => {},
    requirements: () => [{ corporationID: real.corporationID, stationID: real.stationID, typeID: TRITANIUM, remainingQuantity: 3000 }],
    available: () => 0, employerOf: () => ({ factionID: real.factionID, pirate: false }), priceOf: () => 5,
  });
  const generator = createShortageDelivery({
    board: createShortageBoard(), economy: () => port, missionRuntime: runtime,
    readHistory: (characterID) => missionState.getCharacterStateSnapshot(characterID)?.history || [],
    itemVolume: (typeID) => itemTypes.resolveItemByTypeID(typeID)?.volume || 0,
    settings: () => ({ premiumPercent: 15, bonusPercent: 10, holdMinutes: 120,
      maxOpenPerFaction: 20, maxOpenPerCharacter: 2 }),
  });
  const framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority });
  framework.addGenerator(generator);
  framework.install();
  try {
    for (let i = 0; i < BOARD_STREAK; i += 1) await framework.sweep();
    const characterID = 140000971;
    assert.equal(character.writeCharacterRecord(characterID, {
      characterID, characterName: `Shortage ${characterID}`, corporationID: 1000009, homeStationID: real.stationID,
      cloneStationID: real.stationID, stationID: real.stationID, solarSystemID: real.solarSystemID, balance: 0,
      implants: [], boosters: [],
    }).success, true);
    runtime.doAgentAction(characterID, real.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    const offered = runtime.getMissionRecord(characterID, real.agentID);
    assert.equal(offered.contentID, SHELL_ID);
    assert.deepEqual([offered.cargo.typeID, offered.cargo.quantity], [TRITANIUM, 3000]);
    const reserved = offered.rewards.isk + offered.rewards.bonusIsk;
    // Owner Q2 (17 Nov): loyalty points by the stock rules (the shell sets no fixed LP).
    assert.ok(offered.rewards.loyaltyPoints > 0, "stock LP for a supply mission");
    const lpWallet = require("../src/services/corporation/lpWalletState");
    const lpBefore = Number(lpWallet.getCharacterWalletLPBalance(characterID, real.corporationID) || 0);
    assert.equal(account.escrowISK, reserved, "the record's exact rewards are set aside");
    runtime.doAgentAction(characterID, real.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    assert.equal(port.listRows()[0].status, "accepted");
    assert.equal(itemStore.grantItemsToOwnerLocation(characterID, real.stationID, itemStore.ITEM_FLAGS.HANGAR,
      [{ itemType: TRITANIUM, quantity: 3000 }]).success, true);
    // MW-6: LU's own clock now says the bonus time is over; the pilot's turn-in still carries the bonus.
    port.update(port.listRows()[0].key, { acceptedAtMs: port.listRows()[0].acceptedAtMs - 7 * 24 * 3600 * 1000 });
    const before = Number(character.getCharacterRecord(characterID).balance || 0);
    const done = await runtime.completeMission(characterID, real);
    assert.equal(done.success, true, JSON.stringify(done));
    const walletGain = Number(character.getCharacterRecord(characterID).balance || 0) - before;
    assert.equal(walletGain, reserved, "inside the bonus time: reward + bonus");
    assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, real.corporationID) || 0) - lpBefore,
      offered.rewards.loyaltyPoints, "the agent corporation's LP store pays the stock LP");
    assert.equal(account.ledger.paymentsCents, Math.round(walletGain * 100), "the faction paid what the pilot got");
    assert.equal(account.escrowISK, 0);
    assert.equal(account.cashISK, 1e9 - walletGain);
    assert.equal(treasury.balance(account).balanced, true);
    assert.deepEqual(credits.map((c) => [c.stationID, c.typeID, c.quantity]), [[real.stationID, TRITANIUM, 3000]]);
    assert.equal(port.listRows().length, 0);
  } finally {
    framework.uninstall();
  }
});

test("P3-W the service adds the shortage generator whenever the living economy is on (no switch left)", () => {
  const config = require("../src/config");
  const service = require("../src/_secondary/luMissions/server");
  const saved = [config.livingEconomyEnabled, config.luMissionsFreightCourierEnabled];
  // b30: combat, mining and station courier missions ship ON too. Pin them off as well: built, the combat catalogue is
  // so large that a failed deepEqual against [] printing its diff ran the test process out of memory.
  const others = ["luMissionsCombatEnabled", "luMissionsCombatGlobalEnabled", "luMissionsMiningEnabled", "luMissionsStationCourierEnabled"];
  const savedOthers = others.map((key) => config[key]);
  try {
    for (const key of others) config[key] = false;
    // b28: freight couriers ship ON; pin them off so only the shortage generator (and the always-pushed
    // chain-progress recorder, which never offers) is in view here.
    config.luMissionsFreightCourierEnabled = false;
    // 101 MW-2: no switch; the living economy is the only condition.
    config.livingEconomyEnabled = false;
    assert.deepEqual(service._testing.buildGenerators().map((g) => g.kind), ["luMissionChains"], "needs the living economy");
    config.livingEconomyEnabled = true;
    assert.deepEqual(service._testing.buildGenerators().map((g) => g.kind), ["shortageDelivery", "luMissionChains"]);
    assert.deepEqual(service._testing.shortageSettings(), { premiumPercent: 15, bonusPercent: 10,
      holdMinutes: 120, maxOpenPerFaction: 20, maxOpenPerCharacter: 2 });
  } finally {
    [config.livingEconomyEnabled, config.luMissionsFreightCourierEnabled] = saved;
    others.forEach((key, i) => { config[key] = savedOthers[i]; });
  }
});
