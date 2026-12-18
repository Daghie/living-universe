"use strict";
// The lowsec corridor authority on a synthetic map: security bands, mixed-security
// regions, unreachable homes, equal-length routes, one-way gates, foreign highsec
// shortcuts, directional camps and staging-station permission. No gameStore: the
// world is a duck-typed fixture, the only real input is the audited empire map.
const test = require("node:test");
const assert = require("node:assert/strict");
const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
const territory = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");

const HOME = 900, LOWSEC = 901, TRANSIT = 903;
const PIRATE_CORP = 1000162, OTHER_CORP = 555;

function rules(overrides = {}) {
  return { ...corridors.policy, corridors: [{ corridorID: "test", pirateFactionKey: "sanshas", pirateFactionID: 500019,
    homeRegionIDs: [HOME], lowsecRegionIDs: [LOWSEC], empireFactionIDs: [500003],
    maxJumpsFromPirateHome: 4, maxLowsecJumpsFromEmpireHighsec: 2, maxStagingJumps: 5 }],
  hosting: [{ corridorID: "test", stationID: 2, reason: "test hosting" }], ...overrides };
}

function fixture() {
  const amarr = territory.systems.filter(r => r[1] === 500003).slice(0, 2);
  const foreign = territory.systems.find(r => r[1] === 500001);
  const E1 = amarr[0][0], E2 = amarr[1][0], F1 = foreign[0];
  const ids = { H1: 101, H2: 102, T1: 103, N9: 104, HL: 105, L1: 201, L2: 202, L3: 203, L4: 204, L5: 205, LH: 206, LN: 207, LX: 208, L6: 209, E1, E2, F1 };
  const systems = [
    { solarSystemID: ids.H1, solarSystemName: "H1", regionID: HOME, security: -0.3 },
    { solarSystemID: ids.H2, solarSystemName: "H2", regionID: HOME, security: -0.5 },
    { solarSystemID: ids.N9, solarSystemName: "N9", regionID: HOME, security: -0.9 },
    { solarSystemID: ids.HL, solarSystemName: "HL", regionID: HOME, security: 0.2 },
    { solarSystemID: ids.T1, solarSystemName: "T1", regionID: TRANSIT, security: -0.1 },
    { solarSystemID: ids.L1, solarSystemName: "L1", regionID: LOWSEC, security: 0.3 },
    { solarSystemID: ids.L2, solarSystemName: "L2", regionID: LOWSEC, security: 0.4 },
    { solarSystemID: ids.L3, solarSystemName: "L3", regionID: LOWSEC, security: 0.2 },
    { solarSystemID: ids.L4, solarSystemName: "L4", regionID: LOWSEC, security: 0.35 },
    { solarSystemID: ids.L5, solarSystemName: "L5", regionID: LOWSEC, security: 0.449 },
    { solarSystemID: ids.LH, solarSystemName: "LH", regionID: LOWSEC, security: 0.45 },
    { solarSystemID: ids.LN, solarSystemName: "LN", regionID: LOWSEC, security: -0.2 },
    { solarSystemID: ids.LX, solarSystemName: "LX", regionID: LOWSEC, security: 0.3, factionID: 500026 },
    { solarSystemID: ids.L6, solarSystemName: "L6", regionID: LOWSEC, security: 0.3 },
    { solarSystemID: E1, solarSystemName: "E1", regionID: amarr[0][2], security: 0.6 },
    { solarSystemID: E2, solarSystemName: "E2", regionID: amarr[1][2], security: 0.7 },
    { solarSystemID: F1, solarSystemName: "F1", regionID: foreign[2], security: 0.7 },
  ];
  const links = [[ids.H1, ids.T1], [ids.T1, ids.L1], [ids.L1, ids.L2], [ids.H2, ids.L3], [ids.L3, ids.L2], [ids.L2, E1],
    [ids.L1, F1], [F1, E2], [ids.L1, ids.L6], [ids.L6, F1], [ids.L3, ids.L5], [E1, ids.L4], [ids.LH, ids.L2], [ids.LN, ids.L3], [ids.LX, ids.L1],
    [ids.H1, ids.HL]];
  const oneWay = [[ids.L3, E1]];
  const stations = [
    { stationID: 1, stationName: "S1", solarSystemID: ids.H1, corporationID: PIRATE_CORP },
    { stationID: 2, stationName: "S2", solarSystemID: ids.H2, corporationID: OTHER_CORP },
    { stationID: 3, stationName: "S3", solarSystemID: ids.HL, corporationID: PIRATE_CORP },
    { stationID: 4, stationName: "S4", solarSystemID: ids.N9, corporationID: PIRATE_CORP },
    { stationID: 5, stationName: "S5", solarSystemID: ids.H1, corporationID: OTHER_CORP },
  ];
  const world = {
    getSolarSystems: () => systems,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStargatesForSystem: id => [...links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })),
      ...oneWay.filter(e => e[0] === id).map(e => ({ destinationSolarSystemID: e[1] }))],
    getStations: () => stations,
    getStationFactionID: station => station.corporationID === PIRATE_CORP ? 500019 : 500001,
  };
  return { ids, world, systems, stations };
}

