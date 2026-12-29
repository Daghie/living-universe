"use strict";
require("./helpers/isolatedGameStore");
const test = require("node:test"), assert = require("node:assert/strict");
const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
const quiet = require("../src/_secondary/siteQuietWindow");

// Ore and gas sites in known space stay quiet for 15-20 minutes after the first pilot is on grid.
// The belts' half of this rule is firstVisitRatDelay.test.js.
const SYSTEM = 30_000_142, WORMHOLE = 31_000_005;
const site = (extra = {}) => ({ instanceID: 555, siteFamily: "ore", solarSystemID: SYSTEM,
  position: { x: 0, y: 0, z: 0 }, runtimeFlags: { universeSeeded: true }, ...extra });
const plan = (key, trigger) => ({ key, trigger, spawnQuery: "npc_deadspace_hostiles", amount: 3 });
const pilot = (extra = {}) => ({ kind: "ship", characterID: 90_000_001, mode: "STOP", position: { x: 0, y: 0, z: 0 }, ...extra });
const sceneWith = ships => ({ systemID: SYSTEM, dynamicEntities: new Map(ships.map((ship, index) => [index + 1, ship])) });
const waves = () => ({ encounters: [plan("wave_01", "on_load"), plan("wave_02", "wave_cleared")] });
const delay = (instance, hints, mode, unit = () => 0.5) => quiet.delayFirstWave(instance, null, hints, unit, mode);

test("the first wave of an ore or gas site becomes a silent 15-20 minute timer", () => {
  for (const siteFamily of ["ore", "gas"]) {
    for (const unit of [0, 0.5, 0.999999]) {
      const hints = waves();
      const out = delay(site({ siteFamily }), hints, undefined, () => unit);
      const [first, second] = siteService._testing.resolveEncounterPlans(out);
      assert.equal(first.trigger, "timer");
      assert.equal(first.armOnMiningWarp, true, "the site service must keep this field");
      assert.ok(first.delaySeconds >= 15 * 60 && first.delaySeconds <= 20 * 60, `delay ${first.delaySeconds}`);
      assert.equal(first.amount, 3, "who comes does not change");
      assert.equal(second.trigger, "wave_cleared", "a follow-up wave still chains on the clear");
      assert.deepEqual(hints, waves(), "the authored hints are not mutated");
    }
  }
});

test("a site keeps its delay through a restart: the roll depends on the instance only", () => {
  const asked = [];
  delay(site(), waves(), undefined, text => { asked.push(text); return 0.5; });
  assert.deepEqual(asked, ["555:first-visit-delay"]);
});

test("the site service applies the quiet time to the hints it works with", () => {
  const instance = site({ spawnState: { populationHints: waves() } });
  const [first] = siteService._testing.resolveEncounterPlans(siteService._testing.resolvePopulationHints(instance, null));
  assert.equal(first.trigger, "timer");
  assert.equal(first.armOnMiningWarp, true);
});

test("mission, incursion, combat, generated-mining and wormhole sites keep their authored triggers", () => {
  const hints = waves();
  for (const instance of [
    site({ runtimeFlags: { universeSeeded: true, missionRuntime: true } }),
    site({ runtimeFlags: { universeSeeded: true, incursionRuntime: true } }),
    site({ runtimeFlags: { universeSeeded: true, generatedMining: true } }),
    site({ runtimeFlags: {} }),
    site({ siteFamily: "combat" }),
    site({ solarSystemID: WORMHOLE }),
    site({ solarSystemID: 0 }),
  ]) {
    assert.equal(delay(instance, hints), hints);
  }
});

test("the switch: \"lu\" covers only LU's own sites, \"off\" none", () => {
  const hints = waves(), own = site({ runtimeFlags: { universeSeeded: true, luOwnedSite: true } });
  assert.equal(quiet.QUIET_SITES, "known-space", "the shipped default");
  assert.equal(delay(site(), hints, "lu"), hints);
  assert.equal(delay(own, hints, "lu").encounters[0].trigger, "timer");
  assert.equal(delay(own, hints, "off"), hints);
});

test("the site delay is never shorter than 15 minutes", () => {
  const config = require("../src/config"), key = "asteroidBeltNpcRatFirstVisitDelayMinMs", old = config[key];
  config[key] = 0;
  try {
    assert.ok(delay(site(), waves(), undefined, () => 0).encounters[0].delaySeconds >= 15 * 60);
  } finally { config[key] = old; }
});

test("only a pilot on grid starts the clock, and the unspawned second wave does not hold it back", t => {
  t.mock.method(require("../src/services/dungeon/dungeonAuthority"), "getTemplateByIDReadOnly", () => null);
  const instance = site(), hints = delay(instance, waves());
  const armed = ships => siteService._testing.armDeferredEncounterPlans(instance, hints, { nowMs: 1000, scene: sceneWith(ships) });
  assert.equal(armed([]), 0, "an empty grid does not start the window");
  assert.equal(armed([pilot({ mode: "WARP" })]), 0, "a ship still in warp does not");
  assert.equal(armed([pilot({ position: { x: 1e12, y: 0, z: 0 } })]), 0, "a ship elsewhere in the system does not");
  assert.equal(armed([pilot()]), 1, "a pilot on grid does");
});
