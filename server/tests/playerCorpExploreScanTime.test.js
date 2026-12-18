"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert");
const { cycleDurationMs, scanTimeMs, SCAN_CYCLES } = require("../src/_secondary/playerCorporations/explore/scanTime");

const attrs = (typeID) => ({ 100: { 73: 10000 }, 25739: { 66: -5 }, 3412: { 66: -5 } }[typeID] || {});

test("cycle is the launcher's duration with no skills", () => {
  assert.equal(cycleDurationMs({ launcherTypeID: 100, attrs }), 10000);
});
test("no launcher falls back to 8 s", () => {
  assert.equal(cycleDurationMs({ attrs }), 8000);
});
test("higher skills scan quicker", () => {
  const low = scanTimeMs({ launcherTypeID: 100, attrs, skillLevels: { 25739: 1 } });
  const high = scanTimeMs({ launcherTypeID: 100, attrs, skillLevels: { 25739: 5, 3412: 5 } });
  assert.ok(high < low);
  assert.equal(scanTimeMs({ launcherTypeID: 100, attrs }), 10000 * SCAN_CYCLES);
});
