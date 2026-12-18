"use strict";

require("./helpers/testEnv")();

// b34 corp combat missions v1 (owner orders 46-49): a combat pilot's idle window as a virtual mission through the real
// simulation (planMission -> the ratting tax, loss and roster paths), the CEO settings and the world wiring.
// RED on e6ae93f5e: no combatMissions dependency, no missions/ modules. Design: internal-docs/reviewers/corp/DESIGN-b34-corp-combat-missions-v1-20261123.md.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createSimulation } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { createCombatMissionSettings, MAX_LEVEL, MAX_RANGE_JUMPS } = require("../src/_secondary/playerCorporations/missions/combatMissionSettings");
const { buildCombatMissionDeps } = require("../src/_secondary/playerCorporations/missions/combatMissionWiring");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const RATTER_ID = 2129000300;
const RATTER = {
  characterID: RATTER_ID, corporationID: CORP, careerRole: "combat", state: "active", actorNumber: 9000300,
  homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: "Rex" },
  hangar: [{ hullID: "r-1", typeID: 587, name: "Rifter", source: "issued", itemID: 5 }], activeHullID: "r-1",
};
const WINDOW_MS = 31 * 60 * 1000;
const PAY = { 1: { isk: 46_000, baseLP: 71 }, 2: { isk: 130_000, baseLP: 200 }, 3: { isk: 400_000, baseLP: 700 } };
const AGENT_L1 = { agentID: 11, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 2, corporationID: 1000125 };
const AGENT_L2 = { agentID: 12, kind: "encounter", pirateKey: "guristas", level: 2, band: "highsec", solarSystemID: 1, corporationID: 1000126 };

function fakeMissions({ agents = [AGENT_L1], enabled = true, settings = { rangeJumps: 3, maxLevel: 4 }, lpFails = 0, lpPending = 0, t2 = false } = {}) {
  const calls = { candidates: [], lp: [] };
  let failures = lpFails;
  let pendings = lpPending;
  return {
    calls,
    deps: {
      enabled: () => enabled,
      settingsOf: () => settings,
      candidates: (systemID, range) => {
        calls.candidates.push([systemID, range]);
        return { agents, jumpsBySystem: new Map([[1, 0], [2, 1]]) };
      },
      payTable: () => PAY,
      isT2: () => t2,
      postLp: (request) => {
        calls.lp.push(request);
        if (pendings > 0) { pendings -= 1; return { success: false, ambiguous: true, pending: true, errorMsg: "FLUSH_PENDING" }; }   // X1-a: the bounded fence is still pending
        if (failures > 0) { failures -= 1; return { success: false, errorMsg: "BUSY" }; }
        return { success: true };
      },
    },
  };
}

