"use strict";

require("./helpers/testEnv")();

// Player corp fleet ops and roams: who attends, rules of engagement (never a capsuleer),
// the payout to the corp and attendees once, a held payout retried without
// paying twice, and a roam's route along the gates.
//
// Ported unchanged from the LU Corp test of the same name that #485
// (Dynamic Corp) deleted: #485 keeps this code, so the old assertions are
// run against it. Every old test is ported.
// Changed by #485's design: a hull on the explorer ladder (the Heron) attends
// a fleet op only with a fleet role the CEO gave its pilot (playerCorpOps
// pullEligible: "its <ship> is an exploration ship"). The fleet op tests give
// the explorer the scout role it used to take on its own.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const corpDir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { createOps, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS, ROAM_DWELL_MS } = require(path.join(corpDir, "playerCorpOps"));
const rules = require(path.join(corpDir, "playerCorpCombatOps"));
const { createTreasury } = require(path.join(corpDir, "playerCorpTreasury"));
const { createRandom } = require(path.join(corpDir, "playerCorpRecruitment"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
// A line of systems: HOME - A - B - C - D, each one jump from the next.
const HOME = 30000100;
const A = 30000101;
const B = 30000102;
const C = 30000103;
const D = 30000104;
const LINE = [HOME, A, B, C, D];
const VENTURE = 32880;
const MERLIN = 603;
const BANTAM = 582;
const HERON = 605;

function harness(options = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  const treasuryRows = new Map();
  const addMember = (characterID, careerRole, typeID, extra = {}) => memberRows.set(characterID, {
    characterID,
    corporationID: CORP,
    careerRole,
    state: "active",
    homeSystemID: HOME,
    homeStationID: 60003760,
    activeHullID: `${characterID}-1`,
    hangar: [{ hullID: `${characterID}-1`, typeID, name: String(typeID) }],
    pilot: { characterName: `Member ${characterID}` },
    ...extra,
  });
  addMember(2129000001, "combat", MERLIN);
  addMember(2129000002, "combat", MERLIN);
  addMember(2129000003, "logistics", BANTAM);
  addMember(2129000004, "explorer", HERON);
  addMember(2129000005, "miner", VENTURE);
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
    getTreasury: (id) => (treasuryRows.has(id) ? JSON.parse(JSON.stringify(treasuryRows.get(id))) : null),
    saveTreasury: (row) => { treasuryRows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const ladder = {
    combat: [{ index: 0, hullTypeID: MERLIN, requirements: [] }],
    logistics: [{ index: 0, hullTypeID: BANTAM, requirements: [] }],
    explorer: [{ index: 0, hullTypeID: HERON, requirements: [] }],
    miner: [{ index: 0, hullTypeID: VENTURE, requirements: [] }],
  };
  const ladders = { getLadder: (role) => ladder[role] || [], listCareers: () => Object.keys(ladder) };
  const losses = [];
  const members = {
    listMembers: () => [...memberRows.values()].filter((member) => member.state === "active"),
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: () => ({ pilotSkills: [] }),
    publishMember: () => {},
    recordLoss: (request) => {
      losses.push(request);
      const member = memberRows.get(request.characterID);
      memberRows.set(request.characterID, { ...member, activeHullID: null, movement: { kind: "podded" }, lastLoss: { key: request.key } });
      return { success: true };
    },
  };
  const simulation = { begun: [], ended: [], beginOp(id, opID, atMs) { this.begun.push({ id, opID, atMs }); return { success: true }; }, endOp(id, opID, atMs) { this.ended.push({ id, opID, atMs }); return { success: true }; } };
  const journal = [];
  const commandIDs = new Set();
  const corpWallet = {
    adjust: async (corporationID, division, amount, entry, metadata) => {
      if (options.walletRefuses && options.walletRefuses()) return { success: false, errorMsg: "WALLET_DOWN" };
      if (commandIDs.has(metadata.commandID)) return { success: true, data: { duplicate: true } };
      commandIDs.add(metadata.commandID);
      journal.push({ corporationID, division, amount, entry, metadata });
      return { success: true };
    },
  };
  const walletPosts = new Map();
  const wallets = {
    post: ({ characterID, key, amount }) => {
      if (options.memberWalletRefuses?.(characterID)) return { success: false, errorMsg: "MEMBER_WALLET_DOWN" };
      const id = `${characterID}:${key}`;
      if (walletPosts.has(id)) return { success: true, data: { duplicate: true } };
      walletPosts.set(id, amount);
      return { success: true };
    },
  };
  const treasury = createTreasury({ store, now: () => nowMs });
  let flowing = true;
  let risk = options.risk ?? 1;
  const neighbours = (systemID) => {
    const index = LINE.indexOf(systemID);
    return [LINE[index - 1], LINE[index + 1]].filter(Boolean);
  };
  const sites = options.sites || {
    // strength 1: the test squads are well within it (issue 516's check is
    // tested in playerCorpFightOpStrength.test.js).
    [B]: [{ siteID: "site-b-1", kind: "rat_site", name: "Blood Hideaway", difficulty: 3, strength: 1 }],
  };
  const ops = createOps({
    store,
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    simulation,
    squads: options.squads || null,
    neighbours,
    belts: () => [],
    systemName: (id) => `Sys${id}`,
    systemSecurity: (id) => (options.security ? options.security(id) : 0.9),
    hullClassOf: (typeID) => ({ [MERLIN]: "frigate", [BANTAM]: "frigate", [HERON]: "frigate", [VENTURE]: null }[typeID] || null),
    combatSites: (systemID) => sites[systemID] || [],
    riskMultiplier: () => risk,
    moneyFlowEnabled: () => flowing,
    corpWallet,
    wallets,
    treasury,
    createRandom,
    ...(options.payGate ? { payGate: options.payGate } : {}),
    ...(options.quoteConsumedAmmo ? { quoteConsumedAmmo: options.quoteConsumedAmmo } : {}),
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return {
    ops, simulation, losses, journal, walletPosts, treasury, memberRows,
    advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); },
    // Lets the async payout finish, then runs what it rescheduled.
    settle: async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); return ops.processDue(nowMs); },
    now: () => nowMs,
    setFlowing: (value) => { flowing = value; },
    setRisk: (value) => { risk = value; },
  };
}

const request = { corporationID: CORP, requestedByCharacterID: CEO };
const travel = (jumps) => UNDOCK_MS + jumps * JUMP_MS + WARP_MS;

test("hull sizes come from group names, NPC groups included", () => {
  assert.equal(rules.hullSizeOfGroupName("Asteroid Blood Raider Battleship"), "battleship");
  assert.equal(rules.hullSizeOfGroupName("Asteroid Serpentis BattleCruiser"), "battlecruiser");
  assert.equal(rules.hullSizeOfGroupName("Combat Battlecruiser"), "battlecruiser");
  assert.equal(rules.hullSizeOfGroupName("Asteroid Guristas Cruiser"), "cruiser");
  assert.equal(rules.hullSizeOfGroupName("Destroyer"), "destroyer");
  assert.equal(rules.hullSizeOfGroupName("Asteroid Angel Cartel Frigate"), "frigate");
  assert.equal(rules.hullSizeOfGroupName("Dreadnought"), "capital");
  assert.equal(rules.hullSizeOfGroupName("Mining Barge"), null);
});

test("rules of engagement never take a capsuleer, and below-a-size takes only smaller hulls", () => {
  const below = rules.normalizeRoe({ mode: "below", belowHullSize: "cruiser" });
  assert.deepEqual(below, { mode: "below", belowHullSize: "cruiser" });
  assert.equal(rules.roeAllows(below, { hostile: true, hullSize: "destroyer" }).allowed, true);
  assert.equal(rules.roeAllows(below, { hostile: true, hullSize: "cruiser" }).allowed, false);
  assert.equal(rules.roeAllows(below, { hostile: true, hullSize: null }).allowed, false);
  assert.equal(rules.roeAllows(rules.DEFAULT_ROE, { hostile: true, hullSize: "battleship" }).allowed, true);
  assert.equal(rules.roeAllows(rules.DEFAULT_ROE, { hostile: true, player: true, hullSize: "frigate" }).allowed, false);
  assert.equal(rules.roeAllows(rules.DEFAULT_ROE, { hostile: false, hullSize: "frigate" }).allowed, false);
  assert.equal(rules.roeAllows({ mode: "avoid" }, { hostile: true, hullSize: "frigate" }).allowed, false);
  assert.equal(rules.normalizeRoe({ mode: "below", belowHullSize: "frigate" }), null, "nothing is smaller than a frigate");
  assert.equal(rules.normalizeRoe({ mode: "bogus" }), null);
});

test("only the fleet's roles attend a fleet op; it defaults to the system's combat site", () => {
  const h = harness();
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B }).data.op;
  assert.equal(op.target.kind, "rat_site");
  assert.equal(op.target.siteID, "site-b-1");
  assert.ok(op.target.value > 0);
  assert.deepEqual(Object.keys(op.squads).sort(), ["dps", "logi", "scout", "tackle"]);
  // #485 by design: an exploration hull (the Heron) attends a fleet op only
  // with a role the CEO gave it; LU Corp sent it as the scout on its own.
  assert.match(h.ops.eligibility(CORP, op.opID).refused
    .find((entry) => entry.characterID === 2129000004).reason, /exploration ship/);
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000004, fleetRole: "scout" }).success, true);
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.data.attending, 4);
  const reasons = Object.fromEntries(called.data.refused.map((entry) => [entry.characterID, entry.reason]));
  assert.match(reasons[2129000005], /no miner slot on a fleet op/);
  const roles = Object.fromEntries(Object.values(called.data.op.attendees).map((entry) => [entry.characterID, entry.fleetRole]));
  assert.deepEqual(roles, { 2129000001: "dps", 2129000002: "dps", 2129000003: "logi", 2129000004: "scout" });
  // No site of the kind asked for is a refusal; asking for nothing holds the system.
  assert.equal(h.ops.create({ ...request, type: "fleet", stagingSystemID: A, target: { kind: "rat_site" } }).errorMsg, "PLAYER_CORP_OP_NO_TARGET");
  assert.equal(h.ops.create({ ...request, type: "fleet", stagingSystemID: A }).data.op.target.kind, "hold");
});

