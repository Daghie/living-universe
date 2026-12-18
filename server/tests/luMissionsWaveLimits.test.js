"use strict";

// LU sites stagger their enemies and tackle with few ships, as live missions do.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const { createReferences } = require("../../tools/lu-mission-builder/references");
const { shipFacts } = require("../../tools/lu-mission-builder/difficultyCaps");
const { WAVE_MAX, TACKLE_MAX, GRID_MAX, FRIGATE_MAX, siteLevel, timedByDesign, limitCatalog, rejoinWaves } =
  require("../../tools/lu-mission-builder/waveLimits");

const needsReference = { skip: reference.available === false ? reference.reason || "no reference data" : false };
const catalogs = () => ["combat", "combat-global"].map((name) => require(`../src/_secondary/luMissions/generated/${name}.json`));

test("every site stays inside its level's wave, tackle, on-grid and frigate limits", needsReference, () => {
  const references = createReferences();
  const cache = new Map();
  const facts = (ship) => cache.get(ship[0]) || cache.set(ship[0], shipFacts(references, ship)).get(ship[0]);
  for (const catalog of catalogs()) {
    for (const [siteKey, site] of Object.entries(catalog.sites)) {
      const level = siteLevel(siteKey);
      const onGrid = new Map();
      let frigates = 0;
      for (const wave of site.waves) {
        assert.ok(wave.ships.length >= 1 && wave.ships.length <= WAVE_MAX[level], `${siteKey}: ${wave.ships.length} ships`);
        const tacklers = wave.ships.filter((ship) => facts(ship).ewar.some((family) => family === "web" || family === "scram"));
        assert.ok(tacklers.length <= TACKLE_MAX[level], `${siteKey}: ${tacklers.length} web or scramble ships`);
        frigates += wave.ships.filter((ship) => facts(ship).hullClass === "frigate").length;
        const opener = !onGrid.has(wave.room);
        if (timedByDesign(siteKey)) {
          if (!opener) assert.equal(wave.maxAlive, GRID_MAX[level], `${siteKey}: a reinforcement waits for room`);
        } else {
          assert.notEqual(wave.trigger, "timer", `${siteKey}: waves come by kills, not by the clock`);
          assert.equal(wave.maxAlive, undefined, siteKey);
        }
        if (opener) onGrid.set(wave.room, 0);
        if (wave.trigger !== "wave_cleared" && !timedByDesign(siteKey)) onGrid.set(wave.room, onGrid.get(wave.room) + wave.ships.length);
      }
      for (const count of onGrid.values()) assert.ok(count <= GRID_MAX[level], `${siteKey}: ${count} on grid`);
      if (FRIGATE_MAX[level]) assert.ok(frigates <= FRIGATE_MAX[level] + 1, `${siteKey}: ${frigates} frigates`); // +1: a commander
    }
    for (const row of catalog.missions) {
      if (!Number.isInteger(row.targetWave)) continue;
      const site = catalog.sites[row.site];
      assert.equal(site.waves[row.targetWave].room, site.rooms.length - 1, row.site);
    }
    assert.equal(limitCatalog(structuredClone(catalog), references), 0, "already limited");
  }
});

test("rejoining gives back the whole waves and the target's index", () => {
  const site = { waves: [{ ships: [1] }, { split: true, ships: [2] }, { ships: [3] }, { split: true, ships: [4] }] };
  assert.equal(rejoinWaves(site, 2), 1);
  assert.deepEqual(site.waves.map((wave) => wave.ships), [[1, 2], [3, 4]]);
});
