"use strict";
// Owner ore numbers (28 Nov 2026): (a) Bistot/Arkonor/Mercoxit in about 1 of 4 ordinary lowsec belts, (b) moon ore in belts x3,
// (c) Asteroid Belt Remnants at 1/10 of the highsec rate carrying the rarest ores. (d) lives in miningBeltStartupReset.test.js.
// Every rate is MEASURED over a fixed sample and the count is pinned; each row is red on 01cd6bf9e (the base) and green here.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("../src/services/mining/lowsecResourcePolicy");
const moonPolicy = require("../src/_secondary/moonBeltPolicy");
const authority = require("../src/services/mining/oreAnomalySecurityAuthority");
const site = require("../src/_secondary/beltRemnantSite");
const reference = require("./helpers/referenceData").linkWorldData();
const skipWorld = reference.available ? false : reference.reason;

const DEEP = ["Bistot", "Arkonor", "Mercoxit"];
const PIN = {
  roll: { carrying: 2587, families: { Arkonor: 887, Bistot: 1183, Mercoxit: 517 } },
  survey: { lowsec: { systems: 100, belts: 1047, withDeep: 252 }, corridor: { systems: 25, belts: 238, withDeep: 88 } },
  moon: 3022, // of 10,000 belts (base: 1,009), identical in every band
  remnant: { draws: 2000, remnants: 32 },
};

test("(a) lowsec deep ore roll: 1 of 4 ordinary lowsec belts, and only there (pinned over belt IDs 40000000..40009999)", () => {
  let carrying = 0; const families = {};
  for (let beltID = 40000000; beltID < 40010000; beltID++) {
    const family = policy.lowsecDeepFamilyForBelt(beltID, "lowsec");
    if (family) { carrying++; families[family] = (families[family] || 0) + 1; }
    assert.equal(policy.lowsecDeepFamilyForBelt(beltID, "highsec"), null);
    assert.equal(policy.lowsecDeepFamilyForBelt(beltID, "corridor"), null, "corridor belts keep their own, richer rule");
    assert.equal(policy.lowsecDeepFamilyForBelt(beltID, "nullsec"), null);
  }
  assert.deepEqual({ carrying, families }, PIN.roll);
  assert.ok(carrying > 2300 && carrying < 2700, "about a quarter");
  const config = require("../src/config"), before = config.livingEconomyEmpireDeepOresEnabled;
  config.livingEconomyEmpireDeepOresEnabled = false;
  try { assert.equal([...Array(2000).keys()].filter(i => policy.lowsecDeepFamilyForBelt(40000000 + i, "lowsec")).length, 0, "switch off = today's belts"); }
  finally { config.livingEconomyEmpireDeepOresEnabled = before; }
});

test("(a) world: a scene-less survey of fixed lowsec systems finds deep ore in about 1 of 4 ordinary belts, corridors stay richer", { skip: skipWorld }, t => {
  const asteroids = require("../src/space/asteroids/asteroidService");
  const asteroidData = require("../src/space/asteroids/asteroidData");
  const world = require("../src/space/worldData");
  const { createAsteroidYieldSurvey } = require("../src/_secondary/asteroidYieldSurvey");
  const survey = createAsteroidYieldSurvey(asteroids.getAsteroidYieldSurveyDependencies());
  const measure = band => {
    const systems = world.getSolarSystems().map(s => Number(s.solarSystemID)).sort((a, b) => a - b)
      .filter(id => policy.resolveSystemResourceBand(id) === band && asteroidData.getBeltsForSystem(id).length)
      .filter((_, i) => i % 3 === 0).slice(0, 100);
    let belts = 0, withDeep = 0;
    for (const id of systems) {
      const rows = survey(id).yields.filter(row => !row.resourceSource);
      for (const belt of asteroidData.getBeltsForSystem(id)) {
        belts++;
        const names = new Set(rows.filter(row => row.beltID === Number(belt.itemID)).map(row => policy.familyForTypeID(row.yieldTypeID)));
        if (DEEP.some(name => names.has(name))) withDeep++;
      }
    }
    return { systems: systems.length, belts, withDeep };
  };
  const lowsec = measure("lowsec"), corridor = measure("corridor");
  t.diagnostic(`ORE lowsec=${JSON.stringify(lowsec)} corridor=${JSON.stringify(corridor)}`);
  assert.deepEqual({ lowsec, corridor }, PIN.survey);
  assert.ok(lowsec.withDeep / lowsec.belts > 0.2 && lowsec.withDeep / lowsec.belts < 0.3, "about 1 in 4");
  assert.ok(corridor.withDeep / corridor.belts > lowsec.withDeep / lowsec.belts, "enriched corridors stay richest");
});

