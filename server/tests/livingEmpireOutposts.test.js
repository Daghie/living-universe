"use strict";
// The empire planner, driven directly.
//
// Until the two planners were composed explicitly, this module could only be
// reached by calling the planner it replaced with the empire revision set, and
// handing it a callback that called that planner back. Every assertion below was
// unreachable without standing the whole legacy planner up first, which is why
// 134 lines of base placement had no test of its own. `regional` is now an
// ordinary argument: an empty plan here, so what the assertions see is this
// planner's own work and nothing else's.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOutposts, DEFAULT_BASE_BUDGET, SPECIALTY_PRIORITY,
  MAX_BASES_PER_SYSTEM } = require("../src/space/npc/ambientTraffic/livingEmpireOutposts");
const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");

const FACTION = 500001;
const OWNER = 99;

// An empty regional plan: the shape livingCorporateTerritories returns when it is
// handed no corporations, written out rather than built, so a failure here is the
// empire planner's.
function noRegional(extra = {}) {
  return { audit: { version: 1, rules: {}, rejectedRoutes: [], corporations: [] },
    patrolRoutes: [], choices: () => [], ...extra };
}

// Eight systems the audited map gives to one faction, wired into a line so reach
// is a jump count rather than an accident of the real map, plus one system of a
// neighbouring faction to prove the border rules bite.
function fixture() {
  const rows = data.systems.filter(r => r[1] === FACTION).slice(0, 8);
  const foreign = data.systems.find(r => r[1] !== FACTION && r[1] > 0);
  const ids = rows.map(r => r[0]), outside = foreign[0];
  const systems = [...rows, foreign].map(([solarSystemID, factionID, regionID]) =>
    ({ solarSystemID, factionID, regionID, security: 0.6 }));
  const links = [];
  for (let i = 0; i + 1 < ids.length; i++) links.push([ids[i], ids[i + 1]]);
  links.push([ids[ids.length - 1], outside]);
  const stations = ids.map((solarSystemID, i) => ({ stationID: 100 + i, stationName: `S${i}`,
    solarSystemID, corporationID: OWNER }));
  const worldData = {
    getSolarSystems: () => systems,
    getStations: () => stations,
    getStationFactionID: () => FACTION,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(Number(id)))
      .map(e => ({ destinationSolarSystemID: e.find(n => n !== Number(id)) })),
  };
  const hosting = stations.map(s => ({ corporationID: 10, stationID: s.stationID,
    ownerCorporationID: OWNER, reason: "Authorized base" }));
  const policy = { empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8, hosting };
  const mining = ids.map((systemID, i) => ({ routeID: `mine_${100 + i}`, kind: "duty",
    stationID: 100 + i, systemID, systemIDs: [systemID] }));
  const freight = [{ routeID: "haul_0_1", kind: "network", endpointStationIDs: [100, 101],
    systemIDs: [ids[0], ids[1]] }];
  return { ids, outside, worldData, policy, mining, freight, stations };
}

function corp(specialty, corporationID = 10) {
  return { corporationID, corporationName: `C${corporationID}`, factionID: FACTION,
    factionName: "F", specialty, families: ["miner", "hauler", "police", "shuttle", "escort", "defence"] };
}

function plan(f, corporation, overrides = {}) {
  return createOutposts({ corporations: [corporation], routes: f.mining, worldData: f.worldData,
    policy: f.policy, regional: noRegional(), ...overrides });
}

// Freight down the whole line, so industry and escort have work in every system rather than only
// at the one end the fixture's single haul route reaches.
function freightChain(f) {
  return f.ids.slice(0, -1).map((systemID, i) => ({ routeID: `haul_${i}`, kind: "network",
    endpointStationIDs: [100 + i, 101 + i], systemIDs: [systemID, f.ids[i + 1]] }));
}

