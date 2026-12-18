"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createPiEveJs } = require("../src/_secondary/playerCorporations/pi/piEveJs");
const { createPiRates, headLayout, sphericalDistance, HEAD_RADIUS, PROGRAM_HOURS } = require("../src/_secondary/playerCorporations/pi/piRates");
const fakes = require("./helpers/playerCorp/piFakes");

const { P0, P1, P2, P3, P4, CC_LEVELS } = fakes;
const BARREN = 40900001;
const TEMPERATE = 40900002;
const GAS = 40900003;

function setup(storeOptions = {}) {
  const runtime = fakes.fakePlanetRuntimeStore(storeOptions);
  const eveJs = createPiEveJs({
    planetRuntimeStore: runtime.store,
    planetStaticData: fakes.fakePlanetStaticData(),
    referenceData: fakes.fakeReferenceData(),
  });
  return { rates: createPiRates({ eveJs }), runtime, eveJs };
}

test("P0 on a barren planet at CC 5: two 10-head extractors fill the power", () => {
  const { rates, runtime } = setup();
  const rate = rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 5 });
  assert.equal(rate.reason, null);
  assert.equal(rate.kind, "extraction");
  assert.deepEqual(rate.extractors.map((e) => e.heads), [10, 10]);
  // Fake quote: 100 a head a cycle, 2 h cycles, 84 cycles, no decay -> 400 a head an hour.
  assert.equal(rate.perHour, 8000);
  assert.equal(rate.perWeek, 8000 * PROGRAM_HOURS);
  assert.deepEqual(rate.cpu, { used: 3600 + 2 * (400 + 10 * 110), budget: Math.floor(25415 * 0.9) });
  assert.deepEqual(rate.power, { used: 700 + 2 * (2600 + 10 * 550), budget: Math.floor(19000 * 0.9) });
  assert.equal(rate.constructionCost, 6310000 + 900000 + 2 * 45000);
  assert.deepEqual(rate.resourcesPerHour, { [P0.BASE_METALS]: 8000 });
  // Storage: the Command Center (500 m3) and the launchpad (10,000 m3); base metals at 0.005 m3.
  assert.equal(rate.storageM3, 10500);
  assert.equal(rate.unitM3, 0.005);
  // A 7-day program and the planet's resources created first, once.
  assert.ok(Math.abs(runtime.calls.lastRadius - HEAD_RADIUS) < 1e-12);
  assert.ok(Math.abs((HEAD_RADIUS - 0.01) / 0.04 * 335 + 1 - 168) < 1e-9);
  assert.deepEqual(runtime.calls.created, [{ planetID: BARREN, typeIDs: [P0.MICROORGANISMS, P0.BASE_METALS, P0.AQUEOUS, P0.NOBLE_METALS, P0.CARBON] }]);
});

test("P1: extractors and basic factories share the power, schematic ratio 3000 -> 20 a half hour", () => {
  const { rates } = setup();
  const rate = rates.rateFor({ planetID: BARREN, product: P1.REACTIVE_METALS, ccLevel: 5 });
  assert.equal(rate.reason, null);
  // 10 + 7 heads = 6,800 Base Metals an hour = 45.33 Reactive Metals, two basic factories.
  assert.deepEqual(rate.extractors.map((e) => e.heads), [10, 7]);
  assert.deepEqual(rate.factories, { 2473: 2 });
  assert.equal(rate.perHour, 45.333);
  assert.ok(rate.power.used <= rate.power.budget && rate.cpu.used <= rate.cpu.budget);
  assert.ok(Math.abs(rate.resourcesPerHour[P0.BASE_METALS] - 6800) < 0.01);
});

