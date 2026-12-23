"use strict";

require("./helpers/testEnv")();

// C28 B+D (owner, 20 Dec): a corp combat member's mission LP pays the corporation's own LP tax, as a player's does, and the
// corp window shows what each member earned and what the corp got. The split is stock's (corporationTax), the wallet is the
// real LP wallet, and the simulation is the real one. RED on LU 1.0.1: no split, no corp credit, no LP in the treasury.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createSimulation } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { buildCombatMissionDeps } = require("../src/_secondary/playerCorporations/missions/combatMissionWiring");
const { createTreasury } = require("../src/_secondary/playerCorporations/playerCorpTreasury");
const { createCorpActivity } = require("../src/_secondary/playerCorporations/stats/corpActivity");
const { computeCorporationTax } = require("../src/services/corporation/corporationTax");
const lpWallet = require("../src/services/corporation/lpWalletState");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const ISSUER = 1000125;
const WINDOW_MS = 31 * 60 * 1000;
// A restarted harness resumes the pending window before the next window has ended.
const RESUME_MS = WINDOW_MS + 61_000;
const PAY = { 1: { isk: 46_000, baseLP: 1000 } };
const AGENT = { agentID: 11, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 2, corporationID: ISSUER };

// Every row has its own corporation and pilots, so the one LP wallet table of the test store never mixes them.
let serial = 0;
function ids() {
  serial += 1;
  return { corp: 98100000 + serial, member: 2129100000 + serial * 10 };
}

const balanceOfMember = (id) => Number(lpWallet.getCharacterWalletLPBalance(id, ISSUER) || 0);
const balanceOfCorp = (id) => Number(lpWallet.getCorporationWalletLPBalance(id, ISSUER) || 0);

// The product's own mission deps over the real tax rule and LP wallet, with the two credits made to fail on demand.
// share: false builds what a build without the corp share had (no lpTax).
function missionDeps({ faults = {}, share = true, log = null, isNpcCorporationID = undefined } = {}) {
  const calls = { member: [], corp: [] };
  const fault = (name) => (faults[name] > 0 ? (faults[name] -= 1, { success: false, errorMsg: "PERSIST_REFUSED" }) : null);
  const deps = buildCombatMissionDeps({
    enabled: () => true,
    settings: { of: () => ({ rangeJumps: 3, maxLevel: 4 }) },
    agentIndex: { forEach: () => {} },
    systemsWithin: () => [],
    getAgentByID: (id) => ({ agentID: id }),
    payTable: () => PAY,
    techLevelOf: () => 1,
    log,
    ...(isNpcCorporationID ? { isNpcCorporationID } : {}),
    adjustLp: (characterID, issuer, delta, options) => {
      calls.member.push({ characterID, delta, key: options.idempotencyKey });
      return fault("member") || lpWallet.adjustCharacterWalletLPBalanceDurable(characterID, issuer, delta, options);
    },
    ...(share ? {
      computeCorporationTax,
      adjustCorpLp: (corporationID, issuer, delta, options) => {
        calls.corp.push({ corporationID, delta, key: options.idempotencyKey });
        return fault("corp") || lpWallet.adjustCorporationWalletLPBalance(corporationID, issuer, delta, options);
      },
    } : {}),
  });
  return { calls, deps: { ...deps, candidates: () => ({ agents: [AGENT], jumpsBySystem: new Map([[1, 0], [2, 1]]) }) } };
}

