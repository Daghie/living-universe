"use strict";

// C28 B fix 1: the LP split's wait on the REAL member table and save worker, with queued durable fences on, as production
// runs it. The members table is written by every member, wallet and op, so it is seldom clean as a whole.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const P = "../src/_secondary/playerCorporations/";
const { createSimulation } = require(P + "playerCorpSimulation");
const { buildCombatMissionDeps } = require(P + "missions/combatMissionWiring");
const { createTreasury } = require(P + "playerCorpTreasury");
const { createPlayerCorpMemberStore } = require(P + "playerCorpMemberStore");
const { createTableRepo } = require(P + "adapters/tableRepo");
const lpWallet = require("../src/services/corporation/lpWalletState");
const engine = require("../src/modApi");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const TABLE = "playerCorpMembers";
const ISSUER = 1000125;
const WINDOW_MS = 31 * 60 * 1000;
const AGENT = { agentID: 11, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 2, corporationID: ISSUER };

let serial = 0;
// A corporation with its pilots over the one real store. simulate() builds a simulation: a second one is a restart.
function crew({ count = 1, rate = 0.1 } = {}) {
  serial += 1;
  const corp = 98300000 + serial;
  const base = 2129300000 + serial * 1000;
  const real = createPlayerCorpMemberStore({ repo: createTableRepo(engine.gameStore) });
  const pilots = new Map();
  for (let index = 0; index < count; index += 1) {
    pilots.set(base + index, {
      characterID: base + index, corporationID: corp, careerRole: "combat", state: "active", actorNumber: 9000300 + index,
      homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: `Rex ${index}` },
      hangar: [{ hullID: "r-1", typeID: 587, name: "Rifter", source: "issued", itemID: 5 }], activeHullID: "r-1",
    });
  }
  const ids = [...pilots.keys()];
  const credits = { member: 0, corp: 0 };
  const faults = { splitWrite: 0 };
  const missions = buildCombatMissionDeps({
    enabled: () => true,
    settings: { of: () => ({ rangeJumps: 3, maxLevel: 4 }) },
    agentIndex: { forEach: () => {} },
    systemsWithin: () => [],
    getAgentByID: (id) => ({ agentID: id }),
    payTable: () => ({ 1: { isk: 46_000, baseLP: 1000 } }),
    techLevelOf: () => 1,
    adjustLp: (c, issuer, delta, options) => {
      const result = lpWallet.adjustCharacterWalletLPBalanceDurable(c, issuer, delta, { ...options, syncWaitMs: 250, caller: "playerCorp.lp" });
      if (result.success && !result.duplicate) credits.member += 1;
      return result;
    },
    computeCorporationTax: (...args) => engine.corporationTax.computeCorporationTax(...args),
    adjustCorpLp: (...args) => {
      const result = lpWallet.adjustCorporationWalletLPBalance(...args);
      if (result.success && !result.duplicate) credits.corp += 1;
      return result;
    },
  });
  const clock = { now: 1_000_000 };
  function simulate() {
    const simulation = createSimulation({
      store: {
        ...real,
        getMember: (id) => pilots.get(id) || null,
        saveSimulation: (row) => {
          if (faults.splitWrite > 0 && row.pending && row.pending.lpShare > 0) {
            faults.splitWrite -= 1;
            return { success: false, errorMsg: "SAVE_REFUSED" };
          }
          return real.saveSimulation(row);
        },
      },
      durable: () => real.handoffWallets(),
      members: { settleMember: () => {}, getMemberActor: () => ({ pilotSkills: [] }), reviewShip: async () => {}, recordLoss: () => ({ success: true }) },
      ladders: { getLadder: () => [], listCareers: () => [] },
      idleMining: {},
      oreMarket: {},
      wallets: { post: () => ({ success: true }) },
      corpWallet: { adjust: async () => ({ success: true }) },
      treasury: createTreasury({ store: real }),
      getCorporationRecord: () => ({ corporationID: corp, taxRate: 0, loyaltyPointTaxRate: rate }),
      DeadlineQueue,
      createRandom: () => () => 0.99,
      systemName: (id) => `System ${id}`,
      systemSecurity: () => 0.9,
      hullClassOf: () => "frigate",
      combatMissions: { ...missions, candidates: () => ({ agents: [AGENT], jumpsBySystem: new Map([[2, 1]]) }) },
      now: () => clock.now,
      setTimer: () => null,
      clearTimer: () => {},
    });
    for (const id of ids) simulation.track(id);
    return simulation;
  }
  const settled = () => ids.filter((id) => {
    const row = real.getSimulation(id);
    return row && !row.pending && row.lastWindow && row.lastWindow.serial === 1;
  }).length;
  // One pass of the simulation. foreign: another row of the same table is written just before it, as other work does.
  async function pass(simulation, { ms = 60_001, foreign = false, acknowledge = true } = {}) {
    clock.now += ms;
    if (foreign) real.saveSimulationSettings({ tick: clock.now });
    await simulation.kick();
    if (!acknowledge) return;
    await engine.gameStore.waitForTableFlush(TABLE);
    await engine.gameStore.waitForTableFlush("lpWallets");
  }
  const corpLp = () => Number(lpWallet.getCorporationWalletLPBalance(corp, ISSUER) || 0);
  const memberLp = () => ids.map((id) => Number(lpWallet.getCharacterWalletLPBalance(id, ISSUER) || 0));
  // Every member's window paid once: its net on its wallet, the shares on the corp's.
  function assertPaidOnce() {
    let shares = 0;
    ids.forEach((id, index) => {
      const whole = real.getSimulation(id).lastWindow.mission.lp;
      const share = Math.floor(whole * rate);
      shares += share;
      assert.equal(memberLp()[index], whole - share, `member ${index}`);
    });
    assert.equal(corpLp(), shares, "corp LP");
    assert.equal(credits.member, count);
  }
  const nothingCredited = () => assert.deepEqual([corpLp(), ...memberLp()], [0, ...ids.map(() => 0)]);
  return { real, clock, faults, credits, simulate, pass, settled, corpLp, assertPaidOnce, nothingCredited, ids };
}