test("(b) moon ore in belts is x3: presence 0.3, (the per-belt roll is unchanged, so old moon belts keep theirs; pinned over 10,000 belt IDs)", () => {
  for (const band of ["highsec", "lowsec", "corridor", "nullsec"]) {
    let occupied = 0;
    for (let beltID = 40000000; beltID < 40010000; beltID++) if (moonPolicy.occupied(beltID, band)) occupied++;
    assert.equal(occupied, PIN.moon, band);
  }
  assert.equal(moonPolicy.PRESENCE, 0.3);
});

test("(c) Asteroid Belt Remnants are a tenth as likely in highsec (pinned over 400 fake highsec systems x 5 rotations); low-sec and corridor get them at the same rate (coord decision 28 Nov)", () => {
  const SYSTEMS = {};
  for (let id = 1; id <= 400; id++) SYSTEMS[id] = { solarSystemID: id, regionID: 10000002, security: 0.6 };
  const templates = new Map();
  for (const band of Object.values(policy.BANDS)) for (const entry of policy.anomalyCatalog(band)) {
    templates.set(entry.templateID, { templateID: entry.templateID, sourceDungeonID: entry.sourceDungeonID, resolvedName: entry.expectedName, siteFamily: "ore", siteKind: "anomaly" });
  }
  authority._testing.setDependenciesForTests({
    worldData: { getSolarSystemByID: id => SYSTEMS[id] || null },
    dungeonAuthority: { getTemplateByID: id => templates.get(id) || null, getTemplateByIDReadOnly: id => templates.get(id) || null,
      getTemplateSelectionDescriptorByID: id => templates.get(id) || null, isBannedDungeonTemplateRecord: () => false },
    pirateFactionPolicy: { isSpecialSpaceSystem: () => false },
    corridorAdmits: () => false,
  });
  try {
    let draws = 0, remnants = 0;
    for (let id = 1; id <= 400; id++) for (let rotation = 0; rotation < 5; rotation++) {
      const a = authority.allocateTemplatesForSystem({ systemID: id, configuredCount: 1, rotationIndexes: { 0: rotation } });
      draws++; if (a.assignments[0].template.templateID === "client-dungeon:5641") remnants++;
    }
    assert.deepEqual({ draws, remnants }, PIN.remnant);
    assert.ok(remnants / draws < 0.04, `was 18.75% on the base; now ${remnants / draws}`);
  } finally { authority._testing.setDependenciesForTests(null); }
  assert.equal(policy.anomalyCatalog("highsec").find(e => e.sourceDungeonID === 5641).weight, policy.BELT_REMNANT_WEIGHT);
  assert.equal(policy.BELT_REMNANT_WEIGHT, 0.08);
  // Coord decision 28 Nov (owner may veto): low-sec and corridor tiers get Remnants at the same ~1.9% pick.
  for (const band of ["lowsec", "corridor"]) {
    const rows = policy.anomalyCatalog(band), w = rows.find(e => e.sourceDungeonID === 5641).weight;
    const share = w / rows.reduce((sum, e) => sum + e.weight, 0);
    assert.ok(share > 0.018 && share < 0.02, `${band} Remnant share ${share}`);
  }
});

