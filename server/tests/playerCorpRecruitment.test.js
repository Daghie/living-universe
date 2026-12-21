"use strict";

// Player corporation recruitment: NPC pilots apply at a rate set by the corp's
// reputation; campaigns, join bonuses and the starter program tilt who applies;
// accepting pays the join bonus from a corp wallet division into the new
// member's wallet; and the CEO's Corporation Management skills cap the corp.
//
// Ported from the LU Corp test of the same name that #485 (Dynamic Corp)
// deleted: the behaviour below is kept by #485, so the old assertions are run
// against its modules. Changes for #485's design, nothing else:
// - career ladders are per corp (careers/corpLadders, built from the corp's
//   "[Auto Corp]" fits); recruitment and membership only need a ladder's
//   rungs for hull names, so a stub ladder with no rungs stands in;
// - the hauler career is merged into the industrialist's (weight 15+10=25),
//   so the targeted campaign and join bonus checks use the industrialist;
// - LU stock hulls (playerCorpHullSupply) are gone.
// Not ported:
// - "the starter program buys an accepted rookie the first hull of its
//   ladder": removed by design (#485: no starter hull is bought; the recruit
//   places a starter ship order and the corp builds it).
// - "a veteran who brings its own hull joins flying it": not portable without
//   a corp's [Auto Corp] fittings (which hull a member can fly comes from the
//   per-corp ladder); brought hulls are covered by playerCorpShipOrders.test.js.
// - the old file ran five tests twice (sweep/mail/CEO-seen/restart/history);
//   each runs once here.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();

const src = path.join(__dirname, "..", "src");
const pilotDirectory = require(path.join(src, "space/npc/ambientTraffic/livingUniversePilotDirectory"));
const projection = require(path.join(src, "services/corporation/corpReadOnlyEmployeeProjection"));
const doctrineAuthoring = require(path.join(src, "space/npc/governance/doctrineAuthoring"));
const skillTrainingMath = require(path.join(src, "services/skills/training/skillTrainingMath"));
const liveFittingState = require(path.join(src, "services/fitting/liveFittingState"));
const { DeadlineQueue } = require(path.join(src, "space/liveEvents/deadlineQueue"));
const { createPlayerCorpMemberStore } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberStore"));
const { createPlayerCorpMemberService } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
const { createSkillTraining } = require(path.join(src, "_secondary/playerCorporations/playerCorpTraining"));
const { createMemberWallets } = require(path.join(src, "_secondary/playerCorporations/playerCorpWallet"));
const { createReputation } = require(path.join(src, "_secondary/playerCorporations/playerCorpReputation"));
const {
  APPLICATION_TTL_MS,
  MAX_OPEN_APPLICATIONS,
  PULSE_MS,
  buildApplicantMail,
  createRecruitment,
} = require(path.join(src, "_secondary/playerCorporations/playerCorpRecruitment"));
const { executeCorpMemberCommand } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberCommand"));
const { replayingCorpWallet } = require("./helpers/playerCorp/replayingCorpWallet");

const SOURCE_ID = projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID;
const PLAYER_CORP_ID = 98_000_401;
const CEO_ID = 90_000_044;
const HQ_STATION_ID = 60_003_760;
const HQ_SYSTEM_ID = 30_000_142;
const OFFICE_ID = 77_000_011;
const CORP_MANAGEMENT = 3363;
const MEGACORP_MANAGEMENT = 3731;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const START_MS = Date.UTC(2026, 9, 1);
const GOLDEN_1X = { count: 34, hash: "abb52a3054c3" };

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
      return parent && key in parent
        ? { success: true, data: parent[key] }
        : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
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
  };
}

const quietChat = {
  syncSyntheticCorporationMembers() {},
  upsertSyntheticCorporationMembers() {},
  removeSyntheticPilotMembers() {},
};

// A corp wallet with divisions and a journal that, like the wallet authority
// process, answers a repeated command ID from its receipt.
function fakeCorpWallet(balances = {}) {
  const divisions = new Map(Object.entries(balances).map(([key, value]) => [Number(key), value]));
  const journal = [];
  const receipts = new Map();
  return {
    divisions,
    journal,
    adjustCalls: 0,
    getBalance(corporationID, division) {
      return divisions.get(Number(division)) || 0;
    },
    async adjust(corporationID, division, delta, options, metadata) {
      this.adjustCalls += 1;
      if (receipts.has(metadata.commandID)) return { ...receipts.get(metadata.commandID), duplicate: true };
      const balance = (divisions.get(division) || 0) + delta;
      if (balance < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      divisions.set(division, balance);
      journal.push({ corporationID, division, delta, description: options.description, ownerID2: options.ownerID2, commandID: metadata.commandID });
      const result = { success: true, data: { corporationID, accountKey: division, balance } };
      receipts.set(metadata.commandID, result);
      return result;
    },
  };
}

// #485: ladders are per corp and built from the corp's saved fittings; these
// tests need none of a ladder's rungs.
const STUB_LADDERS = Object.freeze({
  getLadder: () => [],
  isAvailable: () => true,
  listCareers: () => ["miner", "combat", "logistics", "explorer", "industrialist"],
  listHullDoctrines: () => [],
});
function ladders() {
  return STUB_LADDERS;
}

const STATIONS = new Map([
  [HQ_STATION_ID, { stationID: HQ_STATION_ID, solarSystemID: HQ_SYSTEM_ID, regionID: 10_000_002, stationName: "Jita IV - Moon 4" }],
]);

function buildWorld(options = {}) {
  const repo = options.repo || memoryRepo();
  const clock = options.clock || { ms: START_MS };
  const corp = {
    corporationID: PLAYER_CORP_ID,
    corporationName: "Ashen Veil Industries",
    tickerName: "ASHV",
    isNPC: false,
    stationID: HQ_STATION_ID,
    ceoID: CEO_ID,
    taxRate: 0.1,
    ...(options.corp || {}),
  };
  const ceoSkills = options.ceoSkills || { [CORP_MANAGEMENT]: 1 };
  const store = createPlayerCorpMemberStore({ repo });
  const getCorporationRecord = (corporationID) => {
    if (options.lookupBroken && options.lookupBroken.on) throw new Error("corporation lookup down");
    return corporationID === corp.corporationID ? { ...corp } : null;
  };
  const home = {
    resolve: () => ({
      corporationID: corp.corporationID,
      stationID: HQ_STATION_ID,
      solarSystemID: HQ_SYSTEM_ID,
      stationName: "Jita IV - Moon 4",
      office: options.office === false ? null : { officeID: OFFICE_ID },
    }),
    listHangarHulls: () => [],
    takeHull: () => ({ success: false }),
    returnHull: () => ({ success: false }),
    moveIssuedHull: () => ({ success: true }),
    destroyIssuedHull: () => ({ success: true }),
  };
  const typeName = (typeID) => doctrineAuthoring.itemNameByTypeID(typeID);
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory,
    chatRuntime: quietChat,
    getCorporationRecord,
    getStationByID: (id) => STATIONS.get(Number(id)) || null,
    sourceID: SOURCE_ID,
    ladders: ladders(),
    training: createSkillTraining({ skillTrainingMath, liveFittingState, typeName }),
    wallets: createMemberWallets({ store, now: () => clock.ms }),
    home,
    DeadlineQueue,
    typeName,
    setTimer: () => 1,
    clearTimer: () => {},
    now: () => clock.ms,
  });
  const corpWallet = options.corpWallet || fakeCorpWallet({ 1000: 500_000_000 });
  const recruitment = createRecruitment({
    store,
    // options.members: wraps the member service the recruitment sees (a failing addMember, say).
    members: options.members ? options.members(service) : service,
    ladders: ladders(),
    reputation: createReputation(),
    corpWallet,
    getCorporationRecord,
    getSolarSystemByID: (id) => (id === HQ_SYSTEM_ID ? { solarSystemID: id, security: 0.95 } : null),
    playerMemberCount: () => 1,
    skillLevel: (characterID, typeID) => (characterID === corp.ceoID ? ceoSkills[typeID] || 0 : 0),
    now: () => clock.ms,
    ...(options.recruitment || {}),
  });
  return { service, recruitment, store, repo, clock, corp, corpWallet, ceoSkills };
}

function describe(world) {
  const described = world.recruitment.describe({ corporationID: PLAYER_CORP_ID, characterID: CEO_ID });
  assert.equal(described.success, true, described.errorMsg);
  return described.data;
}

function ceo(extra = {}) {
  return { corporationID: PLAYER_CORP_ID, requestedByCharacterID: CEO_ID, ...extra };
}

// Every applicant seen over a span, read the way the Recruitment tab reads
// them: open applications are listed for 24 hours, so a look every 12 hours
// sees each one.
function watchApplicants(world, days) {
  const seen = new Map();
  for (let look = 0; look < days * 2; look += 1) {
    world.clock.ms += 12 * HOUR_MS;
    for (const application of describe(world).applications) seen.set(application.applicationID, application);
  }
  return [...seen.values()];
}

test.afterEach(() => {
  pilotDirectory.clear({ sourceID: SOURCE_ID });
});

test("reputation sums age, size, HQ security and tax, and later phases can register inputs", () => {
  const reputation = createReputation();
  assert.deepEqual(reputation.listInputs(), ["age", "size", "hqSecurity", "taxRate"]);
  const young = reputation.evaluate({ ageDays: 0, memberCount: 1, homeSecurity: 0.9, taxRate: 0.1 });
  // 25 base, +0 age, +4 size, +8 high-sec, -4 for 10% tax against 8%.
  assert.equal(young.score, 33);
  assert.equal(young.tier, "Known");
  assert.deepEqual(Object.fromEntries(young.factors.map((factor) => [factor.id, factor.points])),
    { age: 0, size: 4, hqSecurity: 8, taxRate: -4 });
  const established = reputation.evaluate({ ageDays: 60, memberCount: 15, homeSecurity: 0.9, taxRate: 0 });
  assert.equal(established.score, 25 + 15 + 16 + 8 + 10 - 1);
  const nullSec = reputation.evaluate({ ageDays: 0, memberCount: 0, homeSecurity: -0.4, taxRate: 0.5 });
  assert.equal(nullSec.score, 0, "a score never goes below zero");
  assert.equal(reputation.register({ id: "srpRecord", evaluate: () => ({ points: 5, detail: "SRP paid" }) }).success, true);
  assert.equal(reputation.evaluate({ ageDays: 0, memberCount: 1, homeSecurity: 0.9, taxRate: 0.1 }).score, 38);
});

