"use strict";
// The effective resource view: the static table filtered and extended by the lowsec
// resource policy, with the band resolver and corridor list injected. No game store.
const test = require("node:test");
const assert = require("node:assert/strict");
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const { createResourceIntelligenceService } = require("../src/services/mining/miningResourceIntelligence");
const policy = require("../src/services/mining/lowsecResourcePolicy");

const VELDSPAR = 1230, OMBER = 1227, KERNITE = 20, GNEISS = 1229, BISTOT = 1223, ZEOLITES = 45490;
const HIGH = 30000001, LOW = 30000002, CORRIDOR = 30000003, NULL = 30000004, CORRIDOR_NO_BELTS = 30000005;

function service(overrides = {}) {
  const payload = { systems: { [HIGH]: [VELDSPAR, OMBER], [LOW]: [KERNITE], [CORRIDOR]: [VELDSPAR], [NULL]: [BISTOT, OMBER] } };
  const bands = { [HIGH]: "highsec", [LOW]: "lowsec", [CORRIDOR]: "corridor", [NULL]: "nullsec", [CORRIDOR_NO_BELTS]: "corridor" };
  return createResourceIntelligenceService({
    repo: { read: (table, pointer) => pointer === "/" ? { success: true, data: payload } : { success: false } },
    itemTypeRegistry: { resolveItemByTypeID: id => ({ typeID: id, name: `type ${id}` }), resolveItemByName: () => null },
    logger: { warn() {}, error() {} },
    resolveBand: id => bands[id] || null,
    listCorridorSystemIDs: () => [CORRIDOR, CORRIDOR_NO_BELTS],
    listBelts: () => [HIGH, LOW, CORRIDOR, NULL].map((solarSystemID, i) => ({ solarSystemID,
      itemID: 40000001 + i * 100 + Array.from({ length: 100 }, (_, n) => n)
        .find(n => policy.moonBelts.occupied(40000001 + i * 100 + n, "highsec")) })),
    ...overrides,
  });
}

test("the static index is untouched while the effective view applies the policy", () => {
  const s = service();
  assert.deepEqual(s.systemsForAsteroidType(OMBER), [HIGH, NULL]);
  assert.deepEqual(s.effectiveSystemsForAsteroidType(OMBER), [LOW, CORRIDOR, NULL, CORRIDOR_NO_BELTS], "highsec loses Omber, lowsec gains it");
  assert.deepEqual(s.asteroidTypesForSystem(HIGH), [OMBER, VELDSPAR]);
  assert.deepEqual(s.effectiveResourcesForSystem(HIGH).beltTypeIDs,
    [...policy.enrichmentPlan("highsec").candidates.map(c => c.typeID), ...policy.moonBelts.typeIDs("highsec")].sort((a, b) => a - b));
  assert.ok(!s.effectiveResourcesForSystem(HIGH).typeIDs.includes(OMBER));
  assert.ok(s.effectiveResourcesForSystem(HIGH).anomalyTypeIDs.every(id => policy.FAMILY_NAMES_BY_TIER.basic.includes(policy.familyForTypeID(id))),
    "the Remnants advertise the Veldspar family only, so no rare ore is an anomaly source (RV2 F1)");
  assert.equal(s.effectiveResourcesForSystem(NULL).band, "nullsec");
  assert.deepEqual(s.effectiveResourcesForSystem(NULL).beltTypeIDs, [...new Set([BISTOT, OMBER, ...policy.moonBelts.typeIDs("nullsec")])].sort((a,b) => a-b));
  assert.equal(s.effectiveResourcesForSystem(999), null);
});

test("moon candidates require eligible real belts and use belt sources in their approved bands", () => {
  const s = service();
  const corridor = s.effectiveResourcesForSystem(CORRIDOR_NO_BELTS);
  assert.equal(corridor.band, "corridor");
  assert.ok(corridor.beltTypeIDs.includes(GNEISS));
  assert.deepEqual(corridor.moonTypeIDs, [], "no belt means no new moon candidate");
  assert.deepEqual(s.effectiveResourcesForSystem(CORRIDOR).moonTypeIDs, policy.moonBelts.typeIDs("corridor"));
  assert.deepEqual(s.effectiveSystemsForAsteroidType(ZEOLITES), [HIGH]);
  assert.deepEqual(s.candidateLocations(ZEOLITES), [{ systemID: HIGH, band: "highsec", sources: ["belt"] }]);
  assert.deepEqual(s.effectiveSystemsForAsteroidType(45510), [LOW, CORRIDOR], "R64 is a moon belt ore in lowsec and corridor only; the Remnants do not advertise it (RV2 F1)");
  assert.deepEqual(s.effectiveSystemsForAsteroidType(45498), [NULL]);
  const gneiss = s.candidateLocations(GNEISS).find(c => c.systemID === CORRIDOR);
  assert.deepEqual(gneiss.sources, ["belt", "anomaly"]);
  // The Remnants carry Bistot but advertise only the Veldspar family (RV2 F1): here only nullsec has it, belt and anomaly.
  assert.deepEqual(s.candidateLocations(BISTOT), [{ systemID: NULL, band: "nullsec", sources: ["belt", "anomaly"] }]);
  assert.deepEqual(s.effectiveSystemsForAsteroidType(1223), [NULL], "no highsec, lowsec or corridor system advertises Bistot through the Remnants");
  const state = s.getEffectiveLoadState();
  assert.equal(state.systemCount, 5); assert.equal(state.corridorSystemCount, 2); assert.equal(state.unresolvedBandCount, 0);
  assert.equal(state.policyVersion, policy.POLICY_VERSION);
});