function harness({ missions = null, lossRolls = false, hullClass = "frigate", log = null, simExtras = {}, rows = new Map() } = {}) {
  const stored = new Map([[RATTER_ID, { ...RATTER }]]);
  const calls = { recordLoss: [], windows: [], wallet: [] };
  let nowMs = 1_000_000;
  const simulation = createSimulation({
    store: {
      getMember: (id) => stored.get(id) || null,
      getSimulation: (id) => rows.get(id) || null,
      saveSimulation: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
      getSimulationSettings: () => ({}),
      saveSimulationSettings: () => ({ success: true }),
    },
    members: {
      settleMember: () => {},
      getMemberActor: () => ({ pilotSkills: [] }),
      reviewShip: async () => {},
      recordLoss: (request) => { calls.recordLoss.push(request); return { success: true }; },
    },
    ladders: { getLadder: () => [], listCareers: () => [] },
    idleMining: {},
    oreMarket: {},
    wallets: { post: (request) => { calls.wallet.push(request); return { success: true }; } },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: (window) => { calls.windows.push(window); return { success: true }; }, recordSkipped: () => {} },
    getCorporationRecord: () => ({ corporationID: CORP, taxRate: 0 }),
    DeadlineQueue,
    createRandom: (seed) => (lossRolls ? () => 0 : () => 0.99),
    systemName: (id) => `System ${id}`,
    systemSecurity: () => 0.9,
    hullClassOf: () => hullClass,
    combatMissions: missions ? missions.deps : undefined,
    ...simExtras,
    ...(log ? { log } : {}),
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return {
    rows, calls, simulation,
    advance: (ms) => { nowMs += ms; },
    async run() {
      simulation.track(RATTER_ID);
      nowMs += WINDOW_MS;
      await simulation.kick();
      return rows.get(RATTER_ID);
    },
  };
}

test("a combat pilot with an agent in range runs a mission: pay to the wallet, LP posted once to its own LP wallet, summary names the level", async () => {
  const missions = fakeMissions();
  const h = harness({ missions });
  const row = await h.run();
  assert.equal(row.lastWindow.mission.level, 1);
  assert.equal(row.lastWindow.mission.agentID, 11);
  assert.match(row.lastWindow.summary, /^Ran a Level 1 mission in System 2/);
  assert.ok(row.lastWindow.gross > 0 && row.lastWindow.gross > PAY[1].isk, `gross ${row.lastWindow.gross} is the L1 reward share plus the frigate's rat bounties for the window`);
  assert.equal(h.calls.wallet.length, 1);
  assert.equal(missions.calls.lp.length, 1);
  assert.deepEqual(missions.calls.lp[0], { characterID: RATTER_ID, issuerCorporationID: 1000125, lp: row.lastWindow.mission.lp, key: `pcs:${RATTER_ID}:1:lp` });
  assert.ok(missions.calls.lp[0].lp > 0);
  assert.ok(row.missionsDone > 0, "the share of a mission done is kept for the pilot's standing");
  assert.deepEqual(missions.calls.candidates[0], [1, 3], "the pilot's home system and the CEO's range");
});

test("no agent in range, or the switch off, or an owner max of 0: the pilot rats as before (no LP)", async () => {
  for (const missions of [fakeMissions({ agents: [] }), fakeMissions({ enabled: false }), fakeMissions({ settings: { rangeJumps: 3, maxLevel: 0 } })]) {
    const h = harness({ missions });
    const row = await h.run();
    assert.match(row.lastWindow.summary, /^Ratted in System 1/);
    assert.equal(missions.calls.lp.length, 0);
    assert.equal(row.missionsDone, undefined);
  }
  assert.match((await harness().run()).lastWindow.summary, /^Ratted/, "no dependency at all: ratting");
});

test("the ship cap holds: a frigate never takes a level 2 agent even when it is nearer", async () => {
  const missions = fakeMissions({ agents: [AGENT_L2, AGENT_L1] });
  const row = await harness({ missions }).run();
  assert.equal(row.lastWindow.mission.agentID, 11);
  const t2 = fakeMissions({ agents: [AGENT_L2, AGENT_L1], t2: true });
  assert.equal((await harness({ missions: t2 }).run()).lastWindow.mission.level, 1, "a new pilot starts at level 1, T2 or not (standing)");
});

test("a LP credit that fails twice is retried under the same key: exactly 3 LP attempts, the ISK posts under one key, the window settles once", async () => {
  const missions = fakeMissions({ lpFails: 2 });
  const h = harness({ missions });
  h.simulation.track(RATTER_ID);
  for (let round = 0; round < 3; round += 1) {
    h.advance(round === 0 ? WINDOW_MS : 61 * 1000);
    await h.simulation.kick();
  }
  const row = h.rows.get(RATTER_ID);
  assert.equal(missions.calls.lp.length, 3, "two refused attempts and the one that lands");
  assert.deepEqual([...new Set(missions.calls.lp.map((request) => request.key))], [`pcs:${RATTER_ID}:1:lp`]);
  assert.deepEqual([...new Set(h.calls.wallet.map((request) => request.key))], [`pcs:${RATTER_ID}:1:net`], "the ISK is one wallet command id, so the wallet moves it once");
  assert.equal(row.pending, null, "the window is settled");
  assert.equal(row.serial, 2);
  assert.equal(row.lastWindow.mission.agentID, 11);
  assert.equal(h.calls.windows.length, 1, "the treasury records the window once");
});

test("the real LP wallet: an LP credit repeated under the same key (ambiguous flush, then the retry) changes the balance once", () => {
  const lpWallet = require("../src/services/corporation/lpWalletState");
  const characterID = 2129000399;
  const issuer = 1000125;
  const before = Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer) || 0);
  const options = { changeType: "mission_reward", idempotencyKey: `pcs:${characterID}:1:lp` };
  const first = lpWallet.adjustCharacterWalletLPBalance(characterID, issuer, 40, options);
  assert.equal(first.success, true);
  const retry = lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 40, options);
  assert.equal(retry.success, true);
  assert.equal(retry.duplicate, true, "the retry finds the first credit's receipt");
  assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer)), before + 40, "40 LP once, not 80");
});

