"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };
const db = require("../src/gameStore");
const character = require("../src/services/character/characterState");
const skills = require("../src/services/skills/skillState");
const standing = require("../src/services/character/standingRuntime");
const bounty = require("../src/services/bounty/bountyRuntime");
const ID = 140000041, SYSTEM = 30000142;
let referenceID = 880000001;

function setup(securityStatus = -4, level = 0) {
  bounty._testing.resetForTests();
  bounty._testing.configureForTests({ timerEnabled: false, nowProvider: () => 1000 });
  assert.equal(character.writeCharacterRecord(ID, { characterID: ID, characterName: "Bounty test",
    corporationID: 1000009, homeStationID: 60003760, cloneStationID: 60003760,
    securityStatus, securityRating: securityStatus, balance: 0, implants: [], boosters: [] }).success, true);
  skills.grantCharacterSkillLevels(ID, [{ typeID: 3358, level }]);
  character.getCharacterRecord(ID);
  skills.clearCachedCharacterSkillMaps();
}
function kill(overrides = {}, context = {}) {
  return bounty.recordNpcBountyKill({ itemID: referenceID++, typeID: 16994, bounty: 90000, systemID: SYSTEM, ...overrides },
    { characterID: ID }, { payoutAtMs: 2000, ...context });
}

// EveJS 261115.2 moved the rule: a kill's security status gain is planned at the kill and
// lands when its bounty bucket pays out, applied in kill order. The total change for the
// same kills is unchanged; only its timing moved from the kill to the payout.
test("bounty ISK, eligibility, security rounding and Fast Talk stay equivalent", needsReference, async () => {
  const results = [];
  for (const level of [0, 1, 3, 5]) {
    setup(-4, level);
    const multiplier = standing.getCharacterSocialAttribute(ID, 359, 1);
    assert.equal(multiplier, 1 + level * 0.05);
    const result = kill();
    assert.equal(result.amount, 90000);
    assert.equal(result.securityStatusRecovery.fastTalkMultiplier, multiplier);
    assert.equal(result.securityStatusRecovery.reason, "DEFERRED_TO_PAYOUT");
    // Stock 261126.2 stores the status unrounded (it deleted crimewatchState's 4-digit rounding); before it was .toFixed(4).
    const expectedSecurity = -4 + 14 * (90000 / 100000000) * multiplier;
    // Nothing changes at the kill.
    assert.equal(character.peekCharacterRecord(ID).securityStatus, -4);
    const before = bounty.listPendingBuckets();
    assert.equal(before.length, 1); assert.equal(before[0].amount, 90000);
    await bounty.flushDuePayouts(2001);
    assert.equal(bounty.listPendingBuckets().length, 0);
    assert.equal(character.getCharacterRecord(ID).balance, 90000);
    // The same change as before, at the payout.
    assert.ok(Math.abs(character.peekCharacterRecord(ID).securityStatus - expectedSecurity) < 1e-9);
    assert.ok(Math.abs(character.peekCharacterRecord(ID).securityRating - expectedSecurity) < 1e-9);
    results.push({ level, amount: result.amount, multiplier, security: expectedSecurity,
      balance: character.getCharacterRecord(ID).balance });
  }
  // Two kills in one bucket compound in kill order, as two kills applied one by one did.
  setup(-4, 0);
  kill(); kill();
  assert.equal(character.peekCharacterRecord(ID).securityStatus, -4);
  await bounty.flushDuePayouts(2001);
  const modifier = 90000 / 100000000;
  const afterOne = -4 + 14 * modifier;
  const afterTwo = afterOne + (10 - afterOne) * modifier;
  assert.ok(Math.abs(character.peekCharacterRecord(ID).securityStatus - afterTwo) <= 0.0001);
  setup(10, 5);
  assert.equal(kill().securityStatusRecovery.reason, "DEFERRED_TO_PAYOUT");
  await bounty.flushDuePayouts(2001);
  assert.equal(character.peekCharacterRecord(ID).securityStatus, 10);
  setup(-4, 0);
  assert.equal(kill({}, { securityStatusRecoveryModifier: 0 }).securityStatusRecovery.reason, "NO_RECOVERY_MODIFIER");
  assert.equal(kill({ bounty: 0 }), null);
  assert.equal(bounty.recordNpcBountyKill({ itemID: referenceID++, bounty: 90000, systemID: SYSTEM }, { characterID: 999999999 }), null);
  assert.equal(db.write("characters", "/140000099", "malformed").success, true);
  assert.equal(bounty.recordNpcBountyKill({ itemID: referenceID++, bounty: 90000, systemID: SYSTEM }, { characterID: 140000099 }), null);
  console.log("BOUNTY_EQUIVALENCE=" + JSON.stringify(results));
});

test("read uncertainty retains payable ISK and payout retries", needsReference, async () => {
  setup();
  const unavailable = () => { throw Error("INJECTED_CHARACTER_READ_ERROR"); };
  bounty._testing.configureForTests({ characterState: { getCharacterRecord: unavailable, peekCharacterRecord: unavailable } });
  assert.ok(kill({}, { applySecurityStatusRecovery: false }));
  assert.equal(bounty.listPendingBuckets()[0].amount, 90000);
  bounty._testing.configureForTests({ characterState: null });
  await bounty.flushDuePayouts(2001);
  assert.equal(character.getCharacterRecord(ID).balance, 90000);
  assert.equal(bounty.listPendingBuckets().length, 0);
});

test("warm bounty/security recovery performs no full character normalization", needsReference, t => {
  setup();
  // Warm Fast Talk's existing skill cache; ordinary item writes still invalidate
  // the full character cache on every kill and must not cause skill walks.
  standing.getCharacterSocialAttribute(ID, 359, 1);
  const spy = t.mock.method(character, "getCharacterRecord");
  const result = kill();
  assert.equal(result.amount, 90000);
  console.log("BOUNTY_FULL_CHARACTER_READS=" + spy.mock.callCount());
  assert.equal(spy.mock.callCount(), 0);
});