// One employer of every specialty, all hosted at every station in the same eight-system line, so
// each of them is scoring exactly the same geography. This is the shape that used to come back
// with four outposts on one system. `solo` is the same plan run one corporation at a time, which
// is what each of them would have taken with the map to itself.
function crowd(f, policyOverrides = {}) {
  const corporations = [corp("industry", 11), corp("escort", 12), corp("mining", 13), corp("defence", 14)];
  const hosting = corporations.flatMap(c => f.stations.map(s => ({ corporationID: c.corporationID,
    stationID: s.stationID, ownerCorporationID: OWNER, reason: "Authorized base" })));
  const routes = [...f.mining, ...freightChain(f)];
  const shared = { routes, worldData: f.worldData, policy: { ...f.policy, hosting, ...policyOverrides } };
  return {
    together: createOutposts({ corporations, ...shared, regional: noRegional() }),
    solo: new Map(corporations.map(c => [c.corporationID,
      createOutposts({ corporations: [c], ...shared, regional: noRegional() }).audit.corporations[0]])),
  };
}

const systemsOf = entry => entry.bases.map(b => b.systemID);

test("no system carries more than two empire bases, and the specialty order says who yields", () => {
  const f = fixture();
  const { together, solo } = crowd(f);
  const load = new Map();
  for (const entry of together.audit.corporations)
    for (const base of entry.bases) load.set(base.systemID, (load.get(base.systemID) || 0) + 1);
  assert.ok([...load.values()].every(n => n <= MAX_BASES_PER_SYSTEM),
    `a system took more than ${MAX_BASES_PER_SYSTEM} bases: ${[...load].join(" ")}`);
  assert.ok([...load.values()].includes(MAX_BASES_PER_SYSTEM),
    "the cap has to bite here, or this fixture is proving nothing");
  // Defence carries the highest corporation ID and still plans first, because the order is the
  // specialty's and not the ID's -- and planning first means planning as though alone.
  assert.deepEqual(systemsOf(together.audit.corporations.find(c => c.corporationID === 14)),
    systemsOf(solo.get(14)), "the first specialty should be untouched by the others");
  // Industry plans last and is the one that moves.
  assert.notDeepEqual(systemsOf(together.audit.corporations.find(c => c.corporationID === 11)),
    systemsOf(solo.get(11)));
  assert.deepEqual(together.audit.rules.specialtyPriority, ["defence", "mining", "escort", "industry"]);
  assert.deepEqual(SPECIALTY_PRIORITY, ["defence", "mining", "escort", "industry"]);
});

test("a corporation shut out of its ideal system settles next door, not across the map", () => {
  const f = fixture();
  // One base each, so every corporation's single choice is its ideal and the crowding is sharp.
  const { together, solo } = crowd(f, { empireBaseBudget: 1 });
  const industry = together.audit.corporations.find(c => c.corporationID === 11);
  const ideal = systemsOf(solo.get(11))[0];
  const neighbours = [f.ids[f.ids.indexOf(ideal) - 1], f.ids[f.ids.indexOf(ideal) + 1]]
    .filter(id => id !== undefined);
  assert.equal(industry.bases.length, 1);
  assert.notEqual(industry.bases[0].systemID, ideal, "mining and escort should have filled it");
  assert.ok(neighbours.includes(industry.bases[0].systemID),
    `displaced to ${industry.bases[0].systemID}, which is not a gate from ${ideal}`);
});

test("industry stays behind the border; defence stands on it", () => {
  const f = fixture();
  const { solo } = crowd(f);
  // The last system in the line is the only one that gates into foreign space.
  const frontier = f.ids[f.ids.length - 1];
  const industry = solo.get(11), defence = solo.get(14);
  assert.ok(industry.bases.length > 0 && defence.bases.length > 0);
  assert.ok(industry.bases.every(b => b.depth >= 2 && b.systemID !== frontier),
    `industry based on the frontier: ${industry.bases.map(b => `${b.systemID}@${b.depth}`).join(" ")}`);
  assert.ok(defence.bases.some(b => b.depth <= 1), "defence exists to be where the border is");
});