test("P2 on an extraction planet runs two P0 chains into advanced factories", () => {
  const { rates } = setup();
  const rate = rates.rateFor({ planetID: BARREN, product: P2.MECHANICAL_PARTS, ccLevel: 5 });
  assert.equal(rate.reason, null);
  assert.ok(rate.perHour > 0);
  assert.ok(rate.factories[2473] >= 2, "a basic factory for each P1");
  assert.ok(rate.factories[2474] >= 1, "an advanced factory");
  assert.deepEqual(Object.keys(rate.resourcesPerHour).map(Number).sort(), [P0.BASE_METALS, P0.NOBLE_METALS]);
  // 40 + 40 P1 -> 5 P2: 8 of each P1, so 1,200 of each P0 a P2.
  for (const quantity of Object.values(rate.resourcesPerHour)) assert.ok(Math.abs(quantity - rate.perHour * 1200) < 1);
  assert.ok(rate.power.used <= rate.power.budget && rate.cpu.used <= rate.cpu.budget);
  // A planet without Base Metals cannot.
  assert.equal(rates.rateFor({ planetID: TEMPERATE, product: P2.MECHANICAL_PARTS, ccLevel: 5 }).reason, "PI_NOT_ON_PLANET");
});

test("P3 and P4 are factory planets: as many top factories as fit, inputs imported", () => {
  const { rates } = setup();
  const robotics = rates.rateFor({ planetID: BARREN, product: P3.ROBOTICS, ccLevel: 5 });
  assert.equal(robotics.kind, "factory");
  // Power: (17,100 - 700) / 700 = 23 advanced factories, 3 Robotics an hour each.
  assert.deepEqual(robotics.factories, { 2474: 23 });
  assert.equal(robotics.perHour, 69);
  assert.deepEqual(robotics.inputsPerHour, { [P2.MECHANICAL_PARTS]: 230, [P2.CONSUMER_ELECTRONICS]: 230 });
  assert.deepEqual(robotics.extractors, []);
  assert.equal(robotics.constructionCost, 6310000 + 900000 + 23 * 250000);

  // P4 needs a high-tech factory: Barren and Temperate only.
  const node = rates.rateFor({ planetID: TEMPERATE, product: P4.BROADCAST_NODE, ccLevel: 5 });
  assert.equal(node.reason, null);
  assert.deepEqual(node.factories, { 2482: 17 }); // CPU: (22,873 - 3,600) / 1,100
  assert.equal(node.perHour, 17);
  assert.equal(rates.rateFor({ planetID: GAS, product: P4.BROADCAST_NODE, ccLevel: 5 }).reason, "PI_NO_FACTORY");
  // A P1 asked as a factory colony imports its P0.
  const water = rates.rateFor({ planetID: GAS, product: P1.WATER, ccLevel: 3, kind: "factory" });
  assert.equal(water.kind, "factory");
  assert.deepEqual(Object.keys(water.inputsPerHour).map(Number), [P0.AQUEOUS]);
});

test("CPU and power fit for each planet type and CC level 0 to 5", () => {
  const { rates } = setup();
  const cases = [
    [BARREN, P0.MICROORGANISMS], [BARREN, P1.REACTIVE_METALS], [BARREN, P2.MECHANICAL_PARTS], [BARREN, P3.ROBOTICS], [BARREN, P4.BROADCAST_NODE],
    [TEMPERATE, P0.CARBON], [TEMPERATE, P3.ROBOTICS], [TEMPERATE, P4.BROADCAST_NODE],
    [GAS, P0.IONIC], [GAS, P1.WATER], [GAS, P3.ROBOTICS],
  ];
  for (const [planetID, product] of cases) {
    let previous = 0;
    for (let level = 0; level <= 5; level += 1) {
      const rate = rates.rateFor({ planetID, product, ccLevel: level });
      if (level === 0) {
        // A launchpad alone needs 3,600 CPU: nothing fits a level 0 CC.
        assert.equal(rate.reason, "PI_CC_TOO_SMALL", `${planetID}/${product} at 0`);
        continue;
      }
      if (rate.reason === "PI_CC_TOO_SMALL") {
        // Too small is fine at a low level, never once a lower level worked.
        assert.equal(previous, 0, `${planetID}/${product} too small at ${level} after a working level`);
        assert.ok(level < 5, `${planetID}/${product} must fit at level 5`);
        continue;
      }
      assert.equal(rate.reason, null, `${planetID}/${product} at ${level}`);
      assert.equal(rate.cpu.budget, Math.floor(CC_LEVELS[level].cpuOutput * 0.9));
      assert.equal(rate.power.budget, Math.floor(CC_LEVELS[level].powerOutput * 0.9));
      assert.ok(rate.cpu.used <= rate.cpu.budget, `${planetID}/${product} cpu at ${level}`);
      assert.ok(rate.power.used <= rate.power.budget, `${planetID}/${product} power at ${level}`);
      assert.ok(rate.perHour >= previous, `${planetID}/${product} grows with the CC at ${level}`);
      previous = rate.perHour;
    }
  }
  // Level 1, P0: 7,400 MW after the launchpad takes one extractor of 8 heads.
  assert.deepEqual(rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 1 }).extractors.map((e) => e.heads), [8]);
});