test("an R32 expedition target is a true moon belt only; no lowsec or corridor system advertises one (RV2 F1)", () => {
  const s = service();
  const CARNOTITE = 45502;
  assert.deepEqual(s.effectiveSystemsForAsteroidType(CARNOTITE), [NULL],
    "R32 is a nullsec moon belt ore; the Remnants no longer make every hs/ls/corridor system a false R32 source");
  assert.deepEqual(s.effectiveSystemsForAsteroidType(45510), [LOW, CORRIDOR], "R64, in the bands whose moon belts hold it");
});

test("thin highsec belts advertise enriched Pyroxeres without adding absent or forbidden ore", () => {
  const s = service();
  const pyroxeres = policy.FAMILIES.Pyroxeres.typeIDs[0];
  assert.deepEqual(s.systemsForAsteroidType(pyroxeres), [], "not in the static assignments");
  assert.deepEqual(s.candidateLocations(pyroxeres), [{ systemID: HIGH, band: "highsec", sources: ["belt"] }]);
  assert.deepEqual(s.candidateLocations(policy.FAMILIES.Pyroxeres.typeIDs[3]), [], "IV-Grade is not enriched or in these anomalies");
  assert.ok(!s.effectiveSystemsForAsteroidType(OMBER).includes(HIGH), "enrichment cannot authorize highsec Omber");
});

test("anomaly-only pirate homes enter discovery once and reload observes authority changes", () => {
  let homes = [30000006];
  const s = service({ listHomeSystemIDs: () => homes,
    resolveBand: id => id === 30000006 || id === 30000007 ? "nullsec" : null });
  assert.ok(s.effectiveSystemsForAsteroidType(BISTOT).includes(30000006));
  assert.deepEqual(s.candidateLocations(BISTOT).find(row => row.systemID === 30000006).sources, ["anomaly"]);
  homes = [30000007];
  s.reload();
  assert.ok(!s.effectiveSystemsForAsteroidType(BISTOT).includes(30000006));
  assert.ok(s.effectiveSystemsForAsteroidType(BISTOT).includes(30000007));
  assert.deepEqual(s.effectiveSystemsForAsteroidType(VELDSPAR), [HIGH, CORRIDOR], "home discovery grants no new ore families");
});

test("an unresolved band or a failed corridor lookup falls back to the static table for that system", () => {
  const s = service({ resolveBand: id => (id === HIGH ? "highsec" : null), listCorridorSystemIDs: () => { throw new Error("no world"); } });
  assert.deepEqual(s.effectiveResourcesForSystem(NULL).typeIDs, [BISTOT, OMBER]);
  assert.equal(s.effectiveResourcesForSystem(NULL).band, null);
  assert.deepEqual(s.effectiveResourcesForSystem(HIGH).beltTypeIDs,
    [...policy.enrichmentPlan("highsec").candidates.map(c => c.typeID), ...policy.moonBelts.typeIDs("highsec")].sort((a, b) => a - b));
  assert.equal(s.effectiveResourcesForSystem(CORRIDOR_NO_BELTS), null);
  assert.equal(s.getEffectiveLoadState().unresolvedBandCount, 3);
  s.reload();
  assert.equal(s.getEffectiveLoadState().corridorSystemCount, 0);
});


test("home discovery includes the native thin-belt pool once without adding rocks or widening highsec", () => {
  let reads = 0;
  const s = service({ listHomeSystemIDs: () => [NULL, HIGH], homeBeltTypeIDs(id) {
    reads++; assert.equal(id, NULL); return [policy.FAMILIES.Crokite.typeIDs[0]];
  } });
  assert.ok(s.effectiveResourcesForSystem(NULL).beltTypeIDs.includes(policy.FAMILIES.Crokite.typeIDs[0]));
  assert.deepEqual(s.candidateLocations(policy.FAMILIES.Crokite.typeIDs[0]).find(row => row.systemID === NULL), { systemID: NULL, band: "nullsec", sources: ["belt"] });
  assert.equal(reads, 1);
  assert.ok(!s.effectiveResourcesForSystem(HIGH).typeIDs.includes(policy.FAMILIES.Crokite.typeIDs[0]));
  assert.equal(reads, 1);
});