test("a lost mission window records the loss, no loot, and says so", async () => {
  const missions = fakeMissions({});
  const h = harness({ missions, lossRolls: true });
  const row = await h.run();
  assert.equal(h.calls.recordLoss.length, 1);
  assert.equal(row.lastWindow.lost, true);
  assert.match(row.lastWindow.summary, /^Ran a Level 1 mission in System 2, lost its Rifter/);
  assert.equal(row.lastWindow.loot, 0);
});

// ---- the CEO's settings ----

function settingsHarness() {
  const rows = {};
  const repo = { read: (t, p) => ({ success: true, data: rows[p] }), write: (t, p, v) => { rows[p] = v; return { success: true }; } };
  return { rows, build: () => createCombatMissionSettings({ getCorporationRecord: (id) => (id === CORP ? { ceoID: 1 } : null), repo }) };
}

test("combat mission settings: 5 jumps (Q5 alias; the center radius is the effective range) and level 4 by default, CEO only, kept across a restart, ranges refused", () => {
  const w = settingsHarness();
  const settings = w.build();
  assert.deepEqual(settings.of(CORP), { rangeJumps: 5, maxLevel: 4 });
  assert.equal(settings.set({ corporationID: CORP, characterID: 2, rangeJumps: 5 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.deepEqual(settings.set({ corporationID: CORP, characterID: 1, rangeJumps: 5 }).data, { rangeJumps: 5, maxLevel: 4 });
  assert.deepEqual(settings.set({ corporationID: CORP, characterID: 1, maxLevel: 2 }).data, { rangeJumps: 5, maxLevel: 2 });
  assert.deepEqual(w.build().of(CORP), { rangeJumps: 5, maxLevel: 2 });
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, rangeJumps: MAX_RANGE_JUMPS + 1 }).errorMsg, "PLAYER_CORP_COMBAT_MISSIONS_RANGE_INVALID");
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, maxLevel: 0 }).errorMsg, "PLAYER_CORP_COMBAT_MISSIONS_LEVEL_INVALID");
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, maxLevel: MAX_LEVEL + 1 }).errorMsg, "PLAYER_CORP_COMBAT_MISSIONS_LEVEL_INVALID");
  assert.equal(MAX_LEVEL, 4, "order 47: the ladder ends at level 4");
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, maxLevel: 5 }).errorMsg, "PLAYER_CORP_COMBAT_MISSIONS_LEVEL_INVALID");
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, maxLevel: true }).errorMsg, "PLAYER_CORP_COMBAT_MISSIONS_LEVEL_INVALID");
  assert.equal(settings.set({ corporationID: 7, characterID: 1, rangeJumps: 1 }).errorMsg, "PLAYER_CORP_NOT_FOUND");
});

// ---- the world wiring ----

