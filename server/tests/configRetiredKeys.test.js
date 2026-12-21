"use strict";

// Retiring a setting must not brick an operator's config file. A key the schema
// no longer declares is dropped if it is on the tombstone list, and still refused
// if it is merely a typo — those two have to stay apart, because the tolerance
// that saves an upgrade is the same tolerance that would swallow a misspelling.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const schemaDefinitions = require(path.join(repoRoot, "server/src/config/schema"));
const { createConfigManager } = require(path.join(repoRoot, "server/src/config/manager"));

// Retired by the living-economy per-row rework: the batched whole-state write it
// paced no longer exists.
const RETIRED_KEY = "livingEconomyPersistIntervalMs";

function newRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-config-"));
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  const manager = createConfigManager({ rootDir: root, schemaDefinitions });
  manager.initializeConfigFiles();
  return root;
}

function editXeve(root, mutate) {
  const filePath = path.join(root, "config", "xeve.json");
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  mutate(raw);
  fs.writeFileSync(filePath, JSON.stringify(raw, null, 2) + "\n");
}

const load = (root) => createConfigManager({ rootDir: root, schemaDefinitions });

test("the retired living-economy persist interval is gone from the schema", () => {
  assert.equal(
    schemaDefinitions.some((entry) => entry.key === RETIRED_KEY), false,
    `${RETIRED_KEY} is still declared; nothing reads it.`,
  );
});

test("a config file still naming a retired key loads instead of being refused", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  editXeve(root, (raw) => { raw.livingEconomy[RETIRED_KEY] = 60000; });

  const config = load(root);
  assert.equal(RETIRED_KEY in config, false, "the retired key must not reappear as a setting");
  // A real setting beside it still resolves, so the file was read rather than skipped.
  assert.equal(typeof config.livingEconomyWorkBudgetMs, "number");
});

test("an unknown key that is not retired is still refused, by name", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  editXeve(root, (raw) => { raw.livingEconomy.livingEconomyPersistIntervalMsTypo = 1; });

  assert.throws(() => load(root), (error) => {
    assert.match(error.message, /livingEconomyPersistIntervalMsTypo/u);
    return true;
  });
});

test("a retired key in the operator override profile is dropped, not fatal", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "evejs.config.x-eve.json"),
    JSON.stringify({ [RETIRED_KEY]: 60000 }, null, 2) + "\n",
  );

  const config = load(root);
  assert.equal(RETIRED_KEY in config, false);
});

test("an unknown key in the operator override profile is still refused", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "evejs.config.x-eve.json"),
    JSON.stringify({ livingEconomyNotARealSetting: 1 }, null, 2) + "\n",
  );

  assert.throws(() => load(root), /livingEconomyNotARealSetting/u);
});

// Hostile wings (346d7451b) replaced the simulated probe scan with a public-
// destination search. The scan timer and the probe-visual switch left the
// schema, but every world boot-filled before that change still names them in
// config/xeve.json under livingUniverse, so both must be tombstones.
const GANK_SCAN_KEY = "livingUniverseGankScanSeconds";
const GANK_VISUALS_KEY = "livingUniverseGankProbeVisualsEnabled";

test("a boot-filled config naming the removed hostile-wing scan settings still boots", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  editXeve(root, (raw) => {
    raw.livingUniverse[GANK_SCAN_KEY] = 60;
    raw.livingUniverse[GANK_VISUALS_KEY] = true;
  });

  const config = load(root);
  assert.equal(GANK_SCAN_KEY in config, false, "the removed scan timer must not reappear as a setting");
  assert.equal(GANK_VISUALS_KEY in config, false, "the removed probe-visual switch must not reappear as a setting");
  // A surviving setting in the same section still resolves, so the file was
  // read (with its stale keys ignored) rather than skipped.
  assert.equal(typeof config.livingUniverseGankEnabled, "boolean");
});

test("a misspelt hostile-wing setting beside the tombstones is still refused, by name", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  editXeve(root, (raw) => { raw.livingUniverse.livingUniverseGankScanSecondz = 60; });

  assert.throws(() => load(root), (error) => {
    assert.match(error.message, /livingUniverseGankScanSecondz/u);
    return true;
  });
});

// Dead switches (owner answer C16-D, 20 Dec 2026): six settings nothing ever read. The owner's goal
// is that no feature can be switched off by accident, so they are gone from the schema, the gate
// table and the shipped files, and an old xeve.json / override profile that still names them boots.
const DEAD_SWITCHES = [
  ["character", "newCharacterStarterProgressionEnabled"],
  ["industrialHirelings", "industrialMiningCrewsCargoCycleEnabled"],
  ["industrialHirelings", "industrialMiningCrewsThreatDefenseEnabled"],
  ["industrialHirelings", "industrialMiningCrewsVirtualProductionEnabled"],
  ["industrialHirelings", "industrialMiningCrewsEconomyEnabled"],
  ["livingUniverse", "livingUniverseCorporationStockGroundUnsuppliedPilots"],
];

