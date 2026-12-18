"use strict";

// Player corporation members' careers: ladders authored by item name, skill
// maps seeded by tier, training at the stock rate toward the next rung, the
// plan retargeting when the career changes, trained levels feeding
// actor.pilotSkills, and the idempotent personal wallet.
//
// Ported from the LU Corp test of the same name that #485 (Dynamic Corp)
// deleted. #485 keeps the training, settling and wallet code, so the old
// assertions are run against it. Changes for #485's design, nothing else:
// - LU Corp's static career ladders (playerCorpCareers) are gone; ladders are
//   per corp, from each corp's "[Auto Corp]" fittings. A fixed test ladder
//   built the way the old one was (each rung's skills derived from its hull
//   and modules by item name) stands in, so training, settling and seeding
//   are checked against the same rungs as before;
// - the hauler career is merged into the industrialist's, so the career
//   change goes to combat (Merlin) instead of hauler (Badger);
// - a new member gets no hull (#485: it places a starter ship order), so the
//   list no longer says "flies Venture".
// Not ported:
// - "every career ladder builds from item names, and its rungs are the
//   doctrines' derived skills": removed by design (no static ladders);
//   per-corp ladders are covered by playerCorpCareers.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();
// Ladders resolve item names, so everything here needs the item registry.
const skip = reference.available ? false : reference.reason;

const src = path.join(__dirname, "..", "src");
const pilotDirectory = require(path.join(src, "space/npc/ambientTraffic/livingUniversePilotDirectory"));
const projection = require(path.join(src, "services/corporation/corpReadOnlyEmployeeProjection"));
const doctrineAuthoring = require(path.join(src, "space/npc/governance/doctrineAuthoring"));
const skillTrainingMath = require(path.join(src, "services/skills/training/skillTrainingMath"));
const liveFittingState = require(path.join(src, "services/fitting/liveFittingState"));
const fittedShipProfile = require(path.join(src, "space/npc/governance/fittedShipProfile"));
const { createPlayerCorpMemberStore } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberStore"));
const { createPlayerCorpMemberService } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
const { getActiveMemberDetail, setActiveMemberDetail } = require(path.join(src, "_secondary/playerCorporations/members/memberDetail"));
const { createSkillTraining } = require(path.join(src, "_secondary/playerCorporations/playerCorpTraining"));
const { createMemberWallets, MAX_JOURNAL_ENTRIES } = require(path.join(src, "_secondary/playerCorporations/playerCorpWallet"));
const { executeCorpMemberCommand } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberCommand"));

const SOURCE_ID = projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID;
const PLAYER_CORP_ID = 98_000_201;
const CEO_ID = 90_000_042;
const HQ_STATION_ID = 60_003_760;
const HQ_SYSTEM_ID = 30_000_142;
const HOUR_MS = 3_600_000;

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

// #485: a fixed ladder per career, each rung's skills derived from its hull
// and modules by item name as LU Corp's ladders were. Built once.
const TEST_LADDER_SPECS = Object.freeze({
  // As LU Corp authored it: the Covetor derives the Retriever's skills, so
  // Mining Barge V makes it its own rung.
  miner: [["Venture", ["Miner I"]], ["Retriever", ["Strip Miner I"]], ["Covetor", ["Strip Miner I"], { "Mining Barge": 5 }]],
  combat: [["Merlin", []], ["Cormorant", []], ["Caracal", []]],
  explorer: [["Heron", []], ["Buzzard", []]],
  logistics: [["Bantam", []], ["Osprey", []]],
  industrialist: [],
});
let sharedLadders = null;
function ladders() {
  if (sharedLadders) return sharedLadders;
  const byRole = {};
  for (const [role, rungs] of Object.entries(TEST_LADDER_SPECS)) {
    byRole[role] = rungs.map(([hullName, moduleNames, extra = {}], index) => {
      const hullTypeID = doctrineAuthoring.itemTypeIDByName(hullName);
      const moduleIDs = moduleNames.map((name) => doctrineAuthoring.itemTypeIDByName(name));
      const levels = new Map(doctrineAuthoring.derivePilotSkills([hullTypeID, ...moduleIDs]).map(({ typeID, level }) => [typeID, level]));
      for (const [name, level] of Object.entries(extra)) {
        const typeID = doctrineAuthoring.itemTypeIDByName(name);
        levels.set(typeID, Math.max(level, levels.get(typeID) || 0));
      }
      return {
        index,
        step: index + 1,
        rungID: `${role}_${index + 1}`,
        label: hullName,
        hullTypeID,
        hullName,
        requirements: [...levels].map(([typeID, level]) => ({ typeID, level, name: doctrineAuthoring.itemNameByTypeID(typeID) })),
      };
    });
  }
  sharedLadders = {
    getLadder: (role) => byRole[role] || [],
    isAvailable: () => true,
    listCareers: () => Object.keys(byRole),
    listHullDoctrines: () => [],
  };
  return sharedLadders;
}

