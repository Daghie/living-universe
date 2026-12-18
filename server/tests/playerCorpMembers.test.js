"use strict";

// Synthetic members of player corporations: they get a character ID in their own
// actor-number block, show in the corporation read projection, survive a
// restart with the same identity, and leave through the kick seam the native
// Members list calls.
//
// Ported from the LU Corp test of the same name that #485 (Dynamic Corp)
// deleted: #485 keeps this code, so the old assertions are run against it.
// Changes for #485's design, nothing else: career ladders are per corp
// (careers/corpLadders, from the corp's "[Auto Corp]" fits) and these tests
// need none of a ladder's rungs, so a stub ladder stands in; the hauler
// career is merged into the industrialist's. Every old test is ported.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const pilotDirectory = require(path.join(src, "space/npc/ambientTraffic/livingUniversePilotDirectory"));
const projection = require(path.join(src, "services/corporation/corpReadOnlyEmployeeProjection"));
const hirelingIdentity = require(path.join(src, "services/industrialHirelings/industrialHirelingIdentity"));
const {
  MEMBER_ACTOR_NUMBER_BASE,
  MEMBER_ACTOR_NUMBER_MAX,
  createPlayerCorpMemberStore,
} = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberStore"));
const {
  createPlayerCorpMemberService,
} = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
const { executeCorpMemberCommand } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberCommand"));
const { createSkillTraining } = require(path.join(src, "_secondary/playerCorporations/playerCorpTraining"));
const { createMemberWallets } = require(path.join(src, "_secondary/playerCorporations/playerCorpWallet"));

const SOURCE_ID = projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID;
const PLAYER_CORP_ID = 98_000_101;
const NPC_CORP_ID = 1_000_035;
const HQ_STATION_ID = 60_003_760;
const HQ_SYSTEM_ID = 30_000_142;
// #485: ladders are per corp, built from the corp's saved fittings.
const STUB_LADDERS = Object.freeze({
  getLadder: () => [],
  isAvailable: () => true,
  listCareers: () => ["miner", "combat", "logistics", "explorer", "industrialist"],
  listHullDoctrines: () => [],
});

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

function fakeChat() {
  const calls = [];
  return {
    calls,
    syncSyntheticCorporationMembers(pilots, options) { calls.push(["sync", pilots.map((p) => p.characterID), options.sourceID]); },
    upsertSyntheticCorporationMembers(pilots, options) { calls.push(["upsert", pilots.map((p) => p.characterID), options.sourceID]); },
    removeSyntheticPilotMembers(ids, options) { calls.push(["remove", ids, options.sourceID]); },
  };
}

function buildService(repo, overrides = {}) {
  const notifications = [];
  const chat = fakeChat();
  const store = createPlayerCorpMemberStore({ repo });
  const service = createPlayerCorpMemberService({
    store,
    ladders: STUB_LADDERS,
    training: createSkillTraining({
      skillTrainingMath: require(path.join(src, "services/skills/training/skillTrainingMath")),
      liveFittingState: require(path.join(src, "services/fitting/liveFittingState")),
    }),
    wallets: createMemberWallets({ store }),
    pilotDirectory,
    chatRuntime: chat,
    getCorporationRecord(corporationID) {
      if (corporationID === PLAYER_CORP_ID) return { corporationID, isNPC: false, stationID: HQ_STATION_ID, allianceID: null };
      if (corporationID === NPC_CORP_ID) return { corporationID, isNPC: true };
      return null;
    },
    getStationByID: (stationID) => (stationID === HQ_STATION_ID ? { stationID, solarSystemID: HQ_SYSTEM_ID } : null),
    notifyMemberChanged: (...args) => notifications.push(args),
    sourceID: SOURCE_ID,
    now: () => 1_000,
    ...overrides,
  });
  return { service, chat, notifications };
}

function memberIDsInProjection() {
  return projection.createCorporationReadOnlyEmployeeProjection({
    pilotDirectory,
    listCanonicalMembers: () => [],
    getCanonicalMember: () => null,
  }).listSyntheticEmployees(PLAYER_CORP_ID).map((member) => member.characterID);
}

// Seeded before any test reads corporation state, which indexes membership on
// first read.
const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
test.before(() => {
  fixtures.ensureCoreFixtures();
});

test.afterEach(() => {
  pilotDirectory.clear({ sourceID: SOURCE_ID });
  projection.unregisterSyntheticEmployeeRemover(SOURCE_ID);
});

