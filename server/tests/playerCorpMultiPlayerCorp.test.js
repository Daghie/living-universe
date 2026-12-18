"use strict";

require("./helpers/testEnv")();

// A corporation with several real players, as in-game corps are: the CEO and
// an ordinary member issue the same /corpmember commands. Management is the
// CEO's alone; reading is everyone's. Runs the LU command layer and the real
// programs / recruitment / ops services over an in-memory store.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { createReputation } = require("../src/_secondary/playerCorporations/playerCorpReputation");
const { createPrograms } = require("../src/_secondary/playerCorporations/playerCorpPrograms");
const { createRecruitment } = require("../src/_secondary/playerCorporations/playerCorpRecruitment");
const { createOps } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { CORP: SP_CORP, CHAR: SP_CHAR, NEW_PLAN_SKILL: SP_NEW_SKILL, rung: skillPlanRung, setup: skillPlanSetup, hull: skillPlanHull } = require("./helpers/playerCorp/skillPlanShips");
const commands = require("../src/_secondary/playerCorporations/playerCorpMemberCommand");
const { replayingCorpWallet } = require("./helpers/playerCorp/replayingCorpWallet");

// ESI's documented example character ID, and obviously synthetic others.
const CEO_ID = 90000001;
const MEMBER_ID = 90000002;
const OUTSIDER_ID = 90000003;
const CORP_ID = 98000001;
const OTHER_CORP_ID = 98000002;
const HQ_STATION_ID = 60003760;
const HQ_SYSTEM_ID = 30000142;
const BELT_ID = 40009077;

