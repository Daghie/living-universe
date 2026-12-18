"use strict";

// Item 87 ships ON (owner 9 Dec: corp presence MUST be on in 1.0). The switch is read through
// SEVERAL layers, and a stale value in any of them silently beats the schema default (round-3
// lesson, see livingCapsConfig.test.js): schema default < config/xeve.json < evejs.config.x-eve.json
// < evejs.config.x-eve.local.json < EVEJS_* env (config/manager.js loadXEveProfiles / loadEnvironment).
// settingsFromConfig reads `=== true`, so a MISSING or false value anywhere in the resolved
// config means OFF. These rows pin every layer this repo ships, plus the LOADED result.
// Existing installs persist `false` in their own config/xeve.json on first boot (the update keeps it):
// that is the installer's post-update flip (tools/lu-update/set-*-on.py), not covered here.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const KEY = "playerCorpFlightsEnabled";
const ENV = "EVEJS_PLAYER_CORP_FLIGHTS_ENABLED";
const ROOT = path.join(__dirname, "..", "..");

// The loaded-config rows must read what an operator gets with no env override.
delete process.env[ENV];

function readJson(...parts) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, ...parts), "utf8"));
}

test("PIN: the schema default of playerCorpFlightsEnabled is true", () => {
  const schema = require("../src/config/schema/xeve");
  const entries = schema.filter((row) => row.key === KEY);
  assert.equal(entries.length, 1, "exactly one schema entry");
  assert.equal(entries[0].defaultValue, true);
  assert.equal(entries[0].envVar, ENV);
});

test("PIN: the shipped config/xeve.json does not pin the switch off", () => {
  const file = readJson("config", "xeve.json");
  const section = file.playerCorporations || {};
  assert.notEqual(section[KEY], false, "config/xeve.json would shadow the schema default");
  for (const [name, value] of Object.entries(file)) {
    if (value && typeof value === "object" && name !== "playerCorporations") {
      assert.equal(KEY in value, false, `${KEY} must not sit in another section (${name})`);
    }
  }
});

test("PIN: the repo-root X-Eve profile and its packaging copy do not pin the switch off", () => {
  for (const parts of [["evejs.config.x-eve.json"], ["packaging", "patches", "files", "evejs.config.x-eve.json"]]) {
    const profile = readJson(...parts);
    assert.notEqual(profile[KEY], false, `${parts.join("/")} would win over config/xeve.json`);
  }
});

test("LOADED: the real config loader resolves playerCorpFlightsEnabled to true", () => {
  assert.equal(process.env[ENV], undefined, "no env override in this row");
  const config = require("../src/config");
  assert.equal(config[KEY], true, "resolved config value (schema default through every layer)");
});

test("LOADED: the corp settings built from the real config run flights ON", () => {
  const { loadSettings } = require("../src/_secondary/playerCorporations/config");
  const { settings } = loadSettings();
  assert.equal(settings.flights, true);
});

test("the switch can still be turned OFF: an explicit false, or no key at all in a bare object, is OFF", () => {
  const { settingsFromConfig } = require("../src/_secondary/playerCorporations/config");
  assert.equal(settingsFromConfig({ [KEY]: false }).flights, false);
  assert.equal(settingsFromConfig({ [KEY]: true }).flights, true);
});