test("(c) the Remnant site carries the rarest ores: Mercoxit, Arkonor, Bistot and R32/R64 moon ores, no Veldspar", () => {
  const template = { templateID: site.TEMPLATE_ID, populationHints: { miningRocks: [], environmentProps: [], exactContentCaps: {} } };
  const patched = site.patchTemplate(template);
  const rocks = patched.populationHints.miningRocks;
  const typeIDs = new Set(rocks.map(rock => rock.typeID));
  assert.deepEqual([...typeIDs].sort((a, b) => a - b), [22, 1223, 11396, 45502, 45503, 45504, 45506, 45510, 45511, 45512, 45513]);
  assert.ok(![1230, 17470, 17471].some(id => typeIDs.has(id)), "no Veldspar");
  const moon = id => Boolean(moonPolicy.ore(id));
  assert.deepEqual(rocks.filter(rock => moon(rock.typeID)).map(rock => moonPolicy.ore(rock.typeID).tier).filter((tier, i, all) => all.indexOf(tier) === i).sort(), ["R32", "R64"]);
  assert.equal(rocks.reduce((sum, rock) => sum + rock.count, 0), 36);
  assert.equal(patched.populationHints.exactContentCaps.miningRocks, 36);
  assert.deepEqual(patched.resourceComposition.oreTypeIDs, [...typeIDs].sort((a, b) => a - b), "discovery sees the new ores");
});

test("(F2/RV2, R39) the Remnants advertise no family: their rare set is no anomaly source; a lowsec system advertises only the deep family its own belts rolled (switch on only)", () => {
  const config = require("../src/config"), before = config.livingEconomyEmpireDeepOresEnabled;
  const rare = [11396, 22, 1223, 45502, 45510];
  try {
    config.livingEconomyEmpireDeepOresEnabled = true;
    for (const band of ["highsec", "lowsec", "corridor"]) {
      const described = policy.describeSystemResources({ band, staticTypeIDs: [1230, 1228, 1224, 18, 1227, 20] });
      for (const typeID of rare) assert.ok(!described.anomalyTypeIDs.includes(typeID), `${band} must not advertise Remnant ore ${typeID}`);
      const entry = policy.anomalyCatalog(band).find(e => e.sourceDungeonID === 5641);
      assert.deepEqual([...entry.families], ["Veldspar"], "the spawn entry keeps its documented family");
      assert.equal(entry.advertise, false, "the Remnant advertises no family to the planner index");
    }
    // R39: no band-wide deep add. The effective view advertises a deep family only when one
    // of the system's own belts rolled it (lowsecDeepFamilyForBelt, the generator's roll).
    const { createResourceIntelligenceService } = require("../src/services/mining/miningResourceIntelligence");
    const beltRange = Array.from({ length: 1000 }, (_, index) => 40000000 + index);
    const nullBeltID = beltRange.find(id => policy.lowsecDeepFamilyForBelt(id, "lowsec") === null);
    const rolledBeltID = beltRange.find(id => policy.lowsecDeepFamilyForBelt(id, "lowsec"));
    assert.ok(nullBeltID && rolledBeltID, "the fixed sample holds both roll outcomes");
    const rolledFamily = policy.lowsecDeepFamilyForBelt(rolledBeltID, "lowsec");
    const rolledTypes = policy.FAMILIES[rolledFamily].typeIDs.slice(0, policy.BELT_VARIANT_COUNT);
    const deepTypes = policy.FAMILY_NAMES_BY_TIER.deep.flatMap(name => policy.FAMILIES[name].typeIDs.slice(0, policy.BELT_VARIANT_COUNT));
    const BELTLESS = 30000011, NULL_BELT = 30000012, ROLLED = 30000013, lowsecSystems = [BELTLESS, NULL_BELT, ROLLED];
    const service = () => createResourceIntelligenceService({
      repo: { read: () => ({ success: true, data: { systems: {} } }) },
      itemTypeRegistry: { resolveItemByTypeID: id => ({ typeID: id }), resolveItemByName: () => null },
      logger: { warn() {}, error() {} },
      resolveBand: id => lowsecSystems.includes(id) ? "lowsec" : null,
      listCorridorSystemIDs: () => lowsecSystems,
      listBelts: () => [{ solarSystemID: NULL_BELT, itemID: nullBeltID }, { solarSystemID: ROLLED, itemID: rolledBeltID }],
    });
    const s = service();
    for (const [label, systemID] of [["belt-less", BELTLESS], ["all-null-belt", NULL_BELT]]) {
      const described = s.effectiveResourcesForSystem(systemID);
      for (const typeID of deepTypes) assert.ok(!described.beltTypeIDs.includes(typeID), `${label} lowsec system must not advertise deep ore ${typeID}`);
      for (const typeID of deepTypes) assert.ok(!described.typeIDs.includes(typeID), `${label} lowsec system typeIDs must not carry ${typeID}`);
    }
    const rolled = s.effectiveResourcesForSystem(ROLLED);
    assert.deepEqual(rolled.beltTypeIDs.filter(id => deepTypes.includes(id)).sort((a, b) => a - b), [...rolledTypes].sort((a, b) => a - b),
      `a system with one rolled belt advertises exactly ${rolledFamily}'s three grades`);
    for (const name of policy.FAMILY_NAMES_BY_TIER.deep) if (name !== rolledFamily) {
      for (const typeID of policy.FAMILIES[name].typeIDs.slice(0, policy.BELT_VARIANT_COUNT)) {
        assert.ok(!rolled.beltTypeIDs.includes(typeID), `no ${name} without a belt that rolled it`);
      }
    }
    config.livingEconomyEmpireDeepOresEnabled = false;
    assert.ok(!service().effectiveResourcesForSystem(ROLLED).beltTypeIDs.some(id => deepTypes.includes(id)), "switch off: a rolled belt advertises no deep ore");
  } finally { config.livingEconomyEmpireDeepOresEnabled = before; }
});