function harness({ corp, member, rate = 0, missions, rows = new Map(), memberCount = 1, simExtras = {}, saveFails = () => false, startMs = 1_000_000 }) {
  const pilots = new Map();
  for (let index = 0; index < memberCount; index += 1) {
    const characterID = member + index;
    pilots.set(characterID, {
      characterID, corporationID: corp, careerRole: "combat", state: "active", actorNumber: 9000300 + index,
      homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: `Rex ${index}` },
      hangar: [{ hullID: "r-1", typeID: 587, name: "Rifter", source: "issued", itemID: 5 }], activeHullID: "r-1",
    });
  }
  const corporation = { corporationID: corp, taxRate: 0, loyaltyPointTaxRate: rate };
  const windows = [];
  const treasuryRows = new Map();
  const treasury = createTreasury({
    store: {
      getTreasury: (id) => (treasuryRows.has(id) ? JSON.parse(treasuryRows.get(id)) : null),
      saveTreasury: (row) => { treasuryRows.set(row.corporationID, JSON.stringify(row)); return { success: true }; },
    },
  });
  const lines = [];
  const activity = createCorpActivity({ log: { info: (line) => lines.push(line), warn: () => {} }, intervalMs: 1 });
  let nowMs = startMs;
  const simulation = createSimulation({
    store: {
      getMember: (id) => pilots.get(id) || null,
      getSimulation: (id) => (rows.has(id) ? JSON.parse(rows.get(id)) : null),
      saveSimulation: (row) => {
        if (saveFails(row)) return { success: false, errorMsg: "SAVE_REFUSED" };
        rows.set(row.characterID, JSON.stringify(row));
        return { success: true };
      },
      getSimulationSettings: () => ({}),
      saveSimulationSettings: () => ({ success: true }),
    },
    members: { settleMember: () => {}, getMemberActor: () => ({ pilotSkills: [] }), reviewShip: async () => {}, recordLoss: () => ({ success: true }) },
    ladders: { getLadder: () => [], listCareers: () => [] },
    idleMining: {},
    oreMarket: {},
    wallets: { post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: (window) => { windows.push(window); return treasury.recordWindow(window); }, recordSkipped: () => {} },
    getCorporationRecord: () => corporation,
    DeadlineQueue,
    createRandom: () => () => 0.99,
    systemName: (id) => `System ${id}`,
    systemSecurity: () => 0.9,
    hullClassOf: () => "frigate",
    combatMissions: missions.deps,
    corpActivity: activity,
    ...simExtras,
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  const row = (index = 0) => (rows.has(member + index) ? JSON.parse(rows.get(member + index)) : null);
  return {
    rows, row, pilots, windows, lines, treasury, treasuryRows, corporation, simulation, activity,
    async step(ms = WINDOW_MS) {
      for (const characterID of pilots.keys()) simulation.track(characterID);
      nowMs += ms;
      await simulation.kick();
      return row();
    },
    flushActivity() { activity.flush(nowMs); activity.flush(nowMs + 10); },
  };
}

// The whole LP of the window the harness flies: what a corp at rate 0 sees its pilot get.
async function wholeLp() {
  const who = ids();
  const h = harness({ ...who, missions: missionDeps() });
  await h.step();
  const lp = balanceOfMember(who.member);
  assert.ok(lp > 20 && lp % 10 !== 0, `precondition: a 10% tax of ${lp} LP has a fraction`);
  return lp;
}

test("rate 0 is what it was: one member credit of the whole LP, no corp write, no corp line", async () => {
  const who = ids();
  const missions = missionDeps();
  const h = harness({ ...who, missions, rate: 0 });
  const row = await h.step();
  assert.equal(missions.calls.corp.length, 0);
  assert.equal(missions.calls.member.length, 1);
  assert.equal(missions.calls.member[0].delta, row.lastWindow.mission.lp);
  assert.doesNotMatch(row.lastWindow.summary, /to the corp/);
  assert.equal(h.windows[0].lpShare, 0);
});

test("10% and 100%: the corp gets the stock share, the member the rest, the sum is the whole", async () => {
  const whole = await wholeLp();
  for (const [rate, share] of [[0.1, Math.floor(whole * 0.1)], [1, whole]]) {
    const who = ids();
    const missions = missionDeps();
    const h = harness({ ...who, missions, rate });
    const row = await h.step();
    assert.equal(row.pending, null, `rate ${rate}: settled`);
    assert.equal(balanceOfCorp(who.corp), share, `rate ${rate}: corp`);
    assert.equal(balanceOfMember(who.member), whole - share, `rate ${rate}: member`);
    assert.deepEqual(missions.calls.corp.map((c) => [c.delta, c.key]), [[share, `pcs:${who.member}:1:lp:corp`]]);
    assert.deepEqual(missions.calls.member.map((c) => c.key), [`pcs:${who.member}:1:lp`]);
    assert.match(row.lastWindow.summary, new RegExp(`for ${whole} LP \\(${share} LP to the corp\\)$`));
    assert.equal(row.lastWindow.mission.lp, whole, "the mission earned the whole LP");
  }
});

test("the stock rounding and rate reading: 57% of 100 LP is 57, a rate outside 0..1 is clamped", () => {
  const { lpTax } = missionDeps().deps;
  assert.deepEqual([lpTax(5, { loyaltyPointTaxRate: 0.57 }, 100).tax, lpTax(5, { loyaltyPointTaxRate: 0.57 }, 100).net], [57, 43]);
  assert.equal(lpTax(5, { loyaltyPointTaxRate: 0.1 }, 19).tax, 1, "rounded down, the fraction stays with the member");
  assert.equal(lpTax(5, { loyaltyPointTaxRate: 7 }, 10).tax, 10);
  assert.equal(lpTax(5, null, 10).tax, 0);
});

test("a restart between the two credits: each is credited once, at the rate first decided", async () => {
  const whole = await wholeLp();
  for (const failing of ["member", "corp"]) {
    const who = ids();
    const missions = missionDeps({ faults: { [failing]: 1 } });
    const first = harness({ ...who, missions, rate: 0.1 });
    await first.step();
    assert.equal(first.row().pending.stage, "stocked", `${failing}: interrupted mid-credit`);
    const after = harness({ ...who, missions, rate: 0.5, rows: first.rows });
    await after.step(RESUME_MS);
    assert.equal(balanceOfCorp(who.corp), Math.floor(whole * 0.1), `${failing}: corp once, at 10%`);
    assert.equal(balanceOfMember(who.member), whole - Math.floor(whole * 0.1), `${failing}: member once`);
  }
});

test("a restart after both credits but before the stage is saved credits neither again", async () => {
  const whole = await wholeLp();
  const who = ids();
  const missions = missionDeps();
  const first = harness({ ...who, missions, rate: 0.1, saveFails: (row) => row.pending && row.pending.stage === "paid" });
  await first.step().catch(() => {});
  assert.equal(first.row().pending.stage, "stocked");
  assert.equal(balanceOfCorp(who.corp), Math.floor(whole * 0.1));
  const after = harness({ ...who, missions, rate: 0.9, rows: first.rows });
  await after.step(RESUME_MS);
  assert.equal(after.row().pending, null);
  assert.equal(balanceOfCorp(who.corp), Math.floor(whole * 0.1));
  assert.equal(balanceOfMember(who.member), whole - Math.floor(whole * 0.1));
});

test("a refused corp credit is retried under the same key and credited once; the member waits for it", async () => {
  const whole = await wholeLp();
  const who = ids();
  const missions = missionDeps({ faults: { corp: 2 } });
  const h = harness({ ...who, missions, rate: 0.1 });
  await h.step();
  assert.equal(missions.calls.member.length, 0, "no member credit (and no flush) before the corp's");
  await h.step(61_000);
  await h.step(61_000);
  assert.equal(h.row().pending, null);
  assert.equal(missions.calls.corp.length, 3);
  assert.deepEqual([...new Set(missions.calls.corp.map((c) => c.key))], [`pcs:${who.member}:1:lp:corp`]);
  assert.equal(balanceOfCorp(who.corp), Math.floor(whole * 0.1));
  assert.equal(balanceOfMember(who.member), whole - Math.floor(whole * 0.1));
});

test("the share goes to the corp the split was decided for, not the member's corp of today", async () => {
  const whole = await wholeLp();
  const who = ids();
  const other = ids().corp;
  const h = harness({ ...who, missions: missionDeps({ faults: { corp: 1 } }), rate: 0.1 });
  await h.step();
  h.pilots.get(who.member).corporationID = other;
  await h.step(61_000);
  assert.equal(balanceOfCorp(who.corp), Math.floor(whole * 0.1));
  assert.equal(balanceOfCorp(other), 0);
});

test("an NPC corporation takes no LP tax, whatever rate its record holds", () => {
  const { lpTax } = missionDeps({ isNpcCorporationID: (id) => id === 5 }).deps;
  assert.deepEqual([lpTax(5, { loyaltyPointTaxRate: 0.5 }, 100).tax, lpTax(5, { loyaltyPointTaxRate: 0.5 }, 100).net], [0, 100]);
  assert.equal(lpTax(6, { loyaltyPointTaxRate: 0.5 }, 100).tax, 50, "a player corporation does");
});

// A window paid at rate 0 whose simulation row never reached disk is priced again after a restart, at today's rate.
for (const rate of [0.1, 1]) {
  test(`priced again at ${rate * 100}% after it was paid at 0%: the member is not paid twice and the window closes`, async () => {
    const whole = await wholeLp();
    const who = ids();
    const warns = [];
    const log = { warn: (line) => warns.push(line), info: () => {}, debug: () => {}, error: () => {} };
    let beforeSplit = null;
    const first = harness({ ...who, missions: missionDeps(), rate: 0, saveFails: (row) => {
      if (row.pending && row.pending.stage === "mined") beforeSplit = JSON.stringify(row);
      return false;
    } });
    await first.step();
    assert.equal(balanceOfMember(who.member), whole, "precondition: paid the whole");
    assert.ok(beforeSplit, "precondition: the row before pricing");
    first.rows.set(who.member, beforeSplit);
    const missions = missionDeps({ log });
    const after = harness({ ...who, missions, rate, rows: first.rows, simExtras: { log } });
    await after.step(RESUME_MS);
    assert.equal(after.row().pending, null, "closed");
    assert.equal(balanceOfMember(who.member), whole, "no second credit");
    const lpWarns = warns.filter((line) => /LP|IDEMPOTENCY/.test(line));
    assert.equal(lpWarns.length, 1, lpWarns.join("\n"));
    assert.match(lpWarns[0], /already credited under an earlier split/);
  });
}

test("the Ladders help says a Miner mines ore only", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/_secondary/luCommand/client/lu_ui_pages.py"), "utf8");
  assert.match(source, /'Miner': 'Mines ore for the corporation; a step can have several fits, one line per fit\.',/);
});