function memoryRepo() {
  const tables = {};
  function walk(table, pathArg, create) {
    const segments = String(pathArg).split("/").filter(Boolean);
    let node = tables[table] || (create ? (tables[table] = {}) : null);
    for (const segment of segments.slice(0, -1)) {
      if (!node) return { parent: null };
      if (!(segment in node)) {
        if (!create) return { parent: null };
        node[segment] = {};
      }
      node = node[segment];
    }
    return { parent: node, key: segments[segments.length - 1] };
  }
  return {
    read(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      return parent && key in parent ? { success: true, data: parent[key] } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write(table, pathArg, value) {
      const { parent, key } = walk(table, pathArg, true);
      parent[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      if (parent) delete parent[key];
      return { success: true };
    },
    flushTableSync() { return { success: true }; },
  };
}

// One server's worth of corp services. `corporations` is live: the services
// read it on every request, so a test can hand the CEO role over in place.
// replaying: the corp wallet replays a command ID's first answer, refusals
// too, as LU's wallet authority does (helpers/playerCorp/replayingCorpWallet;
// each corp starts with `balance`, read back as `replay`); the programs then
// run on `clock` (a fake now) and never set a timer.
function buildCorp({ replaying = false, balance = 0 } = {}) {
  const corporations = {
    [CORP_ID]: { corporationID: CORP_ID, corporationName: "Test Corp", ceoID: CEO_ID, stationID: HQ_STATION_ID, solarSystemID: HQ_SYSTEM_ID, taxRate: 0.1, isNPC: false },
    [OTHER_CORP_ID]: { corporationID: OTHER_CORP_ID, corporationName: "Other Corp", ceoID: OUTSIDER_ID, stationID: HQ_STATION_ID, solarSystemID: HQ_SYSTEM_ID, taxRate: 0.1, isNPC: false },
  };
  const getCorporationRecord = (id) => corporations[id] || null;
  const store = createPlayerCorpMemberStore({ repo: memoryRepo() });
  const wallets = createMemberWallets({ store });
  const ladders = {
    getLadder: () => [],
    isAvailable: () => true,
    listCareers: () => ["miner", "hauler", "combat", "logistics", "explorer", "industrialist"],
    listHullDoctrines: () => [],
  };
  const replay = replaying ? replayingCorpWallet({ corps: [CORP_ID, OTHER_CORP_ID], balance }) : null;
  const clock = { t: Date.UTC(2026, 10, 22, 12, 0, 0) };
  const corpWallet = replay ? replay.corpWallet : { getBalance: () => 1e9, adjust: async () => ({ success: true, data: { balance: 1e9 } }) };
  const home = {
    resolve: (corp) => ({ corporationID: corp && corp.corporationID, stationID: HQ_STATION_ID, solarSystemID: HQ_SYSTEM_ID, stationName: "HQ", office: null }),
    dropToHangar: () => ({ success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" }),
    releaseReceipt: () => {},
    listHangarHulls: () => [],
  };
  // Just enough of the member service for these commands: no NPC members.
  const service = {
    listMembers: () => [],
    getMember: () => null,
    getMemberActor: () => null,
    getHome: (corporationID) => home.resolve(getCorporationRecord(corporationID)),
    isMember: () => false,
    describeCorporation: (request) => {
      const corp = getCorporationRecord(request.corporationID);
      if (!corp || corp.isNPC) return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
      return { success: true, data: { corporationID: corp.corporationID, isCEO: corp.ceoID === request.characterID, members: [], home: home.resolve(corp) } };
    },
  };
  const taxSet = [];
  return {
    corporations,
    service,
    store,
    wallets,
    replay: replay && replay.corp,
    clock,
    programs: createPrograms({
      store, corpWallet, getCorporationRecord, home, wallets, hullValue: () => 0, hullClassOf: () => null,
      ...(replay ? { now: () => clock.t, setTimer: () => null, clearTimer: () => {} } : {}),
    }),
    recruitment: createRecruitment({
      store, members: service, ladders, reputation: createReputation({}), corpWallet, getCorporationRecord,
      getSolarSystemByID: () => ({ security: 0.9 }), playerMemberCount: () => 2, skillLevel: () => 5,
    }),
    ops: createOps({
      store, members: service, ladders, getCorporationRecord, DeadlineQueue,
      belts: () => [{ itemID: BELT_ID }], systemExists: () => true, systemName: (id) => String(id),
    }),
    tax: { setCorporationTaxRate: (id, rate) => { taxSet.push([id, rate]); return { success: true }; } },
    taxSet,
  };
}

function run(corp, characterID, text, corporationID = CORP_ID) {
  // As playerCorporations/wiring.js passes them: the setter sits on the extras object.
  commands.setActiveSimulation({ moneyFlow: () => ({ enabled: true }) }, {
    corpWalletDivisions: () => [],
    setCorporationTaxRate: corp.tax.setCorporationTaxRate,
  });
  return Promise.resolve(commands.executeCorpMemberCommand(
    { characterID, corporationID, solarsystemid2: HQ_SYSTEM_ID },
    text,
    { service: corp.service, programs: corp.programs, recruitment: corp.recruitment, ops: corp.ops },
  ));
}

const MANAGEMENT = [
  "srp on",
  "buyback 90",
  "recruit bonus miner 1000000",
  `op create ${HQ_SYSTEM_ID} Test Op`,
  "tax 15",
];

test("management commands are the CEO's alone; another real member is refused", async () => {
  const corp = buildCorp();
  for (const text of MANAGEMENT) {
    const asMember = await run(corp, MEMBER_ID, text);
    assert.equal(asMember.success, false, `member: ${text}`);
    assert.match(asMember.message, /CEO/, `member: ${text}`);
  }
  assert.deepEqual(corp.taxSet, [], "the member's tax command changed nothing");
  for (const text of MANAGEMENT) {
    const asCeo = await run(corp, CEO_ID, text);
    assert.equal(asCeo.success, true, `CEO: ${text}: ${asCeo.message}`);
  }
  assert.deepEqual(corp.taxSet, [[CORP_ID, 0.15]]);
});

test("reading is open to every real member of the corp", async () => {
  const corp = buildCorp();
  await run(corp, CEO_ID, `op create ${HQ_SYSTEM_ID} Shared Op`);
  for (const text of ["programs", "op", "recruit"]) {
    const asMember = await run(corp, MEMBER_ID, text);
    assert.equal(asMember.success, true, `member reads ${text}: ${asMember.message}`);
  }
  assert.match((await run(corp, MEMBER_ID, "op")).message, /Shared Op/, "the member sees the CEO's op");
});

test("a CEO handover moves management to the new CEO at once", async () => {
  const corp = buildCorp();
  assert.equal((await run(corp, MEMBER_ID, "srp on")).success, false);
  corp.corporations[CORP_ID].ceoID = MEMBER_ID;
  assert.equal((await run(corp, MEMBER_ID, "srp on")).success, true, "the new CEO manages");
  assert.equal((await run(corp, CEO_ID, "srp off")).success, false, "the old CEO is now an ordinary member");
});

test("a player of another corp acts on its own corp only, even as its CEO", async () => {
  const corp = buildCorp();
  assert.equal((await run(corp, OUTSIDER_ID, "srp on", OTHER_CORP_ID)).success, true, "manages its own corp");
  const ours = await run(corp, MEMBER_ID, "programs");
  assert.doesNotMatch(ours.message, /SRP on/, "our corp's SRP is untouched");
});

// ---- industry blueprints plan: restock lines and copies are each corp's own ----

test("ammo restock and building from copies read each corp's hangar now: one corp's stock or blueprints never change another's", () => {
  const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
  const SKILL = 3380;
  // 900 Test Ammo <- BP 1900, 100 a run; 600 Testhull <- BP 1600. Copying needs SKILL 1, max 10 runs a copy.
  const recipes = { 900: { bp: 1900, per: 100, mats: [[34, 30]] }, 600: { bp: 1600, per: 1, mats: [[34, 1000]] } };
  const staticData = {
    getBlueprintForProduct: (typeID) => (recipes[typeID] ? { blueprintTypeID: recipes[typeID].bp, maxProductionLimit: 10, activities: { manufacturing: {
      time: 100, materials: recipes[typeID].mats.map(([id, quantity]) => ({ typeID: id, quantity })), products: [{ typeID, quantity: recipes[typeID].per }],
      skills: [{ typeID: SKILL, level: 1 }] } } } : null),
    getType: (typeID) => ({ typeID, name: `type ${typeID}`, groupID: 1, categoryID: 1 }),
    isMineral: (typeID) => typeID === 34,
    isInventedBlueprint: () => false,
    outOfScopeReason: () => null,
  };
  const OTHER = 98000002;
  // Both corps keep 1,000 rounds and own the same originals; what each hangar holds is the corp's, as every real player of it sees it.
  const hangars = {
    [CORP_ID]: { items: { 900: 600, 34: 100000 }, blueprints: [{ itemID: 11, typeID: 1900, isCopy: false, runs: -1 }, { itemID: 12, typeID: 1600, isCopy: false, runs: -1 }] },
    [OTHER]: { items: { 900: 300, 34: 100000 }, blueprints: [{ itemID: 21, typeID: 1900, isCopy: false, runs: -1 }, { itemID: 22, typeID: 1600, isCopy: false, runs: -1 }] },
  };
  const members = { [CORP_ID]: [{ memberID: 9_000_001, career: "industrialist", skills: { [SKILL]: 5 } }], [OTHER]: [{ memberID: 9_000_002, career: "industrialist", skills: {} }] };
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: (corporationID) => ({ ...hangars[corporationID], items: { ...hangars[corporationID].items }, stationID: 1, note: null }) },
    staticData,
    readMembers: (corporationID) => members[corporationID],
    getCorporationRecord: (id) => ({ corporationID: id, ceoID: 1, stationID: 1 }),
    ammoTargets: () => [{ typeID: 900, quantity: 1000 }],
    blueprintDefinition: () => ({ maxProductionLimit: 10, activities: { copying: { skills: [{ typeID: SKILL, level: 1 }] } } }),
    stationOffers: () => true,
  });
  const first = planning.refresh(CORP_ID);
  const second = planning.refresh(OTHER);
  assert.equal(first.ammo[0].restockWaits, true, "600 of 1,000: not built yet");
  assert.equal(planning.getBoard(CORP_ID).jobs.some((job) => job.goalID === "ammo"), false);
  assert.equal(second.ammo[0].restockWaits, undefined, "the other corp's 300 is under half: built");
  assert.equal(planning.getBoard(OTHER).jobs.filter((job) => job.goalID === "ammo").reduce((sum, job) => sum + job.runs, 0), 10);
  // Copies: only the corp whose own member has the copying skill builds from copies.
  assert.deepEqual(planning.getBoard(CORP_ID).copyable, [1600, 1900]);
  assert.equal(planning.getBoard(OTHER).copyable, undefined);
  assert.ok(planning.getBoard(OTHER).jobs.every((job) => job.kind !== "copy" && job.blueprint && job.blueprint.itemID === 21));
  // A member joins the other corp with the skill: its next pass reads that, and the first corp's board is unchanged.
  const before = JSON.stringify(planning.getBoard(CORP_ID).jobs);
  members[OTHER] = [{ memberID: 9_000_002, career: "industrialist", skills: { [SKILL]: 5 } }];
  planning.refresh(OTHER);
  assert.deepEqual(planning.getBoard(OTHER).copyable, [1600, 1900]);
  assert.equal(planning.getBoard(OTHER).jobs.find((job) => job.kind === "copy").blueprint.itemID, 21);
  assert.equal(JSON.stringify(planning.getBoard(CORP_ID).jobs), before);
});

test("two corps' plans worked out one after the other keep their own copyable types and refill latches", () => {
  const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
  const SKILL = 3380;
  const recipes = { 900: { bp: 1900, per: 100, mats: [[34, 30]] }, 600: { bp: 1600, per: 1, mats: [[34, 1000]] } };
  const staticData = {
    getBlueprintForProduct: (typeID) => (recipes[typeID] ? { blueprintTypeID: recipes[typeID].bp, maxProductionLimit: 10, activities: { manufacturing: {
      time: 100, materials: recipes[typeID].mats.map(([id, quantity]) => ({ typeID: id, quantity })), products: [{ typeID, quantity: recipes[typeID].per }],
      skills: [{ typeID: SKILL, level: 1 }] } } } : null),
    getType: (typeID) => ({ typeID, name: `type ${typeID}`, groupID: 1, categoryID: 1 }),
    isMineral: (typeID) => typeID === 34,
    isInventedBlueprint: () => false,
    outOfScopeReason: () => null,
  };
  const OTHER = 98000002;
  const hangars = {
    [CORP_ID]: { items: { 900: 300, 34: 100000 }, blueprints: [{ itemID: 11, typeID: 1900, isCopy: false, runs: -1 }] },
    [OTHER]: { items: { 900: 600, 34: 100000 }, blueprints: [{ itemID: 21, typeID: 1900, isCopy: false, runs: -1 }] },
  };
  const members = { [CORP_ID]: [{ memberID: 9_000_001, career: "industrialist", skills: { [SKILL]: 5 } }], [OTHER]: [{ memberID: 9_000_002, career: "industrialist", skills: { [SKILL]: 5 } }] };
  const tables = {};
  const repo = {
    read: (table, path) => (tables[path] === undefined ? { success: false } : { success: true, data: JSON.parse(JSON.stringify(tables[path])) }),
    write: (table, path, value) => { tables[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: (corporationID) => ({ ...hangars[corporationID], items: { ...hangars[corporationID].items }, stationID: 1, note: null }) },
    staticData,
    readMembers: (corporationID) => members[corporationID],
    getCorporationRecord: (id) => ({ corporationID: id, ceoID: 1, stationID: 1 }),
    ammoTargets: () => [{ typeID: 900, quantity: 1000 }],
    // Both stations offer copying; the other corp's member lacks the copying skill (set below).
    blueprintDefinition: () => ({ maxProductionLimit: 10, activities: { copying: { skills: [{ typeID: SKILL, level: 1 }] } } }),
    stationOffers: () => true,
    repo,
  });
  members[OTHER] = [{ memberID: 9_000_002, career: "industrialist", skills: {} }];
  planning.refresh(CORP_ID);
  planning.refresh(OTHER);
  assert.deepEqual(planning.getBoard(CORP_ID).copyable, [1900]);
  assert.equal(planning.getBoard(OTHER).copyable, undefined, "the other corp has nobody who can copy");
  assert.ok(planning.getBoard(CORP_ID).jobs.some((job) => job.goalID === "ammo"), "300 of 1,000: built");
  assert.equal(planning.getBoard(OTHER).jobs.some((job) => job.goalID === "ammo"), false, "600 of 1,000: not yet");
  assert.deepEqual(tables[`/restocking/${CORP_ID}`].keys, ["ammo:900"]);
  assert.equal(tables[`/restocking/${OTHER}`], undefined);
});

// SRP against a corp wallet that replays refusals (helpers/playerCorp/replayingCorpWallet).
const FUNDS_RETRY_MS = 5 * 60 * 1000;
function srpLoss(corp, { corporationID = CORP_ID, characterID, name, pricePaid, key }) {
  return corp.programs.fileClaim({
    member: { corporationID, characterID, pilot: { characterName: name }, lossCount: 1 },
    hull: { typeID: 587, name: "Rifter", pricePaid },
    cause: "op",
    key,
  });
}
const claimIn = (corp, corporationID, characterID) => corp.store.getPrograms(corporationID).claims.find((claim) => claim.characterID === characterID);
const srpIDs = (corp, base) => corp.replay.adjusts.map((entry) => entry.commandID).filter((id) => id === base || id.startsWith(`${base}:`));
const srpCredits = (corp, characterID) => corp.wallets.getWallet(characterID).journal.filter((entry) => String(entry.key).startsWith("pcp-srp:"));

test("SRP with no ISK: two players' claims each keep their own command IDs and attempt counter; each is paid once when funded", async () => {
  const PILOT_B = 90000004;
  const corp = buildCorp({ replaying: true, balance: 0 });
  const advance = (ms) => { corp.clock.t += ms; };
  assert.equal(corp.programs.setSrp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, enabled: true }).success, true);
  const A = `pcp-srp:${CORP_ID}:1`;
  const B = `pcp-srp:${CORP_ID}:2`;

  // Two real members (the CEO neither) lose a hull: A's under the auto-approve limit, B's over it.
  await srpLoss(corp, { characterID: MEMBER_ID, name: "Pilot A", pricePaid: 3_000_000, key: "loss:a:1" }).data.payout;
  await srpLoss(corp, { characterID: PILOT_B, name: "Pilot B", pricePaid: 20_000_000, key: "loss:b:1" }).data.payout;
  assert.equal(claimIn(corp, CORP_ID, PILOT_B).status, "pending");
  assert.deepEqual(srpIDs(corp, A), [A]);
  assert.equal(claimIn(corp, CORP_ID, MEMBER_ID).attempt, 1);
  const aBefore = claimIn(corp, CORP_ID, MEMBER_ID);

  // Only the CEO approves; A, an ordinary member, is refused on B's claim.
  assert.equal((await corp.programs.approveClaim({ corporationID: CORP_ID, requestedByCharacterID: MEMBER_ID, claimID: claimIn(corp, CORP_ID, PILOT_B).claimID })).errorMsg, "PLAYER_CORP_PROGRAMS_CEO_REQUIRED");
  advance(60 * 1000);
  const approved = await corp.programs.approveClaim({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, claimID: claimIn(corp, CORP_ID, PILOT_B).claimID });
  assert.equal(approved.success, true);
  assert.deepEqual(srpIDs(corp, B), [B], "B's claim is tried under its own ID");
  assert.equal(claimIn(corp, CORP_ID, PILOT_B).attempt, 1);
  // B's approval and refusal leave A's claim as it was.
  const aAfter = claimIn(corp, CORP_ID, MEMBER_ID);
  assert.deepEqual([aAfter.status, aAfter.attempt, aAfter.description, aAfter.nextAttemptAtMs], [aBefore.status, aBefore.attempt, aBefore.description, aBefore.nextAttemptAtMs]);
  assert.match(aAfter.description, /^SRP: Pilot A, /);
  assert.match(claimIn(corp, CORP_ID, PILOT_B).description, /^SRP: Pilot B, /);

  // Another refused round for both: each counter moves on its own.
  advance(FUNDS_RETRY_MS);
  await corp.programs.runPayouts(CORP_ID);
  assert.deepEqual(srpIDs(corp, A), [A, `${A}:1`]);
  assert.deepEqual(srpIDs(corp, B), [B, `${B}:1`]);
  assert.deepEqual([claimIn(corp, CORP_ID, MEMBER_ID).attempt, claimIn(corp, CORP_ID, PILOT_B).attempt], [2, 2]);

  // Just enough for A: A pays under its own next ID; B is refused again.
  corp.replay.balance[CORP_ID] += 3_000_000;
  advance(FUNDS_RETRY_MS);
  await corp.programs.runPayouts(CORP_ID);
  assert.equal(claimIn(corp, CORP_ID, MEMBER_ID).status, "paid");
  assert.deepEqual(srpIDs(corp, A), [A, `${A}:1`, `${A}:2`]);
  assert.equal(claimIn(corp, CORP_ID, PILOT_B).status, "approved");
  assert.equal(claimIn(corp, CORP_ID, PILOT_B).attempt, 3);
  assert.equal(corp.replay.balance[CORP_ID], 0);

  // Funded for B: B pays once, under its own next ID.
  corp.replay.balance[CORP_ID] += 25_000_000;
  advance(FUNDS_RETRY_MS);
  await corp.programs.runPayouts(CORP_ID);
  assert.equal(claimIn(corp, CORP_ID, PILOT_B).status, "paid");
  assert.deepEqual(srpIDs(corp, B), [B, `${B}:1`, `${B}:2`, `${B}:3`]);
  assert.equal(corp.replay.balance[CORP_ID], 5_000_000, "each claim debited once");
  assert.deepEqual([...corp.replay.seen].sort(), [`${A}:2`, `${B}:3`]);
  assert.deepEqual(srpCredits(corp, MEMBER_ID).map((entry) => [entry.key, entry.amount]), [[`${A}:member`, 3_000_000]]);
  assert.deepEqual(srpCredits(corp, PILOT_B).map((entry) => [entry.key, entry.amount]), [[`${B}:member`, 20_000_000]]);
  // The other corp's wallet is untouched.
  assert.equal(corp.replay.balance[OTHER_CORP_ID], 0);
  assert.equal(corp.replay.adjusts.some((entry) => entry.corporationID === OTHER_CORP_ID), false);
});

