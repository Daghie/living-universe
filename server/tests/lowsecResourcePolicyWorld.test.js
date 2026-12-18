"use strict";
require("./helpers/testEnv")();
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const JITA = 30000142, VULLAT = 30002573, SAMINER = 30001721, SENDAYA = 30000015;

test("belts, anomaly tiers and the effective index agree on the build 3396210 map", { skip }, t => {
  const policy = require("../src/services/mining/lowsecResourcePolicy");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const authority = require("../src/services/mining/oreAnomalySecurityAuthority");
  const asteroids = require("../src/space/asteroids/asteroidService");
  const intelligence = require("../src/services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService();
  const world = require("../src/space/worldData");
  const admitted = corridors.forWorld(world, { getStationFactionID: () => 0 }).admittedSystemIDs();
  assert.ok(admitted.includes(SAMINER) && admitted.includes(SENDAYA));

  assert.equal(policy.resolveSystemResourceBand(JITA), "highsec");
  assert.equal(policy.resolveSystemResourceBand(SAMINER), "corridor");
  const ordinaryLowsec = world.getSolarSystems().find(s => corridors.classifySecurity(s.security) === "lowsec" &&
    !admitted.includes(Number(s.solarSystemID)) && intelligence.asteroidTypesForSystem(s.solarSystemID).length > 0);
  assert.equal(policy.resolveSystemResourceBand(ordinaryLowsec.solarSystemID), "lowsec");
  const nullsec = corridors.forWorld(world).corridor("guristas-caldari").homeSystemIDs[0];
  assert.equal(policy.resolveSystemResourceBand(nullsec), "nullsec");

  const started = performance.now();
  const highsec = asteroids._testing.buildEnrichedSystemOrePool(JITA);
  t.diagnostic(`first belt pool with policy: ${(performance.now() - started).toFixed(1)} ms`);
  assert.equal(highsec.resourceBand, "highsec");
  assert.ok(highsec.orePool.length > 0);
  for (const row of highsec.orePool) assert.ok(policy.FAMILY_NAMES_BY_TIER.basic.includes(policy.familyForTypeID(row.typeID)), `${row.name} leaked into highsec`);
  const corridor = asteroids._testing.buildEnrichedSystemOrePool(SAMINER);
  assert.equal(corridor.resourceBand, "corridor");
  const families = new Set(corridor.orePool.map(row => policy.familyForTypeID(row.typeID)));
  assert.ok(families.has("Gneiss") && families.has("Crokite") && families.has("Kernite"), [...families].join(", "));
  assert.ok(!families.has("Bistot") && !families.has("Arkonor"));
  const deep = asteroids._testing.buildEnrichedSystemOrePool(nullsec);
  assert.equal(deep.resourceBand, "nullsec");
  const staticTypes = new Set(intelligence.asteroidTypesForSystem(nullsec));
  for (const typeID of staticTypes) assert.ok(deep.orePool.some(row => row.typeID === typeID), "nullsec keeps every static assignment");

  assert.equal(authority.resolveSecurityTierForSystemID(SAMINER), authority.SECURITY_TIER.LOWSEC_CORRIDOR);
  assert.equal(authority.resolveSecurityTierForSystemID(ordinaryLowsec.solarSystemID), authority.SECURITY_TIER.LOWSEC_01_TO_04);
  assert.equal(authority.resolveSecurityTierForSystemID(JITA), authority.SECURITY_TIER.HIGHSEC_09_TO_10);

  const effective = intelligence.effectiveResourcesForSystem(SAMINER);
  assert.equal(effective.band, "corridor");
  assert.ok(effective.moonTypeIDs.every(id => policy.moonBelts.ore(id)?.tier === "R64"));
  assert.ok(intelligence.effectiveSystemsForAsteroidType(45490).every(id => policy.resolveSystemResourceBand(id) === "highsec"), "R4 is highsec belt geology");
  assert.ok(intelligence.effectiveSystemsForAsteroidType(1227).every(id => policy.resolveSystemResourceBand(id) !== "highsec"), "no highsec Omber candidates");
  const state = intelligence.getEffectiveLoadState();
  assert.equal(state.corridorSystemCount, admitted.length);
  assert.equal(state.unresolvedBandCount, 0);
  intelligence.assertLoaded();

  for (const systemID of [VULLAT, SAMINER, ordinaryLowsec.solarSystemID]) {
    const generated = asteroids._testing.buildEnrichedSystemOrePool(systemID);
    const advertised = intelligence.effectiveResourcesForSystem(systemID);
    assert.ok(advertised, `fixture system ${systemID} must have static ore assignments`);
    assert.deepEqual(advertised.beltTypeIDs,
      [...new Set([...generated.orePool.map(row => row.typeID), ...advertised.moonTypeIDs])].sort((a, b) => a - b), `locator and generator disagree in ${systemID}`);
  }
  const pyroxeres = policy.FAMILIES.Pyroxeres.typeIDs[0];
  assert.ok(!intelligence.asteroidTypesForSystem(VULLAT).includes(pyroxeres), "Vullat has no static Pyroxeres");
  const rocks = asteroids.buildSystemAsteroidEntities(VULLAT);
  assert.equal(rocks.success, true);
  assert.ok(rocks.data.entities.some(rock => rock.miningYieldTypeID === pyroxeres && rock.miningYieldKind === "ore"), "enrichment generates mineable Pyroxeres in Vullat");
  assert.deepEqual(intelligence.candidateLocations(pyroxeres).find(c => c.systemID === VULLAT),
    { systemID: VULLAT, band: "highsec", sources: ["belt"] });
  assert.ok(!intelligence.candidateLocations(policy.FAMILIES.Pyroxeres.typeIDs[3]).some(c => c.systemID === VULLAT), "absent IV-Grade Pyroxeres is not advertised");
  assert.ok(!intelligence.candidateLocations(policy.FAMILIES.Omber.typeIDs[0]).some(c => c.systemID === VULLAT), "highsec permissions remain bounded");
  t.diagnostic(`Vullat: ${rocks.data.entities.length} generated rocks; enriched Pyroxeres found by the locator`);
});