test("one security rule classifies raw security into three bands", () => {
  assert.equal(corridors.classifySecurity(0.45), "highsec");
  assert.equal(corridors.classifySecurity(0.449), "lowsec");
  assert.equal(corridors.classifySecurity(0.0001), "lowsec");
  assert.equal(corridors.classifySecurity(0), "nullsec");
  assert.equal(corridors.classifySecurity(-0.4), "nullsec");
  for (const value of [null, undefined, NaN, "x"]) assert.equal(corridors.classifySecurity(value), null);
  assert.equal(corridors.isExcludedSystem({ solarSystemID: 31000001, regionID: 11000001 }), true);
  assert.equal(corridors.isExcludedSystem({ solarSystemID: 30000001, regionID: 10000070 }), true);
  assert.equal(corridors.isExcludedSystem({ solarSystemID: 30000001, regionID: 10000001, factionID: 500026 }), true);
  assert.equal(corridors.isExcludedSystem({ solarSystemID: 30000001, regionID: 10000001 }), false);
});

test("the shipped policy validates and rejects malformed authoring", () => {
  assert.equal(corridors.revision, 2);
  assert.deepEqual(corridors.validatePolicy(corridors.policy), { valid: true, errors: [] });
  assert.deepEqual(corridors.policy.corridors.map(c => c.pirateFactionKey), ["guristas", "angels", "blood", "sanshas", "serpentis"]);
  // Every pirate works a theatre of regions, not one pocket beside its home. Losing a
  // region here is how a faction quietly goes back to stacking on its nearest lowsec.
  assert.deepEqual(Object.fromEntries(corridors.policy.corridors.map(c => [c.pirateFactionKey, c.lowsecRegionIDs])), {
    guristas: [10000069, 10000016, 10000033, 10000002],   // Black Rise, Lonetrek, The Citadel, The Forge
    angels: [10000001, 10000028, 10000030, 10000042],     // Derelik, Molden Heath, Heimatar, Metropolis
    blood: [10000049, 10000065, 10000054],                // Khanid, Kor-Azor, Aridia
    sanshas: [10000036, 10000038, 10000043, 10000020],    // Devoid, The Bleak Lands, Domain, Tash-Murkon
    serpentis: [10000044, 10000048, 10000067, 10000068],  // Solitude, Placid, Genesis, Verge Vendor
  });
  for (const corridor of corridors.policy.corridors) {
    assert.ok(corridor.homeRegionIDs.every(r => !corridor.lowsecRegionIDs.includes(r)), corridor.corridorID);
  }
  const broken = corridors.validatePolicy({ ...corridors.policy, schema: "other", corridors: [
    { corridorID: "a", pirateFactionKey: "nobody", pirateFactionID: 1, homeRegionIDs: [1], lowsecRegionIDs: [1], empireFactionIDs: [999] },
    { corridorID: "a", pirateFactionKey: "angels", pirateFactionID: 500010, homeRegionIDs: [2], lowsecRegionIDs: [3], empireFactionIDs: [500001] }],
  hosting: [{ corridorID: "zzz", stationID: 1 }] });
  assert.equal(broken.valid, false);
  for (const fragment of ["schema", "unknown pirateFactionKey", "distinct", "audited empires", "duplicate corridorID", "does not match angels", "hosting"]) {
    assert.ok(broken.errors.some(e => e.includes(fragment)), `${fragment}: ${broken.errors.join(" | ")}`);
  }
  assert.throws(() => corridors.loadPolicy({}), /LOWSEC_CORRIDOR_POLICY_INVALID/);
});