test("wiring: ordinary combat agents of the combat bands in the base system and inside the range, with their jumps; LP posts by key", () => {
  const entries = [
    AGENT_L1,
    { ...AGENT_L2, solarSystemID: 3 },
    { agentID: 13, kind: "courier", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 1 },
    { agentID: 14, kind: "encounter", pirateKey: null, level: 1, band: "highsec", solarSystemID: 1 },
    { agentID: 15, kind: "encounter", pirateKey: "blood", level: 5, band: "highsec", solarSystemID: 1 },
    { agentID: 16, kind: "encounter", pirateKey: "blood", level: 5, band: "lowsec", solarSystemID: 1, corporationID: 9 },
    { agentID: 17, kind: "encounter", pirateKey: "blood", level: 2, band: "nullsec", solarSystemID: 1 },
    { agentID: 18, kind: "encounter", pirateKey: "blood", level: 2, band: "highsec", solarSystemID: 1 },
  ];
  const lpCalls = [];
  const deps = buildCombatMissionDeps({
    enabled: () => true,
    settings: { of: () => ({ rangeJumps: 3, maxLevel: 4 }) },
    agentIndex: { forEach: (fn) => entries.forEach(fn) },
    systemsWithin: (systemID, radius) => (systemID === 1 ? [{ systemID: 2, jumps: 1 }, { systemID: 3, jumps: 4 }].filter((s) => s.jumps <= radius) : []),
    getAgentByID: (id) => ({ agentID: id }),
    isOrdinarySecurityAgent: (record) => record.agentID !== 18,
    payTable: () => PAY,
    techLevelOf: (typeID) => (typeID === 1 ? 2 : 1),
    adjustLp: (...args) => { lpCalls.push(args); return { success: true }; },
  });
  const near = deps.candidates(1, 3);
  assert.deepEqual(near.agents.map((a) => a.agentID).sort(), [11, 16], "L5 high-sec, null-sec, courier, no-pirate and non-ordinary agents are out; system 3 is 4 jumps out");
  assert.deepEqual([...near.jumpsBySystem], [[1, 0], [2, 1]]);
  assert.deepEqual(deps.candidates(1, 0).agents.map((a) => a.agentID), [16], "range 0: the base system only");
  assert.deepEqual(deps.candidates(0, 3).agents, []);
  assert.equal(deps.isT2(1), true);
  assert.equal(deps.isT2(2), false);
  deps.postLp({ characterID: 5, issuerCorporationID: 9, lp: 40, key: "k" });
  assert.deepEqual(lpCalls[0], [5, 9, 40, { changeType: "mission_reward", idempotencyKey: "k" }]);
});

const veteranRow = () => ({
  characterID: RATTER_ID, corporationID: CORP, actorNumber: RATTER.actorNumber, serial: 1, settledThroughMs: 1_000_000, skippedMs: 0,
  pending: null, oreOutbox: [], lastWindow: null, createdAtMs: 1_000_000, missionsDone: 100,
});

// ---- the switch, the owner's max and the range (rows added for the mutation script, coord 23 Nov) ----

test("the switch is ON by default (order 50) and off only when config says false; the schema key defaults to true", () => {
  const { settingsFromConfig } = require("../src/_secondary/playerCorporations/config");
  assert.equal(settingsFromConfig({}).combatMissions, true);
  assert.equal(settingsFromConfig({ playerCorpCombatMissionsEnabled: false }).combatMissions, false);
  assert.equal(settingsFromConfig({ playerCorpCombatMissionsEnabled: true }).combatMissions, true);
  const fs = require("node:fs");
  const path = require("node:path");
  const schema = fs.readFileSync(path.join(__dirname, "../src/config/schema/xeve.js"), "utf8");
  assert.match(schema, /key: "playerCorpCombatMissionsEnabled",\s*\r?\n\s*defaultValue: true,/);
});

test("the CEO's range limits the agent: an agent 1 jump out is not run at range 0", async () => {
  const near = fakeMissions({ settings: { rangeJumps: 1, maxLevel: 4 } });
  assert.equal((await harness({ missions: near }).run()).lastWindow.mission.agentID, 11);
  const none = fakeMissions({ settings: { rangeJumps: 0, maxLevel: 4 } });
  assert.match((await harness({ missions: none }).run()).lastWindow.summary, /^Ratted/);
});