test("a rate change while the window is pending changes nothing already decided", async () => {
  const whole = await wholeLp();
  const who = ids();
  const h = harness({ ...who, missions: missionDeps({ faults: { corp: 1 } }), rate: 0.1 });
  await h.step();
  h.corporation.loyaltyPointTaxRate = 1;
  await h.step(61_000);
  assert.equal(balanceOfCorp(who.corp), Math.floor(whole * 0.1));
  assert.equal(balanceOfMember(who.member), whole - Math.floor(whole * 0.1));
});

test("no LP is credited until the decided split is durable", async () => {
  const who = ids();
  const missions = missionDeps();
  let durable = false;
  const h = harness({ ...who, missions, rate: 0.1, simExtras: { durable: () => (durable ? { success: true } : { success: true, pending: true }) } });
  await h.step();
  assert.deepEqual([missions.calls.member.length, missions.calls.corp.length], [0, 0]);
  durable = true;
  await h.step(61_000);
  assert.deepEqual([missions.calls.member.length, missions.calls.corp.length], [1, 1]);
});

test("a window pending from a build without the share settles as before: all to the member", async () => {
  const whole = await wholeLp();
  const who = ids();
  const old = harness({ ...who, missions: missionDeps({ share: false, faults: { member: 1 } }), rate: 0.5 });
  await old.step();
  assert.equal(old.row().pending.stage, "stocked");
  assert.equal(old.row().pending.lpShare, undefined);
  const missions = missionDeps();
  const after = harness({ ...who, missions, rate: 0.5, rows: old.rows });
  await after.step(RESUME_MS);
  assert.equal(after.row().pending, null);
  assert.equal(balanceOfMember(who.member), whole);
  assert.equal(balanceOfCorp(who.corp), 0);
  assert.equal(missions.calls.corp.length, 0);
});

