"use strict";

// #542: the Asteroid Belt Remnants template gets its rocks at the warp-in (procedural rows, no captured
// 31,000 km offsets), the rare-ore MIX (owner ore numbers, 28 Nov), no station props, rats unchanged.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const site = require("../src/_secondary/beltRemnantSite");
const real = require("./helpers/realDungeonBase");

// Stock 261126.2 ore-anomaly rows are bindings; the captured rocks come from the generated layout at merge time.
const SKIP = real.skipReason();
const templates = () => structuredClone(real.mergedPack("evejs-ore-anomalies-1.3.1.json").templates);

test("the Belt Remnant template: 36 rare rocks (Mercoxit, Arkonor, Bistot, R32/R64) placed around the site, station props gone", { skip: SKIP }, () => {
  const before = templates()[site.TEMPLATE_ID];
  assert.ok(before.populationHints.miningRocks.every(rock => Math.abs(rock.positionOffset.x) > 30_000_000),
    "the captured rocks sit about 31,000 km from the warp-in (the bug)");
  const original = JSON.parse(JSON.stringify(before));
  const patched = site.patchTemplate(before);
  const rocks = patched.populationHints.miningRocks;
  assert.deepEqual(rocks.map(rock => [rock.typeID, rock.count]), site.MIX.map(row => [row.typeID, row.count]), "the rarest ores (owner ore numbers, 28 Nov)");
  assert.ok(rocks.every(rock => rock.quantity === (site.MIX.find(row => row.typeID === rock.typeID).quantity || site.QUANTITY_PER_ROCK) && rock.positionOffset === undefined),
    "procedural rows: the rock builder rings them around the site");
  assert.equal(patched.populationHints.exactClientContent, false);
  assert.equal(patched.populationHints.exactContentCaps.miningRocks, 36);
  const props = patched.populationHints.environmentProps.map(prop => prop.typeID);
  assert.ok(!props.includes(76334) && !props.includes(89999), "no Navy Harbor / Stronghold 'station'");
  // b28 (owner, 18 Nov): the two "Minmatar Banner 01a" objects (type 79676, objects 1341849/1341850) go too.
  assert.equal(original.populationHints.environmentProps.filter(prop => prop.typeID === 79676).length, 2, "two banners before");
  assert.ok(!props.includes(79676), "no Minmatar banner");
  assert.equal(props.length, original.populationHints.environmentProps.length - 4, "only the two station props and the two banners go");
  assert.ok(props.includes(89994), "the Rorqual livery prop stays (not a banner)");
  assert.deepEqual(patched.populationHints.controllers, original.populationHints.controllers, "rats unchanged");
  assert.deepEqual(patched.populationHints.guardCommands, original.populationHints.guardCommands, "rats unchanged");
  assert.match(patched.beltRemnantFix.source, /wiki\.eveuniversity\.org\/Asteroid_Belt_Remnants/);
});

test("every other template is returned untouched", { skip: SKIP }, () => {
  const other = templates()["client-dungeon:12245"];
  const copy = JSON.parse(JSON.stringify(other));
  assert.equal(site.patchTemplate(other), other);
  assert.deepEqual(other, copy);
  assert.equal(site.patchTemplate(null), null);
});

test("the dungeon authority applies the patch while it builds its template cache", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/services/dungeon/dungeonAuthority.js"), "utf8");
  assert.match(source, /beltRemnantSite"\)\.patchTemplate\(normalizedTemplate\);\r?\n\s*templatesByID\.set\(templateID, normalizedTemplate\)/);
});