test("the owner's max can only lower: max 1 keeps a destroyer on level 1 agents however many missions it has done", async () => {
  const missions = fakeMissions({ agents: [AGENT_L2, AGENT_L1], settings: { rangeJumps: 3, maxLevel: 1 } });
  const h = harness({ missions, hullClass: "destroyer" });
  h.rows.set(RATTER_ID, veteranRow());
  const row = await h.run();
  assert.equal(row.lastWindow.mission.level, 1);
});

test("a veteran destroyer takes the level 2 agent (standing and ship cap allow it); a veteran frigate stays on level 1", async () => {
  const run = async (hullClass) => {
    const h = harness({ missions: fakeMissions({ agents: [AGENT_L2, AGENT_L1] }), hullClass });
    h.rows.set(RATTER_ID, veteranRow());
    return (await h.run()).lastWindow.mission.level;
  };
  assert.equal(await run("destroyer"), 2);
  assert.equal(await run("frigate"), 1);
});

test("X1-a: a LP credit whose bounded fence is still PENDING is a wait, not a failure: no WARN, the same key retried, credited and settled once", async () => {
  const missions = fakeMissions({ lpPending: 2 });
  const warns = [];
  const h = harness({ missions, log: { warn: line => warns.push(line), info() {}, error: line => warns.push(line) } });
  h.simulation.track(RATTER_ID);
  for (let round = 0; round < 3; round += 1) {
    h.advance(round === 0 ? WINDOW_MS : 61 * 1000);
    await h.simulation.kick();
  }
  const row = h.rows.get(RATTER_ID);
  assert.equal(missions.calls.lp.length, 3, "two pending answers and the credit that lands");
  assert.deepEqual([...new Set(missions.calls.lp.map((request) => request.key))], [`pcs:${RATTER_ID}:1:lp`], "one idempotency key throughout");
  assert.equal(warns.filter(line => /LP credit failed/.test(line)).length, 0, "pending is not a failure: no 'LP credit failed' WARN");
  assert.equal(row.pending, null, "the window is settled");
  assert.equal(h.calls.windows.length, 1, "the treasury records the window once");
  // a REAL failure still warns
  const refused = fakeMissions({ lpFails: 1 });
  const warnsReal = [];
  const h2 = harness({ missions: refused, log: { warn: line => warnsReal.push(line), info() {}, error() {} } });
  h2.simulation.track(RATTER_ID);
  h2.advance(WINDOW_MS);
  await h2.simulation.kick();
  assert.equal(warnsReal.filter(line => /LP credit failed/.test(line)).length, 1, "an ordinary refusal is still a WARN");
});

test("X1-a: the real LP wallet with the bounded fence: a pending answer carries pending:true, the fence got { syncWaitMs, caller }, the retry under the same key credits once", () => {
  const lpWallet = require("../src/services/corporation/lpWalletState");
  const gameStore = require("../src/gameStore");
  const characterID = 2129000398;
  const issuer = 1000125;
  const before = Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer) || 0);
  const options = { changeType: "mission_reward", idempotencyKey: `pcs:${characterID}:1:lp`, syncWaitMs: 250, caller: "playerCorp.lp" };
  const flush = gameStore.flushTableSync;
  const seen = [];
  let held = true;
  gameStore.flushTableSync = (table, fence) => {
    seen.push([table, fence]);
    if (held && table === lpWallet.LP_WALLETS_TABLE) { held = false; return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true }; }
    return flush.call(gameStore, table, fence);
  };
  try {
    const first = lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 40, options);
    assert.equal(first.success, false);
    assert.equal(first.pending, true);
    assert.equal(first.ambiguous, true);
    assert.deepEqual(seen.find(([table]) => table === lpWallet.LP_WALLETS_TABLE)[1], { syncWaitMs: 250, caller: "playerCorp.lp" });
    const retry = lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 40, options);
    assert.equal(retry.success, true);
    assert.equal(retry.duplicate, true);
    assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer)), before + 40, "40 LP once across the pending answer and its retry");
    // without syncWaitMs the full fence: no options
    seen.length = 0;
    held = false;
    lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 1, { changeType: "mission_reward", idempotencyKey: `pcs:${characterID}:2:lp` });
    assert.equal(seen.find(([table]) => table === lpWallet.LP_WALLETS_TABLE)[1], undefined);
  } finally { gameStore.flushTableSync = flush; }
});