test("a targeted industrialist campaign with an industrialist join bonus brings in mostly industrialists; accepting one pays the bonus", async (t) => {
  const world = buildWorld();
  const { recruitment, corpWallet, clock } = world;

  // Without programs industrialists are about one applicant in four
  // (#485: the hauler's weight 15 is merged into the industrialist's 10).
  const before = describe(world);
  assert.equal(before.careers.find((career) => career.role === "industrialist").share, 0.25);
  const baseline = watchApplicants(world, 7);
  const baselineIndustrialists = baseline.filter((entry) => entry.careerRole === "industrialist").length;
  assert.ok(baseline.length >= 10, `applicants arrive without programs (${baseline.length})`);
  // #485: the base share is 0.25 (was 0.15 against a 0.4 bound), so the
  // bound scales with it.
  assert.ok(baselineIndustrialists / baseline.length < 0.5, `few industrialists without programs (${baselineIndustrialists}/${baseline.length})`);

  assert.equal(recruitment.setJoinBonus(ceo({ careerRole: "industrialist", amount: 8_000_000 })).success, true);
  const campaign = await recruitment.startCampaign(ceo({ kind: "targeted", careerRole: "industrialist", days: 7 }));
  assert.equal(campaign.success, true, campaign.errorMsg);
  assert.equal(campaign.data.label, "Industrialists wanted");
  assert.equal(corpWallet.divisions.get(1000), 500_000_000 - 7 * 15_000_000, "the campaign is paid up front");
  // Live, the stock journal read "deposited cash into Item 0's account".
  const campaignLine = corpWallet.journal.at(-1);
  assert.equal(campaignLine.ownerID2, campaignLine.corporationID, "the corp pays itself, not owner 0");
  const tilted = describe(world);
  const industrialistShare = tilted.careers.find((career) => career.role === "industrialist").share;
  assert.ok(industrialistShare > 0.85, `the expected industrialist share is close to all (${industrialistShare})`);

  const campaignApplicants = watchApplicants(world, 7);
  const industrialists = campaignApplicants.filter((entry) => entry.careerRole === "industrialist");
  t.diagnostic(`industrialists: ${baselineIndustrialists}/${baseline.length} in 7 days without programs, ` +
    `${industrialists.length}/${campaignApplicants.length} in 7 days of the campaign and bonus (expected share ${industrialistShare})`);
  assert.ok(campaignApplicants.length >= 10, `applicants arrive during the campaign (${campaignApplicants.length})`);
  assert.ok(industrialists.length / campaignApplicants.length >= 0.75,
    `mostly industrialists during the campaign (${industrialists.length}/${campaignApplicants.length})`);

  // Accept an open industrialist who asks for something, but no more than the bonus.
  // Half of rookies ask nothing, so draw a few more days to be sure of one.
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const open =describe(world).applications.filter((entry) => entry.careerRole === "industrialist" && entry.meetsAsk && entry.ask > 0);
  assert.ok(open.length > 0, "an open industrialist applicant who asks for a bonus");
  const chosen = open[0];
  assert.ok(chosen.ask < 8_000_000, `the ask is under the offer (${chosen.ask})`);
  const balanceBefore = corpWallet.divisions.get(1000);
  const accepted = await recruitment.accept(ceo({ applicationID: chosen.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
  assert.equal(accepted.data.bonus, chosen.ask, "the applicant is paid its ask, not the whole offer");
  assert.equal(corpWallet.divisions.get(1000), balanceBefore - chosen.ask, "the ask left the corp wallet");
  const entry = corpWallet.journal.at(-1);
  assert.equal(entry.delta, -chosen.ask);
  assert.match(entry.description, /^Join bonus: .+ \(Industrialist\)$/);
  assert.equal(entry.ownerID2, chosen.characterID);

  const member = world.service.describeCorporation({ corporationID: PLAYER_CORP_ID, characterID: CEO_ID })
    .data.members.find((row) => row.characterID === chosen.characterID);
  assert.ok(member, "the applicant is a member, with the identity it applied with");
  assert.equal(member.name, chosen.name);
  assert.equal(member.careerRole, "industrialist");
  assert.equal(member.walletBalance, chosen.ask, "the bonus is the new member's savings");
  assert.equal(pilotDirectory.getPilotRecord(chosen.characterID).characterName, chosen.name);

  const after = describe(world);
  assert.equal(after.applications.some((row) => row.applicationID === chosen.applicationID), false);
  assert.equal(after.history[0].outcome, "accepted");
  assert.equal((await recruitment.accept(ceo({ applicationID: chosen.applicationID }))).errorMsg,
    "PLAYER_CORP_APPLICATION_NOT_FOUND", "an application is accepted once");
  void clock;
});

test("the cap from the CEO's Corporation Management refuses an applicant once the corp is full", async () => {
  const world = buildWorld({ ceoSkills: { [CORP_MANAGEMENT]: 1 } });
  const { recruitment, service, corpWallet } = world;
  assert.deepEqual(describe(world).cap, {
    limit: 20,
    members: 1,
    free: 19,
    full: false,
    skills: [
      { typeID: CORP_MANAGEMENT, name: "Corporation Management", level: 1, perLevel: 20 },
      { typeID: MEGACORP_MANAGEMENT, name: "Megacorp Management", level: 0, perLevel: 100 },
      { typeID: 3732, name: "Empire Control", level: 0, perLevel: 400 },
      { typeID: 12241, name: "Sovereignty", level: 0, perLevel: 2000 },
    ],
  });
  for (let index = 0; index < 19; index += 1) {
    assert.equal(service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner" }).success, true);
  }
  const full = describe(world).cap;
  assert.deepEqual([full.members, full.limit, full.free, full.full], [20, 20, 0, true]);

  const pulsed = recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 48 });
  assert.equal(pulsed.success, true, pulsed.errorMsg);
  const applicant = describe(world).applications.find((entry) => entry.meetsAsk);
  assert.ok(applicant, "someone applied who asks for nothing");
  const balance = corpWallet.divisions.get(1000);
  const refused = await recruitment.accept(ceo({ applicationID: applicant.applicationID }));
  assert.equal(refused.errorMsg, "PLAYER_CORP_RECRUIT_CORP_FULL");
  assert.deepEqual([refused.data.cap.members, refused.data.cap.limit], [20, 20]);
  assert.equal(corpWallet.divisions.get(1000), balance, "nothing was paid");
  assert.ok(describe(world).applications.some((entry) => entry.applicationID === applicant.applicationID),
    "the applicant is still waiting");

  // Megacorp Management I adds a hundred places.
  world.ceoSkills[MEGACORP_MANAGEMENT] = 1;
  assert.equal(describe(world).cap.limit, 120);
  const accepted = await recruitment.accept(ceo({ applicationID: applicant.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
});

test("a CEO without Corporation Management can recruit nobody", async () => {
  const world = buildWorld({ ceoSkills: {} });
  assert.equal(describe(world).cap.limit, 0);
  world.recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 48 });
  const applicant = describe(world).applications[0];
  assert.equal((await world.recruitment.accept(ceo({ applicationID: applicant.applicationID }))).errorMsg,
    "PLAYER_CORP_RECRUIT_CORP_FULL");
});

test("settling every hour or once gives the same applicants, and they expire after a day", () => {
  const hourly = buildWorld();
  const once = buildWorld();
  describe(hourly);
  describe(once);
  for (let hour = 0; hour < 20; hour += 1) {
    hourly.clock.ms += HOUR_MS;
    describe(hourly);
  }
  once.clock.ms += 20 * HOUR_MS;
  const fromHourly = describe(hourly).applications.map((entry) => [entry.careerRole, entry.tier, entry.ask, entry.expiresInSeconds]);
  const fromOnce = describe(once).applications.map((entry) => [entry.careerRole, entry.tier, entry.ask, entry.expiresInSeconds]);
  assert.ok(fromHourly.length > 0, "someone applied in 20 hours");
  assert.deepEqual(fromOnce, fromHourly);

  const ids = describe(once).applications.map((entry) => entry.applicationID);
  once.clock.ms += APPLICATION_TTL_MS;
  const later = describe(once);
  assert.equal(later.applications.some((entry) => ids.includes(entry.applicationID)), false);
  assert.ok(later.history.some((entry) => entry.outcome === "expired" && ids.includes(entry.applicationID)));
  // A month away draws only the last day's applicants.
  once.clock.ms += 30 * DAY_MS;
  const caughtUp = describe(once);
  assert.ok(caughtUp.applications.every((entry) => entry.expiresInSeconds <= APPLICATION_TTL_MS / 1000));
  void PULSE_MS;
});

test("rejecting does no harm, a low bonus is refused, and only the CEO runs recruitment", async () => {
  const world = buildWorld();
  const { recruitment, corpWallet } = world;
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const applications = describe(world).applications;
  const asking = applications.find((entry) => entry.ask > 0);
  assert.ok(asking, "someone asks for a bonus");
  const refused = await recruitment.accept(ceo({ applicationID: asking.applicationID }));
  assert.equal(refused.errorMsg, "PLAYER_CORP_RECRUIT_BONUS_TOO_LOW");
  assert.equal(refused.data.ask, asking.ask);
  assert.equal(corpWallet.journal.length, 0);

  assert.equal(recruitment.reject({ ...ceo({ applicationID: asking.applicationID }), requestedByCharacterID: 1 }).errorMsg,
    "PLAYER_CORP_RECRUIT_CEO_REQUIRED");
  const rejected = recruitment.reject(ceo({ applicationID: asking.applicationID }));
  assert.equal(rejected.success, true);
  const after = describe(world);
  assert.equal(after.applications.length, applications.length - 1);
  assert.equal(after.history[0].outcome, "rejected");
  assert.equal(after.cap.members, 1, "rejecting adds nobody");
  assert.equal(recruitment.setJoinBonus({ ...ceo({ careerRole: "miner", amount: 1 }), requestedByCharacterID: 1 }).errorMsg,
    "PLAYER_CORP_RECRUIT_CEO_REQUIRED");
  assert.equal(recruitment.setJoinBonus(ceo({ careerRole: "pirate", amount: 1 })).errorMsg, "PLAYER_CORP_MEMBER_ROLE_INVALID");
});

// #535: the CEO raised a join bonus and pressed Accept on an empty Master
// Wallet; the refusal never reached the window. The hire is paid from the
// recruitment division (the master wallet unless set), never the CEO's wallet.
test("a hire the corp wallet division cannot pay is refused with its cost and division, logged once, and accepted once funded", async () => {
  const logged = [];
  const log = { info: (line) => logged.push(line), warn: (line) => logged.push(line) };
  const world = buildWorld({ corpWallet: fakeCorpWallet({ 1000: 0 }), recruitment: { log } });
  const { recruitment, corpWallet } = world;
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const asking = describe(world).applications.find((entry) => entry.ask > 0);
  assert.ok(asking, "someone asks for a bonus");
  const cost = Math.round(asking.ask);
  assert.equal(asking.meetsAsk, false);
  assert.equal(asking.cost, cost, "the cost is the ask, even before the bonus covers it");
  assert.equal(asking.affordable, false);

  // The CEO raises the career's bonus above the ask: the hire still costs the ask.
  assert.equal(recruitment.setJoinBonus(ceo({ careerRole: asking.careerRole, amount: cost * 2 })).success, true);
  const raised = describe(world);
  const after = raised.applications.find((entry) => entry.applicationID === asking.applicationID);
  assert.equal(after.meetsAsk, true);
  assert.equal(after.cost, cost);
  assert.equal(after.affordable, false);
  assert.equal(raised.division, 1000);
  assert.equal(raised.divisionNumber, 1);
  assert.equal(raised.divisionName, "Master Wallet");
  assert.equal(raised.divisionBalance, 0);

  const refused = await recruitment.accept(ceo({ applicationID: asking.applicationID }));
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW");
  assert.deepEqual(refused.data, { needed: cost, balance: 0, division: 1000, divisionNumber: 1, divisionName: "Master Wallet" });
  assert.equal(corpWallet.journal.length, 0, "nothing was paid");
  // Pressing Accept again for the same reason logs nothing more.
  await recruitment.accept(ceo({ applicationID: asking.applicationID }));
  await recruitment.accept(ceo({ applicationID: asking.applicationID }));
  const refusals = logged.filter((line) => line.includes("acceptance refused"));
  assert.equal(refusals.length, 1, refusals.join("; "));
  assert.match(refusals[0], new RegExp(`application=${asking.applicationID}: PLAYER_CORP_RECRUIT_WALLET_TOO_LOW needed=${cost} balance=0`));
  const chat = executeCorpMemberCommand({ characterID: CEO_ID, corporationID: PLAYER_CORP_ID },
    `recruit accept ${asking.applicationID}`, { service: world.service, recruitment });
  assert.match((await chat).message, /Master Wallet \(corp wallet division 1\) holds 0 ISK; this hire costs/);

  // Another player funds the master wallet: the next read sees it, and the hire goes through.
  corpWallet.divisions.set(1000, cost);
  assert.equal(describe(world).applications.find((entry) => entry.applicationID === asking.applicationID).affordable, true);
  const accepted = await recruitment.accept(ceo({ applicationID: asking.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
  assert.equal(accepted.data.bonus, cost);
  assert.equal(corpWallet.divisions.get(1000), 0);
});

test("campaigns are paid up front, one of a kind at a time, and a general campaign doubles volume", async () => {
  const world = buildWorld({ corpWallet: fakeCorpWallet({ 1000: 20_000_000 }) });
  const { recruitment, corpWallet } = world;
  const quiet = describe(world).applicationsPerDay;
  const general = await recruitment.startCampaign(ceo({ kind: "general", days: 1 }));
  assert.equal(general.success, true, general.errorMsg);
  assert.equal(corpWallet.divisions.get(1000), 12_000_000);
  // Both figures are rounded to a tenth.
  assert.ok(Math.abs(describe(world).applicationsPerDay - quiet * 2) <= 0.15, "volume doubles");
  assert.equal((await recruitment.startCampaign(ceo({ kind: "general", days: 1 }))).errorMsg,
    "PLAYER_CORP_RECRUIT_CAMPAIGN_RUNNING");
  const poor = await recruitment.startCampaign(ceo({ kind: "targeted", careerRole: "combat", days: 1 }));
  assert.equal(poor.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW");
  assert.equal(describe(world).campaigns.length, 1, "an unpaid campaign is dropped");

  world.clock.ms += DAY_MS + HOUR_MS;
  const ended = describe(world);
  assert.equal(ended.campaigns[0].status, "ended");
  assert.equal(ended.applicationsPerDay, quiet);
});

test("the recruitment division becoming short at payment keeps a useful refusal and a single retry", async () => {
  const personalStore = memoryRepo();
  let refuseCredit = false;
  const repo = { ...personalStore, write(table, itemPath, value) {
    if (refuseCredit && table === "playerCorpMembers" && itemPath.startsWith("/wallets/")) {
      return { success: false, errorMsg: "PERSONAL_WRITE_DOWN" };
    }
    return personalStore.write(table, itemPath, value);
  } };
  const corpWallet = fakeCorpWallet({ 1000: 100_000_000, 1002: 0 });
  const world = buildWorld({ corpWallet, repo });
  const { recruitment, service, store } = world;
  assert.equal(recruitment.setDivision(ceo({ division: 3 })).success, true);
  assert.equal(recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 }).success, true);
  const candidate = describe(world).applications.find(({ ask }) => ask > 0);
  assert.ok(candidate);
  assert.equal(recruitment.setJoinBonus(ceo({ careerRole: candidate.careerRole, amount: candidate.ask * 2 })).success, true);
  const request = ceo({ applicationID: candidate.applicationID });
  const available = () => describe(world).applications.find(({ applicationID }) => applicationID === candidate.applicationID);
  assert.equal(available().affordable, false, "another funded division does not pay this recruit");
  corpWallet.divisions.set(1002, candidate.ask);
  assert.equal(available().affordable, true);

  const adjust = corpWallet.adjust;
  let moveFunds = true;
  corpWallet.adjust = async function (...args) {
    if (moveFunds) {
      moveFunds = false;
      corpWallet.divisions.set(1002, candidate.ask - 1);
    }
    return adjust.apply(this, args);
  };
  const refused = await recruitment.accept(request);
  assert.equal(refused.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW");
  assert.deepEqual(refused.data, {
    applicationID: candidate.applicationID, needed: candidate.ask, balance: candidate.ask - 1,
    division: 1002, divisionName: "Division 3", divisionNumber: 3,
  });
  assert.equal(corpWallet.journal.length, 0);
  assert.equal(service.listMembers(PLAYER_CORP_ID).length, 0);
  assert.equal(available().affordable, false);

  corpWallet.divisions.set(1002, candidate.ask);
  refuseCredit = true;
  assert.equal((await recruitment.accept(request)).uncertain, true);
  assert.equal(store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.application.applicationID, candidate.applicationID);
  assert.deepEqual(corpWallet.journal.map(({ division, delta }) => [division, delta]), [[1002, -candidate.ask]]);
  assert.equal(service.listMembers(PLAYER_CORP_ID).length, 1);
  refuseCredit = false;
  const resumed = buildWorld({ corpWallet, repo, clock: world.clock });
  assert.equal((await resumed.recruitment.resumePending(PLAYER_CORP_ID)).success, true);
  assert.equal(await resumed.recruitment.resumePending(PLAYER_CORP_ID), null);
  assert.equal(resumed.service.listMembers(PLAYER_CORP_ID).length, 1);
  assert.equal(resumed.store.getWallet(candidate.characterID).balance, candidate.ask);
  assert.equal(resumed.store.getWallet(candidate.characterID).journal.length, 1);
  assert.equal(corpWallet.journal.length, 1);
  assert.equal(corpWallet.getBalance(PLAYER_CORP_ID, 1000), 100_000_000);
});

test("an acceptance a restart interrupted resumes without paying twice", async () => {
  const world = buildWorld();
  const { recruitment, store, corpWallet } = world;
  recruitment.setJoinBonus(ceo({ careerRole: "miner", amount: 2_000_000 }));
  recruitment.setJoinBonus(ceo({ careerRole: "industrialist", amount: 10_000_000 }));
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 48 });
  const application = describe(world).applications.find((entry) => entry.meetsAsk && entry.tier === "rookie");
  assert.ok(application);
  // The bonus was paid, then the server stopped before the member joined.
  const row = store.getRecruitment(PLAYER_CORP_ID);
  const stored = row.applications.find((entry) => entry.applicationID === application.applicationID);
  const key = `pcr-accept:${PLAYER_CORP_ID}:${stored.serial}`;
  const bonus = row.joinBonuses[stored.careerRole] || 0;
  if (bonus > 0) {
    await corpWallet.adjust(PLAYER_CORP_ID, 1000, -bonus, { description: "Join bonus" }, { commandID: `${key}:bonus` });
  }
  store.saveRecruitment({
    ...row,
    applications: row.applications.filter((entry) => entry !== stored),
    pendingAcceptance: { application: stored, key, division: 1000, bonus, starter: null, starterNote: null, steps: { bonusPaid: bonus > 0 }, startedAtMs: world.clock.ms },
  });
  const balance = corpWallet.divisions.get(1000);
  const restarted = buildWorld({ repo: world.repo, clock: world.clock, corpWallet });
  const resumed = await restarted.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(resumed.success, true, resumed.errorMsg);
  assert.equal(corpWallet.divisions.get(1000), balance, "nothing paid twice");
  assert.equal(createMemberWallets({ store }).getBalance(stored.characterID), bonus);
  assert.equal(store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.equal(store.getMember(stored.characterID).careerRole, stored.careerRole);
});

test("a join bonus pulls a career by the share of its asks it covers, up to the top veteran ask", () => {
  const world = buildWorld();
  const { recruitment } = world;
  const combat = () => describe(world).careers.find((career) => career.role === "combat");
  const baseline = combat();
  assert.equal(baseline.bonusCoverage, 0);
  assert.equal(baseline.share, baseline.baseShare);

  // Every rookie ask (at most 1.4x the typical ask), but no veteran's.
  recruitment.setJoinBonus(ceo({ careerRole: "combat", amount: baseline.rookieAsk * 1.4 }));
  const rookies = combat();
  assert.ok(rookies.bonusCoverage > 0.5 && rookies.bonusCoverage < 1, `rookie asks only (${rookies.bonusCoverage})`);
  assert.ok(rookies.share > baseline.share);

  // A bonus that also covers most veterans pulls harder...
  recruitment.setJoinBonus(ceo({ careerRole: "combat", amount: baseline.veteranAsk }));
  const most = combat();
  assert.ok(most.bonusCoverage > rookies.bonusCoverage && most.share > rookies.share,
    `covering veterans pulls harder (${most.share} vs ${rookies.share})`);
  // ...and past the top veteran ask, nothing more.
  recruitment.setJoinBonus(ceo({ careerRole: "combat", amount: baseline.bonusCoversAllAt }));
  const all = combat();
  assert.equal(all.bonusCoverage, 1);
  recruitment.setJoinBonus(ceo({ careerRole: "combat", amount: baseline.bonusCoversAllAt * 3 }));
  assert.equal(combat().share, all.share, "a bonus past every ask adds nothing");

  // The same high bonus everywhere leaves the mix where it started.
  for (const career of describe(world).careers) {
    recruitment.setJoinBonus(ceo({ careerRole: career.role, amount: career.bonusCoversAllAt }));
  }
  for (const career of describe(world).careers) assert.equal(career.share, career.baseShare, career.role);
});

// A corp wallet that commits a debit and then reports a failure, as the wallet
// authority process does when it commits and then times out.
function commitThenThrowOnce(wallet, shouldThrow) {
  const adjust = wallet.adjust.bind(wallet);
  let armed = true;
  wallet.adjust = async (corporationID, division, delta, options, metadata) => {
    const result = await adjust(corporationID, division, delta, options, metadata);
    if (armed && shouldThrow(metadata.commandID)) {
      armed = false;
      const error = new Error("wallet authority request timed out");
      error.code = "AUTHORITY_REQUEST_TIMEOUT";
      throw error;
    }
    return result;
  };
  return wallet;
}

// Waits, a turn at a time, for a retry the sweep started in the background.
async function backgroundSettles(done) {
  for (let turn = 0; turn < 50 && !done(); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("a campaign whose payment may have committed stays paying and is retried, never charged twice", async () => {
  const corpWallet = commitThenThrowOnce(fakeCorpWallet({ 1000: 100_000_000 }), (id) => id.startsWith("pcr-campaign:"));
  const world = buildWorld({ corpWallet });
  const { recruitment } = world;
  const first = await recruitment.startCampaign(ceo({ kind: "general", days: 2 }));
  assert.equal(first.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_PENDING");
  assert.equal(corpWallet.divisions.get(1000), 84_000_000, "the debit committed");
  assert.equal(world.store.getRecruitment(PLAYER_CORP_ID).campaigns[0].status, "paying", "the campaign is kept");

  // The CEO cannot order the same campaign again while it is paying.
  assert.equal((await recruitment.startCampaign(ceo({ kind: "general", days: 2 }))).errorMsg,
    "PLAYER_CORP_RECRUIT_CAMPAIGN_RUNNING");
  // The retry reuses the command ID and the wallet answers from its receipt.
  await recruitment.resumePending(PLAYER_CORP_ID);
  const campaigns = world.store.getRecruitment(PLAYER_CORP_ID).campaigns;
  assert.equal(campaigns.length, 1);
  assert.equal(campaigns[0].status, "active");
  assert.equal(corpWallet.divisions.get(1000), 84_000_000, "charged once");
  assert.equal(corpWallet.journal.length, 1);
});

test("an acceptance whose bonus payment may have committed stays pending and is retried, never charged twice", async () => {
  const corpWallet = commitThenThrowOnce(fakeCorpWallet({ 1000: 500_000_000 }), (id) => /^pcr-accept:.*:bonus$/.test(id));
  const world = buildWorld({ corpWallet });
  const { recruitment, store } = world;
  for (const role of ["miner", "combat", "logistics", "explorer", "industrialist"]) {
    recruitment.setJoinBonus(ceo({ careerRole: role, amount: 100_000_000 }));
  }
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const asking = describe(world).applications.filter((entry) => entry.ask > 0);
  assert.ok(asking.length >= 2, "two applicants who ask for a bonus");
  const [chosen, other] = asking;
  const balance = corpWallet.divisions.get(1000);

  const first = await recruitment.accept(ceo({ applicationID: chosen.applicationID }));
  assert.equal(first.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_PENDING");
  assert.equal(corpWallet.divisions.get(1000), balance - chosen.ask, "the debit committed");
  assert.equal(store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.application.applicationID, chosen.applicationID,
    "the acceptance is kept, not abandoned without a refund");

  // Accepting the other applicant first finishes this one: same command ID, no second charge.
  const second = await recruitment.accept(ceo({ applicationID: other.applicationID }));
  assert.equal(second.success, true, second.errorMsg);
  assert.equal(store.getMember(chosen.characterID).careerRole, chosen.careerRole, "the first applicant joined");
  assert.equal(store.getMember(other.characterID).careerRole, other.careerRole);
  assert.equal(corpWallet.divisions.get(1000), balance - chosen.ask - other.ask, "each ask paid once");
  assert.equal(createMemberWallets({ store }).getBalance(chosen.characterID), chosen.ask);
});

// The wallet authority replays a command ID's first answer, a refusal too
// (helpers/playerCorp/replayingCorpWallet). The server's balance read can pass
// while the authority still refuses (another debit landed first): the
// application goes back, and accepting it again pays under a new command ID.
test("a join bonus the division refused is paid under a new command ID when the application is accepted again", async () => {
  const replay = replayingCorpWallet({ corps: [PLAYER_CORP_ID], balance: 0 });
  // The pre-check reads plenty; the authority holds nothing.
  const corpWallet = { ...replay.corpWallet, getBalance: () => 500_000_000 };
  const world = buildWorld({ corpWallet });
  const { recruitment, store } = world;
  for (const role of ["miner", "combat", "logistics", "explorer", "industrialist"]) {
    recruitment.setJoinBonus(ceo({ careerRole: role, amount: 100_000_000 }));
  }
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const chosen = describe(world).applications.find((entry) => entry.ask > 0);
  assert.ok(chosen, "an applicant who asks for a bonus");
  const serialOf = () => store.getRecruitment(PLAYER_CORP_ID).applications.find((entry) => entry.applicationID === chosen.applicationID);
  const key = `pcr-accept:${PLAYER_CORP_ID}:${serialOf().serial}`;
  const base = `${key}:bonus`;
  const ids = () => replay.corp.adjusts.map((entry) => entry.commandID);

  const refused = await recruitment.accept(ceo({ applicationID: chosen.applicationID }));
  assert.equal(refused.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW");
  assert.equal(store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.equal(serialOf().bonusAttempt, 1, "the application went back with its next attempt");
  const again = await recruitment.accept(ceo({ applicationID: chosen.applicationID }));
  assert.equal(again.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW");
  assert.equal(serialOf().bonusAttempt, 2);
  assert.deepEqual(ids(), [base, `${key}:1:bonus`]);

  // Funded: the next acceptance pays under its own ID, once.
  replay.corp.balance[PLAYER_CORP_ID] = 200_000_000;
  const accepted = await recruitment.accept(ceo({ applicationID: chosen.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
  assert.deepEqual(ids(), [base, `${key}:1:bonus`, `${key}:2:bonus`]);
  assert.deepEqual([...replay.corp.seen], [`${key}:2:bonus`], "one command ID moved ISK");
  assert.equal(replay.corp.balance[PLAYER_CORP_ID], 200_000_000 - chosen.ask, "the bonus paid once");
  assert.equal(createMemberWallets({ store }).getBalance(chosen.characterID), chosen.ask, "the member credited once");
  // The first ID stays refused, whatever the balance says now.
  const probe = await replay.corpWallet.adjust(PLAYER_CORP_ID, 1000, -1, { description: "probe" }, { commandID: base });
  assert.equal(probe.errorMsg, "INSUFFICIENT_FUNDS");
  assert.equal(probe.duplicate, true);
});

// The bonus is paid, the member cannot be added, and the bonus is refunded:
// that attempt's ID is spent (its success would replay), so the application
// goes back with its next attempt and the next Accept pays again.
function refundWorld({ receipts = false, repo, confirmAcceptance } = {}) {
  const replay = replayingCorpWallet({ corps: [PLAYER_CORP_ID], balance: 500_000_000, receipts });
  const join = { fail: true };
  const logs = [];
  const world = buildWorld({
    repo,
    corpWallet: replay.corpWallet,
    recruitment: { confirmAcceptance, log: { warn: (line) => logs.push(line), info: (line) => logs.push(line) } },
    members: (service) => ({
      ...service,
      addMember: (request) => (join.fail ? { success: false, errorMsg: "PLAYER_CORP_MEMBER_IDENTITY_FAILED" } : service.addMember(request)),
    }),
  });
  for (const role of ["miner", "combat", "logistics", "explorer", "industrialist"]) {
    world.recruitment.setJoinBonus(ceo({ careerRole: role, amount: 100_000_000 }));
  }
  world.recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const chosen = describe(world).applications.find((entry) => entry.ask > 0);
  assert.ok(chosen, "an applicant who asks for a bonus");
  const stored = () => world.store.getRecruitment(PLAYER_CORP_ID).applications.find((entry) => entry.applicationID === chosen.applicationID);
  const key = `pcr-accept:${PLAYER_CORP_ID}:${stored().serial}`;
  const ids = () => replay.corp.adjusts.map((entry) => entry.commandID);
  const memberBalance = () => createMemberWallets({ store: world.store }).getBalance(chosen.characterID);
  return { ...world, replay, join, chosen, stored, key, ids, memberBalance, logs };
}

test("a join bonus paid and refunded after a failed join is paid again under a new ID on the next Accept", async () => {
  const w = refundWorld();
  const start = w.replay.corp.balance[PLAYER_CORP_ID];
  const failed = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(failed.errorMsg, "PLAYER_CORP_MEMBER_IDENTITY_FAILED");
  assert.deepEqual(w.ids(), [`${w.key}:bonus`, `${w.key}:bonus-refund`]);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start, "the refund gave the bonus back");
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.equal(w.stored().bonusAttempt, 1, "the refunded attempt is spent");
  assert.equal(w.memberBalance(), 0);

  w.join.fail = false;
  const accepted = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
  assert.deepEqual(w.ids(), [`${w.key}:bonus`, `${w.key}:bonus-refund`, `${w.key}:1:bonus`], "the next attempt has its own debit ID");
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start - w.chosen.ask, "net: one bonus");
  assert.equal(w.memberBalance(), w.chosen.ask, "the member credited once");
});

test("a join bonus refund whose answer is lost keeps the acceptance; the retry refunds once and then the application is offered again", async () => {
  const w = refundWorld();
  const start = w.replay.corp.balance[PLAYER_CORP_ID];
  const adjust = w.replay.corpWallet.adjust;
  let armed = true;
  w.corpWallet.adjust = async (...args) => {
    if (armed && String(args[4].commandID).endsWith(":bonus-refund")) {
      armed = false;
      w.replay.corp.loseNextAnswer = true;
    }
    return adjust(...args);
  };
  const first = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(first.uncertain, true);
  assert.equal(first.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_PENDING");
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start, "the refund landed, its answer lost");
  const pending = w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
  assert.equal(pending.steps.abandoning, "PLAYER_CORP_MEMBER_IDENTITY_FAILED", "the acceptance is kept as an abandon");
  assert.equal(w.stored(), undefined, "the application is not offered again yet");

  // Joining works now, but the abandon is finished, never joined: the refund is replayed, nothing moves.
  w.join.fail = false;
  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.deepEqual(w.ids(), [`${w.key}:bonus`, `${w.key}:bonus-refund`, `${w.key}:bonus-refund`]);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start, "refunded once");
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.equal(w.stored().bonusAttempt, 1);
  assert.equal(w.memberBalance(), 0);

  const accepted = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
  assert.equal(w.ids().at(-1), `${w.key}:1:bonus`);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start - w.chosen.ask, "net: one bonus");
  assert.equal(w.memberBalance(), w.chosen.ask);
});

for (const prior of [
  { name: "before bonus attempts", keySuffix: "", commandSuffix: ":bonus" },
  { name: "with an upstream attempt", bonusAttempt: 2, keySuffix: "", commandSuffix: ":bonus:2" },
  { name: "with a durable attempt", bonusAttempt: 2, protocol: 1, keySuffix: ":2", commandSuffix: ":bonus" },
]) test(`an acceptance saved ${prior.name} keeps its command ID`, async () => {
  const replay = replayingCorpWallet({ corps: [PLAYER_CORP_ID], balance: 500_000_000 });
  const world = buildWorld({ corpWallet: replay.corpWallet });
  const { recruitment, store } = world;
  recruitment.setJoinBonus(ceo({ careerRole: "miner", amount: 100_000_000 }));
  recruitment.setJoinBonus(ceo({ careerRole: "industrialist", amount: 100_000_000 }));
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 48 });
  const row = store.getRecruitment(PLAYER_CORP_ID);
  const stored = row.applications.find((entry) => Number(entry.ask) > 0 && row.joinBonuses[entry.careerRole] >= entry.ask);
  assert.ok(stored);
  assert.equal(stored.bonusAttempt, undefined, "an application never refused has no attempt");
  const key = `pcr-accept:${PLAYER_CORP_ID}:${stored.serial}${prior.keySuffix}`;
  const application = prior.bonusAttempt ? { ...stored, bonusAttempt: prior.bonusAttempt } : stored;
  store.saveRecruitment({
    ...row,
    applications: row.applications.filter((entry) => entry !== stored),
    pendingAcceptance: { application, key, paymentProtocol: prior.protocol, division: 1000, bonus: Math.round(stored.ask), starter: null, starterNote: null, steps: {}, startedAtMs: world.clock.ms },
  });
  const resumed = await recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(resumed.success, true, resumed.errorMsg);
  assert.deepEqual(replay.corp.adjusts.map((entry) => entry.commandID), [key + prior.commandSuffix]);
});


test("review guard holds a saved legacy refund until its intent is durable", async () => {
  let holdIntent = true;
  const w = refundWorld({
    confirmAcceptance: () => ({
      success: !holdIntent || !w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance?.steps.abandoning,
    }),
  });
  const row = w.store.getRecruitment(PLAYER_CORP_ID);
  const applicant = w.stored();
  const startingBalance = w.replay.corp.balance[PLAYER_CORP_ID];
  const debitKey = w.key + ":bonus:2";
  const refundKey = w.key + ":bonus-refund:2";
  assert.equal((await w.corpWallet.adjust(PLAYER_CORP_ID, 1000, -applicant.ask, {}, { commandID: debitKey })).success, true);
  assert.equal(w.store.saveRecruitment({
    ...row,
    applications: row.applications.filter(entry => entry.applicationID !== applicant.applicationID),
    pendingAcceptance: {
      application: { ...applicant, bonusAttempt: 2 },
      key: w.key,
      division: 1000,
      bonus: applicant.ask,
      starter: null,
      steps: { bonusPaid: true },
      startedAtMs: w.clock.ms,
    },
  }).success, true);

  const held = await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(held.uncertain, true);
  assert.equal(held.errorMsg, "PLAYER_CORP_JOIN_BONUS_INTENT_PENDING");
  assert.deepEqual(w.ids(), [debitKey], "the independent wallet has seen no refund");
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance - applicant.ask);
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.steps.abandoning,
    "PLAYER_CORP_MEMBER_IDENTITY_FAILED");

  holdIntent = false;
  w.join.fail = false;
  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.deepEqual(w.ids(), [debitKey, refundKey]);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance);
  assert.equal(w.store.getMember(applicant.characterID), null, "a recorded abandon never hires");
  assert.equal(w.stored().bonusAttempt, 3);
});

// A7 (LOGREV 4 Dec): an acceptance held because its intent could not be
// flushed logged 'undefined' instead of the step that failed.
test("an acceptance held for its intent save logs the step that failed, not 'undefined'", async () => {
  const w = refundWorld({ confirmAcceptance: () => ({ success: false }) });
  const held = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(held.uncertain, true);
  assert.equal(held.errorMsg, "PLAYER_CORP_JOIN_BONUS_INTENT_PENDING");
  const line = w.logs.find((entry) => entry.includes(`acceptance payment uncertain key=${w.key}:`));
  assert.ok(line, `the hold is logged (${JSON.stringify(w.logs)})`);
  assert.match(line, /PLAYER_CORP_JOIN_BONUS_INTENT_PENDING/);
  assert.ok(!/undefined/.test(line), "the line names the step, never undefined");
  assert.deepEqual(w.ids(), [], "no ISK moved: the intent was never confirmed");
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.key, w.key);
});

test("an acceptance held for its intent save logs when it later settles", async () => {
  let hold = true;
  const w = refundWorld({ confirmAcceptance: () => ({ success: !hold }) });
  const held = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(held.uncertain, true);
  assert.deepEqual(w.ids(), [], "no ISK moved while the intent is unconfirmed");
  hold = false;
  w.join.fail = false;
  const settled = await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(settled.success, true, settled.errorMsg);
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.deepEqual(w.ids(), [w.key + ":bonus"], "the resumed acceptance paid once");
  const line = w.logs.find((entry) => entry.includes(`acceptance settled key=${w.key}`));
  assert.ok(line, `the settlement is logged (${JSON.stringify(w.logs)})`);
  assert.match(line, new RegExp(`member=${w.chosen.characterID}`));
});

test("an acceptance held for its intent save logs the refusal when it re-offers instead of joining", async () => {
  let hold = true;
  const w = refundWorld({ confirmAcceptance: () => ({ success: !hold }) });
  const held = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(held.uncertain, true);
  assert.deepEqual(w.ids(), [], "no ISK moved while the intent is unconfirmed");
  hold = false;
  // The division loses the funds after the preflight balance was read.
  w.replay.corp.balance[PLAYER_CORP_ID] = 0;
  const refused = await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(refused.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW");
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.equal(w.stored().bonusAttempt, 1, "the application is offered again under its next attempt");
  const line = w.logs.find((entry) => entry.includes(`acceptance abandoned key=${w.key}:`));
  assert.ok(line, `the outcome is logged (${JSON.stringify(w.logs)})`);
  assert.match(line, /PLAYER_CORP_RECRUIT_WALLET_TOO_LOW/);
});

test("review guard replays a committed signing debit whose reply is not boolean", async () => {
  const w = refundWorld();
  w.join.fail = false;
  const startingBalance = w.replay.corp.balance[PLAYER_CORP_ID];
  const adjust = w.corpWallet.adjust;
  let first = true;
  w.corpWallet.adjust = async (...args) => {
    const result = await adjust(...args);
    if (!first) return result;
    first = false;
    assert.equal(result.success, true);
    return { success: "unknown" };
  };

  const held = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(held.uncertain, true);
  assert.equal(w.store.getMember(w.chosen.characterID), null);
  const pending = w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
  assert.equal(pending.key, w.key);
  assert.equal(pending.steps.bonusPaid, undefined);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance - w.chosen.ask);

  assert.equal((await w.recruitment.resumePending(PLAYER_CORP_ID)).success, true);
  assert.deepEqual(w.ids(), [w.key + ":bonus", w.key + ":bonus"]);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance - w.chosen.ask);
  assert.equal(w.memberBalance(), w.chosen.ask);
});

test("review guard keeps a malformed committed refund reply on the original key", async () => {
  const w = refundWorld();
  const startingBalance = w.replay.corp.balance[PLAYER_CORP_ID];
  const adjust = w.corpWallet.adjust;
  let first = true;
  w.corpWallet.adjust = async (...args) => {
    const result = await adjust(...args);
    if (!first || args[2] < 0) return result;
    first = false;
    assert.equal(result.success, true);
    return {};
  };

  const held = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(held.uncertain, true);
  const pending = w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
  assert.equal(pending.key, w.key);
  assert.equal(pending.steps.refundTry, undefined, "unrecognized is not a definite refusal");
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance);

  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.deepEqual(w.ids(), [w.key + ":bonus", w.key + ":bonus-refund", w.key + ":bonus-refund"]);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance, "only one refund");
  assert.equal(w.stored().bonusAttempt, 1);
});

test("review guard prevents a competing application from replacing a refused reoffer", async () => {
  const repo = memoryRepo();
  const write = repo.write;
  const w = refundWorld({ repo });
  const other = describe(w).applications.find(entry =>
    entry.applicationID !== w.chosen.applicationID && entry.ask > 0);
  assert.ok(other);
  const adjust = w.corpWallet.adjust;
  let loseRefundAnswer = true;
  w.corpWallet.adjust = async (...args) => {
    if (loseRefundAnswer && args[2] > 0) {
      loseRefundAnswer = false;
      w.replay.corp.loseNextAnswer = true;
    }
    return adjust(...args);
  };
  const startingBalance = w.replay.corp.balance[PLAYER_CORP_ID];
  assert.equal((await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }))).uncertain, true);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance, "the first refund landed");
  w.join.fail = false;

  let reoffersRefused = 0;
  repo.write = (table, itemPath, row) => {
    if (table === "playerCorpMembers" && itemPath === "/recruitment/" + PLAYER_CORP_ID &&
        row.pendingAcceptance === null &&
        row.applications.some(entry => entry.applicationID === w.chosen.applicationID && entry.bonusAttempt === 1)) {
      reoffersRefused += 1;
      return { success: false, errorMsg: "REOFFER_WRITE_REFUSED" };
    }
    return write(table, itemPath, row);
  };
  const competing = await w.recruitment.accept(ceo({ applicationID: other.applicationID }));
  assert.equal(reoffersRefused, 1);
  assert.equal(competing.uncertain, true);
  assert.equal(competing.errorMsg, "REOFFER_WRITE_REFUSED");
  const pending = w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
  assert.equal(pending.application.applicationID, w.chosen.applicationID);
  assert.equal(w.store.getMember(other.characterID), null);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance);

  repo.write = write;
  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(w.stored().bonusAttempt, 1);
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.deepEqual(w.ids(), [w.key + ":bonus", w.key + ":bonus-refund", w.key + ":bonus-refund"]);
});

