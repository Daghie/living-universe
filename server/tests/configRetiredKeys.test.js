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