test("(W52/R39) the Belt Remnant is a spawn in every band, never an ordinary-ore source: anomaly 5641 adds no family (red on b004d0cd8)", () => {
  // The site MIX (e163cc75b, beltRemnantSite.js:33-45) holds no Veldspar in any tier, so anomaly 5641 must
  // contribute nothing to any band's planner index (R39: highsec too). Highsec's own Veldspar deposits and
  // belts still advertise 1230; the Remnant does not.
  const remnant = band => policy.anomalyCatalog(band).find(row => row.sourceDungeonID === 5641);
  const MIX = [22, 1223, 11396, 45502, 45503, 45504, 45506, 45510, 45511, 45512, 45513];
  for (const band of ["highsec", "lowsec", "corridor"]) {
    const entry = remnant(band);
    assert.ok(entry, `${band} still spawns the Remnant`);
    assert.deepEqual([...entry.families], ["Veldspar"], "the spawn entry keeps its documented family");
    assert.equal(entry.advertise, false, `${band}: the Remnant advertises no family to the planner index`);
    assert.ok(entry.weight > 0, "the Remnant keeps its weight");
    // The planner index must say exactly what it would say with the Remnant removed from the catalog.
    const withoutRemnant = [...new Set(policy.anomalyCatalog(band)
      .filter(row => row.sourceDungeonID !== 5641).flatMap(row => row.families))].sort();
    assert.deepEqual(policy.anomalyFamilies(band), withoutRemnant, `${band}: anomaly 5641 adds no family`);
    const described = policy.describeSystemResources({ band, staticTypeIDs: [] });
    for (const typeID of MIX) assert.ok(!described.anomalyTypeIDs.includes(typeID), `${band}: Remnant MIX ${typeID} is not an anomaly source`);
  }
  // The live index agrees: a corridor system whose belts hold no Veldspar is not a 1230 source. This is how the
  // W52 DutyStop row failed: a Veldspar order was planned to expedition:30000186, and its booked duty wing
  // (rung 2) could not claim an expedition (NO_SUPPLIED_MINER_AND_ESCORT).
  const { createResourceIntelligenceService } = require("../src/services/mining/miningResourceIntelligence");
  const CORRIDOR = 30000013;
  const service = createResourceIntelligenceService({
    repo: { read: () => ({ success: true, data: { systems: {} } }) },
    itemTypeRegistry: { resolveItemByTypeID: id => ({ typeID: id }), resolveItemByName: () => null },
    logger: { warn() {}, error() {} },
    resolveBand: id => Number(id) === CORRIDOR ? "corridor" : null,
    listCorridorSystemIDs: () => [CORRIDOR],
    listBelts: () => [],
  });
  assert.ok(!service.effectiveResourcesForSystem(CORRIDOR).typeIDs.includes(1230),
    "a corridor system with no Veldspar belt must not advertise 1230");
});
