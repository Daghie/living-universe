"use strict";
// Hand-authored pirate geography, merged into the corridor authority.
//
// The one thing this file exists to prove: an authored system is a *candidate*, never an
// admission. It walks the same loop a region-derived candidate does -- security band,
// exclusions, a route from the pirate home through non-highsec, a route from the owning empire's
// own highsec -- and a system that fails any of them is reported with a reason rather than
// dropped. That is what stops the Author tab becoming a way to paint a camp into highsec.
//
// The fixture is lowsecCorridors.test.js's, deliberately: those are the systems whose admission
// and refusal are already pinned there, so an authored system landing on one of them is being
// measured against a known answer rather than a fresh one.

const test = require("node:test");
const assert = require("node:assert/strict");
const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
const authoredMap = require("../src/space/npc/ambientTraffic/authoredMap");
const territory = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");

const HOME = 900, LOWSEC = 901, TRANSIT = 903, ELSEWHERE = 902;
const PIRATE_CORP = 1000162;
const CORRIDOR = "guristas-caldari";

function rules() {
  return { ...corridors.policy, corridors: [{ corridorID: CORRIDOR, pirateFactionKey: "guristas",
    pirateFactionID: 500010, homeRegionIDs: [HOME], lowsecRegionIDs: [LOWSEC],
    empireFactionIDs: [500003], maxJumpsFromPirateHome: 4, maxLowsecJumpsFromEmpireHighsec: 2,
    maxStagingJumps: 5 }], hosting: [] };
}

// Two extra systems beyond the corridor's declared region, in a region it does not name: X1 is
// legal lowsec an author could reasonably want, X2 is highsec and must be refused however
// firmly it is drawn.
function fixture() {
  const amarr = territory.systems.filter(r => r[1] === 500003).slice(0, 2);
  const E1 = amarr[0][0], E2 = amarr[1][0];
  const ids = { H1: 101, T1: 103, L1: 201, L2: 202, L3: 203, LH: 206, X1: 301, X2: 302, E1, E2 };
  const systems = [
    { solarSystemID: ids.H1, solarSystemName: "H1", regionID: HOME, security: -0.3 },
    { solarSystemID: ids.T1, solarSystemName: "T1", regionID: TRANSIT, security: -0.1 },
    { solarSystemID: ids.L1, solarSystemName: "L1", regionID: LOWSEC, security: 0.3 },
    { solarSystemID: ids.L2, solarSystemName: "L2", regionID: LOWSEC, security: 0.4 },
    { solarSystemID: ids.L3, solarSystemName: "L3", regionID: LOWSEC, security: 0.2 },
    { solarSystemID: ids.LH, solarSystemName: "LH", regionID: LOWSEC, security: 0.45 },
    { solarSystemID: ids.X1, solarSystemName: "X1", regionID: ELSEWHERE, security: 0.3 },
    { solarSystemID: ids.X2, solarSystemName: "X2", regionID: ELSEWHERE, security: 0.8 },
    { solarSystemID: E1, solarSystemName: "E1", regionID: amarr[0][2], security: 0.6 },
    { solarSystemID: E2, solarSystemName: "E2", regionID: amarr[1][2], security: 0.7 },
  ];
  const links = [[ids.H1, ids.T1], [ids.T1, ids.L1], [ids.L1, ids.L2], [ids.L2, E1],
    [ids.L1, ids.L3], [ids.L1, ids.X1], [ids.X1, E1], [ids.X2, E1], [ids.LH, ids.L2]];
  const stations = [{ stationID: 1, stationName: "S1", solarSystemID: ids.H1, corporationID: PIRATE_CORP }];
  const world = {
    getSolarSystems: () => systems,
    getStargatesForSystem: id => links.filter(e => e.includes(id))
      .map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })),
    getStations: () => stations,
    getStationFactionID: () => 500010,
  };
  return { ids, world };
}