test("X1-a crash: a credit pending in memory is lost WITH its receipt (one table), so the retry after the restart credits once; a credit that was durable answers from its receipt", () => {
  const lpWallet = require("../src/services/corporation/lpWalletState");
  const gameStore = require("../src/gameStore");
  const characterID = 2129000397, issuer = 1000125;
  const options = { changeType: "mission_reward", idempotencyKey: `pcs:${characterID}:1:lp` };
  const before = Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer) || 0);
  const durableSnapshot = structuredClone(gameStore.read(lpWallet.LP_WALLETS_TABLE, "/").data);   // what a reload from the last durable state gives
  // the credit lands in memory (its bounded fence would be pending), the process dies before it is durable
  assert.equal(lpWallet.adjustCharacterWalletLPBalance(characterID, issuer, 40, options).success, true);
  assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer)), before + 40);
  assert.equal(gameStore.write(lpWallet.LP_WALLETS_TABLE, "/", durableSnapshot, { force: true }).success, true, "the restart: the table is the durable one again");
  assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer)), before, "credit and receipt were lost together");
  const retry = lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 40, options);
  assert.equal(retry.success, true);
  assert.notEqual(retry.duplicate, true, "no receipt survived: this is the first durable credit");
  assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer)), before + 40, "40 once");
  // the credit was durable before a second retry: the receipt answers, the balance does not move
  const again = lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 40, options);
  assert.equal(again.success, true);
  assert.equal(again.duplicate, true);
  assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer)), before + 40);
});

test("X1-a BITE: without an idempotency key a retry credits again - the key is what makes the retry safe (the row above would be RED without it)", () => {
  const lpWallet = require("../src/services/corporation/lpWalletState");
  const characterID = 2129000396, issuer = 1000125;
  const before = Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer) || 0);
  lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 40, { changeType: "mission_reward" });
  lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, 40, { changeType: "mission_reward" });
  assert.equal(Number(lpWallet.getCharacterWalletLPBalance(characterID, issuer)), before + 80, "no key = credited twice");
});

// 87 lane A interface v2 (7 Dec): planMission asks the member's Center Radius
// (rangeFor(member)) and passes the member to candidates. RED on 6b133e1a9: the
// settings' fixed rangeJumps is used and the member is never passed.
test("87 v2: planMission uses rangeFor(member) and passes the member to candidates", async () => {
  const missions = fakeMissions();
  const asked = [];
  missions.deps.rangeFor = (member) => { asked.push(member.characterID); return 5; };
  missions.deps.candidates = (systemID, range, member) => {
    missions.calls.candidates.push([systemID, range, member && member.characterID]);
    return { agents: [AGENT_L1], jumpsBySystem: new Map([[1, 0], [2, 1]]) };
  };
  const h = harness({ missions });
  const row = await h.run();
  assert.deepEqual(asked, [RATTER_ID], "the member's Center Radius is asked for");
  assert.deepEqual(missions.calls.candidates[0], [1, 5, RATTER_ID], "the range passed is the member's radius");
  assert.match(row.lastWindow.summary, /^Ran a Level 1 mission/, "the mission still runs");
});