test("a fleet op clears its site off grid, comes home, and pays the corp and its attendees once", async () => {
  const h = harness({ risk: 0 });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B, attendeeSharePercent: 40 }).data.op;
  // #485: the explorer attends only with a CEO-given role (see the header).
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000004, fleetRole: "scout" }).success, true);
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(2));
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  let current = h.ops.getOp(CORP, op.opID);
  for (let guard = 0; guard < 40 && current && current.status === "running"; guard += 1) {
    h.advance(CHUNK_MS);
    current = h.ops.getOp(CORP, op.opID);
  }
  assert.equal(current.status, "returning", "a cleared site sends the fleet home");
  assert.equal(current.target.cleared, true);
  assert.equal(current.target.remainingValue, 0);
  const total = current.combat.bounty + current.combat.loot;
  assert.ok(Math.abs(total - op.target.value) < 1, "the fleet took exactly what the site held");
  assert.ok(current.combat.kills > 0);
  // Only damage dealers are credited kills.
  assert.equal(current.attendees[2129000003].kills, 0);
  assert.ok(current.attendees[2129000001].kills > 0);

  h.advance(travel(2));
  await h.settle();
  assert.equal(h.ops.getOp(CORP, op.opID), null, "closed once paid");
  assert.equal(h.journal.length, 1);
  const line = h.journal[0];
  assert.equal(line.division, 1000);
  assert.equal(line.entry.entryTypeID, 85);
  assert.equal(line.metadata.commandID, `pco-pay:${op.opID}:corp`);
  const each = Math.floor(total * 0.4 / 4 * 100) / 100;
  assert.equal(h.walletPosts.size, 4);
  for (const amount of h.walletPosts.values()) assert.equal(amount, each);
  assert.ok(Math.abs(line.amount - (total - each * 4)) < 0.01);
  const report = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports[0];
  assert.equal(report.type, "fleet");
  assert.equal(report.target.cleared, true);
  assert.equal(report.payment.done, true);
  const described = h.treasury.describe(CORP);
  assert.equal(described.byActivity.find((entry) => entry.activity === "fleet_op").windows, 1);
  // Everyone's idle windows resume.
  assert.deepEqual([...new Set(h.simulation.ended.map((entry) => entry.id))].sort(), [2129000001, 2129000002, 2129000003, 2129000004]);
});