test("bad requests say why", () => {
  const { rates } = setup();
  assert.equal(rates.rateFor({ planetID: 40900004, product: P0.BASE_METALS, ccLevel: 5 }).reason, "PI_UNKNOWN_PLANET");
  assert.equal(rates.rateFor({ planetID: 1, product: P0.BASE_METALS, ccLevel: 5 }).reason, "PI_UNKNOWN_PLANET");
  assert.equal(rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 6 }).reason, "PI_BAD_CC_LEVEL");
  assert.equal(rates.rateFor({ planetID: BARREN, product: 34, ccLevel: 5 }).reason, "PI_NOT_PI_GOOD");
  assert.equal(rates.rateFor({ planetID: BARREN, product: P0.IONIC, ccLevel: 5 }).reason, "PI_NOT_ON_PLANET");
  assert.equal(rates.rateFor({ planetID: BARREN, product: P0.IONIC, ccLevel: 5, kind: "factory" }).reason, "PI_NOT_PI_GOOD");
});

test("rates are cached per planet, product and CC level", () => {
  const { rates, runtime } = setup();
  const first = rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 4 });
  const estimates = runtime.calls.estimates;
  assert.equal(rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 4 }), first);
  assert.equal(runtime.calls.estimates, estimates);
  // Another level reuses the sampled spots: two full extractors need no new quote.
  rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 5 });
  const afterLevel5 = runtime.calls.estimates;
  rates.rateFor({ planetID: BARREN, product: P1.REACTIVE_METALS, ccLevel: 5 });
  assert.ok(runtime.calls.estimates - afterLevel5 <= 10, "only partial-head quotes are new");
});

test("extractors take the best quoted spots, a hotspot first", () => {
  const hot = { latitude: 1.0, longitude: 2.0 };
  const strengthAt = (latitude, longitude) => (sphericalDistance({ latitude, longitude }, hot) < 0.05 ? 2 : 1);
  const { rates } = setup({ hotspots: [{ ...hot, radius: 0.3, amplitude: 1 }], strengthAt });
  const rate = rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 5 });
  assert.deepEqual(rate.extractors.map((e) => e.perHour), [8000, 4000]);
  assert.equal(rate.perHour, 12000);
});

test("eve.js's own per-cycle output is used when it is there", () => {
  const { rates, runtime } = setup({ withTesting: true });
  const rate = rates.rateFor({ planetID: BARREN, product: P0.BASE_METALS, ccLevel: 5 });
  assert.ok(runtime.calls.testingCalls > 0);
  // The fake returns one base quantity a 2 h cycle: 1,000 / 2 an hour per extractor.
  assert.equal(rate.perHour, 1000);
});

test("the 10 heads of an extractor never overlap", () => {
  const heads = headLayout({ latitude: 1.2, longitude: 0.5 }, 10);
  assert.equal(heads.length, 10);
  assert.deepEqual(heads.map((h) => h[0]), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (let i = 0; i < heads.length; i += 1) {
    for (let j = i + 1; j < heads.length; j += 1) {
      const d = sphericalDistance({ latitude: heads[i][1], longitude: heads[i][2] }, { latitude: heads[j][1], longitude: heads[j][2] });
      assert.ok(d >= 2 * HEAD_RADIUS * 0.999, `heads ${i} and ${j} overlap (${d})`);
    }
  }
  assert.equal(headLayout({ latitude: 1, longitude: 1 }, 3).length, 3);
});
