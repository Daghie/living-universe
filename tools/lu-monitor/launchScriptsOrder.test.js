/**
 * The start scripts must build the market tree BEFORE the icon cache:
 * build_icons.js reads marketTree.json, so the old order gave 0 group icons.
 *
 *   node --test tools/lu-monitor/launchScriptsOrder.test.js
 *
 * Static: reads LUMonitor.sh and LUMonitor.bat as text, runs nothing.
 */

"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const test = require("node:test");

for (const name of ["LUMonitor.sh", "LUMonitor.bat"]) {
  test(`${name} builds the market tree before the icon cache`, () => {
    const lines = fs.readFileSync(path.join(__dirname, name), "utf8").split(/\r?\n/);
    const find = (script) => lines.findIndex(
      (l) => new RegExp(`^\\s*node\\s+${script}\\b`).test(l));
    const tree = find("build_market_tree\\.js");
    const icons = find("build_icons\\.js");
    assert.ok(tree >= 0, `${name}: no "node build_market_tree.js" line`);
    assert.ok(icons >= 0, `${name}: no "node build_icons.js" line`);
    assert.ok(tree < icons, `${name}: market tree (line ${tree + 1}) must come before icons (line ${icons + 1})`);
  });
}