function document(overrides = {}) {
  return { ...authoredMap.EMPTY_DOCUMENT, revision: 7, huntingGrounds: [], camps: [], ...overrides };
}

function build(f, authored, overrides = {}) {
  const base = rules();
  return corridors.createAuthority({ world: f.world, authored,
    rules: { ...base, corridors: [{ ...base.corridors[0], ...overrides }] } });
}

test("with nothing authored the corridor is exactly what its regions derive", () => {
  const f = fixture();
  const corridor = build(f, document()).corridor(CORRIDOR);
  // L3 hangs off L1 and is three jumps from the nearest own-empire highsec, one past the budget.
  assert.deepEqual(corridor.admitted.map(a => a.systemID), [f.ids.L1, f.ids.L2]);
  assert.deepEqual(corridor.rejected.map(r => [r.systemID, r.reason]),
    [[f.ids.L3, "empire-highsec-unreachable"], [f.ids.LH, "not-lowsec:highsec"]]);
  assert.deepEqual(corridor.authoredSystemIDs, []);
  assert.deepEqual(corridor.campsRejected, []);
  assert.ok(corridor.admitted.every(a => a.authored === undefined), "nothing is marked authored");
  assert.ok(!corridor.warnings.some(w => w.includes("authored")));
});

test("a region quota narrows the derivation without touching what was drawn", () => {
  const f = fixture();
  // Room for one system in the lowsec region, and the derivation would spend it on L1.
  const derived = build(f, document(), { maxSystemsPerRegion: 1 }).corridor(CORRIDOR);
  assert.deepEqual(derived.admitted.map(a => a.systemID), [f.ids.L1]);
  assert.equal(derived.rejected.find(r => r.systemID === f.ids.L2).reason, "region-quota");
  // Drawing L2 keeps it whatever the quota says, and does not cost L1 its place. The
  // author has already walked every filter to get here; the quota is a rule about how
  // much derived geography to keep, not a second opinion about their map.
  const drawn = build(f, document({ huntingGrounds: [{ corridorID: CORRIDOR, systemIDs: [f.ids.L2] }] }),
    { maxSystemsPerRegion: 1 }).corridor(CORRIDOR);
  assert.deepEqual(drawn.admitted.map(a => a.systemID), [f.ids.L1, f.ids.L2]);
  assert.equal(drawn.admitted.find(a => a.systemID === f.ids.L2).authored, true);
  assert.equal(drawn.rejected.some(r => r.reason === "region-quota"), false);
});

test("an authored lowsec system outside the declared regions is admitted, and marked", () => {
  const f = fixture();
  const authority = build(f, document({
    huntingGrounds: [{ corridorID: CORRIDOR, systemIDs: [f.ids.X1] }],
  }));
  const corridor = authority.corridor(CORRIDOR);
  assert.deepEqual(corridor.admitted.map(a => a.systemID).sort((a, b) => a - b),
    [f.ids.L1, f.ids.L2, f.ids.X1]);
  assert.deepEqual(corridor.authoredSystemIDs, [f.ids.X1]);
  const drawn = corridor.admitted.find(a => a.systemID === f.ids.X1);
  assert.equal(drawn.authored, true, "the admitted row says it was drawn rather than derived");
  // Admitted through the filters, not around them: the route numbers are the derivation's own.
  assert.equal(drawn.pirateJumps, 3);
  assert.equal(drawn.empireJumps, 1);
  assert.equal(authority.admits(f.ids.X1), true);
  assert.deepEqual(authority.corridorsFor(f.ids.X1).map(c => c.corridorID), [CORRIDOR]);
  assert.equal(authority.authoredRevision, 7);
});

