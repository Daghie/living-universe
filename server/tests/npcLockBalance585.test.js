"use strict";
// #585 option A (owner order 19 Nov 2026, b29): NPC lock balance through the real lock formula
// (space/runtime/targeting.js computeTargetLockDurationMs). Signature radii are the SDE values (attribute 552):
// Rifter 35, Venture 40, Rupture 125, Raven 410. Frigate-class sensor for sentries and towers = 500 mm.
//   Rifter 4.43 s | Venture 4.17 s | Rupture 2.62 s | Raven 1.78 s -> 2.5 s floor
// RED on the code before this change: a sentry locks everything in a flat 2.0 s and a frigate rat a Rifter in 1.48 s.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../src/config");
const { computeTargetLockDurationMs } = require("../src/space/runtime/targeting");

const SHIPS = { Rifter: 35, Venture: 40, Rupture: 125, Raven: 410 };
const target = (name) => ({ kind: "ship", signatureRadius: SHIPS[name] });
const player = (name) => ({ ...target(name), session: { characterID: 90000001 } });
const sentry = () => ({ kind: "ship", nativeNpc: true });                       // no scan resolution (SDE)
const rat = (scanResolution) => ({ kind: "ship", nativeNpc: true, scanResolution });
const seconds = (ms) => Math.round(ms / 10) / 100;

function withBalance(t, on) {
  const before = config.livingNpcLockBalanceEnabled;
  config.livingNpcLockBalanceEnabled = on;
  t.after(() => { config.livingNpcLockBalanceEnabled = before; });
}

test("the shipped default is on", () => {
  const row = require("../src/config/schema/xeve").find(entry => entry.key === "livingNpcLockBalanceEnabled");
  assert.equal(row && row.defaultValue, true);
});

test("sentries and towers lock by target size like a frigate-class sensor: Rifter 4.4 s, Venture 4.2 s, cruiser 2.6 s, battleship 2.5 s floor", t => {
  withBalance(t, true);
  const got = Object.fromEntries(Object.keys(SHIPS).map(name => [name, seconds(computeTargetLockDurationMs(sentry(), player(name)))]));
  assert.deepEqual(got, { Rifter: 4.43, Venture: 4.17, Rupture: 2.62, Raven: 2.5 });
});

test("no NPC locks faster than 2.5 s; a slow rat keeps its own formula time", t => {
  withBalance(t, true);
  assert.equal(computeTargetLockDurationMs(rat(1500), player("Rifter")), 2500, "Angel Rogue frigate (1500 mm) on a Rifter: 1.48 s -> 2.5 s");
  assert.equal(computeTargetLockDurationMs(rat(1500), player("Raven")), 2500);
  assert.equal(seconds(computeTargetLockDurationMs(rat(105), player("Rifter"))), 21.1, "Gist Seraphim battleship (105 mm): unchanged 21.1 s");
  // owner option A: a fast-sensor NPC cruiser (1000 mm: 2.22 s on a Rifter today) is floored too; a normal NPC
  // battleship (105 mm) and a normal NPC cruiser (250 mm, Gistum Smasher: 8.86 s) keep today's time
  assert.equal(seconds(computeTargetLockDurationMs(rat(1000), player("Rifter"))), 2.5, "fast NPC cruiser: 2.22 s -> 2.5 s");
  assert.equal(seconds(computeTargetLockDurationMs(rat(250), player("Rifter"))), 8.86, "normal NPC cruiser unchanged");
  assert.equal(seconds(computeTargetLockDurationMs(rat(105), player("Raven"))), 8.46, "normal NPC battleship on a Raven unchanged");
  // an NPC locking another NPC (LU fights) gets the same floor
  assert.equal(computeTargetLockDurationMs(rat(1500), { ...target("Rupture"), nativeNpc: true }), 2500);
});

test("setting off = the stock formula: sentry flat 2.0 s, frigate rat 1.48 s on a Rifter", t => {
  withBalance(t, false);
  assert.equal(computeTargetLockDurationMs(sentry(), player("Rifter")), 2000);
  assert.equal(computeTargetLockDurationMs(sentry(), player("Raven")), 2000);
  assert.equal(seconds(computeTargetLockDurationMs(rat(1500), player("Rifter"))), 1.48);
});

test("a player's own lock is untouched, whatever the setting", t => {
  const pilot = { kind: "ship", scanResolution: 1500, session: { characterID: 90000002 } };
  const npcTarget = { ...target("Rifter"), nativeNpc: true };
  withBalance(t, true);
  const on = computeTargetLockDurationMs(pilot, npcTarget);
  config.livingNpcLockBalanceEnabled = false;
  const off = computeTargetLockDurationMs(pilot, npcTarget);
  assert.equal(on, off);
  assert.equal(seconds(on), 1.48);
  // a player ship with no scan resolution keeps the stock 2.0 s fallback
  config.livingNpcLockBalanceEnabled = true;
  assert.equal(computeTargetLockDurationMs({ kind: "ship", session: {} }, npcTarget), 2000);
});