// An application the code before bonus attempts put back after a refunded
// bonus: no bonusAttempt, while <key>:bonus and <key>:bonus-refund both
// committed. Its <key>:bonus would replay that success and move no ISK.
function oldRefundedApplication(w) {
  const app = w.stored();
  const fingerprint = "the old payload";
  w.replay.corp.results.set(`${w.key}:bonus`, { fingerprint, result: { success: true, data: { delta: -app.ask } } });
  w.replay.corp.results.set(`${w.key}:bonus-refund`, { fingerprint, result: { success: true, data: { delta: app.ask } } });
  const row = w.store.getRecruitment(PLAYER_CORP_ID);
  w.store.saveRecruitment({ ...row, applications: row.applications.map((entry) => {
    if (entry.applicationID !== app.applicationID) return entry;
    const { bonusAttempt, ...rest } = entry;
    return rest;
  }) });
  return app;
}

test("an application the old code offered again after a refunded bonus starts at attempt 1 when the refund's receipt says so", async () => {
  const w = refundWorld({ receipts: true });
  w.join.fail = false;
  const app = oldRefundedApplication(w);
  const start = w.replay.corp.balance[PLAYER_CORP_ID];
  const accepted = await w.recruitment.accept(ceo({ applicationID: app.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
  assert.deepEqual(w.ids(), [`${w.key}:1:bonus`], "a new durable attempt, not the refunded one's replay");
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start - app.ask, "the bonus really paid");
  assert.equal(w.memberBalance(), app.ask, "the member credited once");
});

test("an unreadable old refund keeps its original key but cannot authorize a free hire", async () => {
  const none = refundWorld();
  none.join.fail = false;
  const app = oldRefundedApplication(none);
  assert.equal((await none.recruitment.accept(ceo({ applicationID: app.applicationID }))).uncertain, true);
  assert.deepEqual(none.ids(), [`${none.key}:bonus`], "as before: the old answer is replayed");
  assert.equal(none.store.getMember(app.characterID), null);
  assert.equal(none.memberBalance(), 0);
  assert.equal(none.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.key, none.key);
  const broken = refundWorld({ receipts: true });
  broken.join.fail = false;
  broken.replay.corpWallet.receiptOf = () => { throw new Error("receipts unreadable"); };
  const brokenApp = oldRefundedApplication(broken);
  assert.equal((await broken.recruitment.accept(ceo({ applicationID: brokenApp.applicationID }))).uncertain, true);
  assert.deepEqual(broken.ids(), [`${broken.key}:bonus`]);
  assert.equal(broken.store.getMember(brokenApp.characterID), null);
  assert.equal(broken.memberBalance(), 0);
  assert.equal(broken.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.key, broken.key);
  assert.ok(broken.logs.some((line) => /refund receipt unreadable/.test(line)));
});

test("a refund the wallet definitely refuses is tried again under a new ID; one whose outcome may have landed repeats its ID", async () => {
  const w = refundWorld();
  const start = w.replay.corp.balance[PLAYER_CORP_ID];
  // The wallet keeps a refusal for <key>:bonus-refund (as for a corp it could not find then).
  w.replay.corp.results.set(`${w.key}:bonus-refund`, { fingerprint: "other", result: { success: false, errorMsg: "CORPORATION_NOT_FOUND" } });
  const first = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(first.uncertain, true);
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.steps.refundTry, undefined, "a receipt with another payload may have landed: not counted");
  // Now the wallet answers that ID with a plain refusal of the same payload: definite.
  const adjust = w.replay.corpWallet.adjust;
  w.corpWallet.adjust = async (...args) => {
    const commandID = String(args[4].commandID);
    if (commandID === `${w.key}:bonus-refund`) return { success: false, errorMsg: "CORPORATION_NOT_FOUND", duplicate: true };
    return adjust(...args);
  };
  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.steps.refundTry, 1, "the definite refusal is counted");
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start - w.chosen.ask, "not refunded yet");
  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(w.ids().at(-1), `${w.key}:bonus-refund:retry:1`);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start, "refunded once, under the new ID");
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.equal(w.stored().bonusAttempt, 1);
  w.join.fail = false;
  assert.equal((await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }))).success, true);
  assert.equal(w.ids().at(-1), `${w.key}:1:bonus`);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], start - w.chosen.ask, "net: one bonus");
});