// Item 87 fixR6 (FINAL-87 X2; design section 3 / P2 mission row): the PRODUCTION
// seam. The simulation plans the mission, its window start calls the composition's
// role start, and lane B's duty handler and lane C's touchpoint both run on the
// REAL engine (stub journeys that arrive on the next tick). Before the fix the
// duty intent was activity "ratting" at a deep-space point: the pilot flew to
// the agent's system and never docked. Only the journey clock is a fake.
test("fixR6 X2: a mission window started by the simulation docks at the agent's station to accept and to deliver", async () => {
  const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
  const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");
  const { createCorpRouteBook } = require("../src/_secondary/playerCorporations/playerCorpFlightRoutes");
  const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
  const { createCombatMissionFlight } = require("../src/_secondary/playerCorporations/missions/combatMissionFlight");
  const AGENT_STATION = 60_000_002;
  const DUTY_ANCHOR = 900_777;
  const nowRef = { ms: 1_000_000 };
  const member = { ...RATTER };
  const rows = new Map();
  const store = {
    getMember: (id) => (Number(id) === RATTER_ID ? member : null),
    getSimulation: (id) => rows.get(Number(id)) || null,
    saveSimulation: (row) => { rows.set(Number(row.characterID), JSON.parse(JSON.stringify(row))); return { success: true }; },
    listMembers: () => [member],
    getSimulationSettings: () => ({}),
    saveSimulationSettings: () => ({ success: true }),
  };
  const calls = { assign: [], divert: [], returned: [] };
  const moverOf = (flightID) => flights.list().find((entry) => entry.flightID === String(flightID)) || null;
  const journeys = {
    assign(flightID, spec, at) {
      calls.assign.push({ spec: JSON.parse(JSON.stringify(spec)), at });
      const mover = moverOf(flightID);
      if (!mover) return { success: false, errorMsg: "JOURNEY_FLIGHT_UNKNOWN" };
      mover.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, destination: { ...spec.destination }, status: "outbound",
        systemIDs: [mover.currentSystemID, spec.destination.systemID], cursor: 0 };
      mover.nextTransitionAtMs = at + 1_000;
      return { success: true };
    },
    divert(flightID, ownerID, destination, at) {
      calls.divert.push({ ownerID, destination: { ...destination }, at });
      const mover = moverOf(flightID);
      if (!mover || !mover.missionJourney) return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      mover.missionJourney = { ...mover.missionJourney, destination: { ...destination }, status: "outbound", cursor: 0 };
      mover.nextTransitionAtMs = at + 1_000;
      return { success: true };
    },
    returnHome(flightID, ownerID, at) { calls.returned.push({ ownerID, at }); return { success: true }; },
    timing: () => ({ etaMs: 60_000, jumps: 1, stepMs: 2_000 }),
    pathTo: (from, to) => [from, to],
    tick(runtime, mover, at) {
      const journey = mover.missionJourney;
      if (!journey) { mover.nextTransitionAtMs = 0; return false; }
      journey.status = "arrived";
      mover.currentSystemID = Number(journey.destination.systemID);
      mover.nextTransitionAtMs = at + 60_000;
      return true;
    },
  };
  const flights = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: (id) => store.getMember(id),
    readRow: (id) => store.getSimulation(id),
    saveRow: (row) => store.saveSimulation(row),
    identity: {
      actorOf: (flight) => corpActorShape(store.getMember(flight.characterID) || member),
      fittedShipOf: () => ({ shipTypeID: 587, modules: [], skills: null }),
    },
    now: () => nowRef.ms,
  });
  const composition = createCorpFlightComposition({
    store, flights, now: () => nowRef.ms, wingsEnabled: () => true,
    routes: createCorpRouteBook({
      getShortestPath: (from, to) => [Number(from), Number(to)],
      gateBetween: (from, to) => ({ sourceGateID: 50_000_000 + Number(from), destinationGateID: 50_000_000 + Number(to) }),
      now: () => nowRef.ms,
    }),
  });
  // wiring.js: lane C's touchpoint APPENDS to lane B's combat duty handler.
  composition.roles();
  const touchpoint = createCombatMissionFlight({
    flights,
    dutyAnchorOf: (systemID) => (Number(systemID) === 2 ? { anchorID: DUTY_ANCHOR } : null),
    acceptDwellMs: 60_000,
  });
  flights.registerRole("combat", { onTick: (mover, at) => touchpoint.onTick(mover, at) });

  const missions = fakeMissions();
  missions.deps.missionIntentFor = (agentID) => (agentID === 11 ? { agentID, agentSystemID: 2, agentStationID: AGENT_STATION } : null);
  const h = harness({
    missions,
    rows,
    simExtras: { flights, flightDeps: () => composition, flightOf: (id) => flights.get(id), flightsEnabled: () => true, now: () => nowRef.ms },
  });
  // The harness keeps its own clock for settles; the window must be OPEN, so the
  // simulation is started on the shared clock and kicked without advancing.
  h.simulation.track(RATTER_ID);
  await h.simulation.kick();
  const rowAtStart = h.rows.get(RATTER_ID);
  const intent = rowAtStart.flight.windowIntent;
  assert.equal(intent.planned.mission.agentID, 11, "precondition: the window plan is a mission");
  const mover = flights.get(RATTER_ID);
  assert.equal(mover.intent.activity, "mission", "the duty intent is a mission intent");
  assert.equal(mover.intent.agentStationID, AGENT_STATION);
  assert.equal(mover.intent.agentSystemID, 2);
  assert.deepEqual(calls.assign[0].spec.destination, { systemID: 2, anchorID: AGENT_STATION },
    "the first leg is the agent's STATION, not a deep-space point");

  const windowEnd = mover.intent.windowEndMs;
  // Every step is the mover's own next due time (the journey stub arrives one tick later).
  const step = () => flights.tickOnce(mover.nextTransitionAtMs);
  step();                                    // the window's own leg arrives; the touchpoint takes it over
  assert.equal(mover.intent.missionFlight.stage, "to_agent");
  step();                                    // arrived at the station anchor -> dock (accept)
  assert.equal(mover.phase, "docked", "docked at the agent station to accept");
  assert.equal(mover.stationID, AGENT_STATION);
  assert.equal(mover.intent.missionFlight.stage, "accepted");
  step();
  assert.equal(mover.intent.missionFlight.stage, "to_duty", "undocked, on the run");
  step();
  assert.equal(mover.intent.missionFlight.stage, "duty");
  assert.ok(mover.intent.dutyUntilMs < windowEnd, "the run ends before the window does");
  step();
  assert.equal(mover.intent.missionFlight.stage, "return", "the run ends in time to fly back");
  step();
  assert.equal(mover.phase, "docked", "docked at the agent station to deliver");
  assert.equal(mover.stationID, AGENT_STATION);
  assert.equal(mover.intent.missionFlight.stage, "delivered");
  assert.equal(calls.returned.length, 0, "lane B's duty handler never sent the mission pilot home");
  assert.equal(missions.calls.lp.length, 0, "the flight books no LP: the settle does, once, at the window end");
  flights.stop();
});

