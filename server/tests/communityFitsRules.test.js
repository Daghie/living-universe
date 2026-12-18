"use strict";

// The FitALL community fits (Hulls & Fits > Community Fittings, PLAYER only)
// replace Abyssal and unpublished modules with the strongest same-kind module
// that still fits. These are the rules of that replacement on synthetic data,
// so they run in every tree whether or not it has reference data. The real-data
// half (the All-V fit check and the committed file) is
// communityFitsBuild.test.js beside this one.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const rules = require(path.join(
  __dirname, "..", "..", "tools", "community-fits", "communityFitRules",
));

function attrReader(values) {
  return (name) => (Object.prototype.hasOwnProperty.call(values, name) ? values[name] : null);
}

test("Abyssal detection: metaGroup 15, or an Abyssal/Mutated name", () => {
  assert.equal(rules.ABYSSAL_META_GROUP_ID, 15);
  assert.equal(rules.isAbyssalType({ name: "Abyssal Stasis Webifier", metaGroupID: 15 }), true);
  assert.equal(rules.isAbyssalType({ name: "Odd Name", metaGroupID: 15 }), true);
  assert.equal(rules.isAbyssalType({ name: "10MN Abyssal Afterburner", metaGroupID: 0 }), true);
  assert.equal(rules.isAbyssalType({ name: "Mutated Drone Damage Amplifier", metaGroupID: 0 }), true);
  assert.equal(rules.isAbyssalType({ name: "Damage Control II", metaGroupID: 2 }), false);
  assert.equal(rules.isAbyssalType({ name: "Gist X-Type Large Shield Booster", metaGroupID: 6 }), false);
  assert.equal(rules.isAbyssalType(null), false);
});

test("grades rank officer > deadspace X>A>B>C > faction > storyline > T2 > T1 > meta/compact", () => {
  const order = [
    { name: "Hakim's Modified Stasis Webifier", metaGroupID: 5 },
    { name: "Gist X-Type 10MN Afterburner", metaGroupID: 6 },
    { name: "Gist A-Type 10MN Afterburner", metaGroupID: 6 },
    { name: "Gist B-Type 10MN Afterburner", metaGroupID: 6 },
    { name: "Gist C-Type 10MN Afterburner", metaGroupID: 6 },
    { name: "Domination 10MN Afterburner", metaGroupID: 4 },
    { name: "Shadow Serpentis Thing", metaGroupID: 4 },
    { name: "Thukker Storyline Thing", metaGroupID: 3 },
    { name: "10MN Afterburner II", metaGroupID: 2 },
    { name: "10MN Afterburner I", metaGroupID: 1, variationParentTypeID: 0 },
    { name: "10MN Monopropellant Enduring Afterburner", metaGroupID: 1, variationParentTypeID: 12056 },
  ];
  const ranks = order.map((type) => rules.gradeOf(type).rank);
  for (let index = 1; index < ranks.length; index += 1) {
    assert.ok(
      ranks[index - 1] >= ranks[index],
      `${order[index - 1].name} must not rank below ${order[index].name}`,
    );
  }
  assert.ok(ranks[1] > ranks[2] && ranks[2] > ranks[3] && ranks[3] > ranks[4]);
  assert.equal(rules.gradeOf(order[0]).grade, "officer");
  assert.equal(rules.gradeOf(order[1]).grade, "deadspace");
  assert.equal(rules.gradeOf(order[5]).grade, "faction");
  assert.equal(rules.gradeOf(order[7]).grade, "storyline");
  assert.equal(rules.gradeOf(order[8]).grade, "t2");
  assert.equal(rules.gradeOf(order[9]).grade, "t1");
  assert.equal(rules.gradeOf(order[10]).grade, "meta");
});