test("the member block sits above the hireling block and inside the client's character range", () => {
  assert.ok(hirelingIdentity.ACTOR_NUMBER_MAX < MEMBER_ACTOR_NUMBER_BASE);
  assert.ok(hirelingIdentity.CREW_ACTOR_NUMBER_BASE < MEMBER_ACTOR_NUMBER_BASE);
  assert.equal(pilotDirectory.PILOT_CHARACTER_ID_BASE + MEMBER_ACTOR_NUMBER_MAX, 2_129_999_999);
});

test("the member table is owned, row-keyed and allocates from the block base", () => {
  const store = createPlayerCorpMemberStore();
  const first = store.allocateActorNumber();
  assert.equal(first.success, true, first.errorMsg);
  assert.equal(first.data.actorNumber, MEMBER_ACTOR_NUMBER_BASE + 1);
  assert.equal(store.allocateActorNumber().data.actorNumber, MEMBER_ACTOR_NUMBER_BASE + 2);
  const characterID = pilotDirectory.PILOT_CHARACTER_ID_BASE + first.data.actorNumber;
  assert.equal(store.saveMember({ characterID, corporationID: PLAYER_CORP_ID, state: "active" }).success, true);
  assert.deepEqual(store.listMembers({ corporationID: PLAYER_CORP_ID }).map((row) => row.characterID), [characterID]);
  assert.deepEqual(store.listMembers({ corporationID: PLAYER_CORP_ID + 1 }), []);
  assert.equal(store.removeMember(characterID).success, true);
  assert.equal(store.getMember(characterID), null);
});

test("an added member is a synthetic pilot of the corp, listed in the projection and corp chat", () => {
  const { service, chat, notifications } = buildService(memoryRepo());
  const added = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner" });
  assert.equal(added.success, true, added.errorMsg);
  const { member, pilot } = added.data;
  assert.equal(member.characterID, pilotDirectory.PILOT_CHARACTER_ID_BASE + MEMBER_ACTOR_NUMBER_BASE + 1);
  assert.equal(member.tier, "rookie");
  assert.equal(pilot.pilotSourceID, SOURCE_ID);
  assert.equal(pilot.corporationID, PLAYER_CORP_ID);
  assert.equal(pilot.stationID, HQ_STATION_ID);
  // Docked at home, so in its Local.
  assert.equal(pilot.localVisible, true);
  assert.equal(pilot.title, "Miner");
  assert.deepEqual(memberIDsInProjection(), [member.characterID]);
  assert.deepEqual(chat.calls, [["upsert", [member.characterID], SOURCE_ID]]);
  assert.deepEqual(notifications[0].slice(0, 3), [PLAYER_CORP_ID, member.characterID, null]);
  assert.deepEqual(notifications[0][3].nextSnapshot, { characterID: member.characterID, corporationID: PLAYER_CORP_ID });
});

test("members are refused for NPC corporations, unknown roles and unknown tiers", () => {
  const { service } = buildService(memoryRepo());
  assert.equal(service.addMember({ corporationID: NPC_CORP_ID, careerRole: "miner" }).errorMsg, "PLAYER_CORP_REQUIRED");
  assert.equal(service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "pirate" }).errorMsg, "PLAYER_CORP_MEMBER_ROLE_INVALID");
  assert.equal(service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner", tier: "ace" }).errorMsg, "PLAYER_CORP_MEMBER_TIER_INVALID");
});

test("a restart republishes every member with the same identity", async () => {
  const repo = memoryRepo();
  const first = buildService(repo).service;
  const miner = first.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner" }).data;
  // #485: the hauler career is merged into the industrialist's.
  const industrialist = first.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "industrialist", tier: "veteran" }).data;
  pilotDirectory.clear({ sourceID: SOURCE_ID });
  assert.deepEqual(memberIDsInProjection(), []);

  const { service, chat } = buildService(repo);
  const started = await service.start();
  assert.equal(started.data.publishedCount, 2);
  assert.deepEqual(memberIDsInProjection(), [miner.member.characterID, industrialist.member.characterID]);
  assert.equal(pilotDirectory.getPilotRecord(miner.member.characterID).characterName, miner.pilot.characterName);
  assert.equal(pilotDirectory.getPilotRecord(industrialist.member.characterID).title, "Industrialist");
  assert.deepEqual(chat.calls, [["sync", [miner.member.characterID, industrialist.member.characterID], SOURCE_ID]]);
  const third = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "explorer" }).data;
  assert.equal(third.member.characterID, industrialist.member.characterID + 1, "actor numbers are not reused");
});

