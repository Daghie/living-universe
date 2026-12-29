"use strict";

// b35 (owner order 24 Nov 17:15): the shipped defaults match the features the owner plays with ON.
// Eight keys were default OFF in the schema and absent from the play profile; they ship ON now.
// Owner answers 17:18: master switches ON in the schema too, custody OFF, three numbers copied. Gank stays OFF (owner).
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const schema = require("../src/config/schema/xeve.js");
const byKey = new Map(schema.map(entry => [entry.key, entry]));
const ROOT = path.join(__dirname, "../..");

const FLIPPED = [
  "livingEconomyBlueprintGenesisEnabled", "livingEconomyBlueprintOwnershipEnforced", "livingEconomyBlueprintOriginalsInUse",
  "livingEconomyEmpireDeepOresEnabled", "livingEconomyNpcRestockEnabled",
  "livingUniverseSoloSplitEnabled", "livingUniverseNoobMinersEnabled", "livingUniverseSoloHaulerLandingEnabled",
];
const MASTER_SWITCHES = ["livingEconomyEnabled", "livingUniverseEnabled", "familyEstateEnabled", "liveEventsEnabled", "industrialMiningCrewsEnabled"];

function flat(json) {
  const out = {};
  for (const value of Object.values(json)) Object.assign(out, value && typeof value === "object" && !Array.isArray(value) ? value : {});
  return out;
}

test("the eight owner-ON features default ON in the schema", () => {
  assert.equal(FLIPPED.length, 8);
  for (const key of FLIPPED) {
    assert.ok(byKey.has(key), `${key} is in the schema`);
    assert.equal(byKey.get(key).defaultValue, true, `${key} ships ON`);
  }
});

test("config/xeve.json does not turn any of them off; the play profile does NOT pin them (a profile key is locked in the Monitor Sandbox) but still turns the master switches on", () => {
  const shipped = flat(JSON.parse(fs.readFileSync(path.join(ROOT, "config/xeve.json"), "utf8")));
  for (const key of FLIPPED) assert.notEqual(shipped[key], false, `config/xeve.json does not turn ${key} off`);
  for (const file of ["evejs.config.x-eve.json", "packaging/patches/files/evejs.config.x-eve.json"]) {
    const profile = JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    for (const key of FLIPPED) assert.ok(!(key in profile), `${file} leaves ${key} to the schema default, so the Monitor can switch it`);
    for (const key of MASTER_SWITCHES) assert.equal(profile[key], true, `${file} already turns ${key} on`);
  }
});

test("owner answers: the five master switches default ON in the schema, the gates and config/xeve.json", () => {
  const gates = require("../src/config/subsystemGates.js");
  const shipped = flat(JSON.parse(fs.readFileSync(path.join(ROOT, "config/xeve.json"), "utf8")));
  for (const key of MASTER_SWITCHES) {
    assert.equal(byKey.get(key).defaultValue, true, `${key} schema default ON`);
    assert.notEqual(shipped[key], false, `config/xeve.json does not turn ${key} off`);
  }
  const touched = new Set([...FLIPPED, ...MASTER_SWITCHES]);
  const withGate = Object.values(gates.GATES).filter(gate => touched.has(gate.key));
  assert.ok(withGate.length >= 9, `at least 9 of the touched keys have a gate (found ${withGate.length})`);
  for (const gate of withGate) assert.equal(gate.defaultValue, byKey.get(gate.key).defaultValue, `gate ${gate.key} agrees with the schema`);
});

test("owner answers 17:18 (stock custody ON since the port, owner order 29 Nov 02:35 supersedes the 24 Nov OFF list): population 10000, ore anomalies 50, solo pilots 50 in schema and config; the profiles pin only the population", () => {
  assert.equal(byKey.get("livingUniverseStockCustodyBounded").defaultValue, true);
  const wanted = { livingUniversePopulationSize: 10000, livingUniverseOreAnomalyMiningPercent: 50, livingUniverseSoloPilotPercent: 50,
    livingUniverseEvejsGasSystemsPercent: 25, livingUniverseEvejsWormholeGasSystemsPercent: 25 }; // gas scarce: owner 23 Dec 20:15
  const shipped = flat(JSON.parse(fs.readFileSync(path.join(ROOT, "config/xeve.json"), "utf8")));
  for (const [key, value] of Object.entries(wanted)) {
    assert.equal(byKey.get(key).defaultValue, value, `${key} schema default`);
    if (key in shipped) assert.equal(shipped[key], value, `config/xeve.json ${key}`);
  }
  assert.equal(shipped.livingUniverseStockCustodyBounded, true);
  for (const file of ["evejs.config.x-eve.json", "packaging/patches/files/evejs.config.x-eve.json"]) {
    const profile = JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
    assert.equal(profile.livingUniversePopulationSize, 10000, `${file} population`);
    for (const key of ["livingUniverseOreAnomalyMiningPercent", "livingUniverseSoloPilotPercent", "livingUniverseStockCustodyBounded",
      "livingUniverseEvejsGasSystemsPercent", "livingUniverseEvejsWormholeGasSystemsPercent"]) {
      assert.ok(!(key in profile), `${file} leaves ${key} to the schema default (unlocked in the Monitor)`);
    }
  }
});

test("hostile-wing hunt ships ON (owner 2 Dec 2026); hirelings per character 2, xEve recovery 115 and powered undock 15 are kept", () => {
  assert.equal(byKey.get("livingUniverseGankEnabled").defaultValue, true, "gank ALWAYS ON (owner decision 2 Dec 2026)");
  assert.equal(byKey.get("livingUniverseGankSearchMinutes").defaultValue, 10, "the search window, no probe scan");
  assert.equal(byKey.get("livingUniverseGankDwellSeconds").defaultValue, 20);
  assert.equal(byKey.has("livingUniverseGankScanSeconds"), false, "the probe scan setting is gone");
  assert.equal(byKey.has("livingUniverseGankProbeVisualsEnabled"), false, "the probe visual setting is gone");
  assert.equal(byKey.get("industrialHirelingsMaxActivePerCharacter").defaultValue, 2);
  assert.equal(byKey.get("xEveRecoveryThresholdMs").defaultValue, 115);
  assert.equal(byKey.get("ambientTrafficPoweredUndockMinimumSeconds").defaultValue, 15);
});