test("SRP with no ISK: a player who changes corp keeps the old claim on the old corp's IDs and wallet; the new corp's claim has its own", async () => {
  const corp = buildCorp({ replaying: true, balance: 0 });
  const advance = (ms) => { corp.clock.t += ms; };
  assert.equal(corp.programs.setSrp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, enabled: true }).success, true);
  assert.equal(corp.programs.setSrp({ corporationID: OTHER_CORP_ID, requestedByCharacterID: OUTSIDER_ID, enabled: true }).success, true);
  const OLD = `pcp-srp:${CORP_ID}:1`;
  const NEW = `pcp-srp:${OTHER_CORP_ID}:1`;

  // A loss in the first corp, refused for want of ISK.
  await srpLoss(corp, { characterID: MEMBER_ID, name: "Pilot A", pricePaid: 3_000_000, key: "loss:a:1" }).data.payout;
  assert.equal(claimIn(corp, CORP_ID, MEMBER_ID).attempt, 1);
  // The player moves to the other corp and loses a hull there: its own row, serial and IDs.
  await srpLoss(corp, { corporationID: OTHER_CORP_ID, characterID: MEMBER_ID, name: "Pilot A", pricePaid: 3_000_000, key: "loss:a:2" }).data.payout;
  assert.equal(claimIn(corp, OTHER_CORP_ID, MEMBER_ID).attempt, 1);
  assert.deepEqual(srpIDs(corp, NEW), [NEW]);
  // The new corp's CEO cannot approve or deny anything in the old corp.
  const oldClaim = claimIn(corp, CORP_ID, MEMBER_ID);
  assert.equal(corp.programs.denyClaim({ corporationID: CORP_ID, requestedByCharacterID: OUTSIDER_ID, claimID: oldClaim.claimID }).errorMsg, "PLAYER_CORP_PROGRAMS_CEO_REQUIRED");

  // Only the new corp is funded: its claim pays under its next ID; the old one is refused again from its own wallet.
  corp.replay.balance[OTHER_CORP_ID] = 10_000_000;
  advance(FUNDS_RETRY_MS);
  await corp.programs.runPayouts(OTHER_CORP_ID);
  await corp.programs.runPayouts(CORP_ID);
  assert.equal(claimIn(corp, OTHER_CORP_ID, MEMBER_ID).status, "paid");
  assert.deepEqual(srpIDs(corp, NEW), [NEW, `${NEW}:1`]);
  assert.equal(claimIn(corp, CORP_ID, MEMBER_ID).status, "approved");
  assert.equal(claimIn(corp, CORP_ID, MEMBER_ID).attempt, 2);
  assert.deepEqual(srpIDs(corp, OLD), [OLD, `${OLD}:1`]);
  assert.equal(corp.replay.balance[OTHER_CORP_ID], 7_000_000);
  assert.equal(corp.replay.balance[CORP_ID], 0);

  // The old corp funds it later: the old claim pays once, from the old corp, under its own next ID.
  corp.replay.balance[CORP_ID] = 3_000_000;
  advance(FUNDS_RETRY_MS);
  await corp.programs.runPayouts(CORP_ID);
  assert.equal(claimIn(corp, CORP_ID, MEMBER_ID).status, "paid");
  assert.deepEqual(srpIDs(corp, OLD), [OLD, `${OLD}:1`, `${OLD}:2`]);
  assert.equal(corp.replay.balance[CORP_ID], 0);
  assert.equal(corp.replay.balance[OTHER_CORP_ID], 7_000_000, "the new corp paid only its own claim");
  assert.deepEqual([...corp.replay.seen].sort(), [`${OLD}:2`, `${NEW}:1`].sort());
  assert.deepEqual(srpCredits(corp, MEMBER_ID).map((entry) => entry.key).sort(), [`${NEW}:member`, `${OLD}:member`].sort());
});

test("a skill plan edit leaves both players of a corp flying, and a player's edit in a new corp changes nothing in the old one", () => {
  const OTHER_CORP = OTHER_CORP_ID;
  const plainA = [skillPlanRung(0, 603, [[3300, 1]]), skillPlanRung(1, 621, [[3330, 3]])];
  const plainB = [skillPlanRung(0, 603, [[3300, 1]]), skillPlanRung(1, 621, [[3330, 3]])];
  const laddersByCorp = { [SP_CORP]: plainA, [OTHER_CORP]: plainB };
  const flying = { hangar: [skillPlanHull(621, "combat_2")], activeHullID: `${SP_CHAR}-621`, skills: { 3300: 1, 3330: 3 } };
  const { ships, rows } = skillPlanSetup({ rungs: plainA, laddersByCorp, member: flying });
  // A second player's pilot in corp A, and a pilot of the player who now leads corp B.
  const second = 90000012;
  rows.set(second, { ...rows.get(SP_CHAR), characterID: second, hangar: [{ ...skillPlanHull(621, "combat_2"), hullID: `${second}-621` }], activeHullID: `${second}-621` });
  const founder = 90000013;
  rows.set(founder, { ...rows.get(SP_CHAR), characterID: founder, corporationID: OTHER_CORP, hangar: [{ ...skillPlanHull(621, "combat_2"), hullID: `${founder}-621` }], activeHullID: `${founder}-621` });
  const before = ships.wantedOrder(rows.get(SP_CHAR), 5_000);
  // The player moved to corp B and, as its CEO, adds a skill to B's plan 1.
  laddersByCorp[OTHER_CORP] = [skillPlanRung(0, 603, [[3300, 1]], [[SP_NEW_SKILL, 1]]), skillPlanRung(1, 621, [[3330, 3]], [[SP_NEW_SKILL, 1]])];
  // Corp B's own pilot lacks the new skill and still flies its ship.
  assert.equal(ships.hasFlyableHull(rows.get(founder)), true);
  assert.notEqual(ships.wantedOrder(rows.get(founder), 5_000).kind, "replacement");
  // Corp A's pilots, both players' alike, see no change at all.
  assert.equal(ships.hasFlyableHull(rows.get(SP_CHAR)), true);
  assert.equal(ships.hasFlyableHull(rows.get(second)), true);
  assert.deepEqual(ships.wantedOrder(rows.get(SP_CHAR), 5_000), before);
  // The same edit made in corp A reaches its pilots, and both still fly.
  laddersByCorp[SP_CORP] = laddersByCorp[OTHER_CORP];
  assert.equal(ships.hasFlyableHull(rows.get(SP_CHAR)), true);
  assert.equal(ships.hasFlyableHull(rows.get(second)), true);
});

// ---- regional sales ----

const REGION_HOME = 10000002;
const REGION_AWAY = 10000043;
const REGION_FAR = 10000030;

test("regional sales: each corp sees its own regions; a member who moves corp brings sight to the new one, and the old one loses it after a day", async () => {
  const { createMarketSight, createSightWork } = require("../src/_secondary/playerCorporations/market/marketSight");
  const { createPriceBoard } = require("../src/_secondary/playerCorporations/market/priceBoard");
  const TYPE = 90000101;
  const repo = memoryRepo();
  const clock = { t: Date.UTC(2026, 10, 22, 12, 0, 0) };
  const now = () => clock.t;
  const sight = createMarketSight({ repo, now });
  // Two real players in CORP_ID and one in OTHER_CORP_ID; sight comes from the corps' NPC members.
  const rows = [
    { characterID: 9_000_001, corporationID: CORP_ID, state: "active", homeStationID: 60000001 },
    { characterID: 9_000_002, corporationID: CORP_ID, state: "active", homeStationID: 60000002 },
    { characterID: 9_000_003, corporationID: OTHER_CORP_ID, state: "active", homeStationID: 60000003 },
  ];
  const regionOf = (stationID) => ({ 60000001: REGION_HOME, 60000002: REGION_AWAY, 60000003: REGION_HOME }[stationID] || 0);
  const work = createSightWork({ sight, regionOf, now, listMembers: (corporationID) => rows.filter((row) => row.corporationID === corporationID) });
  work.tick(CORP_ID);
  work.tick(OTHER_CORP_ID);
  assert.deepEqual(sight.seenRegions(CORP_ID), [REGION_HOME, REGION_AWAY]);
  assert.deepEqual(sight.seenRegions(OTHER_CORP_ID), [REGION_HOME], "the other corp never sees the first corp's region");
  const reads = [];
  const board = createPriceBoard({
    sight, now,
    realMarket: { regionBids: async (typeID, regionID) => { reads.push(regionID); return [{ price: 10, quantity: 1, stationID: 60000002, solarSystemID: 30000002 }]; } },
  });
  await board.refresh(OTHER_CORP_ID, [TYPE]);
  assert.deepEqual(reads, [REGION_HOME], "only the other corp's seen region is read for it");
  // The member based in the away region leaves CORP_ID for OTHER_CORP_ID.
  rows[1].corporationID = OTHER_CORP_ID;
  clock.t += 11 * 60 * 1000;
  work.tick(CORP_ID);
  work.tick(OTHER_CORP_ID);
  assert.deepEqual(sight.seenRegions(OTHER_CORP_ID), [REGION_HOME, REGION_AWAY], "the new corp sees where its new member is");
  assert.deepEqual(sight.seenRegions(CORP_ID), [REGION_HOME, REGION_AWAY], "the old corp keeps what it saw for the day");
  clock.t += 24 * 60 * 60 * 1000;
  work.tick(CORP_ID);
  work.tick(OTHER_CORP_ID);
  assert.deepEqual(sight.seenRegions(CORP_ID), [REGION_HOME], "a day on, the old corp no longer sees it");
  assert.deepEqual(sight.seenRegions(OTHER_CORP_ID), [REGION_HOME, REGION_AWAY]);
  assert.equal(repo.read("playerCorpPlanning", `/marketSight/${OTHER_CORP_ID}`).success, true, "saved per corp");
});

test("regional sales: two corps' scout trips and cooldowns never touch each other", () => {
  const { createMarketSight } = require("../src/_secondary/playerCorporations/market/marketSight");
  const { createScoutWork } = require("../src/_secondary/playerCorporations/market/scoutWork");
  const ORE = 90000104;
  // HQ (region home), region away 3 jumps out, region far 8 jumps out; both corps share the HQ station.
  const systems = {
    30000001: { jumps: 0, region: REGION_HOME, stations: [60000001] },
    30000003: { jumps: 3, region: REGION_AWAY, stations: [60000031] },
    30000008: { jumps: 8, region: REGION_FAR, stations: [60000081] },
  };
  const stationSystem = new Map(Object.entries(systems).flatMap(([id, system]) => system.stations.map((stationID) => [stationID, Number(id)])));
  const systemOf = (stationID) => stationSystem.get(stationID) || 0;
  const regionOf = (stationID) => (systems[systemOf(stationID)] || {}).region || 0;
  const repo = memoryRepo();
  const clock = { t: Date.UTC(2026, 10, 22, 12, 0, 0) };
  const sight = createMarketSight({ repo, now: () => clock.t });
  sight.see(CORP_ID, REGION_HOME);
  sight.see(OTHER_CORP_ID, REGION_HOME);
  const read = new Set();
  const board = {
    refresh: async (corpID, typeIDs) => { for (const typeID of typeIDs) for (const regionID of sight.seenRegions(corpID)) read.add(`${corpID}:${regionID}:${typeID}`); return 0; },
    checked: (corpID, typeID) => sight.seenRegions(corpID).every((regionID) => read.has(`${corpID}:${regionID}:${typeID}`)),
    best: () => [],
  };
  const scouts = createScoutWork({
    sight, board, repo, now: () => clock.t,
    unsold: () => [{ typeID: ORE, quantity: 100 }],
    // The type's anchor estimate (corp selling v2: the seen markets' anchors).
    anchorOf: () => 1_000_000,
    hqStationOf: (corpID) => ([CORP_ID, OTHER_CORP_ID].includes(corpID) ? 60000001 : 0),
    regionOf, systemOf,
    systemsWithin: (systemID) => Object.keys(systems).map(Number).filter((id) => id !== systemID).map((id) => ({ systemID: id, jumps: systems[id].jumps })),
    stationsInSystem: (systemID) => (systems[systemID] ? systems[systemID].stations.map((stationID) => ({ stationID })) : []),
  });
  assert.equal(scouts.orders(CORP_ID)[0].orderID, `scout:${REGION_AWAY}`);
  assert.equal(scouts.orders(OTHER_CORP_ID)[0].orderID, `scout:${REGION_AWAY}`);
  // The first corp's scout lands; the board finds nobody there.
  scouts.arrive(CORP_ID, { memberID: 9_000_001 }, { regionID: REGION_AWAY, wants: { [ORE]: 0 }, units: { [ORE]: 100 } }, { stationID: 60000031 });
  return Promise.resolve().then(() => new Promise((resolve) => setImmediate(resolve))).then(() => {
    clock.t += 1000;
    scouts.orders(CORP_ID);
    assert.equal(scouts.cooling(CORP_ID, REGION_AWAY), true, "cooled for the corp that went");
    assert.equal(scouts.cooling(OTHER_CORP_ID, REGION_AWAY), false, "not for the other corp");
    assert.equal(sight.isSeen(OTHER_CORP_ID, REGION_AWAY), false, "nor seen by it");
    assert.equal(scouts.orders(OTHER_CORP_ID)[0].orderID, `scout:${REGION_AWAY}`, "the other corp still scouts it");
    assert.deepEqual(scouts.orders(CORP_ID).map((order) => order.orderID), [`scout:${REGION_FAR}`], "the first corp moves on");
    assert.equal(repo.read("playerCorpPlanning", `/scoutCooldown/${OTHER_CORP_ID}`).success, false, "no row for the other corp");
  });
});

