"use strict";

// LU mining pockets have fixed, ordinary rats (miningRats.js) and their own story.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const { createReferences } = require("../../tools/lu-mission-builder/references");
const { shipFacts } = require("../../tools/lu-mission-builder/difficultyCaps");
const miningText = require("../../tools/lu-mission-builder/miningText");
const miningCatalog = require("../src/_secondary/luMissions/miningCatalog");
const miningRats = require("../src/_secondary/luMissions/miningRats");
const notices = require("../src/_secondary/luMissions/combatObjectiveNotices");
const data = require("../src/_secondary/luMissions/generated/mining.json");
const sites = require("../src/_secondary/luMissions/generated/mining-sites.json").templates;

const needsReference = { skip: reference.available === false ? reference.reason || "no reference data" : false };

test("every mining site carries the LU rat list and nothing from the pack's random pools", () => {
  for (const dungeonID of Object.keys(miningRats.RATS)) assert.ok(sites[dungeonID], `${dungeonID} is a pocket`);
  for (const row of data.rows) {
    const hints = miningCatalog.buildSiteTemplate(row, sites[row.dungeonID]).populationHints;
    assert.equal(hints.encounter, null, `${row.contentID}: the single-encounter fallback is off`);
    assert.deepEqual(hints.encounters, miningRats.ratEncounters(row.dungeonID));
    assert.equal(row.guards, miningRats.ratCount(row.dungeonID));
    assert.doesNotMatch(JSON.stringify(hints.encounters), /deadspace_hostiles|_deadspace_pve|npc_hostiles/);
    const warned = /Expect (some )?company/.test(row.lines["messages.mission.briefing"]);
    assert.equal(warned, row.guards > 0, `${row.contentID}: the briefing warns when there are rats`);
    assert.equal(/are cruisers/.test(row.lines["messages.mission.briefing"]),
      miningRats.bringsCruisers(miningRats.ratsOf(row.dungeonID)), `${row.contentID}: cruisers are named`);
  }
});

test("rats are frigates or cruisers with no EWAR; level 1-2 missions only meet weak frigates", needsReference, () => {
  const references = createReferences();
  const npcData = require("../src/space/npc/npcData");
  const levels = new Map();
  for (const row of data.rows) levels.set(row.dungeonID, Math.min(row.level, levels.get(row.dungeonID) || 9));
  for (const [dungeonID, waves] of Object.entries(miningRats.RATS)) {
    for (const [profileID, typeID, name] of waves.flatMap((wave) => wave.ships)) {
      const profile = npcData.getNpcProfile(profileID);
      assert.ok(profile, `${profileID} exists`);
      assert.equal(profile.shipTypeID, typeID, profileID);
      assert.equal(profile.name, name, profileID);
      const facts = shipFacts(references, [profileID, typeID, ""]);
      assert.deepEqual(facts.ewar, [], `${profileID} carries no scrambler, web or other EWAR`);
      assert.ok(["frigate", "cruiser"].includes(facts.hullClass), `${profileID}: ${facts.hullClass}`);
      if (levels.get(Number(dungeonID)) <= 2) {
        assert.equal(facts.hullClass, "frigate", `${profileID} at a level 1-2 pocket`);
        assert.ok(facts.dps <= 2, `${profileID}: ${facts.dps} dps at a level 1-2 pocket`);
      }
    }
  }
});

test("every pocket has its own story, and landing there shows its line", () => {
  const offers = new Set();
  const arrivals = new Set();
  for (const { dungeonID } of data.templates) {
    const story = miningText.STORIES[dungeonID];
    assert.ok(story, `story for ${dungeonID}`);
    offers.add(story.offer);
    arrivals.add(story.arrive);
  }
  assert.equal(offers.size, data.templates.length);
  assert.equal(arrivals.size, data.templates.length);
  const lineOf = notices.objectiveLookup();
  for (const row of data.rows) assert.equal(lineOf(row.contentID), miningText.STORIES[row.dungeonID].arrive);
});
