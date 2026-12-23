"use strict";

// CARRY-TOMBSTONES: the update's settings carry keeps a player's hand-set value of a RETIRED key
// (the server ignores it) and leaves a file it has nothing to add to byte for byte. A key that is
// neither known nor retired is still dropped and named.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { makeInstall, makePackage, fakeDeps, nextNow, readText, writeFile } = F;
const repoRoot = path.join(__dirname, "..", "..");
const fullTree = require(path.join(repoRoot, "tools", "lu-update", "fullTree.js"));
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const stateStore = require(path.join(repoRoot, "tools", "lu-update", "state.js"));

// The seven retired keys an install updated from 1.0 can still name.
const RETIRED = [
  "newCharacterStarterProgressionEnabled",
  "industrialMiningCrewsCargoCycleEnabled",
  "industrialMiningCrewsThreatDefenseEnabled",
  "industrialMiningCrewsVirtualProductionEnabled",
  "industrialMiningCrewsEconomyEnabled",
  "livingUniverseCorporationStockGroundUnsuppliedPilots",
  "luMissionsShortageDeliveryEnabled",
];

const shipped = fs.readFileSync(path.join(repoRoot, "evejs.config.x-eve.json"), "utf8");
const known = fullTree.loadKnownSettingKeys(repoRoot).keys;

// The shipped profile with `key` set by hand in the middle of the file.
function handSet(key, value) {
  const entries = Object.entries(JSON.parse(shipped)).filter(([name]) => name !== key);
  entries.splice(3, 0, [key, value]);
  return `${JSON.stringify(Object.fromEntries(entries), null, 4)}\n`;
}

test("the release's settings list names the seven retired keys", () => {
  assert.equal(RETIRED.length, 7);
  assert.deepEqual(RETIRED.filter((key) => !known.has(key)), []);
});

for (const key of RETIRED) {
  test(`a hand-set retired key is carried byte for byte, twice: ${key}`, () => {
    const player = handSet(key, key === "industrialMiningCrewsVirtualProductionEnabled" ? true : "mine");
    const first = fullTree.carryJson(player, shipped, known);
    assert.deepEqual(first.dropped, []);
    assert.equal(first.text, player);
    assert.equal(fullTree.carryJson(first.text, shipped, known).text, first.text);
  });

  test(`a hand-set retired key keeps its value when the release adds a setting: ${key}`, () => {
    const release = `${JSON.stringify({ ...JSON.parse(shipped), brandNewSetting: 1 }, null, 2)}\n`;
    const first = fullTree.carryJson(handSet(key, "mine"), release, new Set([...known, "brandNewSetting"]));
    assert.deepEqual(first.dropped, []);
    assert.equal(JSON.parse(first.text)[key], "mine");
    assert.equal(fullTree.carryJson(first.text, release, new Set([...known, "brandNewSetting"])).text, first.text);
  });
}

test("a truly unknown key is still dropped and named", () => {
  const carried = fullTree.carryJson(handSet("livingUniverseEnabledTypo", 5), shipped, known);
  assert.deepEqual(carried.dropped, ["livingUniverseEnabledTypo = 5"]);
  assert.equal("livingUniverseEnabledTypo" in JSON.parse(carried.text), false);
});

test("a whole update keeps a retired key of the new release and drops an unknown one", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { extraFiles: {
    "server/src/config/manager.js": "module.exports = { LEGACY_TOMBSTONES: new Set([\"retiredSetting\"]) };\n",
  } });
  writeFile(root, "evejs.config.x-eve.json", JSON.stringify({ ...JSON.parse(readText(root, "evejs.config.x-eve.json")), typoSetting: 1 }, null, 2));
  let plan = [];
  const result = await update.updateInstall(root, pkg, { deps: fakeDeps(), now: nextNow(), confirm: async (lines) => { plan = lines; return true; } });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  const after = JSON.parse(readText(root, "evejs.config.x-eve.json"));
  assert.equal(after.retiredSetting, 3);
  assert.equal("typoSetting" in after, false);
  assert.ok(plan.some((line) => /dropped, the new version no longer knows them: typoSetting = 1$/.test(line)));
});

// The update state format is unchanged: a state file as the 1.0.1 tool wrote it is still read.
test("a state file left by the previous tool is read: a dry run refuses it and leaves it as it is", async (t) => {
  const root = makeInstall(t), pkg = makePackage(t);
  const old = { op: "update", phase: "preparing", startedAt: "2026-12-21T09:20:00.000Z", installRoot: root, packageRoot: pkg,
    backupPath: null, worldFile: F.abs(root, F.WORLD), storeFences: [], dataTouched: [], created: [], modulesAside: [], writerBaselineAdoption: null };
  stateStore.writeState(root, old);
  const text = readText(root, F.STATE_REL);
  const deps = { ...fakeDeps(), state: stateStore };
  const result = await update.updateInstall(root, pkg, { yes: true, dryRun: true, deps, now: nextNow() });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "RUN_UNFINISHED");
  assert.equal(readText(root, F.STATE_REL), text);
});