test("a mining employer bases only where it has a resource route, and reports why not", () => {
  const f = fixture();
  const result = plan(f, corp("mining"));
  const entry = result.audit.corporations[0];
  assert.ok(entry.bases.length > 0, "eight mining routes should place at least one base");
  assert.ok(entry.bases.every(b => b.specialty === "mining"));
  assert.equal(entry.bases[0].kind, "headquarters");
  assert.ok(entry.bases.slice(1).every(b => b.kind === "outpost"));
  // No resource routes at all: every station is rejected, and the reason names
  // the specialty rather than the geography, because the geography was fine.
  const starved = plan(f, corp("mining"), { routes: [] }).audit.corporations[0];
  assert.deepEqual(starved.bases, []);
  assert.equal(starved.operationalHQStationID, null);
  assert.ok(starved.rejected.every(r => /No suitable mining work/.test(r.reason)));
  assert.equal(starved.headquartersReason, "No authorized base with suitable specialty work");
});

test("an unowned, unhosted station is passed over; a hosted one outside the territory is refused", () => {
  const f = fixture();
  // Hosting is permission to use a station, never a claim on the space around it.
  f.worldData.getStationFactionID = station => station.stationID === 100 ? 500002 : FACTION;
  const entry = plan(f, corp("mining")).audit.corporations[0];
  assert.ok(!entry.bases.some(b => b.stationID === 100));
  assert.ok(entry.rejected.some(r => r.stationID === 100 &&
    /hosting cannot change ownership/.test(r.reason)));
  // Withdraw the hosting grant entirely and the station is not even a candidate:
  // it is skipped before any territory question is asked, so it is not rejected.
  const unhosted = createOutposts({ corporations: [corp("mining")], routes: f.mining,
    worldData: f.worldData, policy: { ...f.policy, hosting: [] }, regional: noRegional() });
  assert.deepEqual(unhosted.audit.corporations[0].bases, []);
  assert.deepEqual(unhosted.audit.corporations[0].rejected, []);
});

test("a station that has slipped out of highsec stops being a legal base", () => {
  const f = fixture();
  // Territory is highsec the faction is audited to own. Drop one system below the
  // band and its station is refused even though ownership and hosting are intact.
  f.worldData.getSolarSystemByID(f.ids[0]).security = 0.44;
  const entry = plan(f, corp("mining")).audit.corporations[0];
  assert.ok(!entry.bases.some(b => b.stationID === 100));
  assert.ok(!entry.bases.some(b => b.operatingSystemIDs.includes(f.ids[0])));
  assert.ok(entry.rejected.some(r => r.stationID === 100 &&
    /Outside audited faction territory/.test(r.reason)));
});

test("a factionless employer is refused on territory, not on the work it would find", () => {
  const f = fixture();
  // The planner used to ask the territory question twice -- once of the system
  // through the authority, once of the station through the base policy -- and the
  // station form is the system form plus the station's own flag, so the first call
  // could never be the one that refused. The pair's only divergence was a faction
  // ID of zero, which the authority rejected outright and the base policy did not.
  // That guard now lives in stationPermitted, and this is the case that tells: an
  // unaudited system belongs to faction 0, so a faction-0 employer matches it on
  // ownership and on the station flag, and is refused only because the ID itself
  // is not a faction. Drop the guard and the reason becomes "No suitable work".
  const audited = new Set(data.systems.map(r => r[0]));
  let orphan = 90000000; while (audited.has(orphan)) orphan++;
  const systems = f.worldData.getSolarSystems();
  systems.push({ solarSystemID: orphan, factionID: 0, regionID: 0, security: 0.6,
    solarSystemName: "Orphan" });
  const station = { stationID: 900, stationName: "S900", solarSystemID: orphan, corporationID: OWNER };
  const stations = [...f.stations, station];
  f.worldData.getSolarSystems = () => systems;
  f.worldData.getStations = () => stations;
  f.worldData.getStationByID = id => stations.find(s => s.stationID === Number(id));
  f.worldData.getStationFactionID = s => (s.stationID === 900 ? 0 : FACTION);
  const hosting = [...f.policy.hosting, { corporationID: 10, stationID: 900,
    ownerCorporationID: OWNER, reason: "Authorized base" }];
  const entry = createOutposts({ corporations: [{ ...corp("mining"), factionID: 0 }],
    routes: f.mining, worldData: f.worldData, policy: { ...f.policy, hosting },
    regional: noRegional() }).audit.corporations[0];
  assert.deepEqual(entry.bases, []);
  assert.ok(entry.rejected.some(r => r.stationID === 900 &&
    /Outside audited faction territory/.test(r.reason)));
  // And every ordinary station is refused on the same single rule.
  assert.ok(entry.rejected.every(r => /Outside audited faction territory/.test(r.reason)));
});

