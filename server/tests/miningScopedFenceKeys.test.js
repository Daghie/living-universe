"use strict";
// R27 C2: the three player-triggered mining fences derive onlyPaths from the SAME key string they pass to repo.write, so the flushed key set
// cannot drift from the written one. Source-level row; bite: a site that passes a hand-built path (or none) is red. Each site writes exactly one path.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const text = fs.readFileSync(path.join(__dirname, "../src/services/mining/miningRuntimeState.js"), "utf8");

test("careerGasRebase, retailStockRebase and cargoDepletion fence exactly the key they wrote", () => {
  for (const caller of ["careerGasRebase", "retailStockRebase", "cargoDepletion"]) {
    const call = new RegExp(`repo\\.flushTableSync\\(MINING_RUNTIME_TABLE, \\{ caller: "mining\\.${caller}", onlyPaths: \\[pathOfKey\\(key\\)\\], writeScope: scope \\}\\)`);
    assert.match(text, call, `${caller}: onlyPaths must be [pathOfKey(key)] of the key written just above`);
  }
  assert.equal((text.match(/repo\.beginWriteScope\?\.\(MINING_RUNTIME_TABLE\)/g) || []).length, 3, "each scoped site opens a write scope before its write");
  assert.equal((text.match(/onlyPaths:/g) || []).length, 3, "pinned: a new scoped site must be named here and write ONE path");
  assert.match(text, /function pathOfKey\(key\) \{\s*return String\(key\)\.split\("\/"\)\.filter\(Boolean\);\s*\}/);
});