// 101 CFG-KEEP: the update's settings carry drops any key a player profile has that the NEW shipped
// evejs.config.x-eve.json lacks ("dropped, the new version no longer knows them" stops the kit at S5).
// So this one retired key stays in the shipped profile as a tombstone with its 1.0 value (false).
// It is still not a schema key and not a gate. The other five are not in the 1.0 profile and stay out.
const KEPT_IN_PROFILE = [["industrialHirelings", "industrialMiningCrewsVirtualProductionEnabled", false]];
const KEPT_KEYS = new Set(KEPT_IN_PROFILE.map(([, key]) => key));

test("the six dead switches are retired: not in the schema, the gate table, or shipped config", () => {
  assert.equal(KEPT_IN_PROFILE.length, 1, "the kept-tombstone list is pinned at one key");
  const gates = require(path.join(repoRoot, "server/src/config/subsystemGates"));
  const shipped = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "xeve.json"), "utf8"));
  const profile = JSON.parse(fs.readFileSync(path.join(repoRoot, "evejs.config.x-eve.json"), "utf8"));
  for (const [section, key] of DEAD_SWITCHES) {
    assert.equal(schemaDefinitions.some((entry) => entry.key === key), false, `${key} is still in the schema`);
    assert.equal(Object.values(gates.GATES).some((gate) => gate.key === key), false, `${key} is still a gate`);
    assert.equal(key in (shipped[section] || {}), false, `${key} is still in config/xeve.json`);
    if (KEPT_KEYS.has(key)) continue; // checked below: it must stay in the shipped profile
    assert.equal(key in profile, false, `${key} is still in evejs.config.x-eve.json`);
  }
});

test("CFG-KEEP the kept retired key stays in the shipped profile as false and is still a tombstone", (t) => {
  const profile = JSON.parse(fs.readFileSync(path.join(repoRoot, "evejs.config.x-eve.json"), "utf8"));
  for (const [section, key, value] of KEPT_IN_PROFILE) {
    assert.ok(DEAD_SWITCHES.some(([s, k]) => s === section && k === key), `${key} is not a dead switch`);
    assert.equal(key in profile, true, `${key} was removed from evejs.config.x-eve.json: the update carry would drop it from player profiles`);
    assert.equal(profile[key], value, `${key} must keep its 1.0 shipped value ${value}`);
  }
  // Tombstone, not a setting: the real shipped profile loads and the key is ignored (a typo would throw).
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(path.join(repoRoot, "evejs.config.x-eve.json"), path.join(root, "evejs.config.x-eve.json"));
  const config = load(root);
  for (const [, key] of KEPT_IN_PROFILE) assert.equal(key in config, false, `${key} reappeared as a setting`);
  assert.equal(typeof config.livingEconomyWorkBudgetMs, "number");
});

test("an old xeve.json naming all six dead switches boots, and the keys are ignored", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  editXeve(root, (raw) => {
    for (const [section, key] of DEAD_SWITCHES) { raw[section] = raw[section] || {}; raw[section][key] = true; }
  });
  const config = load(root);
  for (const [, key] of DEAD_SWITCHES) assert.equal(key in config, false, `${key} reappeared as a setting`);
  assert.equal(typeof config.livingEconomyWorkBudgetMs, "number");
});

test("an old override profile naming all six dead switches boots", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "evejs.config.x-eve.json"),
    JSON.stringify(Object.fromEntries(DEAD_SWITCHES.map(([, key]) => [key, true])), null, 2) + "\n",
  );
  const config = load(root);
  for (const [, key] of DEAD_SWITCHES) assert.equal(key in config, false);
});

// 101 MW-2 (owner: supply missions are permanently on): luMissionsShortageDeliveryEnabled left the schema.
// Every world boot-filled before it still names it under luMissions in config/xeve.json, so it is a tombstone.
const SUPPLY_SWITCH = "luMissionsShortageDeliveryEnabled";

test("MW2 the supply-mission switch is gone from the schema", () => {
  assert.equal(schemaDefinitions.some((entry) => entry.key === SUPPLY_SWITCH), false,
    `${SUPPLY_SWITCH} is still declared; supply missions have no switch.`);
});

test("MW2 a boot-filled config (and an operator profile) naming the removed supply switch still boots", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  editXeve(root, (raw) => { raw.luMissions[SUPPLY_SWITCH] = false; });
  const config = load(root);
  assert.equal(SUPPLY_SWITCH in config, false, "the removed switch must not reappear as a setting");
  assert.equal(typeof config.luMissionsFrameworkEnabled, "boolean", "a sibling setting still resolves");
  fs.writeFileSync(path.join(root, "evejs.config.x-eve.json"), JSON.stringify({ [SUPPLY_SWITCH]: false }) + "\n");
  assert.equal(SUPPLY_SWITCH in load(root), false);
});

test("MW2 a misspelt supply setting beside the tombstone is still refused, by name", (t) => {
  const root = newRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  editXeve(root, (raw) => { raw.luMissions.luMissionsShortageDeliveryEnabledTypo = true; });
  assert.throws(() => load(root), /luMissionsShortageDeliveryEnabledTypo/u);
});