test("admission needs lowsec, a pirate route through non-highsec and an own-empire highsec entry", () => {
  const f = fixture();
  const authority = corridors.createAuthority({ world: f.world, rules: rules() });
  const corridor = authority.corridor("test");
  assert.deepEqual(corridor.homeSystemIDs, [f.ids.H1, f.ids.H2, f.ids.N9]);
  assert.deepEqual(corridor.admitted.map(a => a.systemID), [f.ids.L1, f.ids.L2, f.ids.L3]);
  const by = Object.fromEntries(corridor.admitted.map(a => [a.systemName, a]));
  assert.equal(by.L1.pirateJumps, 2); assert.equal(by.L1.empireJumps, 2);
  assert.equal(by.L2.pirateJumps, 2); assert.equal(by.L2.empireJumps, 1);
  assert.deepEqual(by.L2.deploymentPath, [f.ids.H2, f.ids.L3, f.ids.L2]);
  assert.equal(by.L3.pirateJumps, 1); assert.equal(by.L3.empireJumps, 2, "a one-way gate is not a route");
  assert.deepEqual(by.L2.entries, [{ factionID: 500003, jumps: 1, entrySystemID: f.ids.E1 }]);
  const rejected = Object.fromEntries(corridor.rejected.map(r => [r.systemName, r.reason]));
  assert.deepEqual(rejected, { L4: "pirate-home-unreachable", L5: "empire-highsec-unreachable", LH: "not-lowsec:highsec",
    LN: "not-lowsec:nullsec", LX: "excluded-space", L6: "empire-highsec-unreachable" });
  assert.equal(authority.admits(f.ids.L1), true);
  assert.equal(authority.admits(f.ids.LH), false);
  assert.equal(authority.admits(f.ids.E1), false);
  assert.deepEqual(authority.admittedSystemIDs(), [f.ids.L1, f.ids.L2, f.ids.L3]);
  assert.deepEqual(authority.corridorsFor(f.ids.L3).map(c => c.corridorID), ["test"]);
  assert.deepEqual(authority.corridorsFor(f.ids.L4), []);
  const relaxed = corridors.createAuthority({ world: f.world, rules: rules({ corridors: [{ ...rules().corridors[0], maxLowsecJumpsFromEmpireHighsec: 3 }] }) });
  assert.ok(relaxed.corridor("test").admitted.some(a => a.systemID === f.ids.L6), "a longer own-lowsec entry admits L6");
  assert.ok(relaxed.corridor("test").admitted.some(a => a.systemID === f.ids.L5));
});

test("a highsec crossing is priced, not forbidden, and the low road still wins", () => {
  const f = fixture();
  // L4 hangs off E1, which is Amarr highsec: there is no route to it that stays below
  // highsec, so under the old jump-count rule it was permanently unreachable.
  const tight = corridors.createAuthority({ world: f.world, rules: rules() });
  assert.equal(tight.corridor("test").rejected.find(r => r.systemName === "L4").reason, "pirate-home-unreachable",
    "the crossing still has to fit in the budget");
  const authority = corridors.createAuthority({ world: f.world,
    rules: rules({ corridors: [{ ...rules().corridors[0], maxJumpsFromPirateHome: 7 }] }) });
  const by = Object.fromEntries(authority.corridor("test").admitted.map(a => [a.systemName, a]));
  assert.deepEqual(Object.keys(by).sort(), ["L1", "L2", "L3", "L4"]);
  assert.equal(by.L4.highsecJumps, 1);
  assert.deepEqual(by.L4.deploymentPath, [f.ids.H2, f.ids.L3, f.ids.L2, f.ids.E1, f.ids.L4]);
  assert.equal(by.L4.pirateJumps, 4, "four gates");
  assert.equal(by.L4.pirateCost, 6, "three of which cost one, and the highsec one costs three");
  for (const name of ["L1", "L2", "L3"]) {
    assert.equal(by[name].highsecJumps, 0, `${name} keeps its low-and-null route`);
    assert.equal(by[name].pirateCost, by[name].pirateJumps);
  }
});

test("each region gets the same quota of work systems and the rest are refused by name", () => {
  const f = fixture();
  const authority = corridors.createAuthority({ world: f.world,
    rules: rules({ corridors: [{ ...rules().corridors[0], maxSystemsPerRegion: 2, minimumSystemSpacing: 0 }] }) });
  const corridor = authority.corridor("test");
  // Cheapest deployment first, then nearest to the prey: L3 is one jump out, L1 and L2
  // are both two, and L2 sits one jump from Amarr highsec where L1 sits two.
  assert.deepEqual(corridor.admitted.map(a => a.systemName), ["L2", "L3"]);
  assert.equal(corridor.rejected.find(r => r.systemName === "L1").reason, "region-quota");
  assert.equal(authority.admits(f.ids.L1), false, "a system over quota is not a hunting ground");
  assert.deepEqual(authority.audit().corridors[0].admittedByRegion, { [LOWSEC]: 2 });
  // Spacing pushes the second pick away from the first -- L2 neighbours L3, so it gives
  // up its place to L1 -- and gives way rather than leaving the quota unspent when the
  // region is too small to honour it.
  const spaced = corridors.createAuthority({ world: f.world,
    rules: rules({ corridors: [{ ...rules().corridors[0], maxSystemsPerRegion: 2, minimumSystemSpacing: 1 }] }) });
  assert.deepEqual(spaced.corridor("test").admitted.map(a => a.systemName), ["L1", "L3"]);
  const crowded = corridors.createAuthority({ world: f.world,
    rules: rules({ corridors: [{ ...rules().corridors[0], maxSystemsPerRegion: 3, minimumSystemSpacing: 9 }] }) });
  assert.equal(crowded.corridor("test").admitted.length, 3, "an unspaceable region still fills its quota");
});