function buildService(repo, clock, laddersOverride) {
  const store = createPlayerCorpMemberStore({ repo });
  const training = createSkillTraining({
    skillTrainingMath,
    liveFittingState,
    typeName: (typeID) => doctrineAuthoring.itemNameByTypeID(typeID),
  });
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory,
    chatRuntime: quietChat,
    getCorporationRecord: (corporationID) => (corporationID === PLAYER_CORP_ID
      ? { corporationID, corporationName: "Ashen Veil Industries", tickerName: "ASHV", isNPC: false, stationID: HQ_STATION_ID, ceoID: CEO_ID }
      : null),
    getStationByID: (stationID) => (stationID === HQ_STATION_ID ? { stationID, solarSystemID: HQ_SYSTEM_ID } : null),
    sourceID: SOURCE_ID,
    ladders: laddersOverride || ladders(),
    training,
    wallets: createMemberWallets({ store, now: () => clock.ms }),
    now: () => clock.ms,
  });
  return { service, store, training };
}

function roster(service) {
  const described = service.describeCorporation({ corporationID: PLAYER_CORP_ID, characterID: CEO_ID });
  assert.equal(described.success, true, described.errorMsg);
  return described.data;
}

// The stock omega rate on default attributes, read from skillTrainingMath
// rather than from the code under test.
function stockSpPerMinute(typeID) {
  const attributes = skillTrainingMath.normalizeCharacterAttributes({});
  return (attributes[skillTrainingMath.getPrimaryAttributeID(typeID)] +
    attributes[skillTrainingMath.getSecondaryAttributeID(typeID)] / 2) *
    skillTrainingMath.getGlobalTrainingSpeedMultiplier();
}

test.afterEach(() => {
  pilotDirectory.clear({ sourceID: SOURCE_ID });
});

test("a seeded rookie miner flies the Venture, trains toward the Retriever at the stock rate, and retargets as a combat pilot", { skip }, () => {
  const clock = { ms: 1_800_000_000_000 };
  const { service } = buildService(memoryRepo(), clock);
  const added = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner" });
  assert.equal(added.success, true, added.errorMsg);
  const characterID = added.data.member.characterID;

  let entry = roster(service).members[0];
  assert.equal(entry.characterID, characterID);
  assert.equal(entry.careerRole, "miner");
  assert.equal(entry.skills.qualifiedRung.label, "Venture");
  assert.equal(entry.skills.nextRung.label, "Retriever");
  const retrieverSkills = new Set(ladders().getLadder("miner")[1].requirements.map((rung) => rung.typeID));
  assert.ok(entry.skills.nextRung.requirements.every((requirement) => retrieverSkills.has(requirement.typeID) ||
    requirement.trainedLevel >= requirement.level), "the plan is the Retriever's skills and their prerequisites");
  assert.ok(retrieverSkills.has(entry.skills.training.typeID), "the skill in training is one the Retriever needs");

  // Ten minutes, or the rest of the step in training if that is shorter: SP
  // rises by exactly the stock rate for that skill.
  const trainingTypeID = entry.skills.training.typeID;
  const rate = stockSpPerMinute(trainingTypeID);
  assert.equal(entry.skills.training.spPerHour, Math.round(rate * 60));
  const minutes = Math.min(10, Math.floor(entry.skills.training.remainingSeconds / 60) - 1);
  assert.ok(minutes > 0);
  const before = entry.skills.totalSkillPoints;
  clock.ms += minutes * 60_000;
  entry = roster(service).members[0];
  assert.equal(entry.skills.totalSkillPoints - before, Math.floor(rate * minutes));
  assert.equal(entry.skills.training.typeID, trainingTypeID);

  // A day later the plan has moved on and the rung is closer.
  const progressBefore = entry.skills.nextRung.progress;
  clock.ms += 24 * HOUR_MS;
  entry = roster(service).members[0];
  assert.ok(entry.skills.nextRung.progress > progressBefore);
  assert.equal(entry.skills.nextRung.label, "Retriever");
  const minerPoints = entry.skills.totalSkillPoints;

  // Only the CEO changes careers.
  assert.equal(service.setCareerRole({
    corporationID: PLAYER_CORP_ID, characterID, careerRole: "combat", requestedByCharacterID: CEO_ID + 1,
  }).errorMsg, "PLAYER_CORP_CEO_REQUIRED");
  const changed = service.setCareerRole({
    corporationID: PLAYER_CORP_ID, characterID, careerRole: "combat", requestedByCharacterID: CEO_ID,
  });
  assert.equal(changed.success, true, changed.errorMsg);
  assert.equal(pilotDirectory.getPilotRecord(characterID).title, "Combat Pilot");

  entry = roster(service).members[0];
  assert.equal(entry.careerRole, "combat");
  assert.equal(entry.skills.totalSkillPoints, minerPoints, "training already done is kept");
  assert.equal(entry.skills.nextRung.label, "Merlin");
  const merlinSkills = new Set(ladders().getLadder("combat")[0].requirements.map((rung) => rung.typeID));
  assert.ok(merlinSkills.has(entry.skills.training.typeID), "the skill in training is one the Merlin needs");
  clock.ms += HOUR_MS;
  assert.ok(roster(service).members[0].skills.totalSkillPoints > minerPoints);
});

