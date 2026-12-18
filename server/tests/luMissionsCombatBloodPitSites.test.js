"use strict";
// Pull request 772, Blood Pit screen group (owner 16 Dec 12:56): the 32 combat sites the design change moved are pinned HERE (sites + mission rows digest),
// beside the 271 owner-(b) sites of luMissionsCombatRebuiltSites.test.js. Why and the owner quote: helpers/pr772BloodPitSites.js.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const combat = require("../src/_secondary/luMissions/generated/combat.json");
const { OWNER_QUOTE, BLOODPIT_SCREEN_SITES, BLOODPIT_SCREEN_SITE_COUNT } = require("./helpers/pr772BloodPitSites");
const { REBUILT_COMBAT_SITES } = require("./helpers/pr772RebuiltSites");

const BLOODPIT_DIGEST = "cf7640b538eefd9e5394bac2c1cea9aae18b73ebf041e63989c314c7e2e12138";

test("exactly 32 Blood Pit screen sites: Blood Pit, level 2-5, in the catalog, no duplicates, none of the 271 owner-(b) sites", () => {
  assert.equal(BLOODPIT_SCREEN_SITE_COUNT, 32);
  assert.equal(BLOODPIT_SCREEN_SITES.length, 32);
  assert.equal(new Set(BLOODPIT_SCREEN_SITES).size, 32);
  const rebuilt = new Set(REBUILT_COMBAT_SITES);
  for (const key of BLOODPIT_SCREEN_SITES) {
    assert.ok(combat.sites[key], `${key} exists`);
    assert.ok(key.startsWith("bloodPit:") && ["2", "3", "4", "5"].includes(key.split(":")[2]), `${key} is a Blood Pit level 2-5 site`);
    assert.ok(!rebuilt.has(key), `${key} is not one of the 271 owner-(b) sites`);
  }
  assert.match(OWNER_QUOTE, /^#772 Blood Pit = \(1\) add a small frigate\/cruiser screen group/);
});

test("the Blood Pit screen sites are pinned (sites + mission rows digest); any other change to them is red", () => {
  const pinned = new Set(BLOODPIT_SCREEN_SITES);
  const hash = crypto.createHash("sha256");
  for (const key of [...pinned].sort()) hash.update(`${key}${JSON.stringify(combat.sites[key])}\n`);
  for (const row of combat.missions.filter((m) => pinned.has(m.site))) hash.update(`${JSON.stringify(row)}\n`);
  assert.equal(hash.digest("hex"), BLOODPIT_DIGEST);
});
// The frigate + cruiser screen itself is enforced by T15 (luMissionBuilderRosters.test.js), unchanged.
