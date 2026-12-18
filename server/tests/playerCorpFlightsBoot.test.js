"use strict";

require("./helpers/testEnv")();

// Item 87 fixC3 (coord C1e/C3f, BC8 live proof 9 Dec 12:32): corp flights never
// started on a REAL server. wiring.js read game("livingUniverseRuntime"), which
// is not in runtimeAccess GAME_MODULES, so the boot logged
// "corp flights unavailable: unknown engine module livingUniverseRuntime" and
// playerCorpFlightsEnabled ON started nothing (unit tests mock the runtime).
//
// Row 1 is the BC8 driver's row (commit 50d41b2ce, moved here because
// devFlightBench.test.js is not on this line). Row 2 is the guard for the
// whole class: EVERY literal module name wiring.js (and each file that goes
// through runtimeAccess) passes to game()/optionalGame() is a GAME_MODULES key.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const DIR = path.join(__dirname, "../src/_secondary/playerCorporations");
const { GAME_MODULES } = require(path.join(DIR, "runtimeAccess"));

test("corp flights start on a live server: wiring reads the LU runtime through modApi, not the unregistered game() key", () => {
  // RED on f355e4ef1: wiring called game("livingUniverseRuntime"), which is not in
  // runtimeAccess GAME_MODULES, so "corp flights unavailable: unknown engine module"
  // and the flight runtime never existed on a real boot.
  const source = fs.readFileSync(path.join(DIR, "wiring.js"), "utf8");
  assert.equal(/game\("livingUniverseRuntime"\)/.test(source), false);
  assert.equal(typeof require("../src/modApi").livingUniverseRuntime.createExternalTravelPorts, "function");
});

test("guard: every module name wiring.js passes to game()/optionalGame() is a runtimeAccess GAME_MODULES key", () => {
  // Static scan of the literal names (a name built at run time, game(key), is
  // checked by game() itself when it runs). The scan must FIND names: a regex
  // that matches nothing would pass vacuously.
  const files = ["wiring.js", "server.js", "luCommandBridge.js", path.join("pi", "piEveJs.js"), path.join("explore", "exploreSites.js")];
  const unknown = [];
  let found = 0;
  for (const file of files) {
    const source = fs.readFileSync(path.join(DIR, file), "utf8");
    if (!/require\("\.\.?\/(?:\.\.\/)?runtimeAccess"\)/.test(source) && file !== "wiring.js") continue;
    for (const match of source.matchAll(/\b(?:optionalGame|game)\(\s*["']([A-Za-z0-9_]+)["']/g)) {
      found += 1;
      if (!Object.prototype.hasOwnProperty.call(GAME_MODULES, match[1])) unknown.push(`${file}: ${match[1]}`);
    }
  }
  assert.ok(found >= 50, `the scan found ${found} game() names in wiring.js and friends (expected >= 50)`);
  assert.deepEqual(unknown, [], "module names with no GAME_MODULES entry");
});

// fixR6 (FINAL-87 A1): the guard above covers game()/optionalGame() names only. The
// flight runtime is read through engineApi (modApi): a typo in
// `engineApi.livingUniverseRuntime` stayed GREEN (FINAL-87 bite). Every
// `engineApi.<name>` / `modApi.<name>` / `require(".../modApi").<name>` literal in
// wiring.js must be a modApi domain (read as a property name: a domain loads lazily,
// so the check never loads one).
test("guard: every engineApi.<name> wiring.js reads is a modApi domain", () => {
  const modApi = require("../src/modApi");
  const source = fs.readFileSync(path.join(DIR, "wiring.js"), "utf8");
  const names = new Set();
  for (const match of source.matchAll(/\b(?:engineApi|modApi)\.([A-Za-z0-9_]+)/g)) names.add(match[1]);
  for (const match of source.matchAll(/require\("\.\.\/\.\.\/modApi"\)\.([A-Za-z0-9_]+)/g)) names.add(match[1]);
  assert.ok(names.size >= 30, `the scan found ${names.size} modApi names in wiring.js (expected >= 30)`);
  assert.ok(names.has("livingUniverseRuntime"), "the scan sees the flight runtime's own read");
  const unknown = [...names].filter((name) => !Object.prototype.hasOwnProperty.call(modApi, name));
  assert.deepEqual(unknown, [], "names read from modApi that are not a modApi domain");
});
