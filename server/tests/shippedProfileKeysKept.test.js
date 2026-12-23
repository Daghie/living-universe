"use strict";

// Every key of the 1.0 shipped evejs.config.x-eve.json (LU 1.0) must still be in the shipped file.
// Removing a key from the shipped profile makes the update settings carry drop it from player profiles
// ("dropped, the new version no longer knows them"), which stops the kit at S5 (settings must stay byte-exact).
// Retire a setting through a tombstone in server/src/config/manager.js only; dropping a key from the
// shipped profile needs a change to the update carry first.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");

const PINNED_1_0_PROFILE_KEYS = [
  "familyEstateEnabled",
  "familyEstateLogisticsEnabled",
  "livingUniverseEnabled",
  "livingEconomyEnabled",
  "livingConflictEnabled",
  "livingConflictCampaignsEnabled",
  "livingConflictProtectionEnabled",
  "livingConflictRoamingEnabled",
  "industrialHirelingsEnabled",
  "industrialMiningCrewsEnabled",
  "industrialMiningCrewsVirtualProductionEnabled",
  "industrialHirelingsMaxActivePerCharacter",
  "liveEventsEnabled",
  "xEveEnabled",
  "livingUniversePopulationSize",
  "livingUniverseMaxMaterializedPerSystem",
  "livingUniverseMaxMaterializedGlobal",
  "livingUniverseMaterializationsPerTick",
  "livingUniverseSchedulerBudgetMs",
  "luMonitorUniverseCacheSeconds",
  "luMonitorEvidenceSeconds",
  "livingUniverseMaxDueFlightsPerTick",
  "livingUniversePilotSyncBatchSize",
  "livingUniverseOffGridTravelTimeMultiplier",
  "livingUniverseOffGridActivityTimeMultiplier",
  "livingEconomyWorkBudgetMs",
  "xEveSchedulerBudgetMs",
  "xEveTickWarningMs",
  "xEveTickOverloadMs",
  "xEveEmergencyShedMs",
  "xEveRecoveryThresholdMs",
  "xEveRecoverySeconds",
];

test("the pinned 1.0 key list has 32 distinct keys", () => {
  assert.equal(PINNED_1_0_PROFILE_KEYS.length, 32);
  assert.equal(new Set(PINNED_1_0_PROFILE_KEYS).size, 32);
});

test("every 1.0 shipped evejs.config.x-eve.json key is still in the shipped file", () => {
  const profile = JSON.parse(fs.readFileSync(path.join(repoRoot, "evejs.config.x-eve.json"), "utf8"));
  const missing = PINNED_1_0_PROFILE_KEYS.filter((key) => !(key in profile));
  assert.deepEqual(missing, [], `keys removed from the shipped profile (update carry would drop them): ${missing.join(", ")}`);
});

test("the shipped evejs.config.x-eve.json keeps the 1.0 keys in their 1.0 order", () => {
  // A carry that rewrites a player's file writes the shipped order: a reorder here reorders theirs.
  const profile = JSON.parse(fs.readFileSync(path.join(repoRoot, "evejs.config.x-eve.json"), "utf8"));
  assert.deepEqual(Object.keys(profile).filter((key) => PINNED_1_0_PROFILE_KEYS.includes(key)), PINNED_1_0_PROFILE_KEYS);
});