test("strength comes from the group's main SDE stat", () => {
  // Propulsion: velocity bonus.
  assert.ok(rules.compareStrength(
    rules.strengthOf(46, attrReader({ speedFactor: 171 })),
    rules.strengthOf(46, attrReader({ speedFactor: 135 })),
  ) > 0);
  // Webs: the more negative speedFactor is the stronger web.
  assert.ok(rules.compareStrength(
    rules.strengthOf(65, attrReader({ speedFactor: -60, maxRange: 14000 })),
    rules.strengthOf(65, attrReader({ speedFactor: -50, maxRange: 14000 })),
  ) > 0);
  // Damage mods: damage over rate-of-fire multiplier.
  assert.ok(rules.compareStrength(
    rules.strengthOf(59, attrReader({ damageMultiplier: 1.12, speedMultiplier: 0.89 })),
    rules.strengthOf(59, attrReader({ damageMultiplier: 1.10, speedMultiplier: 0.895 })),
  ) > 0);
  // Damage controls: more resistance (lower resonance) is stronger.
  assert.ok(rules.compareStrength(
    rules.strengthOf(60, attrReader({ hullEmDamageResonance: 0.6, armorEmDamageResonance: 0.85 })),
    rules.strengthOf(60, attrReader({ hullEmDamageResonance: 0.67, armorEmDamageResonance: 0.875 })),
  ) > 0);
  // Reps: per second, not per cycle.
  assert.ok(rules.compareStrength(
    rules.strengthOf(62, attrReader({ armorDamageAmount: 400, duration: 10000 })),
    rules.strengthOf(62, attrReader({ armorDamageAmount: 500, duration: 15000 })),
  ) > 0);
  assert.throws(() => rules.strengthOf(999999, attrReader({})), /UNKNOWN_STRENGTH_GROUP/);
  assert.throws(() => rules.strengthOf(46, attrReader({})), /MISSING_STRENGTH_ATTRIBUTE/);
});

test("candidates rank by strength, never by price or name; ties -> grade, lower CPU, lower PG", () => {
  const ranked = rules.rankCandidates([
    { typeID: 1, name: "AAA Officer Expensive", basePrice: 9e9, strength: [100], gradeRank: 70, cpu: 10, power: 10 },
    { typeID: 2, name: "ZZZ Strongest T2", basePrice: 1, strength: [120], gradeRank: 30, cpu: 30, power: 30 },
    { typeID: 3, name: "Tie heavy", strength: [90], gradeRank: 50, cpu: 20, power: 5 },
    { typeID: 4, name: "Tie light cpu", strength: [90], gradeRank: 50, cpu: 15, power: 9 },
    { typeID: 5, name: "Tie light pg", strength: [90], gradeRank: 50, cpu: 15, power: 7 },
    { typeID: 6, name: "Tie better grade", strength: [90], gradeRank: 60, cpu: 99, power: 99 },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.typeID), [2, 1, 6, 5, 4, 3]);
});

// A tiny fit model for the search: fixed output, loads add up.
function makeEvaluator({ cpuOutput, powerOutput, baseCpu = 0, basePower = 0, costs }) {
  const calls = [];
  const evaluate = (choice) => {
    calls.push(new Map(choice));
    let cpu = baseCpu;
    let power = basePower;
    for (const typeID of choice.values()) {
      cpu += costs[typeID].cpu;
      power += costs[typeID].power;
    }
    const overflow = {
      cpu: Math.max(0, cpu - cpuOutput),
      power: Math.max(0, power - powerOutput),
      calibration: 0,
    };
    return {
      ok: overflow.cpu === 0 && overflow.power === 0,
      resources: {
        cpu: { load: cpu, output: cpuOutput },
        power: { load: power, output: powerOutput },
        calibration: { load: 0, output: 400 },
      },
      overflow,
      problems: [],
    };
  };
  return { evaluate, calls };
}

function candidates(costs, ids) {
  return ids.map((typeID, index) => ({
    typeID,
    name: `T${typeID}`,
    strength: [100 - index],
    gradeRank: 10,
    cpu: costs[typeID].cpu,
    power: costs[typeID].power,
  }));
}