test("a positive mismatched refund reply cannot finish abandonment", async () => {
  const w = refundWorld(), startingBalance = w.replay.corp.balance[PLAYER_CORP_ID];
  w.replay.corp.results.set(`${w.key}:bonus-refund`, {
    fingerprint: "another payload", result: { success: true, data: { delta: w.chosen.ask } },
  });
  const held = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(held.uncertain, true);
  const pending = w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
  assert.equal(pending.key, w.key);
  assert.equal(pending.steps.bonusRefunded, undefined);
  assert.equal(pending.steps.refundTry, undefined, "a possibly paid reply never starts a new refund command");
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance - w.chosen.ask);
  assert.equal(w.memberBalance(), 0);
  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(w.ids().at(-1), `${w.key}:bonus-refund`);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance - w.chosen.ask);
});

test("a saved protocol 1 attempt 2 refunds under its frozen key and retries only a definite refusal", async () => {
  const w = refundWorld(), startingBalance = w.replay.corp.balance[PLAYER_CORP_ID];
  const row = w.store.getRecruitment(PLAYER_CORP_ID);
  w.store.saveRecruitment({ ...row, applications: row.applications.map(entry => entry.applicationID === w.chosen.applicationID
    ? { ...entry, bonusAttempt: 2, acceptanceAttempt: 2 } : entry) });
  const calls = [], adjust = w.corpWallet.adjust;
  w.corpWallet.adjust = async (...args) => {
    const id = args[4].commandID; calls.push(id);
    if (id === `${w.key}:2:bonus-refund`) return { success: false, errorMsg: "CORPORATION_NOT_FOUND" };
    return adjust(...args);
  };
  assert.equal((await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }))).uncertain, true);
  const pending = w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
  assert.equal(pending.paymentProtocol, 1);
  assert.equal(pending.key, `${w.key}:2`);
  assert.equal(pending.application.bonusAttempt, 2);
  assert.equal(pending.steps.refundTry, 1);
  await w.recruitment.resumePending(PLAYER_CORP_ID);
  assert.deepEqual(calls, [`${w.key}:2:bonus`, `${w.key}:2:bonus-refund`, `${w.key}:2:bonus-refund:retry:1`]);
  assert.equal(w.replay.corp.balance[PLAYER_CORP_ID], startingBalance);
  assert.equal(w.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
  assert.equal(w.memberBalance(), 0);
});