test("an authored highsec system is refused with a reason, not painted into the corridor", () => {
  const f = fixture();
  const authority = build(f, document({
    huntingGrounds: [{ corridorID: CORRIDOR, systemIDs: [f.ids.X2, f.ids.LH, 999999] }],
  }));
  const corridor = authority.corridor(CORRIDOR);
  assert.equal(authority.admits(f.ids.X2), false, "highsec stays highsec however firmly it is drawn");
  const refused = Object.fromEntries(
    corridor.rejected.filter(r => r.authored).map(r => [r.systemID, r.reason]));
  assert.deepEqual(refused, {
    [f.ids.X2]: "not-lowsec:highsec",
    [f.ids.LH]: "not-lowsec:highsec",
    999999: "unknown-system",
  });
  assert.ok(corridor.warnings.includes("3 authored system(s) rejected by the filters"),
    `refusals are said out loud: ${corridor.warnings.join(" | ")}`);
  const audit = authority.audit().corridors[0];
  assert.equal(audit.authoredCount, 3);
  assert.equal(audit.authoredAdmittedCount, 0);
  assert.deepEqual(audit.authoredRejectedByReason, { "not-lowsec:highsec": 2, "unknown-system": 1 });
  assert.equal(audit.authored === undefined, true, "the corridor row carries counts, not a copy");
  assert.equal(authority.audit().authored.revision, 7);
});

test("an authored camp gate is marked on the location the deployment already reads", () => {
  const f = fixture();
  const authority = build(f, document({
    camps: [{ corridorID: CORRIDOR, systemID: f.ids.L2, gateToSystemID: f.ids.E1 }],
  }));
  const camps = authority.campLocations(CORRIDOR);
  const drawn = camps.filter(c => c.authored);
  assert.deepEqual(drawn.map(c => [c.systemID, c.gateToSystemID, c.boundary]),
    [[f.ids.L2, f.ids.E1, "highsec"]], "one location, marked rather than duplicated");
  assert.equal(camps.filter(c => c.systemID === f.ids.L2 && c.gateToSystemID === f.ids.E1).length, 1);
  assert.deepEqual(authority.corridor(CORRIDOR).campsRejected, []);
  assert.equal(authority.audit().corridors[0].authoredCampCount, 1);
});

test("a camp on an unadmitted system or a gate that is not there is refused", () => {
  const f = fixture();
  const authority = build(f, document({
    camps: [
      // LH is highsec and never admitted, so there is no camp to place on it.
      { corridorID: CORRIDOR, systemID: f.ids.LH, gateToSystemID: f.ids.L2 },
      // L2 is admitted, but there is no gate from it to L3.
      { corridorID: CORRIDOR, systemID: f.ids.L2, gateToSystemID: f.ids.L3 },
    ],
  }));
  const corridor = authority.corridor(CORRIDOR);
  assert.deepEqual(corridor.campsRejected.map(r => [r.systemID, r.reason]),
    [[f.ids.LH, "system-not-admitted"], [f.ids.L2, "no-reciprocal-gate"]]);
  assert.ok(corridor.warnings.includes("2 authored camp gate(s) rejected"));
  assert.ok(!authority.campLocations(CORRIDOR).some(c => c.authored), "neither was drawn anyway");
  assert.deepEqual(authority.audit().corridors[0].campsRejectedByReason,
    { "system-not-admitted": 1, "no-reciprocal-gate": 1 });
});

test("the shipped empty document leaves every real corridor exactly as it was", () => {
  // The guarantee a tree that has never been authored needs: requiring this module changed
  // nothing about the five corridors the policy ships.
  const f = fixture();
  const before = build(f, authoredMap.EMPTY_DOCUMENT).corridor(CORRIDOR);
  const after = build(f, authoredMap.document).corridor(CORRIDOR);
  assert.deepEqual(after.admitted, before.admitted);
  assert.deepEqual(after.camps, before.camps);
  assert.deepEqual(after.warnings, before.warnings);
  // And the default is the shipped document, so forWorld() says the same thing.
  assert.deepEqual(corridors.createAuthority({ world: f.world, rules: rules() })
    .corridor(CORRIDOR).admitted, before.admitted);
});
