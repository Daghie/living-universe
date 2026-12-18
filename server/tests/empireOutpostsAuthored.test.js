"use strict";
// Hand-authored base placement, driven through the empire planner directly.
//
// An authored base skips the competition -- the coverage sort, the score, the stop when nothing is
// left uncovered -- and skips not one check. So what is proved here is the second half of that
// sentence: every refusal the scored path would have made, the authored path still makes, and it
// makes it **by name and by reason** rather than quietly falling back to scoring and putting the
// base somewhere the author did not draw one.
//
// The fixture is livingEmpireOutposts.test.js's, kept deliberately identical so a difference
// between the two files is a difference the authored layer made.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createOutposts } = require("../src/space/npc/ambientTraffic/livingEmpireOutposts");
const authoredMap = require("../src/space/npc/ambientTraffic/authoredMap");
const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");

const FACTION = 500001;
const OWNER = 99;
const CORP = 10;

function noRegional(extra = {}) {
  return { audit: { version: 1, rules: {}, rejectedRoutes: [], corporations: [] },
    patrolRoutes: [], choices: () => [], ...extra };
}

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
  const hosting = stations.map(s => ({ corporationID: CORP, stationID: s.stationID,
    ownerCorporationID: OWNER, reason: "Authorized base" }));
  const policy = { empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8, hosting };
  const mining = ids.map((systemID, i) => ({ routeID: `mine_${100 + i}`, kind: "duty",
    stationID: 100 + i, systemID, systemIDs: [systemID] }));
  return { ids, outside, worldData, policy, mining, stations };
}

function corp(specialty, corporationID = CORP) {
  return { corporationID, corporationName: `C${corporationID}`, factionID: FACTION,
    factionName: "F", specialty, families: ["miner", "hauler", "police", "escort", "defence"] };
}

// A base row for station `100 + index`, in the system that station actually stands in.
function base(f, index, overrides = {}) {
  return { corporationID: CORP, stationID: 100 + index, systemID: f.ids[index],
    role: "outpost", reason: "drawn by hand", ...overrides };
}

function drawn(f, bases, revision = 5) {
  return { ...authoredMap.EMPTY_DOCUMENT, revision, bases };
}

function plan(f, corporation, overrides = {}) {
  return createOutposts({ corporations: [corporation], routes: f.mining, worldData: f.worldData,
    policy: f.policy, regional: noRegional(), authored: authoredMap.EMPTY_DOCUMENT, ...overrides });
}

test("an empty document leaves the planner exactly as it was", () => {
  const f = fixture();
  const scored = plan(f, corp("mining"));
  const entry = scored.audit.corporations[0];
  assert.ok(entry.bases.length > 0);
  assert.equal(entry.bases[0].kind, "headquarters");
  assert.ok(entry.bases.every(b => b.authored === undefined));
  assert.equal(entry.authoredBaseCount, 0);
  assert.deepEqual(entry.authoredRejected, []);
  assert.deepEqual(scored.audit.authoredBases,
    { schema: authoredMap.SCHEMA, revision: 1, drawn: 0, placed: 0, rejected: [] });
});

test("a drawn headquarters is taken as given, and the scorer fills the budget behind it", () => {
  const f = fixture();
  // Station 105 is nowhere near the front of the scorer's order -- the coverage sort starts at
  // the end of the line that covers the most -- so a base standing there is one that was drawn.
  const result = plan(f, corp("mining"), {
    authored: drawn(f, [base(f, 5, { role: "headquarters", reason: "the fleet assembles here" })]),
    policy: { ...f.policy, empireBaseBudget: 3 },
  });
  const entry = result.audit.corporations[0];
  const hq = entry.bases.find(b => b.stationID === 105);
  assert.ok(hq, "the drawn station is based");
  assert.equal(hq.kind, "headquarters");
  assert.equal(hq.authored, true);
  assert.equal(hq.authoredReason, "the fleet assembles here");
  assert.equal(entry.operationalHQStationID, 105);
  assert.equal(entry.headquartersReason, "Hand-authored headquarters, legality checked");

  // An authored base is a base, not a special case: it carries the same cluster, coverage and
  // supply story a scored one does, and it is what the corporation flies from.
  assert.equal(hq.clusterID, `empire_${FACTION}_${hq.systemID}`);
  assert.equal(hq.supplyStatus, "local-deployment-stock");
  assert.ok(hq.operatingSystemIDs.includes(hq.systemID));
  assert.ok(hq.routeIDs.length > 0);
  assert.ok(result.choices("miner", f.mining, CORP).some(p => p.base.stationID === 105));

  // Budget is shared, not extra: the drawn base takes one of the three and scoring fills two.
  assert.equal(entry.bases.length, 3);
  assert.equal(entry.authoredBaseCount, 1);
  assert.equal(result.audit.authoredBases.placed, 1);
  assert.equal(result.audit.authoredBases.revision, 5);
});