test("the protocol 1 join bonus debit passes its command ID as the wallet idempotency key", async () => {
  const w = refundWorld();
  w.join.fail = false;
  const seen = [], adjust = w.corpWallet.adjust;
  w.corpWallet.adjust = async (...args) => {
    seen.push({ options: args[3], commandID: args[4].commandID, source: args[4].source });
    return adjust(...args);
  };
  const accepted = await w.recruitment.accept(ceo({ applicationID: w.chosen.applicationID }));
  assert.equal(accepted.success, true, accepted.errorMsg);
  const debit = seen.find((call) => call.commandID === `${w.key}:bonus`);
  assert.ok(debit, "the signing debit reached the wallet");
  assert.equal(debit.source, "player-corp-recruitment-bonus", "a protocol 1 debit");
  assert.equal(debit.options.idempotencyKey, debit.commandID, "the wallet is told to answer a replay from its receipt");
});

test("/corpmember recruit lists, sets programs and accepts", async () => {
  const world = buildWorld();
  const session = { characterID: CEO_ID, corporationID: PLAYER_CORP_ID };
  const run = (text) => executeCorpMemberCommand(session, text, { service: world.service, recruitment: world.recruitment });
  assert.match(run("recruit").message, /Reputation \d+ \(\w+\)/);
  assert.match(run("recruit bonus industrialist 8000000").message, /industrialist join bonus is up to 8,000,000 ISK; each hire is paid what it asks/);
  assert.match(run("recruit starter on").message, /starter program is on/);
  assert.match(run("recruit division 2").message, /division 2/);
  assert.match(run("recruit division 9").message, /from 1 to 7/);
  assert.match((await run("recruit campaign industrialist 2")).message, /division cannot cover/, "division 2 is empty");
  run("recruit division 1");
  assert.match((await run("recruit campaign industrialist 2")).message, /Industrialists wanted runs for 2d/);
  assert.match((await run("recruit campaign industrialist")).message, /already running/);
  const pulsed = run("recruit pulse 48");
  assert.equal(pulsed.success, true, pulsed.message);
  const asking = describe(world).applications.find((entry) => entry.meetsAsk && entry.careerRole === "industrialist" && entry.ask > 0);
  assert.ok(asking, "an industrialist applied who asks for a bonus");
  const accepted = await run(`recruit accept ${asking.applicationID}`);
  assert.equal(accepted.success, true, accepted.message);
  assert.match(accepted.message,
    new RegExp(`joined your corporation, with a ${asking.ask.toLocaleString("en-US")} ISK join bonus from division 1`));
  assert.match(run("recruit nonsense").message, /^Usage: \/corpmember recruit/);
});

// W3 (R31 29 Nov): the real corp wallet confirms a signing debit through a bounded fence (corpWalletState.confirmSigningWallet,
// syncWaitMs = persistenceTickSyncWaitMs, 250 ms). On the v35 typed store the persistence worker can need longer than that, so the FIRST answer
// is the safe PLAYER_CORP_RECRUIT_WALLET_PENDING (never charged twice) and the product retries. A row that drives the real wallet must do what
// the product does: retry resumePending until the wallet answers, then assert the settled result. Any other answer ends the wait at once.
async function untilWalletAnswers(first, retry, { attempts = 100, delayMs = 100 } = {}) {
  let answer = first;
  for (let i = 0; i < attempts && answer?.errorMsg === "PLAYER_CORP_RECRUIT_WALLET_PENDING"; i += 1) {
    await new Promise(resolve => setTimeout(resolve, delayMs));
    answer = await retry();
  }
  return answer;
}

test("accepting through the real corp wallet pays the bonus from the division", async () => {
  const corpWalletState = require(path.join(src, "services/corporation/corpWalletState"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID;
  const ceoID = fixtures.PLAYER_CEO_CHARACTER_ID;
  const set = corpWalletState.setCorporationWalletDivisionBalance(corporationID, 1001, 50_000_000);
  assert.equal(set.success, true, set.errorMsg);
  const world = buildWorld({
    corp: { corporationID, ceoID },
    corpWallet: {
      getBalance: corpWalletState.getCorporationWalletBalance,
      adjust: corpWalletState.adjustCorporationWalletDivisionBalanceAsync,
    },
  });
  const request = { corporationID, requestedByCharacterID: ceoID };
  world.recruitment.setDivision({ ...request, division: 2 });
  world.recruitment.setJoinBonus({ ...request, careerRole: "industrialist", amount: 7_500_000 });
  world.recruitment.setJoinBonus({ ...request, careerRole: "miner", amount: 7_500_000 });
  world.recruitment.setJoinBonus({ ...request, careerRole: "combat", amount: 7_500_000 });
  world.recruitment.pulse({ corporationID, hours: 120 });
  const applicant = world.recruitment.describe({ corporationID, characterID: ceoID }).data.applications
    .find((entry) => entry.meetsAsk && entry.offered === 7_500_000 && entry.ask > 0);
  assert.ok(applicant, "an applicant who asks for a bonus the offer covers");
  const accepted = await untilWalletAnswers(await world.recruitment.accept({ ...request, applicationID: applicant.applicationID }),
    () => world.recruitment.resumePending(corporationID));
  assert.equal(accepted.success, true, accepted.errorMsg);
  assert.equal(corpWalletState.getCorporationWalletBalance(corporationID, 1001), 50_000_000 - applicant.ask);
  const journal = corpWalletState.getCorporationWalletJournal(corporationID, { accountKey: 1001 });
  const lines = (Array.isArray(journal) ? journal : (journal.data || journal.entries || []))
    .filter((entry) => /^Join bonus: /.test(entry.description));
  assert.equal(lines.length, 1, "exactly ONE join bonus journal line (a pending retry must not journal the bonus twice)");
  assert.equal(lines[0].amount, -applicant.ask);
});

test("a campaign whose payment was uncertain is retried by the hourly sweep, with no window open or restart", async () => {
  const corpWallet = commitThenThrowOnce(fakeCorpWallet({ 1000: 100_000_000 }), (id) => id.startsWith("pcr-campaign:"));
  const world = campaignWorld({ corpWallet });
  const { recruitment } = world;
  const first = await recruitment.startCampaign(ceo({ kind: "general", days: 2 }));
  assert.equal(first.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_PENDING");
  assert.equal(world.store.getRecruitment(PLAYER_CORP_ID).campaigns[0].status, "paying");
  world.clock.ms += HOUR_MS;
  recruitment.sweep();
  await backgroundSettles(() => world.store.getRecruitment(PLAYER_CORP_ID).campaigns[0].status !== "paying");
  const campaigns = world.store.getRecruitment(PLAYER_CORP_ID).campaigns;
  assert.equal(campaigns.length, 1);
  assert.equal(campaigns[0].status, "active", "the sweep retried the payment");
  assert.equal(corpWallet.journal.length, 1, "charged once");
});

test("an acceptance whose payment was uncertain is retried by the hourly sweep, and a restart sweeps it too", async () => {
  const corpWallet = commitThenThrowOnce(fakeCorpWallet({ 1000: 500_000_000 }), (id) => /^pcr-accept:.*:bonus$/.test(id));
  const world = campaignWorld({ corpWallet });
  const { recruitment, store } = world;
  for (const role of ["miner", "combat", "logistics", "explorer", "industrialist"]) {
    recruitment.setJoinBonus(ceo({ careerRole: role, amount: 100_000_000 }));
  }
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const chosen = describe(world).applications.find((entry) => entry.ask > 0);
  assert.ok(chosen, "an applicant who asks for a bonus");
  const balance = corpWallet.divisions.get(1000);
  const first = await recruitment.accept(ceo({ applicationID: chosen.applicationID }));
  assert.equal(first.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_PENDING");
  assert.ok(store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, "the acceptance is pending, with no campaign running");

  const restarted = createRecruitment({
    store,
    members: world.service,
    ladders: ladders(),
    reputation: createReputation(),
    corpWallet,
    getCorporationRecord: (id) => (id === PLAYER_CORP_ID ? { ...world.corp } : null),
    now: () => world.clock.ms,
    setTimer: () => 1,
    clearTimer: () => {},
  });
  assert.equal(restarted.start().data.swept, 1, "a restart sweeps the pending acceptance");

  world.clock.ms += HOUR_MS;
  assert.equal(recruitment.sweep().data.settled, 1, "the sweep visits the corp");
  await backgroundSettles(() => !store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance);
  assert.equal(store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null, "the sweep finished the acceptance");
  assert.equal(store.getMember(chosen.characterID).careerRole, chosen.careerRole, "the applicant joined");
  assert.equal(corpWallet.divisions.get(1000), balance - chosen.ask, "charged once");
  world.clock.ms += HOUR_MS;
  assert.equal(recruitment.sweep().data.swept, 0, "nothing left to retry");
});

// A world whose CEO mails are kept, with the sweep timer under the test's hand.
function campaignWorld(options = {}) {
  const mails = [];
  const timers = [];
  const world = buildWorld({
    ...options,
    recruitment: {
      notifyCEO: (notice) => {
        mails.push(notice);
        return { success: true };
      },
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => {},
      ...(options.recruitment || {}),
    },
  });
  return { ...world, mails, timers };
}

function serialsDrawn(world) {
  return (world.store.getRecruitment(PLAYER_CORP_ID).nextApplicationSerial || 1) - 1;
}

test("a campaign corp is swept hourly and its CEO is mailed each new applicant once, while still open", async () => {
  const world = campaignWorld();
  const { recruitment, mails, timers } = world;
  const started = await recruitment.startCampaign(ceo({ kind: "general", days: 3 }));
  assert.equal(started.success, true, started.errorMsg);
  assert.equal(recruitment.start().data.swept, 1);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, Math.floor(START_MS / PULSE_MS) * PULSE_MS + PULSE_MS + 60_000 - START_MS,
    "the sweep runs a minute after the next whole hour");

  const mailed = new Map();
  for (let hour = 0; hour < 48; hour += 1) {
    world.clock.ms += HOUR_MS;
    const swept = recruitment.sweep();
    assert.equal(swept.success, true);
  }
  for (const notice of mails) {
    assert.equal(notice.ceoID, CEO_ID);
    assert.equal(notice.corporationID, PLAYER_CORP_ID);
    for (const application of notice.applications) {
      assert.equal(mailed.has(application.applicationID), false, `${application.applicationID} mailed once`);
      mailed.set(application.applicationID, application);
      assert.ok(application.expiresInSeconds > (APPLICATION_TTL_MS - 2 * HOUR_MS) / 1000,
        "announced within two hours of applying");
    }
  }
  assert.ok(mailed.size > 0, "someone applied in two days of campaign");
  assert.equal(mailed.size, serialsDrawn(world), "every applicant drawn was announced");
  assert.equal(describe(world).history.some((entry) => entry.outcome === "expired unseen"), false,
    "a swept corp loses nobody unseen");
});

test("the CEO reading the tab marks applicants seen; a member reading it does not", async () => {
  const world = campaignWorld();
  const { recruitment, mails } = world;
  await recruitment.startCampaign(ceo({ kind: "general", days: 3 }));
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 24 });
  assert.equal(recruitment.describe({ corporationID: PLAYER_CORP_ID, characterID: 1 }).success, true);
  recruitment.sweep();
  assert.equal(mails.length, 1, "a member's look leaves them unseen by the CEO");
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 24 });
  describe(world);
  recruitment.sweep();
  assert.equal(mails.length, 1, "the CEO saw the second batch in the tab");
});