test("a hosting entry without a reason authorizes nothing", () => {
  const f = fixture();
  const blank = f.policy.hosting.map(h => ({ ...h, reason: "  " }));
  const entry = createOutposts({ corporations: [corp("mining")], routes: f.mining,
    worldData: f.worldData, policy: { ...f.policy, hosting: blank }, regional: noRegional() })
    .audit.corporations[0];
  assert.deepEqual(entry.bases, []);
});

test("industry with no local freight gets transport routes it can actually fly", () => {
  const f = fixture();
  // Only mining routes exist, so industry has no network route anywhere and the
  // planner must synthesise transport between legal stations in its own cluster.
  const result = plan(f, corp("industry"));
  const entry = result.audit.corporations[0];
  assert.ok(entry.bases.length > 0);
  const transport = result.patrolRoutes.filter(r => r.territorialTransport);
  assert.ok(transport.length > 0, "industry should be given transport where it has none");
  assert.ok(transport.every(r => r.riskBand === "highsec" && r.lowSecurity === false));
  assert.ok(transport.every(r => r.systemIDs.length > 1 &&
    r.endpointStationIDs.length === 2 && r.endpointStationIDs[0] !== r.endpointStationIDs[1]));
  // At most four destinations per base, by the planner's own cap.
  for (const stationID of new Set(transport.map(r => r.endpointStationIDs[0]))) {
    assert.ok(transport.filter(r => r.endpointStationIDs[0] === stationID).length <= 4);
  }
});

test("defence needs a border and patrols outward; the patrol's risk band follows the space it crosses", () => {
  const f = fixture();
  const result = plan(f, corp("defence"), { routes: [] });
  const entry = result.audit.corporations[0];
  assert.ok(entry.bases.length > 0, "a border system is work enough for defence without any route");
  const patrols = result.patrolRoutes.filter(r => r.territorialPatrol);
  assert.ok(patrols.length > 0);
  // A patrol leaves and returns to the same berth, so it is a palindrome.
  for (const route of patrols) {
    assert.equal(route.endpointStationIDs[0], route.endpointStationIDs[1]);
    assert.deepEqual([...route.systemIDs].reverse(), route.systemIDs);
    assert.equal(route.riskBand, "highsec");
  }
  // Mining is not defence: the same world with no routes places no mining base.
  assert.deepEqual(plan(f, corp("mining"), { routes: [] }).audit.corporations[0].bases, []);
});

test("the coverage budget caps bases, and coverage stops the planner before the cap does", () => {
  const f = fixture();
  const one = plan(f, corp("mining"), { policy: { ...f.policy, empireBaseBudget: 1 } });
  assert.equal(one.audit.corporations[0].bases.length, 1);
  assert.equal(one.audit.corporations[0].geography.baseBudget, 1);
  // With radius wide enough for one base to cover the whole line, a generous
  // budget still stops: there is nothing left uncovered to justify a second.
  const wide = plan(f, corp("mining"), { policy: { ...f.policy, radius: 8, empireBaseBudget: 8 } });
  assert.equal(wide.audit.corporations[0].bases.length, 1);
  assert.ok(wide.audit.corporations[0].unselectedStationIDs.length > 0);
});

test("radius and budget are validated before any planning happens", () => {
  const f = fixture();
  for (const empireBaseBudget of [0, 65, 1.5, "8"]) {
    assert.throws(() => plan(f, corp("mining"), { policy: { ...f.policy, empireBaseBudget } }), /budget or radius/);
  }
  for (const radius of [0, 9, 1.5, "1"]) {
    assert.throws(() => plan(f, corp("mining"), { policy: { ...f.policy, radius } }), /budget or radius/);
  }
  assert.equal(DEFAULT_BASE_BUDGET, 12);
  // Absent from the policy, both fall back to their defaults rather than throwing.
  assert.ok(plan(f, corp("mining"), { policy: { empireTerritoryRevision: 1, hosting: f.policy.hosting } })
    .audit.corporations[0].geography.baseBudget === DEFAULT_BASE_BUDGET);
});