test("the kick seam removes a member; hireling pilots stay unkickable", async () => {
  const repo = memoryRepo();
  const { service, chat, notifications } = buildService(repo);
  const { member } = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "combat" }).data;
  projection.registerSyntheticEmployeeRemover(SOURCE_ID, service.removeMember);

  assert.equal(projection.canRemoveSyntheticCorporationEmployee(PLAYER_CORP_ID, member.characterID), true);
  assert.equal(projection.canRemoveSyntheticCorporationEmployee(PLAYER_CORP_ID + 1, member.characterID), false);
  const removed = projection.removeSyntheticCorporationEmployee(PLAYER_CORP_ID, member.characterID);
  assert.equal(removed.success, true, removed.errorMsg);
  assert.equal(pilotDirectory.getPilotRecord(member.characterID), null);
  assert.deepEqual(memberIDsInProjection(), []);
  assert.deepEqual(chat.calls.at(-1), ["remove", [member.characterID], SOURCE_ID]);
  const leave = notifications.at(-1);
  assert.deepEqual(leave[2], { characterID: member.characterID, corporationID: PLAYER_CORP_ID });
  assert.equal(leave[3].nextSnapshot, null);
  assert.equal(service.listMembers(PLAYER_CORP_ID).length, 0);
  assert.equal(createPlayerCorpMemberStore({ repo }).getMember(member.characterID).state, "departed");
  assert.equal(projection.removeSyntheticCorporationEmployee(PLAYER_CORP_ID, member.characterID), null);

  // A restart does not bring a kicked member back.
  pilotDirectory.clear({ sourceID: SOURCE_ID });
  assert.equal((await buildService(repo).service.start()).data.publishedCount, 0);

  pilotDirectory.syncActorChanges([{
    actorID: "industrial_crew_actor_7000001",
    role: "miner",
    corporationID: PLAYER_CORP_ID,
    currentSystemID: HQ_SYSTEM_ID,
  }], {
    sourceID: projection.INDUSTRIAL_HIRELING_PILOT_SOURCE_ID,
    resolvePresence: () => ({ solarSystemID: HQ_SYSTEM_ID, corporationChatVisible: true }),
  });
  try {
    const crewID = pilotDirectory.PILOT_CHARACTER_ID_BASE + 7_000_001;
    assert.deepEqual(memberIDsInProjection(), [crewID]);
    assert.equal(projection.canRemoveSyntheticCorporationEmployee(PLAYER_CORP_ID, crewID), false);
    assert.equal(projection.removeSyntheticCorporationEmployee(PLAYER_CORP_ID, crewID), null);
  } finally {
    pilotDirectory.clear({ sourceID: projection.INDUSTRIAL_HIRELING_PILOT_SOURCE_ID });
  }
});

test("the native kick RPCs remove a member, and a sitting CEO cannot found a second corp", () => {
  const CorpRegistry = require(path.join(src, "services/corporation/corpRegistryRuntime"));
  const corporationState = require(path.join(src, "services/corporation/corporationState"));
  const corporationID = fixtures.PLAYER_CORPORATION_ID;
  const ceoID = fixtures.PLAYER_CEO_CHARACTER_ID;
  assert.equal(corporationState.getCorporationRecord(corporationID).ceoID, ceoID);

  const { service } = buildService(memoryRepo(), {
    getCorporationRecord: corporationState.getCorporationRecord,
    getStationByID: () => null,
  });
  projection.registerSyntheticEmployeeRemover(SOURCE_ID, service.removeMember);
  const [first, second, third] = ["miner", "industrialist", "combat"].map((careerRole) =>
    service.addMember({ corporationID, careerRole }).data.member.characterID);

  const registry = new CorpRegistry();
  const session = { characterID: ceoID, charid: ceoID, corporationID, corpid: corporationID };
  const listed = () => projection.listCorporationMembersForRead(corporationID)
    .filter((member) => member.readOnlySyntheticEmployee === true)
    .map((member) => member.characterID);
  assert.deepEqual(listed(), [first, second, third]);
  assert.equal(registry.Handle_CanBeKickedOut([first], session), 1);
  assert.equal(registry.Handle_KickOutMember([first], session), null);
  assert.deepEqual(listed(), [second, third]);
  const result = registry.Handle_KickOutMembers([[second, third]], session);
  const kicked = result.entries.find(([key]) => key === "kicked")[1];
  assert.deepEqual(kicked.items, [second, third]);
  assert.deepEqual(listed(), []);
  assert.equal(registry.Handle_CanBeKickedOut([first], session), 0);

  assert.throws(
    () => registry.Handle_AddCorporation(["Second Corp", "SEC2", "", "", 0], session),
    (error) => JSON.stringify(error && error.machoErrorResponse || error.message).includes("CrpCEOCanNotQuit"),
  );
});