test("a corp whose lookup throws is skipped, and the hourly sweep keeps going", async () => {
  const lookupBroken = { on: false };
  const warnings = [];
  const world = campaignWorld({ lookupBroken, recruitment: { log: { warn: (line) => warnings.push(line) } } });
  const { recruitment, timers } = world;
  await recruitment.startCampaign(ceo({ kind: "general", days: 3 }));
  recruitment.start();
  assert.equal(timers.length, 1);
  const pulsedThrough = () => world.store.getRecruitment(PLAYER_CORP_ID).pulsedThroughWindow;
  const before = pulsedThrough();
  world.clock.ms += 2 * HOUR_MS;
  lookupBroken.on = true;
  timers[0].fn();
  assert.equal(timers.length, 2, "the next hourly sweep is scheduled even though the lookup threw");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`corp=${PLAYER_CORP_ID}: corporation lookup down`));
  assert.equal(pulsedThrough(), before, "nothing settles while the lookup is down");
  lookupBroken.on = false;
  timers[1].fn();
  assert.equal(timers.length, 3, "and it keeps going once the lookup recovers");
  assert.ok(pulsedThrough() > before, "the corp is settled once the lookup recovers");
  assert.equal(warnings.length, 1);
});

test("stop() during a sweep is not undone when the sweep reschedules", async () => {
  let world = null;
  world = campaignWorld({
    recruitment: {
      notifyCEO: () => {
        world.recruitment.stop();
        return { success: true };
      },
    },
  });
  const { recruitment, timers } = world;
  await recruitment.startCampaign(ceo({ kind: "general", days: 3 }));
  recruitment.start();
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 24 });
  timers[0].fn();
  assert.equal(timers.length, 1, "no sweep is scheduled after stop()");
  recruitment.start();
  assert.equal(timers.length, 2, "start() after stop() schedules the sweep again");
});

test("the sweep lets a corp go once its campaign is over, and a restart finds running campaigns", async () => {
  const world = campaignWorld();
  await world.recruitment.startCampaign(ceo({ kind: "general", days: 1 }));
  const restarted = createRecruitment({
    store: world.store,
    members: world.service,
    ladders: ladders(),
    reputation: createReputation(),
    corpWallet: world.corpWallet,
    getCorporationRecord: (id) => (id === PLAYER_CORP_ID ? { ...world.corp } : null),
    now: () => world.clock.ms,
    setTimer: () => 1,
    clearTimer: () => {},
  });
  assert.equal(restarted.start().data.swept, 1);
  world.clock.ms += DAY_MS + HOUR_MS;
  assert.equal(restarted.sweep().data.swept, 1, "kept for the hour the campaign ended in");
  world.clock.ms += 2 * HOUR_MS;
  assert.equal(restarted.sweep().data.swept, 0);
  assert.equal(restarted.sweep().data.settled, 0, "nothing left to settle");
});

test("a campaign nobody looks at leaves its expired applicants in history, from the same draws", async () => {
  const away = buildWorld();
  const watched = buildWorld();
  for (const world of [away, watched]) {
    const started = await world.recruitment.startCampaign(ceo({ kind: "general", days: 7 }));
    assert.equal(started.success, true, started.errorMsg);
  }
  for (let hour = 0; hour < 5 * 24; hour += 1) {
    watched.clock.ms += HOUR_MS;
    describe(watched);
  }
  away.clock.ms += 5 * DAY_MS;
  const history = describe(away).history;
  const missed = history.find((entry) => entry.outcome === "expired unseen");
  assert.ok(missed, "the lost applicants are in history");
  assert.ok(missed.fromCampaign > 0 && missed.fromCampaign <= missed.count);
  assert.match(missed.name, /^\d+ applicants? \(\d+ from paid campaign hours\)$/);
  assert.equal(history.some((entry) => entry.outcome === "turned away (list full)"), false);
  assert.equal(missed.count + serialsDrawn(away), serialsDrawn(watched),
    "missed plus opened is everyone the hourly reader saw apply");

  const again = describe(away).history.filter((entry) => entry.outcome === "expired unseen");
  assert.equal(again.length, 1, "counted once");
});

test("the applicant mail names each pilot, escapes names and says where to answer", () => {
  const { title, body } = buildApplicantMail({
    corporationName: "Ashen Veil Industries",
    applications: [
      { name: "Kai <b>Ro</b>", tier: "rookie", careerTitle: "Hauler", ask: 0, expiresInSeconds: 23 * 3600 },
      { name: "Vel Ashe", tier: "veteran", careerTitle: "Miner", ask: 25_000_000, expiresInSeconds: 20 * 3600 + 5 },
    ],
  });
  assert.equal(title, "2 new applicants to Ashen Veil Industries");
  assert.match(body, /Kai &lt;b&gt;Ro&lt;\/b&gt;: rookie Hauler, asks no join bonus, withdraws in 23h/);
  assert.match(body, /Vel Ashe: veteran Miner, asks a 25M ISK join bonus, withdraws in 20h/);
  assert.match(body, /LU Command, Corp window, Recruitment tab/);
  assert.equal(buildApplicantMail({ applications: [{ name: "A", tier: "rookie", careerRole: "miner" }] }).title,
    "1 new applicant to your corporation");
});

test("the applicant mail goes through stock EVE mail as an automated mail from the corp", () => {
  const engine = require(path.join(src, "modApi"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID;
  const ceoID = fixtures.PLAYER_CEO_CHARACTER_ID;
  const { title, body } = buildApplicantMail({
    corporationName: "Test Corp",
    applications: [{ name: "Kai Ro", tier: "rookie", careerTitle: "Hauler", ask: 0, expiresInSeconds: 23 * 3600 }],
  });
  const sent = engine.mailState.sendMail({
    senderID: corporationID,
    toCharacterIDs: [ceoID],
    title,
    body,
    saveSenderCopy: false,
    statusMask: engine.mailState.MAIL_STATUS_MASK_AUTOMATED,
  });
  assert.equal(sent.success, true, sent.errorMsg);
  const entry = engine.mailState.getMailboxEntries(ceoID).find((item) => item.message.messageID === sent.messageID);
  assert.ok(entry, "the CEO's mailbox holds it");
  assert.equal(entry.message.senderID, corporationID);
  assert.equal(entry.message.title, "1 new applicant to Test Corp");
  assert.ok((entry.status.statusMask & engine.mailState.MAIL_STATUS_MASK_AUTOMATED) !== 0);
});

for (const fault of ["refused", "missing", "throw"]) {
  test("an unpaid personal join bonus stays pending and retries once: " + fault, async () => {
    const base = memoryRepo();
    let blocked = true;
    const repo = { ...base, write(table, itemPath, value) {
      if (blocked && table === "playerCorpMembers" && itemPath.startsWith("/wallets/")) {
        if (fault === "throw") throw Error("PERSONAL_WRITE_DOWN");
        return fault === "missing" ? undefined : { success: false, errorMsg: "PERSONAL_WRITE_DOWN" };
      }
      return base.write(table, itemPath, value);
    } };
    const world = buildWorld({ repo });
    for (const careerRole of STUB_LADDERS.listCareers()) world.recruitment.setJoinBonus(ceo({ careerRole, amount: 100_000_000 }));
    world.recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 168 });
    const applications = describe(world).applications.filter(row => row.meetsAsk && row.ask > 0);
    assert.ok(applications.length >= 2);
    const [chosen, other] = applications;
    const before = world.corpWallet.getBalance(PLAYER_CORP_ID, 1000);
    const result = await world.recruitment.accept(ceo({ applicationID: chosen.applicationID }));
    assert.equal(result.success, false, "failed personal credit cannot finish acceptance");
    assert.equal(result.uncertain, true, "the joined member and pending bonus must be retried");
    const pending = world.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
    assert.equal(pending.application.applicationID, chosen.applicationID);
    assert.equal(world.service.listMembers(PLAYER_CORP_ID).length, 1);
    assert.equal(createMemberWallets({ store: world.store }).getBalance(chosen.characterID), 0);
    assert.equal(world.corpWallet.getBalance(PLAYER_CORP_ID, 1000), before - chosen.ask);
    const competing = await world.recruitment.accept(ceo({ applicationID: other.applicationID }));
    assert.equal(competing.uncertain, true);
    assert.equal(world.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance.application.applicationID, chosen.applicationID);
    blocked = false;
    const restarted = buildWorld({ repo, clock: world.clock, corpWallet: world.corpWallet });
    const resumed = await restarted.recruitment.resumePending(PLAYER_CORP_ID);
    assert.equal(resumed.success, true, resumed.errorMsg);
    assert.equal(restarted.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance, null);
    const wallet = createMemberWallets({ store: restarted.store }).getWallet(chosen.characterID);
    assert.equal(wallet.balance, chosen.ask);
    assert.equal(wallet.journal.length, 1);
    assert.equal(restarted.service.listMembers(PLAYER_CORP_ID).length, 1);
    assert.equal(world.corpWallet.getBalance(PLAYER_CORP_ID, 1000), before - chosen.ask);
    await restarted.recruitment.resumePending(PLAYER_CORP_ID);
    assert.equal(createMemberWallets({ store: restarted.store }).getWallet(chosen.characterID).journal.length, 1);
  });
}

test("a paid join bonus survives a refused acceptance-completion write without a second award", async () => {
  const base = memoryRepo();
  let blocked = true;
  const repo = { ...base, write(table, itemPath, row) {
    if (blocked && table === "playerCorpMembers" && itemPath.startsWith("/recruitment/") &&
        row.pendingAcceptance === null && row.history.some(entry => entry.outcome === "accepted")) {
      return { success: false, errorMsg: "COMPLETION_WRITE_DOWN" };
    }
    return base.write(table, itemPath, row);
  } };
  const world = buildWorld({ repo });
  for (const careerRole of STUB_LADDERS.listCareers()) world.recruitment.setJoinBonus(ceo({ careerRole, amount: 100_000_000 }));
  world.recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 168 });
  const chosen = describe(world).applications.find(row => row.meetsAsk && row.ask > 0);
  assert.ok(chosen);
  const before = world.corpWallet.getBalance(PLAYER_CORP_ID, 1000);
  const accepted = await world.recruitment.accept(ceo({ applicationID: chosen.applicationID }));
  assert.equal(accepted.success, false, "acceptance completion must be saved before success");
  assert.equal(accepted.uncertain, true);
  assert.ok(world.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance);
  assert.equal(createMemberWallets({ store: world.store }).getBalance(chosen.characterID), chosen.ask);
  blocked = false;
  const restarted = buildWorld({ repo, clock: world.clock, corpWallet: world.corpWallet });
  assert.equal((await restarted.recruitment.resumePending(PLAYER_CORP_ID)).success, true);
  assert.equal(world.corpWallet.getBalance(PLAYER_CORP_ID, 1000), before - chosen.ask);
  assert.equal(createMemberWallets({ store: restarted.store }).getWallet(chosen.characterID).journal.length, 1);
  const recruitment = restarted.store.getRecruitment(PLAYER_CORP_ID);
  assert.equal(recruitment.pendingAcceptance, null);
  assert.equal(recruitment.history.filter(entry => entry.outcome === "accepted").length, 1);
});

function selectPaidRecruit(world) {
  const corporationID = world.corp.corporationID;
  const requestedByCharacterID = world.corp.ceoID;
  for (const careerRole of STUB_LADDERS.listCareers()) {
    assert.equal(world.recruitment.setJoinBonus({ corporationID, requestedByCharacterID, careerRole, amount: 100_000_000 }).success, true);
  }
  assert.equal(world.recruitment.pulse({ corporationID, hours: 168 }).success, true);
  const candidate = world.recruitment.describe({ corporationID, characterID: requestedByCharacterID }).data.applications
    .find(row => row.meetsAsk && row.ask > 0);
  assert.ok(candidate);
  return candidate;
}

test("a signing debit waits until its exact intent is durable", async () => {
  let acknowledged = false;
  const world = buildWorld({ recruitment: { confirmAcceptance: () => ({ success: acknowledged }) } });
  const candidate = selectPaidRecruit(world);
  const held = await world.recruitment.accept(ceo({ applicationID: candidate.applicationID }));
  assert.equal(held.uncertain, true);
  assert.equal(held.errorMsg, "PLAYER_CORP_JOIN_BONUS_INTENT_PENDING");
  assert.equal(world.corpWallet.adjustCalls, 0);
  assert.equal(world.service.listMembers(PLAYER_CORP_ID).length, 0);
  acknowledged = true;
  const done = await world.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(done.success, true, done.errorMsg);
  assert.equal(done.data.characterID, candidate.characterID);
  assert.equal(world.corpWallet.journal.length, 1);
});