test("search keeps the strongest when the whole fit passes", () => {
  const costs = { 11: { cpu: 50, power: 10 }, 12: { cpu: 20, power: 5 } };
  const { evaluate } = makeEvaluator({ cpuOutput: 100, powerOutput: 100, baseCpu: 40, costs });
  const result = rules.chooseReplacements({
    targets: [{ flag: 19, candidates: candidates(costs, [11, 12]) }],
    evaluate,
  });
  assert.equal(result.status, "fits");
  assert.equal(result.choice.get(19).typeID, 11);
});

test("search steps down only as far as the whole fit needs, and never leaves a slot empty", () => {
  const costs = {
    11: { cpu: 60, power: 1 }, 12: { cpu: 40, power: 1 }, 13: { cpu: 30, power: 1 },
    21: { cpu: 40, power: 1 }, 22: { cpu: 10, power: 1 },
  };
  const { evaluate } = makeEvaluator({ cpuOutput: 100, powerOutput: 100, baseCpu: 20, costs });
  const result = rules.chooseReplacements({
    targets: [
      { flag: 19, candidates: candidates(costs, [11, 12, 13]) },
      { flag: 20, candidates: candidates(costs, [21, 22]) },
    ],
    evaluate,
  });
  assert.equal(result.status, "fits");
  const load = 20 + costs[result.choice.get(19).typeID].cpu + costs[result.choice.get(20).typeID].cpu;
  assert.ok(load <= 100);
  // Not stepped further than needed: 60+40+20 = 120 fails, one step must do it.
  assert.equal(result.choice.get(19).typeID, 12, "the hungriest slot steps down one grade");
  assert.equal(result.choice.get(20).typeID, 21, "the other slot keeps its strongest module");
  assert.equal(result.choice.size, 2);
});

test("a slot stepped further than the final fit needs gets its stronger module back", () => {
  // 20 + 50 + 50 = 120 of 100. Slot 19 (hungriest on ties by flag order)
  // steps to 40, then slot 20 to 10 -- after which slot 19 fits at 50 again.
  const costs = {
    11: { cpu: 50, power: 1 }, 12: { cpu: 40, power: 1 },
    21: { cpu: 50, power: 1 }, 22: { cpu: 10, power: 1 },
  };
  const { evaluate } = makeEvaluator({ cpuOutput: 100, powerOutput: 100, baseCpu: 20, costs });
  const result = rules.chooseReplacements({
    targets: [
      { flag: 19, candidates: candidates(costs, [11, 12]) },
      { flag: 20, candidates: candidates(costs, [21, 22]) },
    ],
    evaluate,
  });
  assert.equal(result.status, "fits");
  assert.equal(result.choice.get(19).typeID, 11);
  assert.equal(result.choice.get(20).typeID, 22);
  assert.ok(result.evaluation.resources.cpu.load <= 100);
});

test("a fit that cannot fit even with the cheapest replacements keeps every slot filled and minimises the overflow", () => {
  const costs = { 11: { cpu: 30, power: 1 }, 12: { cpu: 25, power: 1 }, 13: { cpu: 5, power: 1 } };
  // The pilot's own modules already use 120 of 100 CPU.
  const { evaluate } = makeEvaluator({ cpuOutput: 100, powerOutput: 100, baseCpu: 120, costs });
  const result = rules.chooseReplacements({
    targets: [{ flag: 19, candidates: candidates(costs, [11, 12, 13]) }],
    evaluate,
  });
  assert.equal(result.status, "overLimitAfterSwap");
  assert.equal(result.choice.get(19).typeID, 13, "the grade that minimises the overflow");
  assert.equal(result.evaluation.overflow.cpu, 25);
});

test("a target with no candidate is an error, never an empty slot", () => {
  const { evaluate } = makeEvaluator({ cpuOutput: 100, powerOutput: 100, costs: {} });
  assert.throws(
    () => rules.chooseReplacements({ targets: [{ flag: 19, candidates: [] }], evaluate }),
    /NO_REPLACEMENT_CANDIDATE/,
  );
});

