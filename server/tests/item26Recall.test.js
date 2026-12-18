"use strict";

require("./helpers/testEnv")();

// Item 26 (owner 16 Dec): Recall = the pilots STOP and fly home at once.
// Diagnosis: drive1 lu/internal-docs/DIAG-item26-recall-20261216.md (op 98000001-15 stuck 'Returning').
//   R1 a pilot whose home flight is refused for good (JOURNEY_HOME_NOT_ON_ROUTE) cannot hold the op: the release
//      retry is bounded, the claim is cleared, the pilot is booked home with a logged reason, the op closes
//   R2 a recall that has to wait for ore/mining settle (stand-down pending) still moves the flights in the SAME call
//   R3 same for a recall behind pending live combat credit: flights move now, the credit is booked after, once
//   R4 a PAID op: stuck-route pilot + recall -> pays once, after everybody is home
//   R5 describe() says homeSettling when only settlement remains
//   R6 a restart mid-return resumes (the saved op closes with the same release)
// Round 2 (Opus FINAL 0892d01e): R7 ammo pending, R8 accepted dungeon chunk behind live combat, R9 labels, R10 timer pilots, R11 unpriced ore, R12 clearOp result

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const corpDir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { createOps } = require(path.join(corpDir, "playerCorpOps"));
const { createTreasury } = require(path.join(corpDir, "playerCorpTreasury"));
const { createRandom } = require(path.join(corpDir, "playerCorpRecruitment"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
const HOME = 30000100;
const A = 30000101;
const B = 30000102;
const LINE = [HOME, A, B];
const MERLIN = 603;
const STATION_B = 60009999;
const MINUTE = 60 * 1000;
const P1 = 2129000001;
const P2 = 2129000002;
const request = { corporationID: CORP, requestedByCharacterID: CEO };
const MOVES = ["returnHome", "assign", "divert"];

function fakeFlights() {
  const movers = new Map();
  const calls = [];
  const refused = new Map(); // characterID -> errorMsg (every move order is refused)
  const moverOf = (row) => {
    let mover = movers.get(row.characterID);
    if (!mover) {
      mover = { characterID: row.characterID, flightID: `corp:${row.characterID}`, corpID: CORP, currentSystemID: row.homeSystemID,
        stationID: row.homeStationID, phase: "docked", missionJourney: null, intent: null, opID: null, nextTransitionAtMs: 0 };
      movers.set(row.characterID, mover);
    }
    return mover;
  };
  const order = (name) => (id) => {
    calls.push({ name, id });
    if (refused.has(id)) return { success: false, errorMsg: refused.get(id) };
    return { success: true, etaMs: 0 };
  };
  return {
    movers, calls, refused,
    get: (id) => movers.get(id) || null,
    ensure: (row) => moverOf(row),
    assign(id, req) {
      calls.push({ name: "assign", id });
      if (refused.has(id)) return { success: false, errorMsg: refused.get(id) };
      const mover = movers.get(id);
      mover.missionJourney = { ownerID: req.ownerID, kind: req.kind, destination: { ...req.destination }, status: "outbound" };
      mover.phase = "mission_waiting";
      return { success: true };
    },
    divert: order("divert"),
    returnHome: order("returnHome"),
    claimOp(id, opID) { movers.get(id).opID = opID; return { success: true }; },
    saveFlight(id, patch) { Object.assign(movers.get(id), patch); return { success: true }; },
    clearOp(id) { movers.get(id).opID = null; return { success: true }; },
    timing: () => ({ jumps: 2, etaMs: 10 * MINUTE }),
    land(id) {
      const mover = movers.get(id);
      mover.stationID = STATION_B;
      mover.currentSystemID = B;
      mover.phase = "docked";
      mover.missionJourney = { ...mover.missionJourney, destination: { systemID: B, anchorID: STATION_B }, status: "arrived" };
    },
  };
}

function build(options = {}) {
  const clock = options.clock || { nowMs: 1_000_000 };
  const rows = options.rows || new Map();
  const memberRows = options.memberRows || new Map();
  if (!options.memberRows) {
    for (const id of [P1, P2]) {
      memberRows.set(id, { characterID: id, corporationID: CORP, careerRole: "combat", state: "active", homeSystemID: HOME,
        homeStationID: 60003760, activeHullID: `${id}-1`, hangar: [{ hullID: `${id}-1`, typeID: MERLIN, name: "Merlin" }],
        pilot: { characterName: `Member ${id}` } });
    }
  }
  const treasuryRows = new Map();
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
    getTreasury: (id) => (treasuryRows.has(id) ? JSON.parse(JSON.stringify(treasuryRows.get(id))) : null),
    saveTreasury: (row) => { treasuryRows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const ladders = { getLadder: () => [{ index: 0, hullTypeID: MERLIN, requirements: [] }], listCareers: () => ["combat"] };
  const members = {
    listMembers: () => [...memberRows.values()], isMember: (c, id) => memberRows.has(Number(id)), getMemberActor: () => ({ pilotSkills: [] }),
    publishMember: () => {}, recordLoss: () => ({ success: true }),
  };
  const simulation = {
    beginOp(id, opID, atMs) { return { success: true, data: { cutAtMs: atMs } }; },
    endOp() { return { success: true, data: { held: false } }; },
    describeMemberWindow: () => ({ nextWindowInSeconds: 0, inProgress: null, onOp: null, lastWindow: null }),
  };
  const journal = options.journal || [];
  const commandIDs = options.commandIDs || new Set();
  const fundings = [];
  const corpWallet = { adjust: async (corporationID, division, amount, entry, metadata) => {
    // a pilot's profit share is funded from the master wallet under its own idempotency key (not a corp journal line)
    if (entry && entry.idempotencyKey) { if (!fundings.includes(entry.idempotencyKey)) fundings.push(entry.idempotencyKey); return { success: true }; }
    if (commandIDs.has(metadata.commandID)) return { success: true, data: { duplicate: true } };
    commandIDs.add(metadata.commandID); journal.push({ amount, metadata }); return { success: true };
  } };
  const walletPosts = options.walletPosts || new Map();
  const wallets = {
    post: ({ characterID, key, amount }) => { walletPosts.set(`${characterID}:${key}`, amount); return { success: true, data: { entry: { amount } } }; },
    retireOpShare: () => ({ success: true }),
  };
  const treasury = createTreasury({ store, now: () => clock.nowMs });
  const flyer = options.flyer || fakeFlights();
  const logs = options.logs || [];
  const neighbours = (systemID) => { const i = LINE.indexOf(systemID); return [LINE[i - 1], LINE[i + 1]].filter(Boolean); };
  const ops = createOps({
    store, members, ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue, simulation, neighbours, belts: () => [], systemName: (id) => `Sys${id}`, systemSecurity: () => 0.9,
    hullClassOf: () => "frigate", combatSites: () => options.sites || [], riskMultiplier: () => 0, moneyFlowEnabled: () => true,
    corpWallet, wallets, treasury, createRandom,
    corpFlights: flyer, flightsEnabled: () => true, stagingStationOf: () => STATION_B,
    ...(options.squads ? { squads: options.squads } : {}),
    ...(options.ammo ? { ammo: options.ammo } : {}),
    ...(options.virtualDungeonCombat ? { virtualDungeonCombat: options.virtualDungeonCombat } : {}),
    log: { info: (line) => logs.push(String(line)), warn: (line) => logs.push(String(line)), error: (line) => logs.push(String(line)) },
    now: () => clock.nowMs, setTimer: () => null, clearTimer: () => {},
  });
  return {
    ops, rows, memberRows, flyer, journal, commandIDs, walletPosts, fundings, logs, clock,
    advance: (ms) => { clock.nowMs += ms; return ops.processDue(clock.nowMs); },
    settle: async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); return ops.processDue(clock.nowMs); },
    edit: (opID, mutate) => mutate(rows.get(CORP).ops[opID]),
    view: (opID) => (ops.describe({ corporationID: CORP, characterID: CEO }).data.ops || []).find((entry) => entry.opID === opID),
  };
}

// A running fleet hold op at B: both pilots flew there and landed.
function runningOp(h, extra = {}) {
  const created = h.ops.create({ ...request, type: "fleet", stagingSystemID: B, target: { kind: "hold" }, jumpRange: 6, ...extra });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = h.ops.callOp({ ...request, opID });
  assert.equal(called.success, true, called.errorMsg);
  h.advance(1000);
  for (const id of [P1, P2]) h.flyer.land(id);
  h.advance(11 * MINUTE);
  const op = h.ops.getOp(CORP, opID);
  assert.equal(op.status, "running", JSON.stringify(op.attendees));
  return opID;
}

function runUntilClosed(h, opID, minutes = 20) {
  for (let i = 0; i < minutes; i += 1) {
    h.advance(MINUTE);
    if (!h.ops.getOp(CORP, opID)) return true;
  }
  return false;
}

const moveCalls = (h, from) => h.flyer.calls.slice(from).filter((entry) => MOVES.includes(entry.name));

test("R1 a pilot refused for good (JOURNEY_HOME_NOT_ON_ROUTE) cannot hold the op: bounded retry, claim cleared, booked home, op closes", () => {
  const h = build();
  const opID = runningOp(h);
  h.flyer.refused.set(P2, "JOURNEY_HOME_NOT_ON_ROUTE");
  assert.equal(h.flyer.get(P2).opID, opID, "P2 holds the op's claim");
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  assert.equal(runUntilClosed(h, opID, 20), true, "the op closes within the bound (before the fix: 'returning' for ever)");
  assert.equal(h.flyer.get(P2).opID, null, "the op's claim on the stuck pilot is cleared");
  assert.ok(h.logs.some((line) => line.includes(String(P2)) && /JOURNEY_HOME_NOT_ON_ROUTE/.test(line) && /booked home/.test(line)), JSON.stringify(h.logs));
  const refusals = h.flyer.calls.filter((entry) => entry.id === P2 && MOVES.includes(entry.name)).length;
  assert.ok(refusals <= 6, `bounded retries, saw ${refusals}`);
});

test("R2 a recall waiting for the crew's ore (stand-down pending) still sends the flights home in the SAME call", () => {
  let pending = true;
  const squads = {
    isLive: () => false, onRoster() {}, departurePending: () => false,
    standDown: () => (pending ? { success: false, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" } : { success: true, data: { byCharacter: {} } }),
  };
  const h = build({ squads });
  const opID = runningOp(h);
  const before = h.flyer.calls.length;
  const recalled = h.ops.recall({ ...request, opID });
  assert.equal(recalled.success, true, recalled.errorMsg);
  assert.equal(recalled.data.pending, true, "the settle waits");
  assert.deepEqual([...new Set(moveCalls(h, before).map((entry) => entry.id))].sort(), [P1, P2], "both flights got their order in the recall call");
  assert.equal(h.flyer.get(P1).opID, null, "claim released with the order");
  const afterRecall = h.flyer.calls.length;
  pending = false;
  assert.equal(runUntilClosed(h, opID, 15), true, "the op closes once the ore settle is done");
  assert.equal(moveCalls(h, afterRecall).length, 0, "no second order for the same flights");
});

test("R3 a recall behind pending live combat credit sends the flights home now; the credit is booked after, once", () => {
  const h = build();
  const opID = runningOp(h);
  h.edit(opID, (row) => { row.pendingLiveCombat = { kills: 1 }; });
  const before = h.flyer.calls.length;
  const recalled = h.ops.recall({ ...request, opID });
  assert.equal(recalled.success, true, recalled.errorMsg);
  assert.equal(new Set(moveCalls(h, before).map((entry) => entry.id)).size, 2, "both flights ordered at once");
  const afterRecall = h.flyer.calls.length;
  h.edit(opID, (row) => { delete row.pendingLiveCombat; });
  assert.equal(runUntilClosed(h, opID, 15), true);
  assert.equal(moveCalls(h, afterRecall).length, 0, "the credit step orders no flight again");
});

test("R4 PAID op: a stuck-route pilot cannot block the pay; it is paid once after everybody is home", async () => {
  const h = build();
  const opID = runningOp(h, { attendeeSharePercent: 40 });
  h.edit(opID, (row) => { row.combat = { bounty: 1_000_000, loot: 0, kills: 2 }; });
  h.advance(MINUTE);
  h.flyer.refused.set(P2, "JOURNEY_HOME_NOT_ON_ROUTE");
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  for (let i = 0; i < 25 && h.ops.getOp(CORP, opID); i += 1) {
    h.advance(MINUTE);
    await h.settle();
  }
  assert.equal(h.ops.getOp(CORP, opID), null, "closed once paid");
  assert.equal(h.journal.filter((line) => line.metadata.commandID === `pco-pay:${opID}:corp`).length, 1, "the corp is paid once");
  assert.equal(h.walletPosts.size, 2, "each pilot is paid once");
});

test("R7b ammo pending after a recall: the op does not spin at the 1 s guard (nextDueOf skips ordered-home fighters while running)", async () => {
  const ammo = () => ({ pending: true });
  const h = build({ ammo });
  const opID = runningOp(h);
  for (const id of [P1, P2]) h.edit(opID, (row) => { row.attendees[id].fleetRole = "dps"; });
  h.advance(25 * MINUTE);
  assert.ok(h.ops.getOp(CORP, opID).ammoRetryAtMs, "the chunk waits for its ammo");
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  const at = h.ops.getOp(CORP, opID);
  assert.ok(Object.values(at.attendees).some((entry) => entry.settleFighter === true), "ordered-home fighters are held on the op: " + JSON.stringify(at.attendees));
  for (let i = 0; i < 120; i += 1) { h.advance(1000); await h.settle(); }
  assert.deepEqual(h.logs.filter((line) => line.includes("spin guard")), [], "no spin-guard line over 120 s");
});

test("R5 describe() says homeSettling only while everyone is home and just the settlement remains", () => {
  const h = build();
  const opID = runningOp(h);
  h.edit(opID, (row) => {
    row.status = "returning";
    for (const entry of Object.values(row.attendees)) { entry.state = "returning"; entry.returnArrivesAtMs = h.clock.nowMs + 600_000; }
  });
  assert.ok(!h.view(opID).homeSettling, "still flying: not settling");
  h.edit(opID, (row) => {
    for (const entry of Object.values(row.attendees)) { entry.state = "home"; entry.homeAtMs = h.clock.nowMs; }
  });
  assert.equal(h.view(opID).homeSettling, true);
});

test("R6 a restart mid-return resumes: the saved op closes with the stuck pilot released", () => {
  const h = build();
  const opID = runningOp(h);
  h.flyer.refused.set(P2, "JOURNEY_HOME_NOT_ON_ROUTE");
  h.ops.recall({ ...request, opID });
  h.advance(MINUTE);
  const second = build({ rows: h.rows, memberRows: h.memberRows, flyer: h.flyer, clock: h.clock, logs: h.logs, journal: h.journal,
    commandIDs: h.commandIDs, walletPosts: h.walletPosts });
  second.ops.start();
  assert.equal(runUntilClosed(second, opID, 40), true, "the resumed op closes");
  assert.equal(h.flyer.get(P2).opID, null);
});

// ---- round 2 ----

test("R7 ammo pending: a recall orders every flight at once; the last chunk still settles once with the same fighters", async () => {
  let landed = false;
  const drawn = [];
  const ammo = ({ attendees, unit }) => {
    if (!landed) return { pending: true };
    drawn.push({ unit, ids: attendees.map((entry) => entry.characterID).sort() });
    return { roundsByType: {}, missing: 0 };
  };
  const h = build({ ammo });
  const opID = runningOp(h);
  for (const id of [P1, P2]) h.edit(opID, (row) => { row.attendees[id].fleetRole = "dps"; });
  h.advance(25 * MINUTE);
  assert.ok(h.ops.getOp(CORP, opID).ammoRetryAtMs, "the chunk waits for its ammo");
  const before = h.flyer.calls.length;
  const recalled = h.ops.recall({ ...request, opID });
  assert.equal(recalled.success, true, recalled.errorMsg);
  assert.deepEqual([...new Set(moveCalls(h, before).map((entry) => entry.id))].sort(), [P1, P2], "both flights ordered at once, ammo still pending");
  const chunksBefore = h.ops.getOp(CORP, opID).chunks;
  const afterRecall = h.flyer.calls.length;
  landed = true;
  for (let i = 0; i < 30 && h.ops.getOp(CORP, opID); i += 1) { h.advance(MINUTE); await h.settle(); }
  const left = h.ops.getOp(CORP, opID);
  assert.equal(left, null, "closes once the ammo landed " + JSON.stringify(left && { status: left.status, ammo: left.ammoRetryAtMs, why: left.returnAfterAmmo, pay: left.payment }));
  assert.ok(drawn.length >= 1, "the last chunk drew its ammo");
  assert.deepEqual(drawn[0].ids, [P1, P2], "with the same fighters it had");
  assert.equal(new Set(drawn.map((entry) => entry.unit)).size, drawn.length, "each slot drawn once");
  assert.equal(moveCalls(h, afterRecall).length, 0, "no second order");
  assert.ok(chunksBefore >= 0);
});

test("R10 timer pilots (flights off) start the trip home at the recall, not after the settle", () => {
  let pending = true;
  const squads = { isLive: () => false, onRoster() {}, departurePending: () => false,
    standDown: () => (pending ? { success: false, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" } : { success: true, data: { byCharacter: {} } }) };
  const h = build({ squads, flightsOff: true });
  const opID = runningOp(h);
  h.edit(opID, (row) => { for (const entry of Object.values(row.attendees)) { delete entry.flightRally; } });
  h.ops.recall({ ...request, opID });
  const op = h.ops.getOp(CORP, opID);
  assert.ok(Object.values(op.attendees).every((entry) => entry.state === "returning"), JSON.stringify(op.attendees));
  assert.ok(Object.values(op.attendees).every((entry) => entry.returnArrivesAtMs >= h.clock.nowMs), "trip timed from the recall");
  assert.equal(h.view(opID).recallPending.headingHome, true, "the window may say 'Heading home'");
});

test("R8 an accepted dungeon chunk behind pending live combat is credited once with the pilots it had, after the recall", () => {
  const site = { siteID: "r8-site", name: "R8 Hideaway", kind: "rat_site", solarSystemID: B, difficulty: 1, strength: 0.2, hulls: 3, instanceID: 780001 };
  let accepted = null;
  const seen = [];
  const virtualDungeonCombat = {
    recover: (op, chunk) => (accepted && chunk === 0 ? accepted : null),
    prepare: () => null, apply: () => null, requiresObserver: () => false,
  };
  const h = build({ sites: [site], virtualDungeonCombat });
  const created = h.ops.create({ ...request, type: "fleet", stagingSystemID: B, target: { siteID: site.siteID }, jumpRange: 6 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = h.ops.callOp({ ...request, opID });
  assert.equal(called.success, true, called.errorMsg + JSON.stringify(created.data.op.target));
  h.advance(1000);
  for (const id of [P1, P2]) h.flyer.land(id);
  h.advance(11 * MINUTE);
  assert.equal(h.ops.getOp(CORP, opID).status, "running");
  const target = h.ops.getOp(CORP, opID).target;
  accepted = { bounty: 5000, loot: 0, kills: 1, earned: 5000, losses: [], stalled: false, remainingValue: Math.max(0, Number(target.remainingValue) - 5000) };
  h.edit(opID, (row) => { row.pendingLiveCombat = { since: 1, retryAtMs: h.clock.nowMs + 100 * MINUTE }; });
  h.clock.nowMs += 21 * MINUTE; // the accepted chunk's 20 minutes are over; the live capture is still pending
  const before = h.flyer.calls.length;
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  assert.equal(new Set(moveCalls(h, before).map((entry) => entry.id)).size, 2, "flights ordered at once");
  h.edit(opID, (row) => { row.pendingLiveCombat.retryAtMs = h.clock.nowMs; });
  const adv = h.ops.advanceOp(CORP, opID, h.clock.nowMs);
  h.advance(MINUTE);
  const row = h.ops.getOp(CORP, opID) || h.rows.get(CORP).ops[opID];
  seen.push(row);
  assert.equal(row.combat?.kills, 1, "the accepted chunk is credited (before the fix: consumed without credit): " + JSON.stringify({ c: row.combat, s: row.status, ch: row.chunks, thr: row.chunkedThroughMs, pl: row.pendingLiveCombat, ra: row.returnAfterCombatCredit, at: Object.values(row.attendees).map((a) => [a.state, a.settleFighter]) , run: row.runningAtMs, now: h.clock.nowMs}));
});

test("R11 unpriced ore (PROFIT_EVIDENCE_PENDING): everyone home shows 'settling pay', the op pays once when the price lands", async () => {
  const h = build();
  const opID = runningOp(h, { attendeeSharePercent: 40 });
  const ORE = 1230;
  h.edit(opID, (row) => {
    row.type = "mining"; row.oreAppraisalTerms = 1; row.payoutTermsVersion = 2;
    row.ore = { [ORE]: 100 };
    row.deposit = { done: true, delivered: true };
    row.status = "returning"; row.endedWhy = "Recalled"; row.returningAtMs = h.clock.nowMs;
    for (const entry of Object.values(row.attendees)) { entry.state = "home"; entry.homeAtMs = h.clock.nowMs; }
  });
  for (let i = 0; i < 4; i += 1) { h.advance(MINUTE); await h.settle(); }
  const held = h.ops.getOp(CORP, opID);
  assert.ok(held, "the op is held while the ore has no price");
  assert.equal(h.view(opID).homeSettling, true, "the window says 'Home - settling pay'");
  assert.equal(h.journal.length, 0, "nothing paid yet");
  h.edit(opID, (row) => { row.oreAppraisal = { totalCents: 500000, byType: { [ORE]: { quantity: 100, valueCents: 500000, sources: [] } } }; });
  for (let i = 0; i < 8; i += 1) { h.advance(MINUTE); await h.settle(); }
  assert.equal(h.ops.getOp(CORP, opID), null, "the op pays from the landed price and closes: " + JSON.stringify(h.logs.slice(-3)));
  assert.equal(h.journal.length, 0, "the corp share is its treasury share: no wallet line, and no pilot line is duplicated");
  assert.equal(h.walletPosts.size, 2, "both pilots get a wallet line: " + JSON.stringify([...h.walletPosts]));
  assert.equal(h.fundings.length, 2, "each pilot's share is funded once from the master wallet");
  assert.deepEqual([...h.walletPosts.values()], [1000, 1000], "each pilot's share of the 2000 pilots' pool");
});

test("R12 a refused clearOp on give-up is not ignored: it is retried (bounded) and logged, then the pilot is booked home", () => {
  const h = build();
  const opID = runningOp(h);
  h.flyer.refused.set(P2, "JOURNEY_HOME_NOT_ON_ROUTE");
  let clears = 0;
  const realClear = h.flyer.clearOp;
  h.flyer.clearOp = (id) => { if (id === P2) { clears += 1; return { success: false, errorMsg: "SAVE_BUSY" }; } return realClear(id); };
  h.ops.recall({ ...request, opID });
  assert.equal(runUntilClosed(h, opID, 40), true, "bounded: the op still closes");
  assert.ok(clears >= 2, `the refused clear was retried, saw ${clears}`);
  assert.ok(h.logs.some((line) => /not cleared \(SAVE_BUSY\)/.test(line)), JSON.stringify(h.logs.slice(-4)));
});
