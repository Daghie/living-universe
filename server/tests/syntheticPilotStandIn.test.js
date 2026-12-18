"use strict";

// A player corporation's synthetic member acts through the server's own
// player entry points with a stand-in session. The six stock readers those
// entry points use answer for it from its provider, and for everyone else
// exactly as before.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const standIn = require(path.join(src, "services", "_shared", "syntheticPilotStandIn"));

const MEMBER = 2129000001;
const OTHER_SOURCE_PILOT = 2129000002;
const CORP = 98000001;
const PLAYER = 140000001;
const SOURCE = "player_corp_members";

function setUp() {
  standIn._testing.clearProviders();
  standIn._testing.setPilotDirectory({
    getPilotRecord: (id) => ({
      [MEMBER]: { characterID: MEMBER, characterName: "Member One", corporationID: CORP, pilotSourceID: SOURCE },
      [OTHER_SOURCE_PILOT]: { characterID: OTHER_SOURCE_PILOT, characterName: "LU pilot", corporationID: CORP, pilotSourceID: "living_universe" },
    })[id] || null,
  });
  const charged = [];
  let balance = 1_000_000;
  standIn.registerProvider(SOURCE, {
    isMember: (id, corporationID) => id === MEMBER && (!corporationID || corporationID === CORP),
    getWalletBalance: () => balance,
    adjustWallet: (id, amount, { key }) => {
      if (charged.some((entry) => entry.key === key)) return { success: true, balance, duplicate: true };
      if (balance + amount < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      balance += amount;
      charged.push({ id, amount, key });
      return { success: true, balance };
    },
    // Industry V at rank 1 (256,000 SP), Mass Production I at rank 2 (500 SP).
    getSkillPoints: () => ({ 3380: 256_000, 3387: 500 }),
  });
  return { charged };
}

test("a served member gets a role-less member row, a wallet, skills and a bookmark identity", () => {
  setUp();
  assert.equal(standIn.isServed(MEMBER, CORP), true);
  assert.equal(standIn.corporationMemberRow(CORP, MEMBER).synthetic, true);
  assert.equal(standIn.corporationMemberRow(CORP, MEMBER).roles, "0");
  assert.equal(standIn.characterWallet(MEMBER).balance, 1_000_000);
  const skills = standIn.skillRecords(MEMBER, (typeID) => ({ skillRank: typeID === 3387 ? 2 : 1 }), 7);
  assert.deepEqual(skills.map((record) => [record.typeID, record.trainedSkillLevel]), [[3380, 5], [3387, 1]]);
  assert.deepEqual(standIn.bookmarkCharacterRecord(MEMBER), {
    characterID: MEMBER, characterName: "Member One", corporationID: CORP, allianceID: null, synthetic: true,
  });
  assert.equal(standIn.skipsCharacterRecordWrite(MEMBER, "test"), true);
});

test("a player, another source's pilot, the wrong corp and a non-member are never served", () => {
  setUp();
  for (const [id, corp] of [[PLAYER, CORP], [OTHER_SOURCE_PILOT, CORP], [MEMBER, 98000002], [2129000099, CORP]]) {
    assert.equal(standIn.isServed(id, corp), false, `${id} in ${corp}`);
    assert.equal(standIn.corporationMemberRow(corp, id), null);
  }
  assert.equal(standIn.characterWallet(PLAYER), null);
  assert.equal(standIn.skillRecords(PLAYER, () => null), null);
  assert.equal(standIn.bookmarkCharacterRecord(PLAYER), null);
  assert.equal(standIn.skipsCharacterRecordWrite(PLAYER, "test"), false);
  standIn._testing.clearProviders();
  assert.equal(standIn.isServed(MEMBER, CORP), false, "with no provider nothing is served");
});

test("a served wallet moves only under a key, once per key, and refuses an overdraft", async () => {
  const { charged } = setUp();
  assert.equal((await standIn.adjustCharacterBalance(MEMBER, -100, {}, {})).errorMsg, "INVALID_AMOUNT");
  const paid = await standIn.adjustCharacterBalance(MEMBER, -100, { idempotencyKey: "job:1" }, {});
  assert.equal(paid.success, true);
  assert.equal(paid.data.balance, 999_900);
  const replay = await standIn.adjustCharacterBalance(MEMBER, -100, { idempotencyKey: "job:1" }, {});
  assert.equal(replay.data.duplicate, true);
  assert.equal(charged.length, 1);
  assert.equal((await standIn.adjustCharacterBalance(MEMBER, -5_000_000, {}, { commandID: "job:2" })).errorMsg, "INSUFFICIENT_FUNDS");
  assert.equal(await standIn.adjustCharacterBalance(PLAYER, -100, { idempotencyKey: "x" }, {}), null, "a player's wallet is the stock one");
});

test("a stand-in session is docked where it is told, with the roles it is given", () => {
  const session = standIn.createSession({ characterID: MEMBER, corporationID: CORP, stationID: 60003760, solarSystemID: 30000142, roles: 8n });
  assert.equal(session.stationid, 60003760);
  assert.equal(session.corprole, 8n);
  assert.equal(session.standIn, true);
  const docked = standIn.createSession({ characterID: MEMBER, corporationID: CORP, structureID: 1030000000001, solarSystemID: 30000142 });
  assert.equal(docked.stationid, null);
  assert.equal(docked.structureid, 1030000000001);
  assert.equal(docked.locationid, 30000142);
  assert.throws(() => standIn.createSession({ characterID: MEMBER, corporationID: CORP, structureID: 1 }), /STANDIN_SESSION_FIELDS_REQUIRED/);
});

test("the six stock readers ask the stand-in, so a served member is answered and a player is not", async () => {
  setUp();
  const corpState = require(path.join(src, "services", "corporation", "corporationRuntimeState"));
  const walletState = require(path.join(src, "services", "account", "walletState"));
  const skillState = require(path.join(src, "services", "skills", "skillState"));
  const bookmarks = require(path.join(src, "services", "bookmark", "bookmarkRuntimeStore"));
  const achievements = require(path.join(src, "services", "achievement", "achievementState"));
  assert.equal(corpState.getCorporationMember(CORP, MEMBER).synthetic, true);
  assert.equal(walletState.getCharacterWallet(MEMBER).balance, 1_000_000);
  const paid = await walletState.adjustCharacterBalanceAsync(MEMBER, -1, { idempotencyKey: "stock:1" });
  assert.equal(paid.data.synthetic, true);
  assert.ok(skillState.getCachedCharacterSkillMap(MEMBER).has(3380));
  assert.ok(skillState.getCharacterSkillMap(MEMBER).has(3380));
  assert.equal(skillState.getCharacterSkillPointTotal(MEMBER), 256_500);
  assert.equal(bookmarks.getCharacterRecord(MEMBER).synthetic, true);
  assert.equal(achievements.recordContribution(MEMBER, "00000000-0000-0000-0000-000000000000").data.skipped, "synthetic-pilot");
  standIn._testing.clearProviders();
});


test("a member's skills are read from its provider once a second, not on every dogma read", () => {
  setUp();
  let reads = 0;
  standIn._testing.clearProviders();
  standIn.registerProvider(SOURCE, {
    isMember: (id) => id === MEMBER,
    getSkillPoints: () => { reads += 1; return { 3380: 256_000 }; },
  });
  for (let i = 0; i < 50; i += 1) standIn.skillRecords(MEMBER, () => ({ skillRank: 1 }), 7);
  assert.equal(reads, 1);
  standIn._testing.clearProviders();
});