// A sale run's records over the planning store: `runs` by corp, as saleRuns saves them.
function saleRunsWorld({ runs, members, departed = new Set() }) {
  const { createSaleRuns } = require("../src/_secondary/playerCorporations/market/saleRuns");
  const corp = buildCorp({ replaying: true, balance: 0 });
  const repo = memoryRepo();
  for (const [corporationID, list] of Object.entries(runs)) {
    for (const run of list) repo.write("playerCorpPlanning", `/saleRuns/${corporationID}/${run.runID}`, { corporationID: Number(corporationID), ...run });
  }
  const items = new Map();
  const calls = [];
  const goods = {
    take: async () => ({ success: false }),
    memberStacks: () => [],
    quantityOf: (itemID) => (items.get(itemID) || { quantity: 0 }).quantity,
    ownerOf: (itemID) => (items.get(itemID) || { ownerID: 0 }).ownerID,
    move: () => ({ success: true }),
    sell: async () => ({ success: false }),
    handBack: async ({ corporationID, memberID, itemID, flagID }) => {
      calls.push(["handBack", corporationID, memberID, itemID]);
      if (departed.has(memberID)) return { success: false, errorMsg: "STANDIN_NOT_A_MEMBER" };
      Object.assign(items.get(itemID), { ownerID: corporationID, flagID });
      return { success: true, itemID };
    },
    dropBack: ({ corporationID, itemID, flagID, key }) => {
      calls.push(["dropBack", corporationID, itemID, key]);
      Object.assign(items.get(itemID), { ownerID: corporationID, flagID });
      return { success: true, itemID };
    },
  };
  const saleRuns = createSaleRuns({
    sales: { runLines: () => [], handOff: () => true, logSale: () => {} },
    goods,
    wallets: corp.wallets,
    corpWallet: { getBalance: (id) => corp.replay.balance[id] || 0, adjust: async (...args) => {
      calls.push(["adjust", args[0], args[4].commandID]);
      corp.replay.balance[args[0]] = (corp.replay.balance[args[0]] || 0) + args[2];
      return { success: true };
    } },
    workTrips: { start: () => ({ success: true }), has: () => false, handle: () => {} },
    isMember: (corporationID, memberID) => !departed.has(memberID) && members[memberID] === corporationID,
    repo,
  });
  return { corp, repo, items, calls, saleRuns };
}

test("regional sales: a trader kicked mid-run hands its corp's goods back without a session; another corp's run is untouched", async () => {
  const KICKED = 9_000_011;
  const OTHER_TRADER = 9_000_012;
  const line = (itemID) => ({ stage: "handing", itemID, sourceItemID: itemID, typeID: 34, quantity: 100, back: 100, fromStationID: HQ_STATION_ID, flagID: 116, urgent: true });
  const w = saleRunsWorld({
    runs: {
      [CORP_ID]: [{ runID: "a", memberID: KICKED, stationID: 60000013, stage: "returning", lines: [line(5001)] }],
      [OTHER_CORP_ID]: [{ runID: "b", memberID: OTHER_TRADER, stationID: 60000013, stage: "returning", lines: [line(5002)] }],
    },
    members: { [KICKED]: CORP_ID, [OTHER_TRADER]: OTHER_CORP_ID },
    departed: new Set([KICKED]),
  });
  w.items.set(5001, { ownerID: KICKED, quantity: 100, flagID: 4 });
  w.items.set(5002, { ownerID: OTHER_TRADER, quantity: 100, flagID: 4 });
  await w.saleRuns.tick(CORP_ID);
  assert.deepEqual(w.items.get(5001), { ownerID: CORP_ID, quantity: 100, flagID: 116 }, "back in the corp's division");
  assert.deepEqual(w.calls.map((call) => call[0]), ["dropBack"], "no session asked for the kicked trader");
  assert.equal(w.items.get(5002).ownerID, OTHER_TRADER, "the other corp's goods are not touched by this corp's pass");
  await w.saleRuns.tick(OTHER_CORP_ID);
  assert.deepEqual(w.calls.map((call) => call.slice(0, 2)), [["dropBack", CORP_ID], ["handBack", OTHER_CORP_ID]], "its own trader hands its own goods back");
  assert.equal(w.items.get(5002).ownerID, OTHER_CORP_ID);
  assert.deepEqual(w.saleRuns.listRuns(CORP_ID), []);
  assert.deepEqual(w.saleRuns.listRuns(OTHER_CORP_ID), []);
});

test("regional sales: a sale run in a corp of two real players pays the corp alone, under the run's own command ID", async () => {
  const TRADER = 9_000_021;
  const w = saleRunsWorld({
    runs: {
      [CORP_ID]: [{ runID: "r1", memberID: TRADER, stationID: 60000013, regionID: REGION_AWAY, stage: "sold", lines: [{ stage: "sold", itemID: 5003, typeID: 34, quantity: 100, sold: 100, left: 0, proceeds: 9_200, fromStationID: HQ_STATION_ID, flagID: 116 }] }],
    },
    members: { [TRADER]: CORP_ID },
  });
  w.corp.wallets.post({ characterID: TRADER, key: "test:proceeds", amount: 9_200, reason: "the sale's proceeds" });
  await w.saleRuns.tick(CORP_ID);
  assert.deepEqual(w.calls.filter((call) => call[0] === "adjust"), [["adjust", CORP_ID, `playerCorp:salerun:${CORP_ID}:r1:to-corp`]]);
  assert.equal(w.corp.replay.balance[CORP_ID], 9_200, "the corp gets the sale");
  assert.equal(w.corp.replay.balance[OTHER_CORP_ID], 0);
  assert.equal(w.corp.wallets.getBalance(TRADER), 0, "the trader passes it on");
  for (const player of [CEO_ID, MEMBER_ID]) assert.deepEqual(w.corp.wallets.getWallet(player).journal, [], "neither real player's wallet moves");
  // A second pass replays nothing.
  await w.saleRuns.tick(CORP_ID);
  assert.equal(w.corp.replay.balance[CORP_ID], 9_200, "paid once");
});

// ---- corp selling v2 ----