test("a hull lost on a fleet op leaves the op and is booked with an op key, which files SRP", () => {
  const h = harness({ risk: 1e6 });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B }).data.op;
  // #485: the explorer attends only with a CEO-given role (see the header).
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000004, fleetRole: "scout" }).success, true);
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(2));
  h.advance(CHUNK_MS);
  assert.ok(h.losses.length > 0);
  for (const loss of h.losses) {
    assert.equal(loss.key, `op:${op.opID}:${loss.characterID}`);
    assert.equal(loss.solarSystemID, B);
  }
  const current = h.ops.getOp(CORP, op.opID);
  for (const loss of h.losses) {
    assert.equal(current.attendees[loss.characterID].state, "lost");
    assert.equal(h.ops.opOf(loss.characterID), null, "a lost member is off the op");
  }
  // Everyone lost: the op turns for home with nobody left to fight.
  assert.equal(current.status, "returning");
  assert.equal(h.losses.length, 4);
});

test("a roam flies its route stop by stop, engages only what its rules allow, and flies home from the last stop", () => {
  // Null sec everywhere, so stops meet things; a five-system route.
  const h = harness({ risk: 0, security: () => -0.5 });
  const op = h.ops.create({
    ...request,
    type: "roam",
    stagingSystemID: A,
    route: [A, D],
    roe: { mode: "below", belowHullSize: "cruiser" },
  }).data.op;
  assert.deepEqual(op.route.systemIDs, [A, B, C, D]);
  assert.equal(op.staging.solarSystemID, A);
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(1));
  let current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.status, "running");
  assert.equal(current.route.phase, "dwell");
  assert.equal(h.ops.presenceOf(2129000001).solarSystemID, A);
  for (let stop = 1; stop < 4; stop += 1) {
    h.advance(ROAM_DWELL_MS);
    current = h.ops.getOp(CORP, op.opID);
    assert.equal(current.route.phase, "jump");
    h.advance(JUMP_MS + WARP_MS);
    current = h.ops.getOp(CORP, op.opID);
    assert.equal(current.route.index, stop);
    assert.equal(h.ops.presenceOf(2129000001).solarSystemID, op.route.systemIDs[stop]);
  }
  h.advance(ROAM_DWELL_MS);
  current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.status, "returning");
  assert.equal(current.route.visits.length, 4);
  assert.ok(current.route.visits.every((visit) => visit.resolved));
  const met = current.combat.engagements.filter((entry) => entry.met);
  assert.ok(met.length > 0, "null sec stops meet hostiles");
  for (const entry of met) {
    const small = rules.HULL_SIZE_RANK[entry.met.hullSize] < rules.HULL_SIZE_RANK.cruiser;
    assert.equal(entry.engaged, small, `${entry.met.hullSize}: engaged only when smaller than a cruiser`);
  }
  // From D, home is four jumps.
  const attendee = current.attendees[2129000001];
  assert.equal(attendee.returnArrivesAtMs - h.now(), travel(4));
});

