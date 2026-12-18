"use strict";

// Issue 639 review F-1: the mixed-duel order of battle is read off a JSON body. A "__proto__"
// class is an OWN key after JSON.parse; copying it with order[class][role] = n wrote to
// Object.prototype for the whole process. It must reach the spawner as a plain own key (which the
// spawner refuses by name) and leave Object.prototype alone.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { performMixedDuel } = require(path.join(__dirname, "..", "src", "_secondary", "luMonitor", "server")).__testing;

function seamsCapturing(captured) {
  return {
    allianceAi: { spawnMixedDuel(options) { captured.options = options; return { success: false, errorMsg: "stub" }; } },
    sessionRegistry: { findSessionByCharacterID: () => ({}) },
    space: {
      getSceneForSession: () => ({ systemID: 30000142, getShipEntityForSession: () => ({ position: { x: 0, y: 0, z: 0 } }) }),
    },
  };
}

test("a __proto__ class in the order does not pollute Object.prototype and reaches the spawner by name", () => {
  const captured = {};
  const body = JSON.parse('{"characterID":90000001,"sides":[{"__proto__":{"sniper":5},"battleship":{"sniper":2}},{"battleship":{"sniper":2}}]}');
  performMixedDuel(seamsCapturing(captured), body);
  assert.equal(({}).sniper, undefined, "Object.prototype was polluted");
  assert.ok(captured.options, "the spawner was reached");
  assert.ok(Object.keys(captured.options.sides[0]).includes("__proto__"), "the odd class travels to the spawner as an own key");
  assert.equal(Object.keys(captured.options.sides[0]).includes("battleship"), true);
});

test("a __proto__ role is also kept as an own key (sibling)", () => {
  const captured = {};
  const body = JSON.parse('{"characterID":90000001,"sides":[{"battleship":{"__proto__":4,"sniper":2}},{"battleship":{"sniper":2}}]}');
  performMixedDuel(seamsCapturing(captured), body);
  assert.equal(Object.keys(captured.options.sides[0].battleship).includes("__proto__"), true);
  assert.equal(Object.getPrototypeOf(captured.options.sides[0].battleship), null);
});