test("belt-only systems enter the moon index once without seeding or repeated static reads", () => {
  let reads = 0;
  const beltOnly = 30000008;
  const beltID = Array.from({ length: 100 }, (_, n) => 40001000 + n).find(id => policy.moonBelts.occupied(id, "highsec"));
  const s = service({ resolveBand: id => id === beltOnly ? "highsec" : null,
    listBelts() { reads++; return [{ solarSystemID: beltOnly, itemID: beltID }]; } });
  assert.deepEqual(s.effectiveSystemsForAsteroidType(ZEOLITES), [beltOnly]);
  for (let i = 0; i < 100; i++) s.candidateLocations(ZEOLITES);
  assert.equal(reads, 1);
  s.reload(); s.effectiveSystemsForAsteroidType(ZEOLITES);
  assert.equal(reads, 2);
});

test("a pass candidate view is exactly the global catalogue filtered to its destinations", () => {
  const bandReads = [];
  const bands = { [HIGH]: "highsec", [LOW]: "lowsec", [CORRIDOR]: "corridor", [NULL]: "nullsec", [CORRIDOR_NO_BELTS]: "corridor" };
  const s = service({ resolveBand(id) { bandReads.push(id); return bands[id] || null; } });
  const scope = [CORRIDOR_NO_BELTS, LOW, LOW, 999, 0];
  const view = s.createCandidateView(scope);
  assert.deepEqual(bandReads, [LOW, CORRIDOR_NO_BELTS], "unrelated systems have no resource-description work");
  const types = [VELDSPAR, OMBER, KERNITE, GNEISS, BISTOT, ZEOLITES, 45510, 45498, 999999, 0];
  const actual = types.map(typeID => view(typeID));
  assert.equal(bandReads.length, 2, "all ore questions share one candidate view");
  assert.deepEqual(s.createCandidateView([...scope].reverse())(OMBER), view(OMBER));
  assert.equal(bandReads.length, 2, "the same catalogue is shared across passes and input order");
  for (let i = 0; i < types.length; i++) assert.deepEqual(actual[i],
    s.effectiveSystemsForAsteroidType(types[i]).filter(id => scope.includes(id)));
  view(OMBER).push(999);
  assert.ok(!view(OMBER).includes(999), "callers cannot mutate the candidate snapshot");
});

test("candidate views retain belt-only, unresolved-band and thin-home candidates", () => {
  const beltOnly = 30000008, thin = policy.FAMILIES.Crokite.typeIDs[0];
  const s = service({ listHomeSystemIDs: () => [NULL, CORRIDOR_NO_BELTS], homeBeltTypeIDs: () => [thin],
    resolveBand: id => id === NULL || id === CORRIDOR_NO_BELTS ? "nullsec" : null,
    listBelts: () => [{ solarSystemID: beltOnly, itemID: 40001000 }] });
  const scope = [NULL, HIGH, CORRIDOR_NO_BELTS, beltOnly];
  const view = s.createCandidateView(scope);
  for (const typeID of [VELDSPAR, OMBER, BISTOT, thin, ZEOLITES, 999999]) assert.deepEqual(view(typeID),
    s.effectiveSystemsForAsteroidType(typeID).filter(id => scope.includes(id)));
  assert.ok(view(thin).includes(NULL));
  assert.ok(view(OMBER).includes(HIGH), "unresolved bands preserve the authored static assignment");
});

test("candidate views follow an already-built catalogue and reload observes new authority", () => {
  let homes = [30000006];
  const s = service({ listHomeSystemIDs: () => homes,
    resolveBand: id => id === 30000006 || id === 30000007 ? "nullsec" : null });
  const scope = [30000006, 30000007];
  const before = s.effectiveSystemsForAsteroidType(BISTOT).filter(id => scope.includes(id));
  homes = [30000007];
  assert.deepEqual(s.createCandidateView(scope)(BISTOT), before, "the existing catalogue keeps its reload boundary");
  s.reload();
  assert.deepEqual(s.createCandidateView(scope)(BISTOT), [30000007]);
  assert.deepEqual(s.effectiveSystemsForAsteroidType(BISTOT).filter(id => scope.includes(id)), [30000007]);
});

test("the one retained candidate catalogue is replaced by a different scope and cleared by reload", () => {
  let reads = 0, homes = [30000006];
  const s = service({ listHomeSystemIDs: () => homes,
    resolveBand(id) { reads++; return id === 30000006 || id === 30000007 ? "nullsec" : null; } });
  const first = s.createCandidateView([30000006, 30000007]);
  assert.deepEqual(first(BISTOT), [30000006]); assert.equal(reads, 1);
  homes = [30000007];
  assert.deepEqual(s.createCandidateView([30000007, 30000006])(BISTOT), [30000006]); assert.equal(reads, 1);
  s.reload();
  assert.deepEqual(s.createCandidateView([30000006, 30000007])(BISTOT), [30000007]); assert.equal(reads, 2);
  s.createCandidateView([HIGH]); assert.equal(reads, 3);
  s.createCandidateView([30000006, 30000007]); assert.equal(reads, 4, "only one scope is retained");
});