test("a held completion survives journal rollover without awarding a second bonus", async () => {
  let refuseCompletion = true;
  const world = buildWorld({ recruitment: { confirmAcceptance() {
    const row = world.store.getRecruitment(PLAYER_CORP_ID);
    return { success: !refuseCompletion || Boolean(row?.pendingAcceptance) };
  } } });
  const candidate = selectPaidRecruit(world);
  const first = await world.recruitment.accept(ceo({ applicationID: candidate.applicationID }));
  assert.equal(first.uncertain, true);
  assert.equal(first.errorMsg, "PLAYER_CORP_RECRUIT_COMPLETION_PENDING");
  const pending = world.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance;
  const key = pending.key + ":bonus";
  const wallets = createMemberWallets({ store: world.store });
  for (let index = 0; index <= 500; index += 1) {
    const posted = wallets.post({ characterID: candidate.characterID, key: "test-career:" + index, amount: 1 });
    assert.equal(posted.success, true, posted.errorMsg);
  }
  const wallet = world.store.getWallet(candidate.characterID);
  assert.equal(wallet.journal.some(entry => entry.key === key), false);
  assert.equal(wallet.joinBonusReceipt.key, key);
  assert.equal(wallet.joinBonusReceipt.amount, candidate.ask);
  refuseCompletion = false;
  const done = await world.recruitment.resumePending(PLAYER_CORP_ID);
  assert.equal(done.success, true, done.errorMsg);
  assert.equal(wallets.getBalance(candidate.characterID), candidate.ask + 501);
  assert.equal(world.corpWallet.journal.length, 1);
  assert.equal(world.service.listMembers(PLAYER_CORP_ID).length, 1);
  assert.equal(world.store.getRecruitment(PLAYER_CORP_ID).history.filter(entry => entry.outcome === "accepted").length, 1);
});

test("a different owner of the saved character ID cannot receive the signing bonus", async () => {
  const world = buildWorld();
  const candidate = selectPaidRecruit(world);
  const row = world.store.getRecruitment(PLAYER_CORP_ID);
  const application = row.applications.find(entry => entry.applicationID === candidate.applicationID);
  assert.ok(application);
  assert.equal(world.store.saveMember({ characterID: candidate.characterID, actorNumber: application.actorNumber,
    corporationID: PLAYER_CORP_ID + 1, careerRole: application.careerRole, state: "active" }).success, true);
  const held = await world.recruitment.accept(ceo({ applicationID: candidate.applicationID }));
  assert.equal(held.uncertain, true);
  assert.equal(held.errorMsg, "PLAYER_CORP_RECRUIT_MEMBER_IDENTITY_CONFLICT");
  assert.equal(world.store.getWallet(candidate.characterID), null);
  assert.ok(world.store.getRecruitment(PLAYER_CORP_ID).pendingAcceptance);
  assert.equal(world.corpWallet.journal.length, 1);
});