test("trained levels feed actor.pilotSkills and the fitted-ship skill map", { skip }, () => {
  const clock = { ms: 1_800_000_000_000 };
  const { service } = buildService(memoryRepo(), clock);
  const { member } = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner", tier: "veteran" }).data;
  const actor = service.getMemberActor(member.characterID);
  const skillMap = fittedShipProfile.resolveActorSkillMap(actor);
  for (const requirement of ladders().getLadder("miner")[1].requirements) {
    assert.ok(skillMap.get(requirement.typeID).skillLevel >= requirement.level, requirement.name);
  }
  // A veteran flies the Retriever and trains toward the Covetor.
  const entry = roster(service).members[0];
  assert.equal(entry.skills.qualifiedRung.label, "Retriever");
  assert.equal(entry.skills.nextRung.label, "Covetor");
});

test("settling is exact at any cadence and survives a restart", { skip }, async () => {
  const repo = memoryRepo();
  const clock = { ms: 1_800_000_000_000 };
  const first = buildService(repo, clock).service;
  const characterID = first.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "combat" }).data.member.characterID;
  const startMs = clock.ms;

  // Settled every 17 minutes for three days...
  for (let step = 0; step < (3 * 24 * 60) / 17; step += 1) {
    clock.ms += 17 * 60_000;
    assert.equal(first.settleMember(characterID).success, true);
  }
  const endMs = clock.ms;
  pilotDirectory.clear({ sourceID: SOURCE_ID });
  const restarted = buildService(repo, clock).service;
  await restarted.start();
  const stepped = roster(restarted).members[0].skills.totalSkillPoints;

  // ...matches a member never settled between the same two instants.
  const otherClock = { ms: startMs };
  const fresh = buildService(memoryRepo(), otherClock).service;
  fresh.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "combat" });
  otherClock.ms = endMs;
  assert.equal(roster(fresh).members[0].skills.totalSkillPoints, stepped);
});

test("a member row from before skills is seeded for its tier at start", { skip }, async () => {
  const repo = memoryRepo();
  const clock = { ms: 1_800_000_000_000 };
  const { service, store } = buildService(repo, clock);
  const { member } = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "explorer" }).data;
  const legacy = { ...store.getMember(member.characterID) };
  delete legacy.skills;
  delete legacy.trainedThroughMs;
  store.saveMember(legacy);
  pilotDirectory.clear({ sourceID: SOURCE_ID });

  await buildService(repo, clock).service.start();
  const saved = store.getMember(member.characterID);
  assert.equal(saved.trainedThroughMs, clock.ms);
  assert.equal(roster(service).members[0].skills.qualifiedRung.label, "Heron");
});