test("changing the rules never changes what a roam meets, only what it fights", () => {
  const run = (roe) => {
    const h = harness({ risk: 0, security: () => -0.5 });
    const op = h.ops.create({ ...request, type: "roam", stagingSystemID: A, route: [A, D], roe }).data.op;
    h.ops.callOp({ ...request, opID: op.opID });
    h.advance(travel(1));
    for (let stop = 0; stop < 4; stop += 1) h.advance(ROAM_DWELL_MS + JUMP_MS + WARP_MS);
    return h.ops.getOp(CORP, op.opID).combat.engagements;
  };
  const all = run({ mode: "npcs" });
  const none = run({ mode: "avoid" });
  assert.deepEqual(all.map((entry) => entry.met), none.map((entry) => entry.met));
  assert.ok(none.every((entry) => entry.engaged === false));
  assert.ok(all.filter((entry) => entry.met).every((entry) => entry.engaged === true));
});

test("live kills count toward the site, and a site cleared on grid sends the fleet home", () => {
  const live = { on: true };
  const squads = { isLive: () => live.on, onCalled() {}, onRoster() {}, standDown: () => ({ success: true, data: { byCharacter: {} } }) };
  const h = harness({ risk: 0, squads });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B }).data.op;
  // #485: the explorer attends only with a CEO-given role (see the header).
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000004, fleetRole: "scout" }).success, true);
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(2));
  h.advance(CHUNK_MS);
  assert.equal(h.ops.getOp(CORP, op.opID).combat.bounty, 0, "no virtual roll while the squads are on grid");
  const credited = h.ops.creditLiveCombat(CORP, op.opID, {
    kills: [{ name: "Corpii Herald", typeID: 1, bounty: 85_000, killerCharacterID: 2129000001 }],
  });
  assert.equal(credited.success, true);
  let current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.combat.bounty, 85_000);
  assert.equal(current.combat.kills, 1);
  assert.equal(current.attendees[2129000001].kills, 1);
  assert.ok(current.target.remainingValue < op.target.value);
  h.ops.creditLiveCombat(CORP, op.opID, { kills: [], cleared: true });
  current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.status, "returning");
  assert.equal(current.target.cleared, true);
});

