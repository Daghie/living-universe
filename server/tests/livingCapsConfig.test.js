"use strict";

// The real-ship caps live in several places that must agree: the schema default, the
// code fallback in npcPhysicalBudget, config/xeve.json, and the repo-root
// evejs.config.x-eve.json. The profile layers above config/xeve.json
// (config/manager.js loadXEveProfiles) and is what the game actually runs, so a stale
// value in either file silently overrides a new default: 48/120/2 and then 128/360/1
// outlived the 60/180/6 and 120/240/6 changes (owner 30 Oct: 128/360/6). This pins all of them to one answer.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const CAPS = {
  livingUniverseMaxMaterializedPerSystem: 128,
  livingUniverseMaxMaterializedGlobal: 360,
  livingUniverseMaterializationsPerTick: 6,
};

test("config/xeve.json carries the current real-ship caps", () => {
  const file = JSON.parse(fs.readFileSync(
    path.join(__dirname, "..", "..", "config", "xeve.json"), "utf8"));
  for (const [key, value] of Object.entries(CAPS)) {
    assert.equal(file.livingUniverse[key], value, key);
  }
});

test("the schema default of each cap equals config/xeve.json", () => {
  const schema = require("../src/config/schema/xeve");
  for (const [key, value] of Object.entries(CAPS)) {
    const entry = schema.find((row) => row.key === key);
    assert.ok(entry, `${key} is in the schema`);
    assert.equal(entry.defaultValue, value, key);
  }
});

test("the repo-root X-Eve profile, which wins over config/xeve.json, carries them too", () => {
  const profile = JSON.parse(fs.readFileSync(
    path.join(__dirname, "..", "..", "evejs.config.x-eve.json"), "utf8"));
  for (const [key, value] of Object.entries(CAPS)) {
    assert.equal(profile[key], value, key);
  }
});

test("the budget runs on those caps once every layer is resolved", () => {
  const budget = require("../src/space/npc/npcPhysicalBudget");
  const limits = budget.getLimits();
  assert.equal(limits.perSystem, CAPS.livingUniverseMaxMaterializedPerSystem);
  assert.equal(limits.global, CAPS.livingUniverseMaxMaterializedGlobal);
});
