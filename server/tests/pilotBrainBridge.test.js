"use strict";

// LU Corp's escape switch reads the pilot brain through coreBridge: the brain is
// offered, the corp's operator kind is opted in, and the corp's own settings
// (pilotBrain, opHullEscape) still turn it off.

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const coreBridge = require("../src/_secondary/playerCorporations/coreBridge");
const { createHullEscape } = require("../src/_secondary/playerCorporations/ops/hullEscape");
const { settingsFromConfig } = require("../src/_secondary/playerCorporations/config");
const binding = require("../src/_secondary/pilotBrain/engineBinding");

function escapeWith(settings) {
  return createHullEscape({
    getCore: coreBridge.getCore,
    coreHas: coreBridge.coreHas,
    settings: () => settings,
    log: null,
  });
}

// First in this file: nothing has read the brain yet. With hull escape off the corp never
// reads it, and its op hulls must still run their tank.
test("the corp's start opts the op kind in before anything reads the brain", () => {
  assert.equal(binding.isEnabledFor(coreBridge.OPERATOR_KIND), false);
  assert.deepEqual(coreBridge.registerWithCore({ start: 9_000_000, end: 9_999_999 }), []);
  assert.equal(binding.isEnabledFor(coreBridge.OPERATOR_KIND), true);
});

test("the corp's core offers the pilot brain and opts the op kind in", () => {
  assert.equal(coreBridge.coreHas("pilotBrain"), true);
  assert.equal(coreBridge.getCore().pilotBrain, binding);
  assert.equal(binding.isEnabledFor(coreBridge.OPERATOR_KIND), true);
});

test("hull escape is available when both corp settings are on, and says why when not", () => {
  assert.deepEqual(escapeWith({ opHullEscape: true, pilotBrain: true }).status(), { available: true, reason: null });
  assert.deepEqual(escapeWith({ opHullEscape: false, pilotBrain: true }).status(), { available: false, reason: "setting_off" });
  assert.deepEqual(escapeWith({ opHullEscape: true, pilotBrain: false }).status(), { available: false, reason: "pilot_brain_off" });
  assert.equal(escapeWith({}).available(), true);
});

test("hull escape reads the brain's escape state and release for a hull that is not escaping", () => {
  const escape = escapeWith({});
  assert.equal(escape.state(123456), null);
  assert.equal(escape.release(123456), false);
  const heard = [];
  const off = escape.subscribe((event) => heard.push(event));
  assert.equal(typeof off, "function");
  assert.equal(off(), true);
  assert.deepEqual(heard, []);
  assert.deepEqual(escape.withFlag({ autoAggro: false }), { autoAggro: false, allowEscape: true });
});

test("the corp settings follow config/xeve.json", () => {
  assert.equal(settingsFromConfig({}).pilotBrain, true);
  assert.equal(settingsFromConfig({}).opHullEscape, true);
  assert.equal(settingsFromConfig({ pilotBrainEnabled: false }).pilotBrain, false);
  assert.equal(settingsFromConfig({ playerCorpOpHullEscapeEnabled: false }).opHullEscape, false);
});

test("the pilot brain settings have schema rows with defaults on", () => {
  const rows = require("../src/config/schema/xeve").definitions || require("../src/config/schema/xeve");
  const all = Array.isArray(rows) ? rows : Object.values(rows).flat();
  for (const key of ["pilotBrainEnabled", "playerCorpOpHullEscapeEnabled"]) {
    const row = all.find((entry) => entry && entry.key === key);
    assert.ok(row, key);
    assert.equal(row.defaultValue, true, key);
  }
});