test("a held payout waits for money flow, and a refused corp credit retries without paying twice", async () => {
  let refuse = true;
  const h = harness({ risk: 0, walletRefuses: () => refuse });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: A, target: { kind: "hold" } }).data.op;
  // #485: the explorer attends only with a CEO-given role (see the header).
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000004, fleetRole: "scout" }).success, true);
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(1));
  h.advance(CHUNK_MS * 3);
  h.ops.recall({ ...request, opID: op.opID });
  assert.ok(h.ops.getOp(CORP, op.opID).combat.bounty > 0, "holding a system earns a little");
  h.setFlowing(false);
  h.advance(travel(1));
  await h.settle();
  let current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.payment.note, "money flow is stopped");
  assert.equal(h.journal.length, 0);
  h.setFlowing(true);
  h.advance(60_000);
  await h.settle();
  current = h.ops.getOp(CORP, op.opID);
  assert.match(current.payment.note, /corp wallet refused/);
  assert.equal(current.payment.corpPaid, false);
  refuse = false;
  h.advance(60_000);
  await h.settle();
  assert.equal(h.ops.getOp(CORP, op.opID), null);
  assert.equal(h.journal.length, 1);
  assert.equal(h.walletPosts.size, 4);
  // A second record of the same op adds nothing.
  assert.equal(h.treasury.recordOp({ corporationID: CORP, opID: op.opID, gross: 1, corpShare: 1 }).data.duplicate, true);
});

test("a roam's route must follow the gates", () => {
  const h = harness();
  assert.equal(h.ops.create({ ...request, type: "roam", route: [A, 31000000] }).errorMsg, "PLAYER_CORP_OP_ROUTE_INVALID");
  const auto = h.ops.create({ ...request, type: "roam", stagingSystemID: HOME, roamLength: 3 }).data.op;
  assert.deepEqual(auto.route.systemIDs, [HOME, A, B]);
  assert.equal(h.ops.setCombatRules({ ...request, opID: auto.opID, roe: { mode: "avoid" } }).data.op.roe.mode, "avoid");
  assert.equal(h.ops.setCombatRules({ ...request, opID: auto.opID, attendeeSharePercent: 120 }).errorMsg, "PLAYER_CORP_OP_SHARE_INVALID");
});