test("where a pirate works and where the rich ore is are two different questions", () => {
  const f = fixture();
  const authority = corridors.createAuthority({ world: f.world,
    rules: rules({ corridors: [{ ...rules().corridors[0], minimumSystemSpacing: 0, enrichedSystemsPerRegion: 2 }] }) });
  const corridor = authority.corridor("test");
  assert.deepEqual(corridor.admitted.map(a => a.systemName), ["L1", "L2", "L3"]);
  // The enriched half is taken in pick order, so it is the cheapest, most spread-out part
  // of what the region admits rather than a cluster or the tail of a system-ID sort.
  assert.deepEqual(corridor.admitted.filter(a => a.enriched).map(a => a.systemName), ["L2", "L3"]);
  assert.deepEqual(authority.enrichedSystemIDs(), [f.ids.L2, f.ids.L3]);
  assert.equal(authority.admits(f.ids.L1), true, "pirates still work the rest of the region");
  assert.equal(authority.enriches(f.ids.L1), false, "but the advanced families are not there");
  assert.equal(authority.audit().enrichedSystemCount, 2);
  assert.equal(authority.audit().corridors[0].enrichedCount, 2);
  const none = corridors.createAuthority({ world: f.world,
    rules: rules({ corridors: [{ ...rules().corridors[0], enrichedSystemsPerRegion: 0 }] }) });
  assert.deepEqual(none.enrichedSystemIDs(), [], "a corridor may carry no rich ore at all");
  assert.ok(none.corridor("test").admitted.length, "and still be hunted");
});

test("camps sit on the lowsec side of every admitted gate and staging follows ownership or hosting", () => {
  const f = fixture();
  const authority = corridors.createAuthority({ world: f.world, rules: rules() });
  const camps = authority.campLocations("test");
  assert.ok(camps.every(c => authority.admits(c.systemID)));
  assert.ok(camps.every(c => c.corridorID === "test"));
  const at = (system, gate) => camps.find(c => c.systemID === system && c.gateToSystemID === gate)?.boundary;
  assert.equal(at(f.ids.L2, f.ids.E1), "highsec");
  assert.equal(at(f.ids.L1, f.ids.F1), "highsec");
  assert.equal(at(f.ids.L3, f.ids.H2), "nullsec");
  assert.equal(at(f.ids.L1, f.ids.T1), "nullsec");
  assert.equal(at(f.ids.L3, f.ids.L5), "lowsec");
  assert.equal(at(f.ids.L1, f.ids.L2), "interior");
  assert.equal(at(f.ids.E1, f.ids.L2), undefined, "no camp on the highsec side");
  assert.equal(at(f.ids.H2, f.ids.L3), undefined, "no camp on the nullsec side");
  const corridor = authority.corridor("test");
  assert.deepEqual(corridor.staging.map(s => [s.stationID, s.permission, s.jumps]), [[2, "explicit-hosting", 1], [1, "owned", 2]]);
  assert.deepEqual(corridor.staging[1].path, [f.ids.H1, f.ids.T1, f.ids.L1]);
  assert.deepEqual(Object.fromEntries(corridor.stagingRejected.map(s => [s.stationID, s.reason])),
    { 3: "not-nullsec-home", 4: "lowsec-unreachable-within-budget", 5: "not-owned-or-hosted" });
  assert.deepEqual(authority.stagingStations().map(s => s.stationID), [2, 1]);
  assert.deepEqual(corridor.warnings, []);
  const audit = authority.audit();
  assert.equal(audit.admittedSystemCount, 3);
  assert.deepEqual(audit.corridors[0].rejectedByReason, { "pirate-home-unreachable": 1, "empire-highsec-unreachable": 2,
    "not-lowsec:highsec": 1, "not-lowsec:nullsec": 1, "excluded-space": 1 });
  assert.equal(audit.corridors[0].campCount, camps.filter(c => c.boundary !== "interior").length);
});

test("forWorld caches per world and reports empty corridors instead of throwing", () => {
  const f = fixture();
  const first = corridors.forWorld(f.world);
  assert.equal(corridors.forWorld(f.world), first);
  assert.equal(first.revision, 2);
  const empty = corridors.createAuthority({ world: { getSolarSystems: () => [], getStargatesForSystem: () => [], getStations: () => [] } });
  for (const corridor of empty.corridors) {
    assert.deepEqual(corridor.admitted, []);
    assert.ok(corridor.warnings.includes("no lowsec system admitted"));
    assert.ok(corridor.warnings.includes("no legal staging station within the travel budget"));
  }
});