test("the personal wallet is idempotent per key and never goes below zero", () => {
  const repo = memoryRepo();
  const clock = { ms: 5_000 };
  const wallets = createMemberWallets({ store: createPlayerCorpMemberStore({ repo }), now: () => clock.ms });
  const characterID = 2_129_000_001;
  const credit = { characterID, key: "window:42", amount: 1_250_000.456, reason: "ore sale" };
  const first = wallets.post(credit);
  assert.equal(first.success, true, first.errorMsg);
  assert.equal(first.data.duplicate, false);
  assert.equal(first.data.balance, 1_250_000.46);
  const replay = wallets.post({ ...credit, amount: 9_999 });
  assert.equal(replay.data.duplicate, true);
  assert.deepEqual(replay.data.entry, first.data.entry);
  assert.equal(wallets.getBalance(characterID), 1_250_000.46);

  assert.equal(wallets.post({ characterID, key: "ship:1", amount: -2_000_000 }).errorMsg, "PLAYER_CORP_WALLET_INSUFFICIENT");
  assert.equal(wallets.post({ characterID, key: "ship:1", amount: -1_000_000 }).data.balance, 250_000.46);
  assert.equal(wallets.post({ characterID, key: "", amount: 5 }).errorMsg, "PLAYER_CORP_WALLET_KEY_REQUIRED");
  assert.equal(wallets.post({ characterID, key: "zero", amount: 0 }).errorMsg, "PLAYER_CORP_WALLET_AMOUNT_INVALID");

  // A restart reads the same ledger.
  const reread = createMemberWallets({ store: createPlayerCorpMemberStore({ repo }) }).getWallet(characterID);
  assert.equal(reread.balance, 250_000.46);
  assert.deepEqual(reread.journal.map((entry) => entry.key), ["window:42", "ship:1"]);

  for (let index = 0; index < MAX_JOURNAL_ENTRIES + 5; index += 1) {
    wallets.post({ characterID, key: `tick:${index}`, amount: 1 });
  }
  assert.equal(wallets.getWallet(characterID).journal.length, MAX_JOURNAL_ENTRIES);
});

test("/corpmember role changes a career and list shows the training", { skip }, () => {
  const clock = { ms: 1_800_000_000_000 };
  const { service } = buildService(memoryRepo(), clock);
  const session = { characterID: CEO_ID, corporationID: PLAYER_CORP_ID };
  const characterID = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner" }).data.member.characterID;
  // #485: a new member has no hull (it orders one), so no "flies Venture".
  assert.match(executeCorpMemberCommand(session, "list", { service }).message, /training for Retriever/);
  const changed = executeCorpMemberCommand(session, `role ${characterID} combat`, { service });
  assert.equal(changed.success, true, changed.message);
  assert.match(executeCorpMemberCommand(session, "list", { service }).message, /training for Merlin/);
  assert.equal(executeCorpMemberCommand({ ...session, characterID: CEO_ID + 1 }, `role ${characterID} miner`, { service }).success, false);
});

// The PI row's service wiring: describeCorporation hands the active member
// detail's piSummary (and the clock) to ladders.describeLadderSetup. Without
// this row the wiring could be removed and everything else stayed green.
test("the roster's ladderSetup gets the active member detail's piSummary and the clock", () => {
  const clock = { ms: 1_800_000_000_000 };
  const echo = { getLadder: () => [], isAvailable: () => true, listCareers: () => [], listHullDoctrines: () => [], describeLadderSetup: (corporationID, options) => ({ corporationID, options }) };
  const previous = getActiveMemberDetail();
  const summary = { planets: [{ name: "Alpha I" }], trips: [] };
  const asked = [];
  try {
    setActiveMemberDetail({ piSummary: (corporationID, characterIDs) => { asked.push([corporationID, characterIDs]); return summary; } });
    const { service } = buildService(memoryRepo(), clock, echo);
    const setup = roster(service).ladderSetup;
    assert.equal(setup.options.piSummary, summary, "the service passes memberDetail.piSummary through");
    assert.equal(setup.options.now, clock.ms);
    assert.equal(asked.length, 1);
    assert.equal(asked[0][0], PLAYER_CORP_ID);
    // a bare service (no member detail wired) sends null, not a crash
    setActiveMemberDetail(null);
    assert.equal(roster(buildService(memoryRepo(), clock, echo).service).ladderSetup.options.piSummary, null);
  } finally {
    setActiveMemberDetail(previous);
  }
});
