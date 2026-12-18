"use strict";

require("./helpers/testEnv")();

// playerCorporations/ops/hullEscape.js: the gate on luFleetCore's pilot brain escape
// (contract 1.2) and the guarded calls into it.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createHullEscape, escapeLine, damagedLine, percent } = require("../src/_secondary/playerCorporations/ops/hullEscape");

function fakeCore({ minor = 2, major = 1, enabled = true, pilotBrain = true } = {}) {
  const listeners = new Set();
  const states = new Map();
  const released = [];
  return {
    contractMajor: major,
    contractMinor: minor,
    pilotBrain: {
      isEnabledFor: (kind) => enabled && kind === "player_corp_op",
      onEscapeEvent: (kind, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      escapeState: (entityID) => states.get(entityID) || null,
      release: (entityID) => {
        released.push(entityID);
        return states.delete(entityID);
      },
    },
    feature: pilotBrain,
    listeners,
    states,
    released,
    emit: (event) => { for (const listener of [...listeners]) listener(event); },
  };
}

function escapeFor(core, settings = {}) {
  const warnings = [];
  const escape = createHullEscape({
    getCore: () => core,
    coreHas: (feature) => Boolean(core) && feature === "pilotBrain" && core.feature,
    settings: () => settings,
    log: { warn: (line) => warnings.push(line) },
  });
  return { escape, warnings };
}

test("available only with contract minor 2, the pilot brain on for the op kind, and the settings on", () => {
  assert.equal(escapeFor(fakeCore()).escape.available(), true);
  assert.equal(escapeFor(fakeCore({ minor: 1 })).escape.available(), false, "an older core changes nothing");
  assert.equal(escapeFor(fakeCore({ major: 2 })).escape.available(), false);
  assert.equal(escapeFor(fakeCore({ enabled: false })).escape.available(), false);
  assert.equal(escapeFor(fakeCore({ pilotBrain: false })).escape.available(), false);
  assert.equal(escapeFor(null).escape.available(), false);
  assert.equal(escapeFor(fakeCore(), { opHullEscape: false }).escape.available(), false);
  assert.equal(escapeFor(fakeCore(), { pilotBrain: false }).escape.available(), false);
  const old = fakeCore();
  delete old.pilotBrain.release;
  assert.equal(escapeFor(old).escape.available(), false);
});

test("withFlag adds allowEscape and keeps the rest", () => {
  const { escape } = escapeFor(fakeCore());
  assert.deepEqual(escape.withFlag({ autoAggro: false }), { autoAggro: false, allowEscape: true });
});

test("state and release pass through, and never throw", () => {
  const core = fakeCore();
  const { escape, warnings } = escapeFor(core);
  core.states.set(7, { phase: "leaving" });
  assert.deepEqual(escape.state(7), { phase: "leaving" });
  assert.equal(escape.state(8), null);
  assert.equal(escape.release(7), true);
  assert.deepEqual(core.released, [7]);
  core.pilotBrain.escapeState = () => { throw new Error("boom"); };
  core.pilotBrain.release = () => { throw new Error("boom"); };
  assert.equal(escape.state(7), null);
  assert.equal(escape.release(7), false);
  assert.equal(warnings.length, 2);
  assert.equal(escapeFor(fakeCore({ minor: 1 })).escape.state(7), null);
});

test("subscribe delivers events, unsubscribes, and a listener that throws breaks nothing", () => {
  const core = fakeCore();
  const { escape, warnings } = escapeFor(core);
  const seen = [];
  const unsubscribe = escape.subscribe((event) => {
    seen.push(event.type);
    if (event.type === "ready") throw new Error("listener broke");
  });
  core.emit({ type: "escaping" });
  assert.doesNotThrow(() => core.emit({ type: "ready" }));
  core.emit({ type: "ready" });
  assert.deepEqual(seen, ["escaping", "ready", "ready"]);
  assert.equal(warnings.length, 1, "logged once");
  unsubscribe();
  core.emit({ type: "ended" });
  assert.equal(seen.length, 3);
  assert.equal(escapeFor(fakeCore({ minor: 1 })).escape.subscribe(() => {}), null);
});

test("log lines read the shield fraction as a percentage", () => {
  assert.equal(percent(0.184), 18);
  assert.equal(percent(undefined), 0);
  assert.equal(escapeLine("Ana", { shield: 0.19, armor: 1, structure: 1 }), "Ana warped out at 19% shield");
  assert.equal(damagedLine("Ana"), "Ana left the fight damaged");
});