test("legacy signing debit recovery needs the exact existing treasury transaction", async () => {
  const bank = require(path.join(src, "services/corporation/corpWalletState"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID;
  const ceoID = fixtures.PLAYER_CEO_CHARACTER_ID;
  const division = 1002;
  const startingBalance = 500_000_000;
  assert.equal(bank.setCorporationWalletDivisionBalance(corporationID, division, startingBalance).success, true);
  const world = buildWorld({ corp: { corporationID, ceoID }, corpWallet: {
    getBalance: bank.getCorporationWalletBalance,
    adjust: bank.adjustCorporationWalletDivisionBalanceAsync,
  } });
  const chosen = selectPaidRecruit(world);
  const row = world.store.getRecruitment(corporationID);
  const application = row.applications.find(entry => entry.applicationID === chosen.applicationID);
  const key = "pcr-accept:" + corporationID + ":" + application.serial;
  const pending = { application, division, key, bonus: application.ask, steps: {}, starter: null, startedAtMs: world.clock.ms };
  assert.equal(world.store.saveRecruitment({ ...row, applications: row.applications.filter(entry => entry !== application),
    pendingAcceptance: pending }).success, true);
  const uncertain = await world.recruitment.resumePending(corporationID);
  assert.equal(uncertain.uncertain, true);
  assert.equal(bank.getCorporationWalletBalance(corporationID, division), startingBalance);
  assert.equal(world.store.getMember(chosen.characterID), null);

  const { CAREER_TITLES } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
  const description = "Join bonus: " + application.pilot.characterName + " (" + CAREER_TITLES[application.careerRole] + ")";
  const oldDebit = bank.adjustCorporationWalletDivisionBalance(corporationID, division, -application.ask, {
    description, entryTypeID: 10, ownerID1: corporationID,
    ownerID2: chosen.characterID, referenceID: chosen.characterID,
  });
  assert.equal(oldDebit.success, true, oldDebit.errorMsg);
  const done = await untilWalletAnswers(await world.recruitment.resumePending(corporationID),
    () => world.recruitment.resumePending(corporationID));
  assert.equal(done.success, true, done.errorMsg);
  assert.equal(done.data.characterID, chosen.characterID);
  assert.equal(bank.getCorporationWalletBalance(corporationID, division), startingBalance - application.ask);
  assert.equal(world.store.getWallet(chosen.characterID).joinBonusReceipt.amount, application.ask);
});

test("a saved legacy attempt 1 cannot reuse a refunded base treasury debit", async () => {
  const bank = require(path.join(src, "services/corporation/corpWalletState"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  const database = require(path.join(src, "gameStore"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID, ceoID = fixtures.PLAYER_CEO_CHARACTER_ID, division = 1003;
  const startingBalance = 500_000_000;
  assert.equal(bank.setCorporationWalletDivisionBalance(corporationID, division, startingBalance).success, true);
  const world = buildWorld({ corp: { corporationID, ceoID }, corpWallet: {
    getBalance: bank.getCorporationWalletBalance, adjust: bank.adjustCorporationWalletDivisionBalanceAsync,
  } });
  const chosen = selectPaidRecruit(world), row = world.store.getRecruitment(corporationID);
  const application = row.applications.find(entry => entry.applicationID === chosen.applicationID);
  const key = "pcr-accept:" + corporationID + ":" + application.serial;
  const { CAREER_TITLES } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
  const debit = bank.adjustCorporationWalletDivisionBalance(corporationID, division, -application.ask, {
    description: "Join bonus: " + application.pilot.characterName + " (" + CAREER_TITLES[application.careerRole] + ")",
    entryTypeID: 10, ownerID1: corporationID, ownerID2: chosen.characterID, referenceID: chosen.characterID,
  });
  assert.equal(debit.success, true);
  assert.equal(bank.adjustCorporationWalletDivisionBalance(corporationID, division, application.ask, {
    description: "Join bonus refund", entryTypeID: 10,
    ownerID1: corporationID, ownerID2: corporationID, referenceID: corporationID,
  }).success, true);
  assert.equal(database.flushTableSync("corporationRuntime").success, true);
  assert.equal(bank.getCorporationWalletBalance(corporationID, division), startingBalance);
  assert.equal(world.store.saveRecruitment({ ...row, applications: row.applications.filter(entry => entry !== application),
    pendingAcceptance: { application: { ...application, bonusAttempt: 1 }, division, key, bonus: application.ask,
      steps: {}, starter: null, startedAtMs: world.clock.ms } }).success, true);
  const held = await world.recruitment.resumePending(corporationID);
  assert.equal(held.uncertain, true, "a refunded base debit cannot fund another attempt: " + JSON.stringify(held));
  assert.equal(world.store.getMember(chosen.characterID), null);
  assert.equal(world.store.getWallet(chosen.characterID), null);
  assert.equal(world.store.getRecruitment(corporationID).pendingAcceptance.key, key);
  assert.equal(world.store.getRecruitment(corporationID).pendingAcceptance.application.bonusAttempt, 1);
  assert.equal(bank.getCorporationWalletBalance(corporationID, division), startingBalance);
});

test("legacy receipt recovery binds the exact attempt and never falls back past contradictory proof", async t => {
  const bank = require(path.join(src, "services/corporation/corpWalletState"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  const database = require(path.join(src, "gameStore"));
  const { createTableRepository } = require(path.join(src, "gameStore/tableRepository"));
  const { CAREER_TITLES } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID, ceoID = fixtures.PLAYER_CEO_CHARACTER_ID;
  const owner = createTableRepository("service:account", { strict: true }), ownerPath = "/corporation:" + corporationID;
  const previous = owner.read("walletAuthorityState", ownerPath);
  const previousRow = previous.success ? JSON.parse(JSON.stringify(previous.data)) : null;
  t.after(() => previousRow ? owner.write("walletAuthorityState", ownerPath, previousRow) : owner.remove("walletAuthorityState", ownerPath));
  const cases = [
    { name: "a paid retry refund invalidates even the exact base debit", division: 1001, attempt: 0, refund: true },
    { name: "a refund retry key collision cannot confirm an exact debit", division: 1002, attempt: 1, refundCollision: true },
    { name: "a positive exact unrefunded attempt 1 resumes its original ID", division: 1004, attempt: 1, accepted: true },
    { name: "a mismatched current receipt cannot use an older journal", division: 1005, attempt: 1, mismatch: true },
    { name: "a malformed current base receipt cannot use its matching journal", division: 1006, attempt: 0, malformed: true },
  ];
  for (const entry of cases) await t.test(entry.name, async () => {
    owner.remove("walletAuthorityState", ownerPath);
    const startingBalance = 500_000_000;
    assert.equal(bank.setCorporationWalletDivisionBalance(corporationID, entry.division, startingBalance).success, true);
    const world = buildWorld({ corp: { corporationID, ceoID }, corpWallet: {
      getBalance: bank.getCorporationWalletBalance, adjust: bank.adjustCorporationWalletDivisionBalanceAsync,
    } });
    const chosen = selectPaidRecruit(world), row = world.store.getRecruitment(corporationID);
    const application = row.applications.find(candidate => candidate.applicationID === chosen.applicationID);
    const key = "pcr-accept:" + corporationID + ":" + application.serial;
    const commandID = key + ":bonus" + (entry.attempt ? ":" + entry.attempt : "");
    const debit = bank.adjustCorporationWalletDivisionBalance(corporationID, entry.division, -application.ask, {
      description: "Join bonus: " + application.pilot.characterName + " (" + CAREER_TITLES[application.careerRole] + ")",
      entryTypeID: 10, ownerID1: corporationID, ownerID2: chosen.characterID, referenceID: chosen.characterID,
    });
    assert.equal(debit.success, true);
    // These declared owner-receipt fixtures retain actual bank journal results.
    // No separate Wallet process or transport is represented by this test.
    const current = { commandID, commandType: "corporation.adjust-isk", result: entry.malformed ? null : {
      ...debit, data: { ...debit.data, journalEntry: { ...debit.data.journalEntry,
        ...(entry.mismatch ? { amount: -application.ask - 1 } : {}) } },
    } };
    const receipts = [current];
    if (entry.refund || entry.refundCollision) {
      const refundID = commandID.replace(":bonus", ":bonus-refund") + ":retry:1";
      const options = {
        description: "Join bonus refund", entryTypeID: 10,
        ownerID1: corporationID, ownerID2: corporationID, referenceID: corporationID,
        ...(entry.refundCollision ? { idempotencyKey: refundID } : {}),
      };
      if (entry.refundCollision) {
        // Exercise the bank's own collision reply without an authority mismatch flag.
        assert.equal(bank.adjustCorporationWalletDivisionBalance(corporationID, entry.division, 1, options).success, true);
      }
      const refund = bank.adjustCorporationWalletDivisionBalance(corporationID, entry.division, application.ask, options);
      if (entry.refundCollision) {
        assert.deepEqual(refund, { success: false, errorMsg: "IDEMPOTENCY_KEY_REUSED" });
      } else {
        assert.equal(refund.success, true);
      }
      receipts.push({ commandID: refundID, commandType: "corporation.adjust-isk", result: refund });
    }
    const runtime = require(path.join(src, "services/corporation/corporationRuntimeState")).getCorporationRuntime(corporationID);
    assert.equal(owner.write("walletAuthorityState", ownerPath, { corporationID,
      wallet: { ...runtime.wallet, authorityReceipts: receipts } }).success, true);
    assert.equal(database.flushTableSync("corporationRuntime").success, true);
    assert.equal(database.flushTableSync("walletAuthorityState").success, true);
    assert.equal(world.store.saveRecruitment({ ...row, applications: row.applications.filter(candidate => candidate !== application),
      pendingAcceptance: { application: { ...application, bonusAttempt: entry.attempt }, division: entry.division,
        key, bonus: application.ask, steps: {}, starter: null, startedAtMs: world.clock.ms } }).success, true);
    const before = bank.getCorporationWalletBalance(corporationID, entry.division);
    const result = await world.recruitment.resumePending(corporationID);
    if (entry.accepted) {
      assert.equal(result.success, true, JSON.stringify(result));
      assert.equal(world.store.getWallet(chosen.characterID).joinBonusReceipt.amount, application.ask);
      assert.equal(world.store.getMember(chosen.characterID).characterID, chosen.characterID);
      assert.equal(world.store.getRecruitment(corporationID).pendingAcceptance, null);
      assert.equal(owner.read("walletAuthorityState", ownerPath).data.wallet.authorityReceipts[0].commandID, commandID);
    } else {
      assert.equal(result.uncertain, true, JSON.stringify(result));
      assert.equal(world.store.getMember(chosen.characterID), null);
      assert.equal(world.store.getWallet(chosen.characterID), null);
      assert.equal(world.store.getRecruitment(corporationID).pendingAcceptance.key, key);
      assert.equal(world.store.getRecruitment(corporationID).pendingAcceptance.application.bonusAttempt, entry.attempt);
    }
    assert.equal(bank.getCorporationWalletBalance(corporationID, entry.division), before, "recovery never issues a new debit");
  });
});

test("a managed unreadable Wallet owner cannot use Game's matching legacy journal", async t => {
  const bank = require(path.join(src, "services/corporation/corpWalletState"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  const authority = require(path.join(src, "services/account/walletCommandAuthority"));
  const database = require(path.join(src, "gameStore"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID, division = 1001;
  assert.equal(bank.setCorporationWalletDivisionBalance(corporationID, division, 500_000_000).success, true);
  const options = { description: "Join bonus: Unreadable Owner (Miner)", entryTypeID: 10,
    ownerID1: corporationID, ownerID2: 2129000300, referenceID: 2129000300 };
  assert.equal(bank.adjustCorporationWalletDivisionBalance(corporationID, division, -1000, options).success, true);
  assert.equal(database.flushTableSync("corporationRuntime").success, true);
  let dispatched = 0;
  await authority.enableWalletAuthorityProcess({ start: false, transport: { async execute() {
    dispatched += 1; throw new Error("legacy recovery must not dispatch a new debit");
  } } });
  t.after(() => authority._resetWalletAuthorityExecutionModeForTests());
  const originalRead = database.read, originalPersisted = database.readPersisted;
  // Exercise the real owner's null result, including its standalone seed read.
  // Game still has its genuine matching debit; no Wallet service is launched.
  t.mock.method(database, "read", (table, selected) => table === "walletAuthorityState"
    ? { success: false, errorMsg: "CONTROLLED_OWNER_READ_ERROR", data: null } : originalRead(table, selected));
  t.mock.method(database, "readPersisted", (table, selected) => table === "corporationRuntime"
    ? { success: false, errorMsg: "CONTROLLED_OWNER_READ_ERROR", data: null } : originalPersisted(table, selected));
  const held = await bank.adjustCorporationWalletDivisionBalanceAsync(corporationID, division, -1000, options,
    { commandID: "pcr-accept:" + corporationID + ":910:bonus", source: "player-corp-recruitment-legacy-bonus" });
  assert.equal(held.pending, true, JSON.stringify(held));
  assert.equal(held.success, false);
  assert.equal(dispatched, 0);
  assert.equal(bank.getCorporationWalletBalance(corporationID, division), 499_999_000);
});

test("signing debit recovery waits for the process owner and rejects a mismatched receipt", async (t) => {
  const bank = require(path.join(src, "services/corporation/corpWalletState"));
  const authority = require(path.join(src, "services/account/walletCommandAuthority"));
  t.after(() => authority._resetWalletAuthorityExecutionModeForTests());
  const corp = 98000000;
  const recipient = 2129000200;
  const key = "pcr-accept:" + corp + ":200:bonus";
  const options = { idempotencyKey: key, description: "Join bonus: Test Pilot (Miner)", entryTypeID: 10,
    ownerID1: corp, ownerID2: recipient, referenceID: recipient };
  const metadata = { commandID: key, source: "player-corp-recruitment-bonus" };
  authority.expectWalletAuthorityProcess();
  const gated = await bank.adjustCorporationWalletDivisionBalanceAsync(corp, 1000, -1000, options, metadata);
  assert.deepEqual(gated, { success: false, pending: true, errorMsg: "WALLET_AUTHORITY_STARTUP_PENDING" });
  const legacy = await bank.adjustCorporationWalletDivisionBalanceAsync(corp, 1000, -1000, options,
    { ...metadata, source: "player-corp-recruitment-legacy-bonus" });
  assert.deepEqual(legacy, gated);
  let fingerprintMismatch = true;
  const journalEntry = { accountKey: 1000, amount: -1000, description: options.description, entryTypeID: 10,
    ownerID1: corp, ownerID2: recipient, referenceID: recipient };
  await authority.enableWalletAuthorityProcess({ start: false, transport: { async execute() {
    return { success: true, duplicate: true, fingerprintMismatch, data: { journalEntry } };
  } } });
  const expected = { success: false, pending: true, errorMsg: "WALLET_RECRUITMENT_DEBIT_MISMATCH" };
  assert.deepEqual(await bank.adjustCorporationWalletDivisionBalanceAsync(corp, 1000, -1000, options, metadata), expected);
  fingerprintMismatch = false;
  journalEntry.ownerID2 += 1;
  assert.deepEqual(await bank.adjustCorporationWalletDivisionBalanceAsync(corp, 1000, -1000, options, metadata), expected);
});

// P8 (boot pin 'wallet/scheduler non-ok outcome handled'): the join-bonus debit goes through the wallet authority's
// corporation.adjust-isk; a non-ok answer must log the fixed 'fund move of N ISK unsure:' text (whole ISK) or the install pin
// fails on the next boot. The authority commits then times out: the debit may have landed, the retry reuses the command ID.
test("P8: a join-bonus debit or refund the wallet answers non-ok on logs the fixed 'fund move of N ISK unsure' text (whole ISK), and the retry posts once under the same command ID", async () => {
  const logged = [];
  const log = { info: (line) => logged.push(String(line)), warn: (line) => logged.push(String(line)) };
  const wallet = fakeCorpWallet({ 1000: 500_000_000 });
  const calls = [];
  const adjustBase = wallet.adjust.bind(wallet);
  wallet.adjust = async (...args) => {
    calls.push(args[4].commandID);
    return adjustBase(...args);
  };
  // The join-bonus debit: the wallet authority commits, then its save times out (an error answer, the receipt kept).
  const corpWallet = commitThenThrowOnce(wallet, (id) => /^pcr-accept:.*:bonus$/.test(id));
  const world = buildWorld({ corpWallet, recruitment: { log } });
  const { recruitment } = world;
  for (const role of ["miner", "combat", "logistics", "explorer", "industrialist"]) {
    recruitment.setJoinBonus(ceo({ careerRole: role, amount: 100_000_000 }));
  }
  recruitment.pulse({ corporationID: PLAYER_CORP_ID, hours: 72 });
  const asking = describe(world).applications.filter((entry) => entry.ask > 0);
  assert.ok(asking.length >= 1, "an applicant who asks for a bonus");
  const first = await recruitment.accept(ceo({ applicationID: asking[0].applicationID }));
  assert.equal(first.errorMsg, "PLAYER_CORP_RECRUIT_WALLET_PENDING");
  const PIN = /fund move of [0-9]+ ISK unsure: /;
  const bonusID = calls[0];
  assert.match(bonusID, /:bonus$/);
  assert.ok(logged.some((line) => PIN.test(line) && line.includes(bonusID)), `the bonus debit line matches the pin regex (${JSON.stringify(logged.slice(0, 4))})`);
  // The acceptance is retried under the same command ID; the wallet answers from its receipt: the bonus posted exactly once.
  await recruitment.resumePending(PLAYER_CORP_ID);
  assert.ok(calls.filter((id) => id === bonusID).length >= 2, "the debit was retried");
  assert.ok(calls.every((id) => id === bonusID), "every attempt used the same command ID");
  assert.equal(wallet.journal.filter((entry) => entry.commandID === bonusID).length, 1, "the bonus posted exactly once");

  // The refund credit (the join failed after the bonus was paid): the same fixed text, and no line the pin's bad regex can trip
  // ('failed .* timed out'); the unknown refund repeats its command ID, the retry answers from the receipt (one refund).
  const refund = refundWorld();
  const start = refund.replay.corp.balance[PLAYER_CORP_ID];
  const adjustRefund = refund.corpWallet.adjust;
  let armed = true;
  refund.corpWallet.adjust = async (...args) => {
    const result = await adjustRefund(...args);
    if (armed && String((args[4] || {}).commandID || "").endsWith(":bonus-refund")) {
      armed = false;
      throw new Error("wallet authority request timed out");
    }
    return result;
  };
  const abandon = await refund.recruitment.accept(ceo({ applicationID: refund.chosen.applicationID }));
  assert.equal(abandon.uncertain, true);
  const refundID = refund.replay.corp.adjusts.map((entry) => entry.commandID).filter((id) => id.endsWith(":bonus-refund"))[0];
  assert.ok(refundID, "the refund was tried");
  assert.ok(refund.logs.some((line) => PIN.test(line) && line.includes(refundID)), `the refund credit line matches the pin regex (${JSON.stringify(refund.logs.slice(0, 4))})`);
  const BAD = /failed: (FLUSH_ERROR|AMBIGUOUS)|failed.*timed out/;
  assert.ok(!refund.logs.some((line) => BAD.test(line)), `no refund line trips the pin's bad regex (${JSON.stringify(refund.logs.slice(0, 4))})`);
  await refund.recruitment.resumePending(PLAYER_CORP_ID);
  assert.ok(refund.replay.corp.adjusts.filter((entry) => entry.commandID === refundID).length >= 2, "the refund was retried");
  assert.equal(refund.replay.corp.balance[PLAYER_CORP_ID], start, "the bonus was refunded exactly once");
});

// ---- C29: the Monitor's "Recruitment rate" (0.5x-10x) ----

const crypto = require("node:crypto");
const corpConfig = require(path.join(src, "_secondary/playerCorporations/config"));

function recruitmentFingerprint(world, days) {
  const rows = watchApplicants(world, days).map((entry) => [entry.careerRole, entry.tier, entry.ask, entry.name]);
  return { count: rows.length, hash: crypto.createHash("sha1").update(JSON.stringify(rows)).digest("hex").slice(0, 12) };
}

function rateWorld(rate, options = {}) {
  return buildWorld({ ...options, recruitment: { ...(options.recruitment || {}), ...(rate === undefined ? {} : { recruitmentRate: () => rate }) } });
}

test("C29 1x is today's numbers exactly: no rate and a 1x rate draw the same applicants as before the setting", () => {
  const plain = recruitmentFingerprint(rateWorld(undefined), 14);
  const oneX = recruitmentFingerprint(rateWorld(1), 14);
  assert.deepEqual(oneX, plain);
  // Pinned from the code before the setting existed (LU 1.0 / an earlier commit): same seed, same applicants.
  assert.deepEqual(plain, GOLDEN_1X);
});

test("C29 10x brings about ten times the applicants and 0.5x about half", () => {
  const one = recruitmentFingerprint(rateWorld(1), 14).count;
  const ten = recruitmentFingerprint(rateWorld(10), 14).count;
  const half = recruitmentFingerprint(rateWorld(0.5), 14).count;
  assert.ok(one >= 20, `1x gives a sample (${one})`);
  assert.ok(ten >= one * 7 && ten <= one * 13, `10x is about ten times 1x (${ten} vs ${one})`);
  assert.ok(half >= one * 0.3 && half <= one * 0.7, `0.5x is about half of 1x (${half} vs ${one})`);
});

test("C29 the rate is read live: a change applies to the next hour drawn", () => {
  let rate = 1;
  const world = rateWorld(undefined, { recruitment: { recruitmentRate: () => rate } });
  const slow = watchApplicants(world, 7).length;
  rate = 10;
  const fast = watchApplicants(world, 7).length;
  assert.ok(fast >= slow * 4, `after raising the rate more applicants arrive (${slow} then ${fast})`);
});

test("C29 the caps hold at 10x: never more than 40 open, none older than 24 hours", () => {
  const rich = { playerMemberCount: () => 60, corp: { taxRate: 0 } };
  const world = rateWorld(10, { recruitment: rich });
  world.clock.ms += 90 * DAY_MS; // old corp, high reputation
  describe(world);
  let peak = 0;
  for (let step = 0; step < 24 * 6; step += 1) {
    world.clock.ms += 4 * HOUR_MS;
    const open = describe(world).applications;
    peak = Math.max(peak, open.length);
    assert.ok(open.length <= MAX_OPEN_APPLICATIONS, `open applications ${open.length} over the cap`);
    assert.ok(open.every((entry) => entry.expiresInSeconds <= APPLICATION_TTL_MS / 1000), "none lives past 24 h");
  }
  assert.equal(peak, MAX_OPEN_APPLICATIONS, "at 10x the cap is actually reached");
  const normal = rateWorld(1, { recruitment: rich });
  normal.clock.ms += 90 * DAY_MS;
  describe(normal);
  normal.clock.ms += 4 * HOUR_MS;
  assert.ok(describe(normal).applications.length < MAX_OPEN_APPLICATIONS, "1x does not reach it");
});

test("C29 the setting clamps to 0.5-10 and an unreadable value is 1x; an old settings file boots at 1x", () => {
  const rate = (value) => corpConfig.recruitmentRateOf({ playerCorpRecruitmentRate: value });
  assert.equal(rate(0), 0.5);
  assert.equal(rate(-1), 0.5);
  assert.equal(rate(0.1), 0.5);
  assert.equal(rate(100), 10);
  assert.equal(rate(10), 10);
  assert.equal(rate(0.5), 0.5);
  assert.equal(rate("3"), 3);
  for (const bad of ["text", "", null, undefined, NaN, {}, true]) assert.equal(rate(bad), 1, String(bad));
  assert.equal(corpConfig.recruitmentRateOf({}), 1, "an old settings file without the key");
  assert.equal(corpConfig.settingsFromConfig({}).recruitmentRate, 1);
  assert.equal(corpConfig.settingsFromConfig({ playerCorpRecruitmentRate: 100 }).recruitmentRate, 10);
  assert.equal(corpConfig.DEFAULTS.recruitmentRate, 1);
});

test("C29 the config schema carries the key: default 1, 0.5 through 10, env var", () => {
  const manager = require(path.join(src, "config"));
  const definition = manager.getConfigDefinitions().find((entry) => entry.key === "playerCorpRecruitmentRate");
  assert.ok(definition, "playerCorpRecruitmentRate is in the schema");
  assert.equal(definition.defaultValue, 1);
  assert.equal(definition.minValue, 0.5);
  assert.equal(definition.maxValue, 10);
  assert.equal(definition.envVar, "EVEJS_PLAYER_CORP_RECRUITMENT_RATE");
  assert.equal(definition.configFile, "xeve");
});
