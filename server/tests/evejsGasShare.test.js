"use strict";
// LU exception, 23 Dec: EveJS's own gas sites in 1 of 4 systems, known space and wormholes each by its
// own number (_secondary/evejsGasShare.js). Without world data; the real sites are in evejsGasShareWorld.test.js.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const share = require("../src/_secondary/evejsGasShare");
const { replacesOreIn } = require("../src/_secondary/oreAnomalyMix");
const { runningMoonFields } = require("../src/_secondary/dungeonRuntimeSeams");
const schemaDefinitions = require("../src/config/schema");
const { createConfigManager } = require("../src/config/manager");

const ROOT = path.join(__dirname, "../..");
const KNOWN = share.SETTING.gas_nebula, HOLES = share.SETTING.wormhole_gas;
const IDS = { gas_nebula: Array.from({ length: 5000 }, (_, i) => 30_000_001 + i), wormhole_gas: Array.from({ length: 2600 }, (_, i) => 31_000_001 + i) };
const world = (known, holes = known, open = []) => ({ percent: key => ({ [KNOWN]: known, [HOLES]: holes })[key],
  sites: systemID => open.filter(row => row.solarSystemID === systemID) });
const hosts = (family, d) => IDS[family].filter(id => !share.leavesOut(family, id, d));

test("both numbers ship as 25, in the settings list and in config/xeve.json", () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "config/xeve.json"), "utf8")).livingUniverse;
  assert.notEqual(KNOWN, HOLES);
  for (const key of [KNOWN, HOLES]) {
    const entry = schemaDefinitions.find(row => row.key === key);
    assert.equal(entry.defaultValue, 25); assert.equal(entry.minValue, 0); assert.equal(entry.maxValue, 100);
    assert.equal(shipped[key], 25);
  }
});

test("a kept config file gets 25 at the first start; a number the player set stays", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-gas-share-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "config"));
  const start = () => { const config = createConfigManager({ rootDir: root, schemaDefinitions }); config.initializeConfigFiles(); return config; };
  const file = path.join(root, "config/xeve.json"), read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const write = change => { const raw = read(); change(raw.livingUniverse); fs.writeFileSync(file, JSON.stringify(raw, null, 2)); };
  start();
  const others = ({ livingUniverse, ...rest }) => { const { [KNOWN]: a, [HOLES]: b, ...left } = livingUniverse; return { ...rest, left }; };
  // 1.0.2 knew neither key; one other number of the player's own.
  write(section => { delete section[KNOWN]; delete section[HOLES]; section.livingUniverseOreAnomalyMiningPercent = 10; });
  const before = others(read()), updated = start();
  assert.deepEqual([updated[KNOWN], updated[HOLES]], [25, 25]);
  assert.deepEqual([read().livingUniverse[KNOWN], read().livingUniverse[HOLES]], [25, 25]);
  assert.deepEqual(others(read()), before);
  write(section => { section[KNOWN] = 60; });
  const own = start();
  assert.deepEqual([own[KNOWN], own[HOLES]], [60, 25]);
});

test("1 of 4 systems, always the same ones; each number moves only its own kind of space; 100 is EveJS as it is", () => {
  for (const family of Object.keys(share.SETTING)) {
    const quarter = hosts(family, world(25)), half = new Set(hosts(family, world(50)));
    assert.ok(Math.abs(quarter.length / IDS[family].length - 0.25) < 0.02, `${family}: ${quarter.length}`);
    assert.deepEqual(hosts(family, world(25)), quarter);
    assert.ok(quarter.every(id => half.has(id)), "a higher number only adds systems");
    assert.equal(hosts(family, world(100)).length, IDS[family].length);
    assert.equal(hosts(family, world(0)).length, 0);
  }
  assert.equal(hosts("gas_nebula", world(100, 0)).length, 5000); assert.equal(hosts("wormhole_gas", world(100, 0)).length, 0);
  assert.equal(hosts("gas_nebula", world(0, 100)).length, 0); assert.equal(hosts("wormhole_gas", world(0, 100)).length, 2600);
});

test("the site plan asks for the two gas families only: ore, ice, relic, data, combat and LU's own gas never move", () => {
  const families = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, "config/world.json"), "utf8")).cosmicSites.universeSiteCountsByFamily);
  assert.ok(families.length >= 20 && families.includes("gas_nebula") && families.includes("wormhole_gas"));
  const never = { percent: () => 0, sites: () => assert.fail("asked for another family") };
  for (const family of [...families, "lu_known_gas", "moon_ore", "drifter_observatory", "sov_prospecting", undefined, "constructor"]) {
    if (Object.hasOwn(share.SETTING, family)) continue;
    assert.equal(share.leavesOut(family, 30_000_001, never), false, String(family));
  }
  // The hook itself: the plan's one question (dungeonUniverseRuntime.js resolveSystemSitePlan) answers for gas too.
  for (const family of Object.keys(share.SETTING)) {
    assert.equal(replacesOreIn(family, IDS[family].find(id => share.leavesOut(family, id, world(25)))), true, family);
  }
});

test("open sites run out: EveJS's after the number went down, and 1.0.2's, which also keeps EveJS's twin away", () => {
  const site = (solarSystemID, spawnFamilyKey, more = {}) => ({ solarSystemID, siteFamily: "gas", templateID: "client-dungeon:3545",
    runtimeFlags: { universeSeeded: true }, ...more, metadata: { spawnFamilyKey, ...more.metadata } });
  const [host] = hosts("wormhole_gas", world(25)), out = IDS.wormhole_gas.find(id => share.leavesOut("wormhole_gas", id, world(25)));
  const old = { metadata: { gasPolicyVersion: 1 } }, own = { ...old, runtimeFlags: { universeSeeded: true, luOwnedSite: true } };
  assert.deepEqual(share.runningOut([site(host, "wormhole_gas")], world(25)), [], "a planned site is EveJS's own business");
  assert.equal(share.runningOut([site(out, "wormhole_gas")], world(25)).length, 1);
  assert.equal(share.runningOut([site(out, "relic", { siteFamily: "relic" })], world(25)).length, 0);
  // Red without the wait: two sites with one number, one entry point and one set of clouds.
  const kept = site(host, "wormhole_gas", old);
  assert.equal(share.leavesOut("wormhole_gas", host, world(25, 25, [kept])), true);
  assert.equal(share.leavesOut("wormhole_gas", host, world(100, 100, [kept])), true);
  assert.deepEqual(share.runningOut([kept], world(25, 25, [kept])), [kept]);
  // One that became LU's own has a free number: EveJS's site stands beside it, and LU looks after it.
  const moved = site(host, "wormhole_gas", own);
  assert.equal(share.leavesOut("wormhole_gas", host, world(25, 25, [moved])), false);
  assert.deepEqual(share.runningOut([moved], world(0, 0, [moved])), []);
});

test("old moon fields still run out as before", () => {
  const moon = { templateID: "living-universe:moon-ore:1", solarSystemID: 30_000_001, siteFamily: "ore", metadata: { spawnFamilyKey: "moon_ore" } };
  const ore = { templateID: "client-dungeon:1", solarSystemID: 30_000_001, siteFamily: "ore", metadata: { spawnFamilyKey: "ore" } };
  assert.deepEqual(runningMoonFields([moon, ore]), [moon]);
});