test("corp selling: each corp's trade division is its own; one corp's layout or sale goods never change another's stock", () => {
  const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
  const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
  const rows = {};
  const repo = {
    read: (table, path) => (rows[path] ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
  // Corp B saved its layout before the trade role existed: its trade division is off.
  rows[`/divisions/${OTHER_CORP_ID}`] = { layout: { industry: 1, blueprints: 2, assets: 3, consumables: 5 } };
  // Both created at the first start with the trade role (createdAt in ms here).
  const createdAt = Date.now();
  const corps = {
    [CORP_ID]: { corporationID: CORP_ID, ceoID: CEO_ID, stationID: HQ_STATION_ID, createdAt },
    [OTHER_CORP_ID]: { corporationID: OTHER_CORP_ID, ceoID: OUTSIDER_ID, stationID: HQ_STATION_ID, createdAt },
  };
  const divisions = createDivisions({ getCorporationRecord: (id) => corps[id] || null, repo, now: () => createdAt });
  assert.equal(divisions.flagFor(CORP_ID, "trade"), 119, "no stored layout: division 5");
  assert.equal(divisions.flagFor(OTHER_CORP_ID, "trade"), 0, "corp B: off until its CEO picks one");
  // Both corps' offices at the one station; each holds goods in divisions 4 and 5.
  const office = { [CORP_ID]: 500, [OTHER_CORP_ID]: 600 };
  const items = [];
  for (const corp of [CORP_ID, OTHER_CORP_ID]) {
    items.push({ itemID: corp * 10 + 1, typeID: 34, ownerID: corp, locationID: office[corp], flagID: 118, quantity: 100, categoryID: 4 });
    items.push({ itemID: corp * 10 + 2, typeID: 35, ownerID: corp, locationID: office[corp], flagID: 119, quantity: 50, categoryID: 4 });
  }
  const stock = createCorpStock({
    getCorporationRecord: (id) => corps[id] || null,
    getCorporationOffices: (id) => [{ officeID: office[id], stationID: HQ_STATION_ID }],
    listContainerItems: (_owner, locationID) => items.filter((item) => item.locationID === locationID),
    getBlueprintState: () => null,
    tradeFlag: (corporationID) => divisions.flagFor(corporationID, "trade"),
  });
  assert.deepEqual(stock.read(CORP_ID).items, { 34: 100 }, "corp A: its division 5 is for sale");
  assert.deepEqual(stock.read(OTHER_CORP_ID).items, { 34: 100, 35: 50 }, "corp B: nothing is for sale, all of it is stock");
  // Corp A's CEO moves its trade division: corp B is untouched, and B's CEO cannot touch A's.
  assert.equal(divisions.setLayout({ corporationID: CORP_ID, characterID: CEO_ID, layout: { trade: 6 } }).success, true);
  assert.equal(divisions.setLayout({ corporationID: CORP_ID, characterID: OUTSIDER_ID, layout: { trade: 7 } }).success, false);
  assert.equal(divisions.setLayout({ corporationID: CORP_ID, characterID: MEMBER_ID, layout: { trade: 7 } }).success, false, "another real member of corp A");
  assert.deepEqual(stock.read(CORP_ID).items, { 34: 100, 35: 50 });
  assert.deepEqual(stock.read(OTHER_CORP_ID).items, { 34: 100, 35: 50 });
  // A player who moves to corp B and becomes its CEO sets B's layout only.
  corps[OTHER_CORP_ID].ceoID = MEMBER_ID;
  assert.equal(divisions.setLayout({ corporationID: OTHER_CORP_ID, characterID: MEMBER_ID, layout: { trade: 4 } }).success, true);
  assert.equal(divisions.flagFor(CORP_ID, "trade"), 120);
  assert.deepEqual(stock.read(OTHER_CORP_ID).items, { 35: 50 }, "corp B's division 4 is for sale now");
  assert.deepEqual(stock.read(CORP_ID).items, { 34: 100, 35: 50 });
});

test("corp selling: the market stance is the CEO's alone and per corp; costs and sale goals stay with the corp that paid them", () => {
  const { createSurplusSales } = require("../src/_secondary/playerCorporations/jobs/surplusSales");
  const { createCostLedger } = require("../src/_secondary/playerCorporations/market/costLedger");
  const { createSaleGoals } = require("../src/_secondary/playerCorporations/market/saleGoals");
  const repo = memoryRepo();
  const corps = {
    [CORP_ID]: { corporationID: CORP_ID, ceoID: CEO_ID, stationID: HQ_STATION_ID },
    [OTHER_CORP_ID]: { corporationID: OTHER_CORP_ID, ceoID: OUTSIDER_ID, stationID: HQ_STATION_ID },
  };
  const sales = createSurplusSales({
    getCorporationRecord: (id) => corps[id] || null,
    corpWallet: { adjust: async () => ({ success: true }) },
    trader: { quote: async () => ({ ok: false }), sell: async () => ({ success: false }) },
    industryFlag: () => 115,
    itemStore: () => ({ findItemById: () => null }),
    listIndustryStacks: () => [],
    getBoard: () => ({ jobs: [] }),
    isMineral: () => false,
    repo,
  });
  // Another real member of corp A, and corp B's CEO, are refused; corp A's CEO sets it.
  assert.equal(sales.setStance({ corporationID: CORP_ID, characterID: MEMBER_ID, stance: "aggressive" }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(sales.setStance({ corporationID: CORP_ID, characterID: OUTSIDER_ID, stance: "aggressive" }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(sales.setStance({ corporationID: CORP_ID, characterID: CEO_ID, stance: "cautious" }).success, true);
  assert.equal(sales.stanceOf(CORP_ID), "cautious");
  assert.equal(sales.stanceOf(OTHER_CORP_ID), "steady", "corp B keeps the default");
  // A player who moves to corp B and becomes its CEO sets B's stance; A's is unchanged.
  corps[OTHER_CORP_ID].ceoID = MEMBER_ID;
  assert.equal(sales.setStance({ corporationID: OTHER_CORP_ID, characterID: MEMBER_ID, stance: "aggressive" }).success, true);
  assert.deepEqual([sales.stanceOf(CORP_ID), sales.stanceOf(OTHER_CORP_ID)], ["cautious", "aggressive"]);
  assert.equal(sales.setStance({ corporationID: CORP_ID, characterID: MEMBER_ID, stance: "steady" }).errorMsg, "PLAYER_CORP_NOT_CEO", "not corp A's CEO any more");

  const costs = createCostLedger({ repo, now: () => 1_800_000_000_000 });
  costs.record(CORP_ID, { key: "job:1:wage", kind: "wage", isk: 10_000, sale: false });
  costs.record(CORP_ID, { key: "job:2:fee", kind: "fee", isk: 5_000, sale: true });
  // The same job key in another corp is that corp's own cost.
  costs.record(OTHER_CORP_ID, { key: "job:1:wage", kind: "wage", isk: 7_000, sale: false });
  assert.deepEqual([costs.totals(CORP_ID).other, costs.totals(CORP_ID).sale], [10_000, 5_000]);
  assert.deepEqual([costs.totals(OTHER_CORP_ID).other, costs.totals(OTHER_CORP_ID).sale], [7_000, 0]);
  const goals = createSaleGoals({ repo, now: () => 1_800_000_000_000 });
  goals.save(CORP_ID, [{ goalID: "sale:801", items: { 34: 300 } }]);
  assert.deepEqual(goals.heldByType(CORP_ID), { 34: 300 });
  assert.deepEqual(goals.list(OTHER_CORP_ID), [], "corp B raised none");
});

// ---- goods built for sale: stops, pauses, no-buyer marks and pilots' taxes, per corp ----

const GOOD = 90000301;
const TRADE_FLAG = 119;
const SELL_T0 = 1e12;

// One sales service for two corps with their HQs in the same region. ceo: the
// CEO of each corp now; bid: the one bid, net of no tax; holdLine: the 30-day line.
function sellingCorps({ bid = 1_000, holdLine = 5_000 } = {}) {
  const { createSurplusSales } = require("../src/_secondary/playerCorporations/jobs/surplusSales");
  const { createMarketSight } = require("../src/_secondary/playerCorporations/market/marketSight");
  const { createPriceBoard } = require("../src/_secondary/playerCorporations/market/priceBoard");
  const { stopNet } = require("../src/_secondary/playerCorporations/market/stance");
  const clock = { t: SELL_T0 };
  const repo = memoryRepo();
  const sight = createMarketSight({ now: () => clock.t });
  const books = {};
  const board = createPriceBoard({ sight, now: () => clock.t, realMarket: { regionBids: async (typeID, regionID) => books[`${regionID}:${typeID}`] || [] } });
  const ceo = { [CORP_ID]: CEO_ID, [OTHER_CORP_ID]: OUTSIDER_ID };
  const items = new Map();
  const put = (itemID, ownerID, quantity) => items.set(itemID, { itemID, typeID: GOOD, ownerID, quantity, flagID: TRADE_FLAG });
  const calls = { quotes: [], sells: [] };
  const market = { bids: { [CORP_ID]: bid, [OTHER_CORP_ID]: bid }, sellsNothing: new Set() };
  const trader = {
    quote: async (request) => {
      calls.quotes.push(request);
      const price = market.bids[request.corporationID];
      if (!price) return { ok: false, reason: "NO_BUYER" };
      const stop = stopNet(request.stop, request.stop.hold ? holdLine : 0);
      if (price < stop) return { ok: false, reason: "HELD", bestNet: price, holdBelow: stop, ...(request.stop.cost ? { atCost: true } : {}) };
      return { ok: true, price, quantity: request.quantity, value: price * request.quantity, taxRate: 0, traderID: request.traderID || 1 };
    },
    sell: async (request) => {
      calls.sells.push(request);
      if (market.sellsNothing.has(request.corporationID)) return { success: true, data: { answered: false } };
      const item = items.get(request.itemID);
      item.quantity -= request.quantity;
      return { success: true, data: { answered: true } };
    },
  };
  const stacks = (corporationID) => [...items.values()].filter((item) => item.ownerID === corporationID && item.quantity > 0);
  const sales = createSurplusSales({
    getCorporationRecord: (id) => (ceo[id] ? { corporationID: id, ceoID: ceo[id], stationID: HQ_STATION_ID } : null),
    corpWallet: { getBalance: () => 1e12 },
    trader, marketSight: sight, priceBoard: board,
    regionOf: (stationID) => (stationID === HQ_STATION_ID ? REGION_HOME : 0),
    industryFlag: () => 115, tradeFlag: () => TRADE_FLAG,
    itemStore: () => ({ findItemById: (itemID) => items.get(itemID) || null }),
    listIndustryStacks: () => [], tradeStacks: stacks,
    getBoard: () => ({ jobs: [], minerals: [] }), isMineral: () => false,
    repo, now: () => clock.t,
  });
  sales.useQueue({});
  const pass = async (corporationID) => {
    const orders = await sales.tradeOrders(corporationID);
    await board.refresh(corporationID, [GOOD]);
    return orders;
  };
  const visit = (corporationID, memberID) => sales.tradeStart(corporationID, { orderID: `trade:${HQ_STATION_ID}`, payload: { stationID: HQ_STATION_ID } }, { memberID });
  const lines = (corporationID) => {
    const read = repo.read("playerCorpPlanning", `/sales/${corporationID}`);
    return Object.values((read.success && read.data) || {}).flatMap((sale) => sale.lines || []);
  };
  return { sales, repo, sight, board, books, ceo, items, put, calls, market, clock, pass, visit, lines };
}

test("corp selling: each corp's goods stop at its own unit cost and stance; the stop is the corp's, whoever put the goods there and whoever is CEO now", async () => {
  const w = sellingCorps({ bid: 1_000, holdLine: 5_000 });
  // Two real players' goods in the one corp's trade division, and another corp's.
  w.put(801, CORP_ID, 10);
  w.put(802, CORP_ID, 5);
  w.put(803, OTHER_CORP_ID, 10);
  const deliver = (corporationID, key, unitCost, quantity) => w.sales.sellProducts({ corporationID, key, typeID: GOOD, quantity, unitCost, stacks: [...w.items.values()] });
  await deliver(CORP_ID, "job:1", 980, 15);
  await deliver(OTHER_CORP_ID, "job:1", 1_200, 10);
  assert.equal((await w.pass(CORP_ID)).length, 1, "980 is covered by 1,000, the 5,000 hold line aside");
  assert.equal((await w.pass(OTHER_CORP_ID)).length, 0, "the other corp's cost 1,200: held");
  assert.deepEqual(w.sales.saleStop(CORP_ID, GOOD, { unitCost: 980, units: 1 }).cost, 980, "one corp's cost never blends into the other's");
  // A plain member may not set the stance; the CEO's Cautious holds both players' goods at 1,029.
  assert.equal(w.sales.setStance({ corporationID: CORP_ID, characterID: MEMBER_ID, stance: "cautious" }).success, false);
  assert.equal(w.sales.setStance({ corporationID: CORP_ID, characterID: CEO_ID, stance: "cautious" }).success, true);
  assert.equal((await w.pass(CORP_ID)).length, 0);
  assert.deepEqual([...new Set(w.sales.blockedOf(CORP_ID)[0].items.map((item) => item.itemID))].sort(), [801, 802]);
  assert.equal(w.sales.saleStop(OTHER_CORP_ID, GOOD, { unitCost: 980, units: 1 }).margin, 1, "the other corp's stance is its own");
  // The CEO leaves for the other corp: the corporation's CEO now decides, and the goods' cost stays the corp's.
  w.ceo[CORP_ID] = MEMBER_ID;
  assert.equal(w.sales.setStance({ corporationID: CORP_ID, characterID: CEO_ID, stance: "steady" }).success, false, "no longer its CEO");
  assert.equal(w.sales.setStance({ corporationID: CORP_ID, characterID: MEMBER_ID, stance: "steady" }).success, true);
  assert.equal((await w.pass(CORP_ID)).length, 1);
  assert.equal(w.sales.costOf(CORP_ID, GOOD), 980);
  await w.visit(CORP_ID, 9_000_051);
  assert.deepEqual(w.calls.sells.map((sell) => sell.corporationID), [CORP_ID, CORP_ID], "only this corp's stacks");
  assert.equal(w.items.get(803).quantity, 10);
});

test("corp selling: a pause and a no-buyer mark are one corp's own; another corp's lines for the same type wait and sell as theirs", async () => {
  const w = sellingCorps();
  w.put(811, CORP_ID, 10);
  w.put(812, OTHER_CORP_ID, 10);
  for (const [corporationID, key] of [[CORP_ID, "job:1"], [OTHER_CORP_ID, "job:1"]]) {
    await w.sales.sellProducts({ corporationID, key, typeID: GOOD, quantity: 10, unitCost: 900, stacks: [...w.items.values()] });
  }
  // The first corp's sale fails: its line pauses; the other corp's sells at the same moment.
  w.market.sellsNothing.add(CORP_ID);
  await w.pass(CORP_ID);
  await w.visit(CORP_ID, 9_000_051);
  assert.ok(w.lines(CORP_ID)[0].retryAtMs > SELL_T0);
  assert.equal((await w.pass(OTHER_CORP_ID)).length, 1);
  await w.visit(OTHER_CORP_ID, 9_000_052);
  assert.deepEqual(w.lines(OTHER_CORP_ID), [], "sold");
  // Both corps have seen the region; the first corp's goods find nobody, the other's still a bid elsewhere it has seen.
  w.market.bids = { [CORP_ID]: 0, [OTHER_CORP_ID]: 0 };
  w.sight.see(CORP_ID, REGION_HOME);
  w.sight.see(OTHER_CORP_ID, REGION_HOME);
  w.sight.see(OTHER_CORP_ID, REGION_AWAY);
  w.books[`${REGION_AWAY}:${GOOD}`] = [{ price: 700, quantity: 5, stationID: 60000031 }];
  w.put(813, OTHER_CORP_ID, 4);
  w.clock.t += 31 * 60_000;
  for (let pass = 0; pass < 3; pass += 1) {
    await w.pass(CORP_ID);
    await w.pass(OTHER_CORP_ID);
  }
  assert.deepEqual(w.lines(CORP_ID), [], "kept as no buyer in the one corp");
  assert.deepEqual(w.lines(OTHER_CORP_ID).map((line) => line.itemID), [813], "a line still waits in the other");
  assert.equal(w.repo.read("playerCorpPlanning", `/salesNoBuyer/${OTHER_CORP_ID}`).success, false, "with no mark of its own");
  assert.match(w.sales.blockedOf(CORP_ID)[0].text, /^No buyer for/);
  assert.equal(w.items.get(811).quantity, 10, "the goods stay");
});

test("regional sales: a pilot is weighed for a corp's run by its own tax and that corp's lines only", () => {
  const { createSaleRuns } = require("../src/_secondary/playerCorporations/market/saleRuns");
  const SALE_AT = 60000013;
  // The same goods at 900 net cost; the bid 1,000, tagged at 4%.
  const tagged = (itemID, costNet) => ({ saleKey: "s", itemID, typeID: GOOD, quantity: 100, fromStationID: HQ_STATION_ID, flagID: TRADE_FLAG, urgent: false,
    run: { stationID: SALE_AT, regionID: REGION_AWAY, bid: 1_000, gross: 1_000, haul: 0, taxRate: 0.04, net: 960, homeNet: 0, holdGross: 0, costNet, unitVolume: 1, bidQuantity: 0 } });
  const lines = { [CORP_ID]: [tagged(821, 950)], [OTHER_CORP_ID]: [tagged(822, 900)] };
  const runs = createSaleRuns({
    sales: { runLines: (corporationID) => lines[corporationID] || [], handOff: () => true },
    goods: { take: () => null, memberStacks: () => [], quantityOf: () => 0, ownerOf: () => 0, move: () => null, sell: () => null, handBack: () => null },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    workTrips: { start: () => ({ success: true }), has: () => false, handle: () => {} },
    cargoOf: () => 1_000, jumpsBetween: () => 5, hqStationOf: () => HQ_STATION_ID,
    taxRate: () => 0.08, minGain: 0, repo: memoryRepo(),
  });
  const order = { orderID: `salerun:${SALE_AT}`, payload: { stationID: SALE_AT } };
  // A mover at 8%: no use to the corp whose goods cost 950, and a fit for the one it joins.
  const mover = { memberID: 9_000_053, career: "industrialist", sub: "trader" };
  assert.match(runs.fit(CORP_ID, order, mover).blocked, /8% sales tax leaves no profit/);
  assert.ok(Number.isFinite(runs.fit(OTHER_CORP_ID, order, mover).cost));
});

test("corp selling: who could fly a run, how long a line waited for one and what it costs are one corp's own; a pilot who changes corp counts for the corp it is in now", async () => {
  const { RUN_WAIT_MS } = require("../src/_secondary/playerCorporations/jobs/surplusSales");
  const { createSaleRuns } = require("../src/_secondary/playerCorporations/market/saleRuns");
  const w = sellingCorps({ bid: 1_000 });
  const PILOT = 9_000_061;
  // The one pilot who could sell at 960 net flies for the first corp.
  const corpOf = new Map([[PILOT, CORP_ID]]);
  const runs = createSaleRuns({
    sales: w.sales,
    goods: { take: () => null, memberStacks: () => [], quantityOf: () => 0, ownerOf: () => 0, move: () => null, sell: () => null, handBack: () => null },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    workTrips: { start: () => ({ success: true }), has: () => false, handle: () => {} },
    members: (corporationID) => [...corpOf].filter(([, corpID]) => corpID === corporationID).map(([memberID]) => ({ memberID, career: "industrialist", sub: "trader" })),
    cargoOf: () => 1_000, jumpsBetween: () => 5, hqStationOf: () => HQ_STATION_ID, taxRate: () => 0.04, minGain: 0, repo: memoryRepo(), now: () => w.clock.t,
  });
  // Another region bids 1,200 for what home buys at 1,000.
  const route = { choose: (corporationID, request) => ({ home: false, stationID: 60000013, regionID: REGION_AWAY, jumps: 5, bid: 1_200, gross: 1_200, haulCost: 0, taxRate: 0.04, net: 1_152, bidQuantity: 0, unitVolume: 1, asked: request }) };
  w.sales.useSaleRuns({ route, minGain: 0, flyable: (corporationID, lines) => runs.flyable(corporationID, lines), carriedUnits: () => 0 });
  // Two real players' stacks in the first corp, one in the other.
  w.put(831, CORP_ID, 10);
  w.put(832, CORP_ID, 5);
  w.put(833, OTHER_CORP_ID, 10);
  const deliver = (corporationID, quantity, unitCost) => w.sales.sellProducts({ corporationID, key: "job:1", typeID: GOOD, quantity, unitCost, stacks: [...w.items.values()] });
  await deliver(CORP_ID, 15, 900);
  await deliver(OTHER_CORP_ID, 10, 900);
  const pass = async (corporationID) => {
    const orders = await w.pass(corporationID);
    return { home: orders.length, tagged: w.sales.runLines(corporationID).map((line) => line.itemID) };
  };
  assert.deepEqual(await pass(CORP_ID), { home: 0, tagged: [831, 832] }, "both players' goods wait for its pilot");
  assert.deepEqual(await pass(OTHER_CORP_ID), { home: 1, tagged: [] }, "the other corp has nobody: its goods sell at home");
  // The pilot moves to the other corp; a minute on each corp reads its own people.
  corpOf.set(PILOT, OTHER_CORP_ID);
  w.clock.t += 61_000;
  assert.deepEqual(await pass(CORP_ID), { home: 1, tagged: [] });
  assert.deepEqual(await pass(OTHER_CORP_ID), { home: 0, tagged: [833] });
  // The first corp's clock ran before the second's: one corp's wait never ends the other's.
  corpOf.set(9_000_062, CORP_ID);
  w.clock.t += RUN_WAIT_MS - 61_000;
  assert.deepEqual(await pass(CORP_ID), { home: 1, tagged: [831, 832] }, "two hours since its goods first waited: home too");
  assert.deepEqual(await pass(OTHER_CORP_ID), { home: 0, tagged: [833] }, "a minute short of two");
  const key = `${GOOD}:${HQ_STATION_ID}`;
  const waits = (corporationID) => { const row = w.repo.read("playerCorpPlanning", `/saleRunWait/${corporationID}`); return Object.keys((row.success && row.data) || {}); };
  assert.deepEqual([waits(CORP_ID), waits(OTHER_CORP_ID)], [[key], [key]], "one wait a corp, whoever's stacks they are");
  // A run of the first corp sells some of the type: its wait ends, the other corp's goes on.
  w.sales.runSold(CORP_ID, { typeID: GOOD, fromStationID: HQ_STATION_ID });
  assert.deepEqual([waits(CORP_ID), waits(OTHER_CORP_ID)], [[], [key]]);
  // What a run of one corp sold comes off that corp's cost.
  assert.equal(w.sales.takeCost(CORP_ID, { key: "r1:0:sold", typeID: GOOD, quantity: 5 }), true);
  const units = (corporationID) => w.repo.read("playerCorpPlanning", `/saleCost/${corporationID}`).data[GOOD].units;
  assert.deepEqual([units(CORP_ID), units(OTHER_CORP_ID)], [10, 10]);
});

// ---- paid PI colonies ----

const piWorld = require("./helpers/playerCorp/piPickupWorld");
const { createPlanetPicker } = require("../src/_secondary/playerCorporations/pi/planetPicker");
const { createPiRates } = require("../src/_secondary/playerCorporations/pi/piRates");

test("PI colonies: in a corp of two real players an NPC pilot's paid colony stays whatever its area; a pilot who changes corp loses only the old corp's, another corp's and another pilot's never change", () => {
  const w = piWorld.world();
  const rates = createPiRates({ eveJs: w.eveJs });
  const picker = createPlanetPicker({ eveJs: w.eveJs, rates, colonies: w.colonies, repo: w.repo, table: piWorld.TABLE, now: () => w.clock.now });
  // NPC corp members (synthetic pilot IDs).
  const NPC_A = 9000101;
  const NPC_B = 9000102;
  const NPC_C = 9000103;
  const pilotRow = (characterID, systems = [{ systemID: piWorld.SYSTEM, jumps: 0 }]) => ({ characterID, name: "Pilot", ccLevel: 5, planetCount: 1, systems });
  const roster = { [CORP_ID]: [CEO_ID, MEMBER_ID, NPC_A, NPC_C], [OTHER_CORP_ID]: [NPC_B] };
  const pass = (corporationID, pilots) => picker.pick({ corporationID, pilots, members: roster[corporationID], targets: [] });
  pass(CORP_ID, [pilotRow(NPC_A), pilotRow(NPC_C)]);
  pass(OTHER_CORP_ID, [pilotRow(NPC_B)]);
  const pay = (corporationID) => w.colonies.list(corporationID).forEach((record) => w.repo.write(piWorld.TABLE, `/piColonies/${corporationID}/${record.characterID}/${record.planetID}`,
    { ...record, setupPaid: true, setupPaidAt: w.clock.now, lastPickupAt: w.clock.now }));
  pay(CORP_ID);
  pay(OTHER_CORP_ID);
  const owners = (corporationID) => w.colonies.list(corporationID).map((record) => record.characterID);
  const AWAY = [{ systemID: piWorld.BASE_SYSTEM, jumps: 0 }];
  pass(CORP_ID, [pilotRow(NPC_A, AWAY), pilotRow(NPC_C)]);
  assert.deepEqual([owners(CORP_ID), owners(OTHER_CORP_ID)], [[NPC_A, NPC_C], [NPC_B]], "one pilot's area is its own");
  // A real player who leaves changes nothing.
  roster[CORP_ID] = roster[CORP_ID].filter((id) => id !== MEMBER_ID);
  pass(CORP_ID, [pilotRow(NPC_A), pilotRow(NPC_C)]);
  assert.deepEqual(owners(CORP_ID), [NPC_A, NPC_C]);
  // NPC_A moves to the other corp: gone from the first, set up afresh (unpaid) in the second.
  roster[CORP_ID] = roster[CORP_ID].filter((id) => id !== NPC_A);
  roster[OTHER_CORP_ID] = [NPC_B, NPC_A];
  assert.deepEqual(pass(CORP_ID, [pilotRow(NPC_C)]).dropped.map((entry) => [entry.characterID, entry.reason]), [[NPC_A, "left the corp"]]);
  pass(OTHER_CORP_ID, [pilotRow(NPC_A), pilotRow(NPC_B)]);
  assert.deepEqual([owners(CORP_ID), w.colonies.list(OTHER_CORP_ID).map((record) => [record.characterID, record.setupPaid])],
    [[NPC_C], [[NPC_A, false], [NPC_B, true]].sort((a, b) => a[0] - b[0])]);
});

// ---- member debt (corp economy step 3a, 2026-11-21) ----

const { createMemberPurchases, debtView, setActivePurchases } = require("../src/_secondary/playerCorporations/playerCorpPurchases");
const { withPlans } = require("../src/_secondary/playerCorporations/planner/planningRuntime");

// NPC members from the corp block, a My Crew pilot from the crew block.
const NPC_A = 2129000110;
const NPC_B = 2129000111;
const NPC_OTHER = 2129000112;
const CREW_PILOT = 2125000001;

function debtCorp() {
  const corp = buildCorp();
  for (const [characterID, corporationID] of [[NPC_A, CORP_ID], [NPC_B, CORP_ID], [NPC_OTHER, OTHER_CORP_ID]]) {
    corp.store.saveMember({ characterID, corporationID, state: "active", hangar: [] });
  }
  const deferred = [];
  const wallets = createMemberWallets({ store: corp.store, defer: (fn) => deferred.push(fn) });
  const master = { [CORP_ID]: 0, [OTHER_CORP_ID]: 0 };
  const seen = new Set();
  const credits = [];
  const corpWallet = {
    adjust: async (corporationID, division, delta, options, metadata) => {
      credits.push({ corporationID, delta, commandID: metadata.commandID });
      if (!seen.has(metadata.commandID)) {
        seen.add(metadata.commandID);
        master[corporationID] += delta;
      }
      return { success: true };
    },
  };
  const prices = { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * 1_000_000, 0), unpriced: 0 }) };
  // Debt reads counted (the window's poll cost), for purchases and the views.
  const debtReads = { count: 0 };
  const counted = { ...wallets, debtOf: (id) => { debtReads.count += 1; return wallets.debtOf(id); } };
  const purchases = createMemberPurchases({ store: corp.store, wallets: counted, corpWallet, prices });
  wallets.setCollector((characterID) => purchases.collect(characterID));
  const drain = async () => {
    while (deferred.length) await deferred.shift()();
  };
  const order = (kind) => ({ kind, rungID: "combat_1", hullTypeID: 603, hullName: "Merlin", placedAtMs: 1000 });
  const kit = { typeID: 603, contents: [[3001, 4]] }; // 5 M at cost
  // Corp totals as the window reads them (describeCorporation through withPlans).
  // Its member views carry each active member's debt view, as the member
  // service's describeMember builds them.
  const service = {
    ...corp.service,
    describeCorporation: (request) => {
      const described = corp.service.describeCorporation(request);
      if (!described.success) return described;
      const members = corp.store.listMembers({ corporationID: request.corporationID })
        .filter((member) => member.state === "active")
        .map((member) => ({ characterID: member.characterID, debt: debtView(counted.debtOf(member.characterID), member.corporationID) }));
      return { ...described, data: { ...described.data, members } };
    },
  };
  const read = (characterID, corporationID = CORP_ID) => {
    setActivePurchases(purchases);
    try {
      return withPlans(service, { describe: () => null }).describeCorporation({ characterID, corporationID }).data.memberDebt;
    } finally {
      setActivePurchases(null);
    }
  };
  return { ...corp, wallets, purchases, master, credits, drain, order, kit, read, debtReads };
}

test("member debt: one NPC member's purchase and repayment never change another's wallet or debt; both players read the same", async () => {
  const corp = debtCorp();
  corp.wallets.post({ characterID: NPC_B, key: "seed", amount: 2_000_000 });
  const before = corp.store.getWallet(NPC_B);
  assert.equal(corp.purchases.buyKit({ characterID: NPC_A, corporationID: CORP_ID }, corp.order("starter"), corp.kit).data.loan, 5_000_000);
  corp.wallets.post({ characterID: NPC_A, key: "job:1:wage", amount: 1_000_000, repay: true, corporationID: CORP_ID });
  await corp.drain();
  assert.deepEqual(corp.store.getWallet(NPC_B), before, "the other member's row is untouched");
  assert.equal(corp.wallets.debtOf(NPC_A).owed, 4_000_000);
  // Both real players read the same figures and corp total.
  const asCeo = corp.read(CEO_ID);
  assert.deepEqual(asCeo, corp.read(MEMBER_ID));
  assert.deepEqual(asCeo, { owed: 4_000_000, members: 1, repaid7d: 1_000_000, writtenOff: 0, memberPay7d: 1_000_000 });
  assert.deepEqual(debtView(corp.wallets.debtOf(NPC_A), CORP_ID).owed, 4_000_000);
});

test("member debt: two members' wages at once each repay their own debt, and each batch is collected once", async () => {
  const corp = debtCorp();
  for (const id of [NPC_A, NPC_B]) corp.purchases.buyKit({ characterID: id, corporationID: CORP_ID }, corp.order("starter"), corp.kit);
  // LU's flat CEO wage (jobs/wages): 2 M a job, 10% corp tax.
  const { createWages } = require("../src/_secondary/playerCorporations/jobs/wages");
  const planningRows = {};
  const wages = createWages({
    getCorporationRecord: (id) => corp.corporations[id] || null,
    corpWallet: { getBalance: () => 1e9, adjust: async () => ({ success: true }) },
    wallets: corp.wallets,
    repo: { read: (table, path) => ({ success: true, data: planningRows[path] }), write: (table, path, value) => { planningRows[path] = value; return { success: true }; } },
  });
  assert.equal(wages.setWage({ corporationID: CORP_ID, characterID: CEO_ID, perJob: 2_000_000 }).success, true);
  const paid = await Promise.all([NPC_A, NPC_B].map((id, index) => wages.pay({ corporationID: CORP_ID, characterID: id, key: `job:${index}`, what: "building A" })));
  assert.ok(paid.every((result) => result.data.repaid === 1_800_000), JSON.stringify(paid));
  assert.equal(corp.wallets.debtOf(NPC_A).owed, 5_000_000 - paid[0].data.repaid);
  assert.equal(corp.wallets.debtOf(NPC_B).owed, 5_000_000 - paid[1].data.repaid);
  await corp.drain();
  await Promise.all([corp.purchases.collect(NPC_A), corp.purchases.collect(NPC_B)]);
  assert.equal(corp.credits.length, 2, "one batch per member");
  assert.equal(new Set(corp.credits.map((entry) => entry.commandID)).size, 2);
  assert.equal(corp.master[CORP_ID], paid[0].data.repaid + paid[1].data.repaid);
});

test("member debt: a player who changes corp reads the new corp's debts only; the old corp's total stays", () => {
  const corp = debtCorp();
  corp.purchases.buyKit({ characterID: NPC_A, corporationID: CORP_ID }, corp.order("starter"), corp.kit);
  corp.purchases.buyKit({ characterID: NPC_OTHER, corporationID: OTHER_CORP_ID }, corp.order("starter"), { typeID: 603, contents: [] });
  const oldTotal = corp.read(MEMBER_ID);
  // The member leaves for the other corp.
  const other = corp.read(MEMBER_ID, OTHER_CORP_ID);
  assert.deepEqual([other.owed, other.members], [1_000_000, 1]);
  assert.deepEqual(corp.read(CEO_ID), oldTotal, "the old corp's total unchanged");
  assert.equal(oldTotal.owed, 5_000_000);
});

test("member debt: a kicked member's debt is left out of the totals; real players and My Crew pilots are never charged", () => {
  const corp = debtCorp();
  corp.purchases.buyKit({ characterID: NPC_B, corporationID: CORP_ID }, corp.order("starter"), corp.kit);
  corp.store.saveMember({ ...corp.store.getMember(NPC_B), state: "departed" });
  assert.equal(corp.read(CEO_ID).owed, 0);
  assert.equal(corp.wallets.debtOf(NPC_B).owed, 5_000_000, "kept on its row, ignored (E12)");
  for (const characterID of [CEO_ID, MEMBER_ID, CREW_PILOT]) {
    assert.equal(corp.purchases.buyKit({ characterID, corporationID: CORP_ID }, corp.order("starter"), corp.kit), null, String(characterID));
    assert.equal(corp.store.getWallet(characterID), null, String(characterID));
  }
  // Another corp's member is not charged by this corp.
  assert.equal(corp.purchases.buyKit({ characterID: NPC_OTHER, corporationID: CORP_ID }, corp.order("starter"), corp.kit), null);
});

// ---- backup ship (corp economy step 3b, 2026-11-21) ----

const { createMemberShips, HULL_SOURCE_ISSUED: ISSUED } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");

test("backup ship: one NPC member's upgrade, backup and loss never change another member's hangar in a corp of two real players", async () => {
  const corp = debtCorp();
  const ladder = [
    { index: 0, rungID: "combat_1", label: "Combat 1", hullTypeID: 603, hullName: "Merlin", requirements: [], fit: { fittingID: 7 }, closed: null, modules: [], charges: [] },
    { index: 1, rungID: "combat_2", label: "Combat 2", hullTypeID: 621, hullName: "Caracal", requirements: [], fit: { fittingID: 8 }, closed: null, modules: [], charges: [] },
  ];
  const merlin = (characterID, itemID) => ({ characterID, corporationID: CORP_ID, careerRole: "combat", state: "active",
    homeStationID: HQ_STATION_ID, homeSystemID: HQ_SYSTEM_ID, nextHullSerial: 2, activeHullID: `${characterID}-1`,
    hangar: [{ hullID: `${characterID}-1`, typeID: 603, name: "Merlin", source: ISSUED, itemID, rungID: "combat_1", acquiredAtMs: 1 }] });
  corp.store.saveMember(merlin(NPC_A, 11));
  corp.store.saveMember(merlin(NPC_B, 21));
  const returned = [];
  let nextItemID = 100;
  const ships = createMemberShips({
    store: corp.store,
    ladders: { getLadder: () => ladder, listCareers: () => ["combat"] },
    training: { requirementsMet: () => true, itemRequirements: () => [] },
    wallets: corp.wallets,
    home: { resolve: () => ({ corporationID: CORP_ID, stationID: HQ_STATION_ID, solarSystemID: HQ_SYSTEM_ID }),
      destroyIssuedHull: () => ({ success: true }), returnHull: () => ({ success: true }), moveIssuedHull: () => ({ success: true }) },
    projectSkills: () => ({}),
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: true, status: "ready" }),
    takeKit: async (row, order) => ({ success: true, data: { itemID: (nextItemID += 1), typeID: order.hullTypeID, name: order.hullName, contents: [] } }),
    returnShip: async (row, hull) => {
      returned.push([row.characterID, hull.itemID]);
      return { success: true };
    },
    purchases: () => corp.purchases,
    now: () => 5_000,
    setTimer: () => null,
    clearTimer: () => {},
  });
  const hangarOf = (id) => corp.store.getMember(id).hangar.map((hull) => hull.itemID);
  const before = JSON.stringify(corp.store.getMember(NPC_B));
  await ships.reviewShip(NPC_A);
  assert.deepEqual(hangarOf(NPC_A), [11, 101], "A keeps its Merlin as the backup");
  assert.equal(JSON.stringify(corp.store.getMember(NPC_B)), before, "B's row is untouched");
  // A loses its Caracal and flies its backup; B is untouched still.
  assert.equal(ships.recordLoss(corp.store.getMember(NPC_A), { solarSystemID: HQ_SYSTEM_ID }).success, true);
  ships.processDue(1e12);
  assert.equal(corp.store.getMember(NPC_A).activeHullID, `${NPC_A}-1`);
  assert.equal(JSON.stringify(corp.store.getMember(NPC_B)), before);
  // B's own upgrade keeps B's Merlin, never A's.
  await ships.reviewShip(NPC_B);
  assert.deepEqual(hangarOf(NPC_B), [21, 102]);
  assert.deepEqual(hangarOf(NPC_A), [11], "A's backup stays A's");
  assert.deepEqual(returned, [], "no backup went back, and none to another member");
  assert.deepEqual(ships.describe(corp.store.getMember(NPC_B)).hangar.filter((hull) => hull.backup).map((hull) => hull.itemID), [21]);
  // Each member paid for its own upgrade only.
  assert.equal(corp.wallets.debtOf(NPC_A).bought.length, 1);
  assert.equal(corp.wallets.debtOf(NPC_B).bought.length, 1);
});

const { createKitTaker } = require("../src/_secondary/playerCorporations/ships/kitTaker");

test("backup ship: an NPC member's upgrades, backup, loss and a stale row never touch a real player's or a My Crew pilot's ship", async () => {
  const corp = debtCorp();
  const ladder = [603, 621, 11993].map((hullTypeID, index) => ({ index, rungID: `combat_${index + 1}`, label: `Combat ${index + 1}`,
    hullTypeID, hullName: ["Merlin", "Caracal", "Cerberus"][index], requirements: [[3330, index]], fit: { fittingID: 7 + index },
    closed: null, modules: [], charges: [] }));
  const skill = { level: 1 };
  // One item world: the CEO's and the other real player's ships, a My Crew
  // pilot's, and the NPC member's Merlin, all docked at the HQ station.
  const items = new Map();
  const put = (itemID, ownerID, typeID, locationID = HQ_STATION_ID, flagID = 4) => items.set(itemID, { itemID, ownerID, typeID, locationID, flagID, singleton: 1, categoryID: 6 });
  put(501, CEO_ID, 621);
  put(502, MEMBER_ID, 603);
  put(503, CREW_PILOT, 603);
  put(510, CEO_ID, 3001, 501, 27); // fitted to the CEO's ship
  put(11, NPC_A, 603);
  const others = () => JSON.stringify([501, 502, 503, 510].map((id) => items.get(id)));
  const untouched = others();
  const office = { officeID: 264, stationID: HQ_STATION_ID };
  const taker = createKitTaker({
    // An NPC member's stand-in session is not needed here: its ships go back by owner transfer.
    standIn: { rolesFor: () => 1n, sessionFor: () => ({ success: false, errorMsg: "STANDIN_NOT_A_MEMBER" }) },
    services: () => ({ lookup: () => null }),
    itemStore: () => ({
      findItemById: (id) => items.get(id) || null,
      listContainerItems: (ownerID, locationID) => [...items.values()].filter((item) => item.locationID === locationID && (ownerID === null || item.ownerID === ownerID)),
      transferItemToOwnerLocation: (id, ownerID, locationID, flagID) => {
        Object.assign(items.get(id), { ownerID, locationID, flagID });
        return { success: true };
      },
    }),
    getHubOffice: () => office,
    getOffices: () => [office],
    getOfficeAt: (corporationID, stationID) => (stationID === HQ_STATION_ID ? office : null),
    getRung: () => ladder[0],
    getFitting: () => null,
    assetsFlag: () => 117,
  });
  corp.store.saveMember({ characterID: NPC_A, corporationID: CORP_ID, careerRole: "combat", state: "active",
    homeStationID: HQ_STATION_ID, homeSystemID: HQ_SYSTEM_ID, nextHullSerial: 2, activeHullID: `${NPC_A}-1`,
    hangar: [{ hullID: `${NPC_A}-1`, typeID: 603, name: "Merlin", source: ISSUED, itemID: 11, rungID: "combat_1", acquiredAtMs: 1 }] });
  let nextItemID = 100;
  const returned = [];
  const ships = createMemberShips({
    store: corp.store,
    ladders: { getLadder: () => ladder, listCareers: () => ["combat"] },
    training: { requirementsMet: (skills, requirements) => requirements.every(([, level]) => level <= skill.level), itemRequirements: () => [] },
    wallets: corp.wallets,
    home: { resolve: () => ({ corporationID: CORP_ID, stationID: HQ_STATION_ID, solarSystemID: HQ_SYSTEM_ID, office }),
      destroyIssuedHull: (ownerID, itemID) => ({ success: items.delete(itemID) }), returnHull: () => ({ success: true }), moveIssuedHull: () => ({ success: true }) },
    projectSkills: () => ({}),
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: true, status: "ready" }),
    takeKit: async (row, order) => {
      nextItemID += 1;
      put(nextItemID, row.characterID, order.hullTypeID);
      return { success: true, data: { itemID: nextItemID, typeID: order.hullTypeID, name: order.hullName, contents: [] } };
    },
    returnShip: async (row, hull) => {
      returned.push(hull.itemID);
      return taker.returnShip(row, hull);
    },
    shipStands: taker.shipStands,
    purchases: () => corp.purchases,
    now: () => 5_000,
    setTimer: () => null,
    clearTimer: () => {},
  });
  const hangarOf = () => corp.store.getMember(NPC_A).hangar.map((hull) => hull.itemID);
  // Upgrade: the Merlin is kept as the backup.
  await ships.reviewShip(NPC_A);
  assert.deepEqual(hangarOf(), [11, 101]);
  // Loss: the Caracal is gone, the Merlin flies; another Caracal comes.
  assert.equal(ships.recordLoss(corp.store.getMember(NPC_A), { solarSystemID: HQ_SYSTEM_ID }).success, true);
  ships.processDue(1e12);
  assert.equal(corp.store.getMember(NPC_A).activeHullID, `${NPC_A}-1`);
  await ships.reviewShip(NPC_A);
  assert.deepEqual(hangarOf(), [11, 102]);
  assert.equal(others(), untouched);
  // A stale row lists the other players' and the crew pilot's ships as its own:
  // the next upgrade drops them, never gives them back, and returns its own Merlin.
  const row = corp.store.getMember(NPC_A);
  corp.store.saveMember({ ...row, nextHullSerial: 9, hangar: [
    ...row.hangar,
    ...[501, 502, 503].map((itemID, index) => ({ hullID: `${NPC_A}-${6 + index}`, typeID: items.get(itemID).typeID, name: "Ship",
      source: ISSUED, itemID, rungID: itemID === 501 ? "combat_2" : "combat_1", acquiredAtMs: 2 })),
  ] });
  skill.level = 2;
  await ships.reviewShip(NPC_A);
  assert.deepEqual(hangarOf(), [102, 103], "Caracal kept as the backup, Cerberus flown");
  assert.deepEqual(returned, [11], "only its own Merlin was handed back");
  assert.deepEqual([items.get(11).ownerID, items.get(11).locationID], [CORP_ID, 264]);
  // Called on them anyway, returnShip moves nothing.
  for (const itemID of [501, 502, 503]) {
    assert.equal((await taker.returnShip(corp.store.getMember(NPC_A), { itemID, source: ISSUED })).data.gone, true);
  }
  assert.equal(others(), untouched, "no real player's or crew pilot's ship moved");
  assert.equal(corp.store.getWallet(CEO_ID), null);
  assert.equal(corp.store.getWallet(CREW_PILOT), null);
});

