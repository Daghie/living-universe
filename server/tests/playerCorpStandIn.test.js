"use strict";

require("./helpers/testEnv")();

// playerCorporations/standin: the provider Dynamic Corp registers with luFleetCore's
// stand-in layer, and the sessions members act through.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createStandIn } = require("../src/_secondary/playerCorporations/standin/standIn");
const { createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");

const CORP = 98000001;
const MEMBER = 2129000114;

function fakeStore() {
  const members = new Map([[MEMBER, { characterID: MEMBER, corporationID: CORP, state: "active", skills: { 3380: 100 }, pilot: { characterName: "Ana Kuro" } }],
    [2129000115, { characterID: 2129000115, corporationID: CORP, state: "departed" }]]);
  const walletRows = new Map([[MEMBER, { characterID: MEMBER, balance: 5000, journal: [] }]]);
  return {
    getMember: (id) => members.get(id) || null,
    getWallet: (id) => walletRows.get(id) || null,
    saveWallet: (row) => { walletRows.set(row.characterID, row); return { success: true }; },
  };
}

const CONSTANTS = {
  ROLE_FACTORY_MANAGER: 1024n,
  ROLE_FACTORY_MANUFACTURING: 1n << 50n,
  ROLE_FACTORY_SCIENCE: 1n << 51n,
  CORP_HANGAR_TAKE_ROLE_BY_FLAG: { 115: 1n << 20n },
  CORP_HANGAR_QUERY_ROLE_BY_FLAG: { 115: 1n << 30n },
  CORP_WALLET_TAKE_ROLE_BY_KEY: { 1000: 1n << 40n },
};

function build(core) {
  const store = fakeStore();
  return createStandIn({
    core,
    sourceID: "player_corp_members",
    store,
    wallets: createMemberWallets({ store }),
    settledSkills: (member) => ({ ...member.skills, 3380: 256000 }),
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: 60003760, allianceID: null } : null),
    getStationByID: (id) => (id === 60003760 ? { solarSystemID: 30000142, constellationID: 20000020, regionID: 10000002 } : null),
    industryConstants: CONSTANTS,
  });
}

function fakeCore() {
  const registered = new Map();
  return {
    registered,
    standIn: {
      registerProvider: (source, provider) => { registered.set(source, provider); return true; },
      createSession: (fields) => ({ ...fields, standIn: true }),
    },
  };
}

test("without luFleetCore's standIn layer, members get no sessions", () => {
  const standIn = build(null);
  assert.equal(standIn.available, false);
  assert.equal(standIn.sessionFor(MEMBER).errorMsg, "STANDIN_UNAVAILABLE");
});

test("the provider answers for active members of the corp only", async () => {
  const core = fakeCore();
  const standIn = build(core);
  assert.equal(standIn.available, true);
  const provider = core.registered.get("player_corp_members");
  assert.ok(provider);
  assert.equal(provider.isMember(MEMBER, CORP), true);
  assert.equal(provider.isMember(MEMBER, 98000002), false);
  assert.equal(provider.isMember(2129000115, CORP), false, "departed");
  assert.equal(provider.getWalletBalance(MEMBER), 5000);
  assert.deepEqual(provider.getSkillPoints(MEMBER), { 3380: 256000 });
  const charged = provider.adjustWallet(MEMBER, -1200, { key: "job:1", description: "Industry job" });
  assert.deepEqual(charged, { success: true, balance: 3800, duplicate: false });
  assert.equal(provider.adjustWallet(MEMBER, -1200, { key: "job:1" }).duplicate, true);
  assert.equal(provider.getWalletBalance(MEMBER), 3800);
  assert.equal(provider.adjustWallet(MEMBER, -10000, { key: "job:2" }).errorMsg, "INSUFFICIENT_FUNDS");
});

test("a session docks the member at its corp's HQ with the roles asked for", () => {
  const standIn = build(fakeCore());
  const roles = standIn.rolesFor({ industry: true, hangarFlags: [115], walletKey: 1000 });
  assert.equal(roles, 1024n | (1n << 50n) | (1n << 20n) | (1n << 30n) | (1n << 40n));
  assert.equal(standIn.rolesFor({ science: true }), 1024n | (1n << 51n));
  const opened = standIn.sessionFor(MEMBER, { roles });
  assert.equal(opened.success, true);
  const { session } = opened.data;
  assert.equal(session.characterID, MEMBER);
  assert.equal(session.corporationID, CORP);
  assert.equal(session.stationID, 60003760);
  assert.equal(session.solarSystemID, 30000142);
  assert.equal(session.characterName, "Ana Kuro");
  assert.equal(session.roles, roles);
  assert.equal(standIn.sessionFor(2129000115).errorMsg, "STANDIN_NOT_A_MEMBER");
});

// Player structures S1: sessionFor at a structure.
const STRUCTURE = 1030000000001;
function buildAt(core) {
  const store = fakeStore();
  return createStandIn({
    core,
    sourceID: "player_corp_members",
    store,
    wallets: createMemberWallets({ store }),
    settledSkills: (member) => member.skills,
    getCorporationRecord: () => ({ corporationID: CORP, stationID: 60003760 }),
    getStationByID: (id) => (id === STRUCTURE
      ? { stationID: STRUCTURE, isStructure: true, typeID: 35826, solarSystemID: 30000144, constellationID: 20000021, regionID: 10000002 }
      : { stationID: id, isStructure: false, solarSystemID: 30000142 }),
    industryConstants: CONSTANTS,
  });
}

test("sessionFor at a structure builds the structure session", () => {
  const core = fakeCore();
  core.standIn.supportsStructures = true;
  const opened = buildAt(core).sessionFor(MEMBER, { stationID: STRUCTURE });
  assert.equal(opened.success, true);
  const { session } = opened.data;
  assert.equal(session.structureID, STRUCTURE);
  assert.equal(session.structureTypeID, 35826);
  assert.equal(session.solarSystemID, 30000144);
  assert.equal(session.hqStationID, 60003760);
  // A station is asked for as before: no structure fields.
  const station = buildAt(core).sessionFor(MEMBER, { stationID: 60003760 }).data.session;
  assert.equal(station.stationID, 60003760);
  assert.equal("structureID" in station, false);
});

test("an older luFleetCore refuses a structure with STANDIN_STRUCTURE_UNSUPPORTED", () => {
  const refused = buildAt(fakeCore()).sessionFor(MEMBER, { stationID: STRUCTURE });
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "STANDIN_STRUCTURE_UNSUPPORTED");
  assert.equal(buildAt(fakeCore()).sessionFor(MEMBER, { stationID: 60003760 }).success, true, "a station still works");
});