test("the pending record an older build would load: lp is the member's net, under the member key it already uses", async () => {
  const whole = await wholeLp();
  const who = ids();
  const h = harness({ ...who, missions: missionDeps({ faults: { member: 1 } }), rate: 0.1 });
  await h.step();
  const { pending } = h.row();
  const share = Math.floor(whole * 0.1);
  assert.deepEqual([pending.lp, pending.lpShare, pending.lpTaxRate, pending.lpCorporationID], [whole - share, share, 0.1, who.corp]);
});

test("two members on the same window number get two keys, and the corp both shares", async () => {
  const who = ids();
  const missions = missionDeps();
  const h = harness({ ...who, missions, rate: 0.1, memberCount: 2 });
  await h.step();
  assert.deepEqual(missions.calls.corp.map((c) => c.key).sort(), [`pcs:${who.member}:1:lp:corp`, `pcs:${who.member + 1}:1:lp:corp`]);
  assert.deepEqual(h.windows.map((w) => w.serial), [1, 1], "precondition: the same window number");
  assert.equal(balanceOfCorp(who.corp), missions.calls.corp[0].delta + missions.calls.corp[1].delta);
});

test("the corp window payload: LP earned per member, the corp's LP, and since when; a replay adds nothing", async () => {
  const whole = await wholeLp();
  const who = ids();
  const h = harness({ ...who, missions: missionDeps(), rate: 0.1 });
  await h.step();
  const share = Math.floor(whole * 0.1);
  let shown = h.treasury.describe(who.corp, h.windows[0].windowEndMs + 60_000);
  assert.deepEqual(shown.lp, { corp: share, sinceSecondsAgo: 60 });
  assert.equal(shown.byMember[0].lp, whole, "what the member earned, before the corp's share");
  h.treasury.recordWindow(h.windows[0]);
  shown = h.treasury.describe(who.corp, h.windows[0].windowEndMs + 60_000);
  assert.deepEqual([shown.lp.corp, shown.byMember[0].lp], [share, whole]);
  h.treasury.recordWindow({ ...h.windows[0], serial: 2, lp: 10, lpShare: 1, windowEndMs: h.windows[0].windowEndMs + 30_000 });
  shown = h.treasury.describe(who.corp, h.windows[0].windowEndMs + 60_000);
  assert.deepEqual([shown.lp, shown.byMember[0].lp], [{ corp: share + 1, sinceSecondsAgo: 60 }, whole + 10]);
  // A corp that never ran a mission has no LP block at all.
  assert.equal(h.treasury.describe(who.corp + 5000).lp, undefined);
});