// ---- supplies bought by members (corp economy step 3c, 2026-11-21) ----

// Fight draws are not charged (plan decision 4: profit-share ops already take the ammo off the gross); window draws are.
test("supplies: each NPC member pays only its own window loads; real players, a My Crew pilot and fleet op draws are never charged", async () => {
  const { createAmmoUse } = require("../src/_secondary/playerCorporations/jobs/ammoUse");
  const corp = debtCorp();
  const MISSILE = 209;
  const rung = { hullTypeID: 602, fit: { name: "[Auto Corp] Kestrel" }, modules: [{ typeID: 499, quantity: 4 }],
    charges: [{ typeID: MISSILE, moduleTypeIDs: [499], quantityPerModule: 10 }] };
  const items = new Map([[71, { itemID: 71, typeID: MISSILE, ownerID: CORP_ID, quantity: 1000 }]]);
  const receipts = new Set();
  const rows = {};
  const ammo = createAmmoUse({
    rungOf: () => rung,
    listConsumableStacks: () => [...items.values()].filter((item) => item.quantity > 0),
    itemStore: () => ({
      consumeInventoryItemQuantityIdempotent: (itemID, quantity, { receiptKey }) => {
        if (!receipts.has(receiptKey)) {
          items.get(itemID).quantity -= quantity;
          receipts.add(receiptKey);
        }
        return { success: true };
      },
    }),
    onDrawn: (corporationID, key, characterID, lines) => {
      const bought = corp.purchases.buySupplies({ characterID, corporationID, key, lines });
      return !bought || bought.success === true;
    },
    repo: {
      read: (table, path) => (rows[path] !== undefined ? { success: true, data: rows[path] } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null }),
      write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
      remove: (table, path) => { delete rows[path]; return { success: true }; },
    },
    table: "t",
    now: () => 1e12,
  });
  corp.wallets.post({ characterID: NPC_A, key: "seed", amount: 25_000 });
  const attendee = (characterID) => ({ characterID, shipTypeID: 602, member: corp.store.getMember(characterID) });
  const fight = { corporationID: CORP_ID, opID: `${CORP_ID}-1`, unit: "chunk:1", atMs: 1e12,
    attendees: [attendee(NPC_A), attendee(NPC_B), attendee(CEO_ID), attendee(MEMBER_ID), attendee(CREW_PILOT), attendee(NPC_OTHER)] };
  const realRows = [CEO_ID, MEMBER_ID, CREW_PILOT].map((id) => corp.store.getWallet(id));
  const otherBefore = JSON.stringify(corp.store.getWallet(NPC_OTHER));
  // Each load is 4 x 10 = 40 units, 1 M each at these prices.
  ammo.onFight(fight);
  ammo.onFight(fight);
  assert.equal(corp.wallets.debtOf(NPC_A).supplies7d, 0, "a fleet op's draw is not charged");
  for (const { characterID, member } of fight.attendees) {
    ammo.onWindow({ corporationID: CORP_ID, characterID, key: `w:${characterID}:1`, activity: "ratting", shipTypeID: 602, windowEndMs: 1e12 }, member);
  }
  await corp.drain();
  await corp.purchases.sweep();
  const loadCost = 40 * 1_000_000;
  assert.equal(corp.wallets.debtOf(NPC_A).supplies7d, loadCost);
  assert.equal(corp.wallets.debtOf(NPC_B).supplies7d, loadCost);
  // A held 25,000 and pays it (spendable); the rest is its loan. B had nothing: all loan.
  assert.equal(corp.wallets.debtOf(NPC_A).owed, loadCost - 25_000);
  assert.equal(corp.wallets.getBalance(NPC_A), 0);
  assert.equal(corp.wallets.debtOf(NPC_B).owed, loadCost);
  assert.equal(corp.master[CORP_ID], 25_000, "A's wallet payment reached the corp once");
  assert.deepEqual([CEO_ID, MEMBER_ID, CREW_PILOT].map((id) => corp.store.getWallet(id)), realRows, "real players and the crew pilot are never charged");
  assert.equal(corp.store.getWallet(CEO_ID), null);
  assert.equal(corp.wallets.debtOf(NPC_OTHER).owed, 0, "an NPC member of another corp with this corp's op is not charged here");
  assert.equal(JSON.stringify(corp.store.getWallet(NPC_OTHER)), otherBefore);
});