test("only the first base is the headquarters, however the document orders them", () => {
  const f = fixture();
  const entry = plan(f, corp("mining"), {
    // Written outpost-first on purpose. The planner takes a base's kind from its position in the
    // list, so a document whose headquarters is written second must still produce one HQ.
    authored: drawn(f, [base(f, 2), base(f, 6, { role: "headquarters" })]),
    policy: { ...f.policy, empireBaseBudget: 2 },
  }).audit.corporations[0];
  assert.deepEqual(entry.bases.map(b => [b.stationID, b.kind]),
    [[106, "headquarters"], [102, "outpost"]]);
  assert.equal(entry.operationalHQStationID, 106);
});

test("a drawn outpost with no drawn headquarters still leaves the corporation one", () => {
  const f = fixture();
  const entry = plan(f, corp("mining"), {
    authored: drawn(f, [base(f, 4)]),
    policy: { ...f.policy, empireBaseBudget: 2 },
  }).audit.corporations[0];
  // The drawn base said "outpost" and is one. The headquarters is then the scorer's first pick,
  // rather than the drawn outpost silently promoted into a role the author did not give it.
  assert.equal(entry.bases.find(b => b.stationID === 104).kind, "outpost");
  assert.equal(entry.bases.filter(b => b.kind === "headquarters").length, 1);
  assert.equal(entry.bases.find(b => b.kind === "headquarters").authored, undefined);
});

test("an outpost may name its own specialty, and is judged on that work rather than the corporation's", () => {
  const f = fixture();
  // Only mining duty routes exist in this world, so a station has resource work and no freight.
  // An outpost drawn as industry therefore has nothing to do and is refused -- on its own
  // specialty's terms, which is the point of letting it name one.
  const entry = plan(f, corp("mining"), {
    authored: drawn(f, [base(f, 3, { specialty: "industry" })]),
  }).audit.corporations[0];
  assert.deepEqual(entry.authoredRejected.map(r => r.stationID), [103]);
  assert.match(entry.authoredRejected[0].reason, /No suitable industry work/);
  assert.ok(!entry.bases.some(b => b.stationID === 103));

  // Named as the corporation's own specialty, the same station has work and stands.
  const placed = plan(f, corp("mining"), {
    authored: drawn(f, [base(f, 3, { specialty: "mining" })]),
  }).audit.corporations[0];
  assert.equal(placed.bases.find(b => b.stationID === 103).specialty, "mining");
});

test("every refusal the scored path makes, the drawn path makes too -- and names the station", () => {
  const f = fixture();
  // Outside audited faction territory: drop the system below the highsec band and the station
  // standing in it stops being a legal base, hosting grant and ownership intact.
  f.worldData.getSolarSystemByID(f.ids[1]).security = 0.44;
  const territory = plan(f, corp("mining"), { authored: drawn(f, [base(f, 1)]) }).audit.corporations[0];
  assert.deepEqual(territory.authoredRejected.map(r => r.stationID), [101]);
  assert.match(territory.authoredRejected[0].reason, /Outside audited faction territory/);
  assert.ok(!territory.bases.some(b => b.stationID === 101));
  // The refusal is in the ordinary rejected list too, marked, so one read covers both.
  assert.ok(territory.rejected.some(r => r.stationID === 101 && r.authored === true));

  // A foreign-owned station: hosting is permission to use a station, never a claim on the space.
  const g = fixture();
  g.worldData.getStationFactionID = station => station.stationID === 100 ? 500002 : FACTION;
  const foreign = plan(g, corp("mining"), { authored: drawn(g, [base(g, 0)]) }).audit.corporations[0];
  assert.match(foreign.authoredRejected[0].reason, /hosting cannot change ownership/);

  // A station this world does not have at all.
  const missing = plan(f, corp("mining"), {
    authored: drawn(f, [{ ...base(f, 0), stationID: 999 }]),
  }).audit.corporations[0];
  assert.equal(missing.authoredRejected[0].reason, "No station with that ID in this world");

  // A document that has gone stale: the station is real and is not where the drawing says.
  const moved = plan(f, corp("mining"), {
    authored: drawn(f, [{ ...base(f, 0), systemID: f.outside }]),
  }).audit.corporations[0];
  assert.match(moved.authoredRejected[0].reason, /is in system .*, not the drawn/);
});