test("precondition: this file runs with queued durable fences, as production does", () => {
  assert.equal(engine.gameStore.isDurableFenceQueueEnabled(), true);
});

for (const count of [20, 1]) {
  test(`${count} member(s) at 10% with another write before every pass: every window settles and is paid once`, async () => {
    const c = crew({ count });
    const simulation = c.simulate();
    await c.pass(simulation, { ms: WINDOW_MS, foreign: true });
    for (let i = 0; i < 4 && c.settled() < count; i += 1) await c.pass(simulation, { foreign: true });
    assert.equal(c.settled(), count);
    c.assertPaidOnce();
  });
}

test("rate 0 is what it was: every window settles in its first pass", async () => {
  const c = crew({ count: 3, rate: 0 });
  await c.pass(c.simulate(), { ms: WINDOW_MS, foreign: true });
  assert.equal(c.settled(), 3);
  assert.equal(c.corpLp(), 0);
});

test("no credit while the split's batch is not saved; one credit once it is", async () => {
  const c = crew();
  const simulation = c.simulate();
  const release = engine.gameStore.holdTableFlush(TABLE);
  try {
    await c.pass(simulation, { ms: WINDOW_MS, acknowledge: false });
    for (let i = 0; i < 3; i += 1) await c.pass(simulation, { acknowledge: false });
    assert.equal(c.real.getSimulation(c.ids[0]).pending.stage, "stocked", "precondition: split decided, waiting");
    c.nothingCredited();
  } finally { release(); }
  await engine.gameStore.waitForTableFlush(TABLE);
  for (let i = 0; i < 4 && !c.settled(); i += 1) await c.pass(simulation);
  assert.equal(c.settled(), 1);
  c.assertPaidOnce();
});

test("a refused split write credits nothing; the next try pays once", async () => {
  const c = crew();
  const simulation = c.simulate();
  c.faults.splitWrite = 1;
  await c.pass(simulation, { ms: WINDOW_MS }).catch(() => {});
  assert.equal(c.faults.splitWrite, 0, "precondition: the write was refused");
  c.nothingCredited();
  for (let i = 0; i < 5 && !c.settled(); i += 1) await c.pass(simulation);
  assert.equal(c.settled(), 1);
  c.assertPaidOnce();
});

test("a restart between split and credit, with nothing else writing the table: paid once", async () => {
  const c = crew();
  await c.pass(c.simulate(), { ms: WINDOW_MS });
  assert.equal(c.real.getSimulation(c.ids[0]).pending.stage, "stocked", "precondition: split saved, not credited");
  c.nothingCredited();
  const restarted = c.simulate();
  for (let i = 0; i < 5 && !c.settled(); i += 1) await c.pass(restarted);
  assert.equal(c.settled(), 1);
  c.assertPaidOnce();
});