test("a refused pilot share stays owed while the returned roster resumes work", async () => {
  const refused = 2129000001;
  let block = true;
  const h = harness({ risk: 0, memberWalletRefuses: id => block && id === refused });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: A, target: { kind: "hold" } }).data.op;
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  h.advance(travel(1));
  h.advance(CHUNK_MS * 3);
  const recalled = h.ops.recall({ ...request, opID: op.opID });
  assert.equal(recalled.success, true);
  h.advance(travel(1));
  await h.settle();

  const waiting = h.ops.getOp(CORP, op.opID);
  assert.equal(waiting.status, "returning");
  assert.equal(waiting.payment.done, false);
  assert.match(waiting.payment.note, /member wallet refused/);
  assert.ok(waiting.payment.memberShares[refused] > 0);
  assert.equal(waiting.payment.membersPaid.includes(String(refused)), false);
  assert.equal(waiting.payment.membersPaid.length, Object.keys(waiting.payment.memberShares).length - 1);
  const arrived = Object.values(waiting.attendees).filter(attendee => attendee.state === "home");
  assert.equal(arrived.length, 3);
  for (const attendee of arrived) {
    assert.ok(h.simulation.ended.some(call => call.id === attendee.characterID && call.opID === op.opID));
  }

  block = false;
  h.advance(60_000);
  await h.settle();
  assert.equal(h.ops.getOp(CORP, op.opID), null);
  assert.equal(h.journal.length, 1);
  assert.equal(h.walletPosts.size, Object.keys(waiting.payment.memberShares).length);
  assert.equal(h.walletPosts.get(`${refused}:pco:${op.opID}:share`), waiting.payment.memberShares[refused]);
  for (const attendee of arrived) {
    assert.equal(h.simulation.ended.filter(call => call.id === attendee.characterID && call.opID === op.opID).length, 1);
  }
});

test("/corpmember op drafts fleet ops and roams, sets their rules and lists them", () => {
  const { executeOpsCommand } = require(path.join(corpDir, "playerCorpOpsCommand"));
  const h = harness();
  const context = { ops: h.ops, corporationID: CORP, characterID: CEO, systemID: B };
  const fleet = executeOpsCommand(["create", "fleet", "here", "Clear", "it"], context);
  assert.equal(fleet.success, true, fleet.message);
  assert.match(fleet.message, /Blood Hideaway \(rat site site-b-1\)/);
  const hold = executeOpsCommand(["create", "fleet", String(A), "hold"], context);
  assert.match(hold.message, /Hold SysA|Hold Sys30000101/);
  assert.equal(executeOpsCommand(["create", "fleet", String(A), "rats"], context).message, "That system has no target of that kind.");
  const roam = executeOpsCommand(["create", "roam", `${B},${D}`, "Out", "east"], context);
  assert.equal(roam.success, true, roam.message);
  assert.match(roam.message, new RegExp(`route ${B} > ${C} > ${D}`));
  const opSerial = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops.find((op) => op.type === "roam").serial;
  assert.equal(executeOpsCommand(["roe", String(opSerial), "below", "cruiser"], context).success, true);
  assert.equal(executeOpsCommand(["roe", String(opSerial), "below", "frigate"], context).message,
    "Rules are npcs, avoid, or below a hull size (destroyer and up).");
  assert.equal(executeOpsCommand(["share", String(opSerial), "30"], context).success, true);
  assert.equal(executeOpsCommand(["share", String(opSerial), "130"], context).message, "Give a share from 0 to 100 percent.");
  const listed = executeOpsCommand([], context).message;
  assert.match(listed, /roam draft route \[SysB\]|roam draft route \[Sys30000102\]/);
  assert.match(listed, /rules: engage hostile NPCs smaller than a cruiser; share 30%/);
  assert.match(listed, /fleet draft at Sys30000102: Blood Hideaway/);
});

// ---- Phase 10: the player's fleet control at op level ----