test("the document names the station and that is the hosting grant; it is not permission to break anything else", () => {
  const f = fixture();
  // No hosting entries at all. A drawn station is still a candidate -- the document naming the
  // corporation and the station *is* the grant `policy.hosting` already was -- and every check
  // after that one still runs.
  const hosted = createOutposts({ corporations: [corp("mining")], routes: f.mining,
    worldData: f.worldData, policy: { ...f.policy, hosting: [] }, regional: noRegional(),
    authored: drawn(f, [base(f, 2, { reason: "signed for by the operator" })]) })
    .audit.corporations[0];
  assert.equal(hosted.bases.length, 1);
  assert.equal(hosted.bases[0].stationID, 102);
  assert.equal(hosted.bases[0].permission, "authored-hosting");
  assert.equal(hosted.bases[0].hostingReason, "signed for by the operator");

  // Whereas without the drawing, an unhosted station is not even a candidate.
  const unhosted = createOutposts({ corporations: [corp("mining")], routes: f.mining,
    worldData: f.worldData, policy: { ...f.policy, hosting: [] }, regional: noRegional(),
    authored: authoredMap.EMPTY_DOCUMENT }).audit.corporations[0];
  assert.deepEqual(unhosted.bases, []);
});

test("a third base drawn into one system is refused, with the system and the cap named", () => {
  const f = fixture();
  const corporations = [10, 11, 12].map(id => corp("mining", id));
  // Three employers, one station between them. The first two stand; the third is told so.
  const bases = corporations.map(c => base(f, 0, { corporationID: c.corporationID }));
  const result = createOutposts({ corporations, routes: f.mining, worldData: f.worldData,
    policy: { ...f.policy, empireBaseBudget: 1 }, regional: noRegional(),
    authored: drawn(f, bases) });
  const placed = result.audit.corporations.filter(c => c.bases.some(b => b.systemID === f.ids[0]));
  assert.deepEqual(placed.map(c => c.corporationID), [10, 11]);
  const refused = result.audit.corporations.find(c => c.corporationID === 12);
  assert.ok(!refused.bases.some(b => b.systemID === f.ids[0]));
  assert.ok(refused.bases.every(b => !b.authored), "nothing it stood up was the drawn base");
  assert.match(refused.authoredRejected[0].reason, /already holds 2 empire bases/);
  assert.equal(result.audit.authoredBases.placed, 2);
  assert.equal(result.audit.authoredBases.rejected.length, 1);
});

test("a document that draws more bases than the budget has its tail refused, not the budget raised", () => {
  const f = fixture();
  const result = plan(f, corp("mining"), {
    authored: drawn(f, [base(f, 0, { role: "headquarters" }), base(f, 2), base(f, 4)]),
    policy: { ...f.policy, empireBaseBudget: 2 },
  });
  const entry = result.audit.corporations[0];
  assert.equal(entry.bases.length, 2);
  assert.equal(entry.authoredBaseCount, 2);
  assert.deepEqual(entry.authoredRejected.map(r => r.stationID), [104]);
  assert.match(entry.authoredRejected[0].reason, /Base budget of 2 is already full/);
});

test("a base drawn for a corporation this planner never plans is reported rather than lost", () => {
  const f = fixture();
  const pirate = { corporationID: 20, corporationName: "P", bases: [] };
  const regional = noRegional({
    audit: { version: 1, rules: {}, rejectedRoutes: [], corporations: [pirate] },
  });
  const result = plan(f, corp("mining"), {
    regional,
    authored: drawn(f, [
      base(f, 0, { corporationID: 20 }),
      base(f, 1, { corporationID: 4242 }),
    ]),
  });
  // Neither is wrong so much as addressed to nobody: the regional planner honours no authored
  // placement, and the second corporation is not in this population at all. Both are said out
  // loud, because silence about a drawn base is what the whole document exists to end.
  assert.deepEqual(result.audit.authoredBases.rejected.map(r => [r.corporationID, r.reason]), [
    [20, "Planned by the regional planner, which honours no authored placement"],
    [4242, "No corporation with that ID in this population"],
  ]);
  assert.equal(result.audit.authoredBases.drawn, 2);
  assert.equal(result.audit.authoredBases.placed, 0);
});

test("the plan carries the territory overlay's audit beside the base one", () => {
  const f = fixture();
  // Both authored layers a world build consumes, reported together: a reviewer reads one audit
  // rather than walking twenty corporations to find out what the drawing did.
  const audit = plan(f, corp("mining")).audit;
  assert.equal(audit.authoredTerritory.schema, authoredMap.SCHEMA);
  assert.deepEqual(audit.authoredTerritory.admitted, []);
  assert.deepEqual(audit.authoredTerritory.rejected, []);
});