test("applySwaps changes only the target slots; every other module, drone and cargo stays as flown", () => {
  const fitData = [[2048, 11, 1], [47753, 19, 1], [3638, 27, 1], [2205, 87, 5], [47753, 5, 2], [21898, 5, 100]];
  const out = rules.applySwaps(fitData, new Map([[19, 12058], [27, 561]]));
  assert.deepEqual(out, [[2048, 11, 1], [12058, 19, 1], [561, 27, 1], [2205, 87, 5], [47753, 5, 2], [21898, 5, 100]]);
  assert.deepEqual(fitData[1], [47753, 19, 1], "input not mutated");
});

test("names stay <= 50 chars in the 'FitALL | <hull>' style", () => {
  assert.equal(rules.formatName("FitALL | Rifter", "Rifter"), "FitALL | Rifter");
  const long = rules.formatName("", "A".repeat(80));
  assert.ok(long.length <= 50);
  assert.ok(long.startsWith("FitALL | "));
});

test("descriptions stay <= 500 chars, keep the zkill link, and count Abyssal swaps", () => {
  const base = "FitALL: ship=Rifter group=Frigate provider=zkillboard+esi killmail=1 zkill=https://zkillboard.com/kill/1/ score=10 modules=8";
  assert.equal(rules.formatDescription(base, 0), base);
  assert.equal(rules.formatDescription(base, 3), `${base} Abyssal replaced: 3`);
  const long = `FitALL: ${"x".repeat(600)} zkill=https://zkillboard.com/kill/12345/ score=1`;
  const formatted = rules.formatDescription(long, 2);
  assert.ok(formatted.length <= 500);
  assert.match(formatted, /https:\/\/zkillboard\.com\/kill\/12345\//);
  assert.match(formatted, / Abyssal replaced: 2$/);
});

test("only slots, cargo, drone bay and fighter bay flags are kept", () => {
  assert.equal(rules.isShippedFlag(5), true);
  assert.equal(rules.isShippedFlag(87), true);
  assert.equal(rules.isShippedFlag(158), true);
  for (const flag of [11, 18, 19, 26, 27, 34, 92, 94, 125, 128]) {
    assert.equal(rules.isShippedFlag(flag), true, `flag ${flag}`);
  }
  for (const flag of [0, 4, 35, 89, 133, 159]) {
    assert.equal(rules.isShippedFlag(flag), false, `flag ${flag}`);
  }
});

test("document: schema, sorted by shipTypeID, byte-stable except generatedAt", () => {
  const fits = [
    { shipTypeID: 587, shipName: "Rifter", name: "FitALL | Rifter", description: "d", fitData: [[1, 11, 1]], swaps: [] },
    { shipTypeID: 582, shipName: "Bantam", name: "FitALL | Bantam", description: "d", fitData: [[2, 11, 1]], swaps: [] },
  ];
  const source = { tool: "FitALL", generatedAt: "2026-07-21T00:00:00Z", sdeBuild: 3396210, inputRecords: 2 };
  const first = rules.serializeDocument(rules.buildDocument({ fits, source, generatedAt: "2026-10-28T00:00:00.000Z" }));
  const second = rules.serializeDocument(rules.buildDocument({ fits: [...fits].reverse(), source, generatedAt: "2026-10-29T00:00:00.000Z" }));
  const parsed = JSON.parse(first);
  assert.equal(parsed.schema, "x-eve.community-fits.fitall.v1");
  assert.deepEqual(Object.keys(parsed), ["schema", "generatedAt", "source", "fits"]);
  assert.deepEqual(parsed.fits.map((fit) => fit.shipTypeID), [582, 587]);
  assert.deepEqual(Object.keys(parsed.fits[0]), ["shipTypeID", "shipName", "name", "description", "fitData", "swaps"]);
  assert.equal(
    first.replace(/"generatedAt": "2026-10-28[^"]*"/, "X"),
    second.replace(/"generatedAt": "2026-10-29[^"]*"/, "X"),
  );
  assert.ok(first.endsWith("\n") && !first.includes("\r"));
  // fitData tuples stay one per line, so the file stays reviewable.
  assert.match(first, /\[1, 11, 1\]/);
});