test("a route with an endpoint in the wrong system is rejected rather than flown", () => {
  const f = fixture();
  const bad = [{ routeID: "wrong_end", kind: "duty", stationID: 100, systemID: f.ids[3],
    systemIDs: [f.ids[3]] }];
  const result = plan(f, corp("mining"), { routes: [...f.mining, ...bad] });
  assert.ok(result.audit.rejectedRoutes.some(r => r.routeID === "wrong_end" &&
    /Invalid station endpoint or gate path/.test(r.reason)));
  // A path that skips a gate is rejected on the same grounds.
  const gapped = [{ routeID: "gapped", kind: "network", endpointStationIDs: [100, 102],
    systemIDs: [f.ids[0], f.ids[2]] }];
  assert.ok(plan(f, corp("industry"), { routes: gapped }).audit.rejectedRoutes
    .some(r => r.routeID === "gapped"));
});

test("the regional plan is merged in, not replaced, and its choices still answer", () => {
  const f = fixture();
  const pirate = { corporationID: 20, corporationName: "P", pirateFactionKey: "guristas", bases: [] };
  const pirateRoute = { routeID: "legacy_patrol", kind: "network", systemIDs: [f.outside],
    territorialPatrol: true };
  const regional = noRegional({
    audit: { version: 1, rules: {}, rejectedRoutes: [], corporations: [pirate] },
    patrolRoutes: [pirateRoute],
    choices: family => (family === "pirate" ? [{ route: pirateRoute, corporation: pirate, base: {} }] : []),
  });
  const result = plan(f, corp("mining"), { regional });
  const ids = result.audit.corporations.map(c => c.corporationID);
  assert.deepEqual(ids, [10, 20], "both planners' corporations appear, sorted");
  assert.ok(result.patrolRoutes.includes(pirateRoute), "regional patrol routes survive the merge");
  assert.equal(result.choices("pirate", []).length, 1, "the regional planner still answers for its own families");
});

test("choices are filtered by family, by corporation and by the pool they are offered", () => {
  const f = fixture();
  const result = plan(f, corp("mining"), { routes: f.mining });
  const routeIDs = result.audit.corporations[0].bases.flatMap(b => b.routeIDs);
  const pool = f.mining.filter(r => routeIDs.includes(r.routeID));
  assert.ok(result.choices("miner", pool).length > 0);
  // A family the corporation does not fly gets nothing, whatever the pool holds.
  const grounded = plan(f, { ...corp("mining"), families: ["hauler"] }, { routes: f.mining });
  assert.equal(grounded.choices("miner", pool).length, 0);
  // Another corporation's ID filters this one out entirely.
  assert.equal(result.choices("miner", pool, 999).length, 0);
  assert.ok(result.choices("miner", pool, 10).length > 0);
  // An empty pool offers nothing, because a route not in the pool is not a choice.
  assert.equal(result.choices("miner", []).length, 0);
});

test("a planned base names its cluster, its coverage and its supply story", () => {
  const f = fixture();
  const entry = plan(f, corp("mining")).audit.corporations[0];
  const base = entry.bases[0];
  assert.equal(base.clusterID, `empire_${FACTION}_${base.systemID}`);
  // Empire bases are stocked where they stand: there is no supply line back to a
  // headquarters, which is what separates them from the regional planner's outposts.
  assert.equal(base.supportStationID, null);
  assert.deepEqual(base.supportPath, []);
  assert.equal(base.supplyStatus, "local-deployment-stock");
  assert.deepEqual(base.deploymentFlightIDs, []);
  assert.equal(base.permission, "explicit-allied-hosting");
  assert.ok(base.operatingSystemIDs.includes(base.systemID));
  // Everything claimed is audited territory; nothing planned sits outside it.
  assert.ok(entry.geography.claimedSystemIDs.length > 0);
  assert.ok(entry.geography.plannedSystemIDs.every(id => entry.geography.claimedSystemIDs.includes(id)));
  assert.ok(!entry.geography.plannedSystemIDs.includes(f.outside));
});
