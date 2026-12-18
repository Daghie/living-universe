"use strict";
// Pull request 772 rebuild: the 271 combat sites that the builder changes are pinned HERE, so the freeze rows can exclude exactly them
// (fu3Missions510Caps / fu3Missions510Groups / luMissionsDrones) and nothing outside the list can change unnoticed.
// Why they differ, the owner quote and the 3 changed target waves: helpers/pr772RebuiltSites.js and REVIEWER-NOTES.md (pr772).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const combat = require("../src/_secondary/luMissions/generated/combat.json");
const { OWNER_QUOTE, REBUILT_COMBAT_SITES, REBUILT_TARGET_WAVES, REBUILT_COMBAT_SITE_COUNT } = require("./helpers/pr772RebuiltSites");

const REBUILT_DIGEST = "104744e3ce689661bb765d5e34a789fde724b952ae38101b3f862f229f2fb063";

test("exactly 271 rebuilt sites, all level 3 or 4, all in the catalog, no duplicates", () => {
  assert.equal(REBUILT_COMBAT_SITE_COUNT, 271);
  assert.equal(REBUILT_COMBAT_SITES.length, 271);
  assert.equal(new Set(REBUILT_COMBAT_SITES).size, 271);
  for (const key of REBUILT_COMBAT_SITES) {
    assert.ok(combat.sites[key], `${key} exists`);
    assert.ok(["3", "4"].includes(key.split(":")[2]), `${key} is level 3 or 4`);
  }
  assert.match(OWNER_QUOTE, /^\(b\) rebuild the combat mission data with the builder/);
});

test("the rebuilt sites are pinned (sites + mission rows digest); any other change to them is red", () => {
  const rebuilt = new Set(REBUILT_COMBAT_SITES);
  const hash = crypto.createHash("sha256");
  for (const key of [...rebuilt].sort()) hash.update(`${key}${JSON.stringify(combat.sites[key])}\n`);
  for (const row of combat.missions.filter((m) => rebuilt.has(m.site))) hash.update(`${JSON.stringify(row)}\n`);
  assert.equal(hash.digest("hex"), REBUILT_DIGEST);
});

test("the 3 changed target waves point at a real wave and the job still has its target", () => {
  for (const [site, { now }] of Object.entries(REBUILT_TARGET_WAVES)) {
    const rows = combat.missions.filter((m) => m.site === site);
    assert.ok(rows.length > 0, `${site} has a mission row`);
    for (const row of rows) {
      assert.equal(row.targetWave, now, `${site} target wave is the rebuilt one`);
      assert.ok(row.targetWave >= 0 && row.targetWave < combat.sites[site].waves.length, `${site}: target wave ${row.targetWave} exists (${combat.sites[site].waves.length} waves)`);
    }
  }
});
