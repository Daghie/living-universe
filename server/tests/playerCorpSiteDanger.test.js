"use strict";

require("./helpers/testEnv")();

// A fleet chunk's loss risk at a site follows the site's difficulty the way
// its value does: clamp(difficulty / 3, 0.5, 3). A hold has no difficulty.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createRandom } = require("../src/_secondary/playerCorporations/playerCorpRecruitment");
const { rollFleetChunk, siteDifficultyScale, siteValue } = require("../src/_secondary/playerCorporations/playerCorpCombatOps");

const ATTENDEES = [{ characterID: 90000001, fleetRole: "dps", hullClass: "cruiser", progress: 1 }];
// A site this weak never stalls the lone attendee (issue 516's strength
// check: a stalled squad does not fight and so loses nothing), so the rolls
// below measure the danger alone.
const WEAK_SITE = 0.1;

// One attendee's loss chance for a one hour chunk: the attendee is lost when
// its roll is under the chance, so a bisection on a fixed roll finds it.
function lossChance(request) {
  let low = 0;
  let high = 1;
  for (let step = 0; step < 40; step += 1) {
    const mid = (low + high) / 2;
    const lost = rollFleetChunk({ strength: WEAK_SITE, ...request, attendees: ATTENDEES, hours: 1, random: () => mid }).losses.length > 0;
    if (lost) low = mid;
    else high = mid;
  }
  return low;
}

test("the difficulty factor is clamp(difficulty / 3, 0.5, 3), and 1 with no difficulty", () => {
  assert.equal(siteDifficultyScale(undefined), 1);
  assert.equal(siteDifficultyScale(null), 1);
  assert.equal(siteDifficultyScale(3), 1);
  assert.equal(siteDifficultyScale(1), 0.5);
  assert.equal(siteDifficultyScale(6), 2);
  assert.equal(siteDifficultyScale(10), 3);
  // Its value uses the same factor.
  assert.equal(siteValue({ kind: "rat_site", security: 0.9, difficulty: 6 }), 2 * siteValue({ kind: "rat_site", security: 0.9, difficulty: 3 }));
});

test("an easy site is safer than a hard one by the same factor as its value", () => {
  const base = { kind: "rat_site", security: 0.9, remainingValue: 1e9, riskMultiplier: 1 };
  const easy = lossChance({ ...base, difficulty: 1 });
  const plain = lossChance({ ...base, difficulty: 3 });
  const hard = lossChance({ ...base, difficulty: 9 });
  assert.ok(easy > 0, "a site always has some danger");
  assert.ok(easy < plain && plain < hard);
  assert.ok(Math.abs(plain / easy - 2) < 1e-6, `difficulty 1 halves the risk (${plain / easy})`);
  assert.ok(Math.abs(hard / plain - 3) < 1e-6, `difficulty 9 triples it (${hard / plain})`);
  // No difficulty reads as a difficulty of 3.
  assert.ok(Math.abs(lossChance({ ...base }) - plain) < 1e-9);
});

test("a pirate camp keeps its own multiplier; a hold ignores difficulty", () => {
  const base = { security: 0.9, remainingValue: 1e9, riskMultiplier: 1 };
  const rats = lossChance({ ...base, kind: "rat_site", difficulty: 6 });
  const camp = lossChance({ ...base, kind: "hostile_site", difficulty: 6 });
  assert.ok(Math.abs(camp / rats - 1.5) < 1e-6);
  const hold = lossChance({ ...base, kind: "hold", remainingValue: null });
  const holdHard = lossChance({ ...base, kind: "hold", remainingValue: null, difficulty: 10 });
  assert.equal(hold, holdHard);
  assert.ok(Math.abs(rats / hold - 4) < 1e-6, "site 2 x difficulty 2 against a hold's 1");
});

test("the roll stays seeded: the same stream gives the same chunk", () => {
  const request = { kind: "rat_site", difficulty: 8, security: 0.2, remainingValue: 5e7, attendees: ATTENDEES, hours: 1 / 6, riskMultiplier: 1 };
  const first = rollFleetChunk({ ...request, random: createRandom("pco:1-1:fight:0") });
  const second = rollFleetChunk({ ...request, random: createRandom("pco:1-1:fight:0") });
  assert.deepEqual(first, second);
});

test("an off-grid chunk of an op carries its site's difficulty into the roll", () => {
  const { CEO_ID, CORP_ID, MINUTE, advanceTo, buildOps, finish, member, startFleetOp } = require("./helpers/playerCorp/opsHarness");
  const attendee = [{ characterID: 90000010, fleetRole: "dps", hullClass: "frigate", progress: 1 }];
  const request = { kind: "rat_site", security: 1, remainingValue: 1e12, riskMultiplier: 1, attendees: attendee, hours: 1 / 6, strength: WEAK_SITE };
  const chanceAt = (difficulty) => {
    let low = 0;
    let high = 1;
    for (let step = 0; step < 40; step += 1) {
      const mid = (low + high) / 2;
      if (rollFleetChunk({ ...request, difficulty, random: () => mid }).losses.length > 0) low = mid;
      else high = mid;
    }
    return low;
  };
  // A roll between the two chances loses the hull on the hard site only.
  const roll = (chanceAt(1) + chanceAt(10)) / 2;
  assert.ok(chanceAt(1) < roll && roll < chanceAt(10));
  const lostOn = (difficulty) => {
    const harness = buildOps({
      roster: [member(90000010, "Pilot Ten")],
      riskMultiplier: () => 1,
      createRandom: () => () => roll,
      // strength 0.1: the lone frigate is sent even to a difficulty 10 site
      // (issue 516's strength check); its danger still follows the difficulty.
      combatSites: () => [{ siteID: "s1", kind: "rat_site", name: "Site", difficulty, strength: 0.1 }],
    });
    const opID = startFleetOp(harness, { target: { kind: "rat_site" } });
    advanceTo(harness, opID, harness.clock.nowMs + 10 * MINUTE);
    harness.ops.recall({ ...harness.base, opID }); // a safe fleet is still out there
    finish(harness, opID);
    return harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.reports[0].losses.length;
  };
  assert.equal(lostOn(1), 0, "an easy site is safe at that roll");
  assert.equal(lostOn(10), 1, "a hard site kills the hull at the same roll");
});