// fixR6 X2: lane B's duty handler and lane C's touchpoint both run on a combat tick. A mission pilot still on its
// run when the window ends must not be sent home by the duty handler (the touchpoint brings it back to deliver; the
// settle's window end is what sends a pilot home). An ordinary duty flight at the same moment IS sent home.
test("fixR6 X2: the duty handler leaves a mission flight alone at the window end; a plain duty flight still goes home", () => {
  const { createDutyFlights } = require("../src/_secondary/playerCorporations/playerCorpDutyFlights");
  const returned = [];
  const duty = createDutyFlights({
    role: "combat", activity: "ratting",
    flights: { assign: () => ({ success: true }), returnHome: (id, owner, at) => { returned.push(id); return { success: true }; } },
  });
  const atEnd = 5_000_000;
  const mover = (intent) => ({ characterID: RATTER_ID, role: "combat", intent,
    missionJourney: { status: "arrived", destination: { systemID: 2, anchorID: 900777 } } });
  duty.onTick(mover({ activity: "mission", systemID: 2, agentSystemID: 2, agentStationID: 60_000_002, ownerID: "corp_work:1", windowEndMs: atEnd }), atEnd);
  assert.equal(returned.length, 0, "a mission flight is not sent home by the duty handler");
  duty.onTick(mover({ activity: "ratting", systemID: 2, anchorID: -5, ownerID: "corp_work:1", windowEndMs: atEnd }), atEnd);
  assert.equal(returned.length, 1, "a plain duty flight is");
});