test("supplies: several supply buys of one member are one batch and one corp credit at the sweep; a kit collects them promptly", async () => {
  const corp = debtCorp();
  corp.wallets.post({ characterID: NPC_A, key: "seed", amount: 10_000_000 });
  await corp.drain();
  const base = corp.credits.length;
  for (let i = 0; i < 4; i += 1) {
    corp.purchases.buySupplies({ characterID: NPC_A, corporationID: CORP_ID, key: `buy:ammo:${CORP_ID}:w${i}`, lines: [{ typeID: 1, quantity: 1 }] });
  }
  await corp.drain();
  assert.equal(corp.credits.length, base, "a supply buy starts no collect");
  assert.equal(corp.wallets.debtOf(NPC_A).pending.length, 4);
  await corp.purchases.sweep();
  assert.equal(corp.credits.length, base + 1, "one batch, one corp credit");
  assert.equal(corp.master[CORP_ID], 4_000_000);
  assert.equal(corp.wallets.debtOf(NPC_A).pending.length, 0);
  corp.purchases.buySupplies({ characterID: NPC_A, corporationID: CORP_ID, key: `buy:ammo:${CORP_ID}:w9`, lines: [{ typeID: 1, quantity: 1 }] });
  corp.purchases.buyKit({ characterID: NPC_A, corporationID: CORP_ID }, corp.order("starter"), corp.kit);
  await corp.drain();
  assert.equal(corp.credits.length, base + 2, "the kit's collect takes the supply entry along");
  assert.equal(corp.master[CORP_ID], 10_000_000);
});

test("member debt: the window's corp total is summed from the member views; no second pass over the wallet rows", async () => {
  const corp = debtCorp();
  corp.purchases.buyKit({ characterID: NPC_A, corporationID: CORP_ID }, corp.order("starter"), corp.kit);
  await corp.drain();
  const before = corp.debtReads.count;
  assert.equal(corp.read(CEO_ID).owed, 5_000_000);
  assert.equal(corp.debtReads.count - before, 2, "one debt read per active member, for its own view");
});