test("a member sent home leaves the op and lands home; the last one sent recalls the op", () => {
  const left = [];
  const squads = { leave: (op, ids) => { left.push(...ids); return { success: true, data: { leaving: ids.length } }; } };
  const h = harness({ risk: 0, squads });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(2));
  const sent = h.ops.sendHome({ ...request, opID: op.opID, characterIDs: [2129000001] });
  assert.equal(sent.success, true);
  assert.deepEqual(left, [2129000001]);
  const away = h.ops.getOp(CORP, op.opID).attendees[2129000001];
  assert.equal(away.state, "returning");
  assert.equal(away.returnArrivesAtMs, h.now() + travel(2));
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  h.advance(travel(2));
  assert.equal(h.ops.getOp(CORP, op.opID).attendees[2129000001].state, "home");
  assert.ok(h.simulation.ended.some((entry) => entry.id === 2129000001), "its idle windows resume");
  assert.equal(h.ops.sendHome({ ...request, opID: op.opID, characterIDs: [2129000001] }).errorMsg, "PLAYER_CORP_OP_MEMBER_NOT_ON_OP");
  // Everyone else: the op recalls itself.
  const rest = h.ops.sendHome({ ...request, opID: op.opID, characterIDs: [2129000002, 2129000003, 2129000004] });
  assert.equal(rest.success, true);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "returning");
});

test("members join another squad of the op; a fleet op moves to hold another system", () => {
  const h = harness({ risk: 0 });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(2));
  const joined = h.ops.joinSquad({ ...request, opID: op.opID, squadID: "tackle", characterIDs: [2129000002] });
  assert.equal(joined.success, true);
  const after = h.ops.getOp(CORP, op.opID).attendees[2129000002];
  assert.deepEqual([after.squadID, after.slot], ["tackle", "dps"], "the squad changes; the slot it filled does not");
  assert.equal(h.ops.joinSquad({ ...request, opID: op.opID, squadID: "nope", characterIDs: [2129000002] }).errorMsg, "PLAYER_CORP_OP_SQUAD_NOT_FOUND");

  assert.equal(h.ops.moveOp({ ...request, opID: op.opID, solarSystemID: B }).errorMsg, "PLAYER_CORP_OP_ALREADY_THERE");
  const moved = h.ops.moveOp({ ...request, opID: op.opID, solarSystemID: D });
  assert.equal(moved.success, true);
  assert.equal(moved.data.jumps, 2);
  const there = h.ops.getOp(CORP, op.opID);
  assert.equal(there.staging.solarSystemID, D);
  assert.equal(there.target.kind, "hold");
  for (const attendee of Object.values(there.attendees)) {
    assert.equal(attendee.state, "travelling");
    assert.equal(attendee.arrivesAtMs, h.now() + 2 * JUMP_MS + WARP_MS);
    assert.equal(attendee.jumps, 4, "home is four jumps from the new system");
  }
  h.advance(2 * JUMP_MS + WARP_MS);
  assert.ok(Object.values(h.ops.getOp(CORP, op.opID).attendees).every((attendee) => attendee.state === "staged"));
  // Only a fleet op moves. A call nobody can answer now stays draft (W109 P3),
  // so the roam gets its own corp where the members are free.
  const free = harness({ risk: 0 });
  const roam = free.ops.create({ ...request, type: "roam", stagingSystemID: A, roamLength: 2 }).data.op;
  assert.equal(free.ops.callOp({ ...request, opID: roam.opID }).success, true);
  assert.equal(free.ops.moveOp({ ...request, opID: roam.opID, solarSystemID: C }).errorMsg, "PLAYER_CORP_OP_TYPE_INVALID");
});

test("a fleet op that moves while a chunk ends is not empty: nobody is staged on the way, and it does not end", () => {
  const h = harness({ risk: 0 });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(travel(2));
  // Ten seconds before a chunk ends the fleet is ordered to a system two jumps away: the chunk ends on the way.
  h.advance(CHUNK_MS - 10 * 1000);
  assert.equal(h.ops.moveOp({ ...request, opID: op.opID, solarSystemID: D }).success, true);
  h.advance(20 * 1000);
  const flying = h.ops.getOp(CORP, op.opID);
  assert.equal(flying.status, "running");
  assert.equal(flying.endWhy, undefined);
  assert.ok(Object.values(flying.attendees).every((attendee) => attendee.state === "travelling"));
  h.advance(2 * JUMP_MS + WARP_MS);
  assert.ok(Object.values(h.ops.getOp(CORP, op.opID).attendees).every((attendee) => attendee.state === "staged"));
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
});