test("native dismissal reports pending during Corp startup until the member owner runs", () => {
  const CorpRegistry = require(path.join(src, "services/corporation/corpRegistryRuntime"));
  const corporationState = require(path.join(src, "services/corporation/corporationState"));
  const { holdMemberChanges } = require(path.join(src, "_secondary/playerCorporations/wiring"));
  const corporationID = fixtures.PLAYER_CORPORATION_ID;
  const ceoID = fixtures.PLAYER_CEO_CHARACTER_ID;
  const session = { characterID: ceoID, charid: ceoID, corporationID, corpid: corporationID };
  const { service } = buildService(memoryRepo(), {
    getCorporationRecord: corporationState.getCorporationRecord,
    getStationByID: () => null,
  });
  const first = service.addMember({ corporationID, careerRole: "miner" }).data.member.characterID;
  const second = service.addMember({ corporationID, careerRole: "combat" }).data.member.characterID;
  const held = holdMemberChanges({
    service, projection, sourceID: SOURCE_ID, headquarters: { registerHeadquartersListener() {} },
  });
  const registry = new CorpRegistry();
  assert.throws(
    () => registry.Handle_KickOutMember([first], session),
    (error) => JSON.stringify(error.machoErrorResponse || error.message).includes("dismissal is queued"),
  );
  const result = registry.Handle_KickOutMembers([[second]], session);
  const items = (key) => result.entries.find(([name]) => name === key)[1].items;
  assert.deepEqual(items("kicked"), []);
  assert.deepEqual(items("notKicked"), [second]);
  const listed = () => projection.listCorporationMembersForRead(corporationID)
    .filter((member) => member.readOnlySyntheticEmployee === true)
    .map((member) => member.characterID);
  assert.deepEqual(listed(), [first, second]);
  held.live();
  assert.deepEqual(listed(), []);
});

test("/corpmember adds to the issuer's corporation and lists its members", () => {
  const { service } = buildService(memoryRepo());
  const session = { characterID: 90_000_001, corporationID: PLAYER_CORP_ID };
  const added = executeCorpMemberCommand(session, "add logistics veteran", { service });
  assert.equal(added.success, true, added.message);
  assert.match(added.message, /veteran logistics/);
  assert.match(executeCorpMemberCommand(session, "list", { service }).message, /1 NPC member/);
  assert.equal(executeCorpMemberCommand(session, "add", { service }).success, false);
  assert.equal(executeCorpMemberCommand({ corporationID: NPC_CORP_ID }, "add miner", { service }).success, false);
});

test("dismissal preserves accepted fleet custody and refuses native gear without its durable owner", () => {
  const repo = memoryRepo();
  let presence = { opID: PLAYER_CORP_ID + "-1", state: "docked" }, prepared = 0;
  const { service } = buildService(repo, {
    opPresence: () => presence,
    prepareDismissalReturns() { prepared++; throw Error("must not prepare gear before ownership checks"); },
    setTimer: () => null, clearTimer() {},
  });
  const member = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "combat" }).data.member;
  const store = createPlayerCorpMemberStore({ repo });
  const hull = { hullID: member.characterID + "-1", itemID: 123456, source: "issued", typeID: 603 };
  store.saveMember({ ...store.getMember(member.characterID), hangar: [hull], activeHullID: hull.hullID });
  const before = store.getMember(member.characterID);
  const busy = service.removeMember(PLAYER_CORP_ID, member.characterID);
  assert.equal(busy.success, false);
  assert.equal(busy.errorMsg, "PLAYER_CORP_MEMBER_ON_OPERATION");
  assert.equal(prepared, 0);
  assert.deepEqual(store.getMember(member.characterID), before);
  presence = null;
  const unsupported = service.removeMember(PLAYER_CORP_ID, member.characterID);
  assert.equal(unsupported.success, false);
  assert.equal(unsupported.errorMsg, "PLAYER_CORP_RETURN_OWNER_UNAVAILABLE");
  assert.equal(prepared, 0);
  assert.deepEqual(store.getMember(member.characterID), before);
  // This old constructor remains valid for pilots with no native issued gear.
  store.saveMember({ ...before, hangar: [], activeHullID: null });
  assert.equal(service.removeMember(PLAYER_CORP_ID, member.characterID).success, true);
  assert.equal(store.getMember(member.characterID).state, "departed");
  service.stop();
});