test("the activity line names the corp share and counts the whole LP earned", async () => {
  const whole = await wholeLp();
  const who = ids();
  const h = harness({ ...who, missions: missionDeps(), rate: 0.1 });
  await h.step();
  h.flushActivity();
  const line = h.lines.find((entry) => entry.includes("ratting"));
  assert.match(line, new RegExp(`\\(${Math.floor(whole * 0.1)} LP to the corp\\)`));
  assert.match(line, new RegExp(`\\| lp=${whole}(\\s|$)`));
});

test("the world wiring hands the sim the stock tax rule and the corp LP wallet", () => {
  const api = require("../src/modApi");
  assert.equal(api.corporationTax.computeCorporationTax, computeCorporationTax);
  assert.equal(typeof api.lpWalletState.adjustCorporationWalletLPBalance, "function");
  assert.equal(typeof api.corporationState.isNpcCorporationID, "function");
  const source = fs.readFileSync(path.join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.match(source, /computeCorporationTax: \(profile, currency, gross\) => engineApi\.corporationTax\.computeCorporationTax\(/);
  // The order matters: the corp that gets the LP first, the agent corp that issued it second.
  assert.match(source, /adjustCorpLp: \(corporationID, issuerCorpID, delta, options\) =>\s+engineApi\.lpWalletState\.adjustCorporationWalletLPBalance\(corporationID, issuerCorpID, delta, options\)/);
});