test("a formation is kept on the op and handed to the squads; calls need the op on grid", () => {
  const asked = [];
  const squads = { fleetOrder: (op, order) => { asked.push(order); return { success: true, data: { applied: 0 } }; } };
  const h = harness({ squads });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: B }).data.op;
  assert.equal(h.ops.fleetOrder({ ...request, opID: op.opID, order: "formation", formation: "line" }).success, true);
  assert.equal(h.ops.getOp(CORP, op.opID).formation, "line");
  assert.equal(h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops[0].formation, "line");
  assert.deepEqual(asked, [{ order: "formation", formation: "line" }]);
  assert.equal(h.ops.fleetOrder({ ...request, opID: op.opID, order: "formation", formation: "wedge" }).errorMsg, "PLAYER_CORP_OP_FORMATION_INVALID");
  assert.equal(h.ops.fleetOrder({ ...request, opID: op.opID, order: "primary", targetID: 5 }).errorMsg, "PLAYER_CORP_OP_WRONG_STATUS");
  assert.equal(h.ops.fleetOrder({ ...request, requestedByCharacterID: 1, opID: op.opID, order: "clear" }).errorMsg, "PLAYER_CORP_CEO_REQUIRED");
});

test("wallet cap: a member at its cap has its profit share held in the master wallet; the others keep theirs", async () => {
  const capped = 2129000001;
  const noRow = 2129000003;
  const asked = [];
  const payGate = {
    check(characterID, corporationID) {
      asked.push(characterID);
      assert.equal(corporationID, CORP);
      // "left" is what the gate answers a real player or a crew pilot (no member row): never held here.
      if (characterID === noRow) return { pay: false, why: "left", cap: null, balance: null, atMs: 0 };
      return characterID === capped
        ? { pay: false, why: "cap", cap: 1000, balance: 5000, atMs: 0 }
        : { pay: true, why: "under", cap: 1000, balance: 10, atMs: 0 };
    },
  };
  const h = harness({ risk: 0, payGate, quoteConsumedAmmo: async () => ({ totalCents: 0, byType: {} }) });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: A, target: { kind: "hold" }, attendeeSharePercent: 50 }).data.op;
  assert.equal(op.payoutTermsVersion, 2);
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  h.advance(travel(1));
  h.advance(CHUNK_MS * 3);
  assert.equal(h.ops.recall({ ...request, opID: op.opID }).success, true);
  h.advance(travel(1));
  await h.settle();
  const askedOnce = asked.length;
  assert.ok(askedOnce >= 2, "every member share asked once");
  assert.equal(new Set(asked).size, askedOnce, "no member asked twice");
  await h.settle();
  h.advance(60_000);
  await h.settle();
  assert.equal(asked.length, askedOnce, "the saved plan is not asked again");
  assert.equal([...h.walletPosts.keys()].some((id) => id.startsWith(`${capped}:`)), false, "the capped member is not paid");
  // The saved plan: the capped share is held (it stays in the master wallet), the others are still to be paid.
  const payment = h.ops.getOp(CORP, op.opID).payment;
  assert.equal(payment.termsVersion, 2);
  assert.ok(payment.heldAtCap[capped] > 0, "the capped member's share is held");
  assert.equal(payment.memberShares[capped], undefined, "and not in the shares to pay");
  assert.ok(payment.memberShares[2129000002] > 0, "the member under its cap keeps its share");
  assert.ok(payment.memberShares[noRow] > 0, "a pilot without a member row (a player, a crew pilot) keeps its share");
  // What the window shows: the held share is named, not lost from the figures.
  const shown = h.ops.describe({ ...request, characterID: CEO }).data.ops.find((entry) => entry.opID === op.opID).payment;
  assert.equal(shown.heldAtCap, Math.round(payment.heldAtCap[capped]));
});
