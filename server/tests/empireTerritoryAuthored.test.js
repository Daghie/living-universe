"use strict";
// The hand-authored territory overlay, over the audited table it overlays.
//
// `empireTerritoryAuthority.json` is derived from CCP's build 3396210 export, carries SHA-256
// hashes of its inputs, and its stated rule is that an unknown system is outside empire territory
// until its data is reviewed. Hand-authoring over it is what that module was built to prevent, so
// what is proved here is not "the overlay works" but the four things that keep it honest:
//
//   - a claim covers highsec or it covers nothing;
//   - a claim whose region does not match the world's counts for nothing, loudly;
//   - a claim over audited space is allowed and is reported as a reassignment;
//   - the generated file is never touched, and its revision never moves.
//
// Nothing here writes a document into the tree: the overlay is named directly, which is the only
// way a case can cover a claim without leaving a file behind for the next case to find.

const test = require("node:test");
const assert = require("node:assert/strict");
const geography = require("../src/space/npc/ambientTraffic/livingEmpireTerritory");
const authoredMap = require("../src/space/npc/ambientTraffic/authoredMap");
const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");

const HOME = 500001;
const RIVAL = 500002;

// Four audited systems of one faction, one of another, one the audit deliberately excludes, and
// one nothing has ever heard of. Every case below is one of those six wearing a different claim.
function fixture() {
  const mine = data.systems.filter(row => row[1] === HOME).slice(0, 4);
  const theirs = data.systems.find(row => row[1] === RIVAL);
  const excluded = data.excluded[0];
  const systems = [
    ...mine.map(([solarSystemID, , regionID]) => ({ solarSystemID, regionID, security: 0.6 })),
    { solarSystemID: theirs[0], regionID: theirs[2], security: 0.6 },
    // The exclusion is the political heart of this: a system the audit refuses to name an owner
    // for until its data is reviewed. Claiming it is exactly what somebody would try.
    { solarSystemID: excluded.solarSystemID, regionID: excluded.regionID, security: 0.6 },
    // Same faction's space, below the band. A claim here is the one that changes nothing.
    { solarSystemID: mine[0][0] + 900000, regionID: mine[0][2], security: 0.3 },
  ];
  const links = [];
  for (let i = 0; i + 1 < systems.length; i += 1) {
    links.push([systems[i].solarSystemID, systems[i + 1].solarSystemID]);
  }
  return {
    mine, theirs, excluded, systems,
    lowsecID: mine[0][0] + 900000,
    world: {
      getSolarSystems: () => systems,
      getStations: () => [],
      getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
      getStargatesForSystem: id => links.filter(e => e.includes(Number(id)))
        .map(e => ({ destinationSolarSystemID: e.find(n => n !== Number(id)) })),
    },
  };
}

function document(systems, factionID = HOME, revision = 4) {
  return { ...authoredMap.EMPTY_DOCUMENT, revision, territory: [{ factionID, systems }] };
}

// Every case puts the tree's own document back, because the overlay is module state and the next
// case must not inherit this one's drawing.
function drawing(t, doc) {
  t.after(() => geography.loadAuthoredOverlay());
  geography.loadAuthoredOverlay(doc);
}

test("with nothing authored the audited table answers exactly as it always did", (t) => {
  drawing(t, authoredMap.EMPTY_DOCUMENT);
  const [solarSystemID, factionID, regionID] = data.systems[0];
  assert.equal(geography.owner({ solarSystemID, regionID, security: 0.6 }), factionID);
  assert.equal(geography.owner({ solarSystemID, regionID: 999, security: 0.6 }), 0);
  for (const row of data.excluded) assert.equal(geography.owner({ ...row, security: 0.6 }), 0);
  assert.deepEqual(geography.authoredAudit(fixture().world, authoredMap.EMPTY_DOCUMENT).admitted, []);
});

test("a claim on a highsec system the audit leaves ownerless is admitted, and permits follow", (t) => {
  const f = fixture();
  drawing(t, document([{ systemID: f.excluded.solarSystemID, regionID: f.excluded.regionID }]));
  const system = f.world.getSolarSystemByID(f.excluded.solarSystemID);
  assert.equal(geography.owner(system), HOME, "the overlay names an owner the audit would not");

  // The overlay reaches every consumer because owner() is the one chokepoint over the table.
  const authority = geography.createAuthority(f.world);
  assert.ok(authority.permits(HOME, f.excluded.solarSystemID));
  assert.ok(authority.systems(HOME).includes(f.excluded.solarSystemID));

  const audit = geography.authoredAudit(f.world);
  assert.equal(audit.drawnCount, 1);
  assert.deepEqual(audit.admittedByEffect, { added: 1 });
  assert.equal(audit.admitted[0].auditedFactionID, 0);
  assert.deepEqual(audit.rejected, []);
});

test("a claim on lowsec changes nothing, and the audit says which system and why", (t) => {
  const f = fixture();
  drawing(t, document([{ systemID: f.lowsecID, regionID: f.mine[0][2] }]));
  // permits() is `highsec && owner === faction`, so a lowsec claim accepted here would be a
  // hand-drawn table that reads as working and moves not one route. The band is checked in
  // owner() instead, where the audit below can see the refusal.
  assert.equal(geography.owner(f.world.getSolarSystemByID(f.lowsecID)), 0);
  assert.ok(!geography.createAuthority(f.world).permits(HOME, f.lowsecID));

  const audit = geography.authoredAudit(f.world);
  assert.deepEqual(audit.rejectedByReason, { "not-highsec": 1 });
  assert.equal(audit.rejected[0].systemID, f.lowsecID);
  assert.equal(audit.rejected[0].security, 0.3);
  assert.deepEqual(audit.admitted, []);
});

test("a claim whose region is not the world's is inert, and is reported rather than silent", (t) => {
  const f = fixture();
  drawing(t, document([{ systemID: f.mine[1][0], regionID: 10009999 }]));
  // The failure this reports is the nastiest one a hand-drawn ownership table has: owner() checks
  // the pairing, so a wrong region is a row that changes nothing and looks exactly like one that
  // did. Without the audit line there is nothing to notice.
  assert.equal(geography.owner(f.world.getSolarSystemByID(f.mine[1][0])), HOME,
    "the audited row still answers; the authored one simply does not apply");
  const audit = geography.authoredAudit(f.world);
  assert.deepEqual(audit.rejectedByReason, { "region-mismatch": 1 });
  assert.equal(audit.rejected[0].worldRegionID, f.mine[1][2]);
  assert.equal(audit.rejected[0].regionID, 10009999);
});

test("a system this world has never heard of is refused by name", (t) => {
  const f = fixture();
  drawing(t, document([{ systemID: 39999999, regionID: 10000002 }]));
  assert.deepEqual(geography.authoredAudit(f.world).rejectedByReason, { "unknown-system": 1 });
});

test("claiming audited space is allowed, and the audit calls it a reassignment", (t) => {
  const f = fixture();
  drawing(t, document([
    { systemID: f.theirs[0], regionID: f.theirs[2] },
    { systemID: f.mine[2][0], regionID: f.mine[2][2] },
  ]));
  // Taking a system off the faction a reviewed derivation gave it to is the loud case, and it is
  // the reason the overlay is a separate revisioned document rather than an edit inside the
  // generated one -- which build-empire-territory.js would overwrite on the next regeneration.
  assert.equal(geography.owner(f.world.getSolarSystemByID(f.theirs[0])), HOME);
  assert.equal(geography.owner(f.world.getSolarSystemByID(f.mine[2][0])), HOME);

  const audit = geography.authoredAudit(f.world);
  assert.deepEqual(audit.admittedByEffect, { reassigned: 1, confirmed: 1 });
  const taken = audit.admitted.find(row => row.systemID === f.theirs[0]);
  assert.equal(taken.effect, "reassigned");
  assert.equal(taken.auditedFactionID, RIVAL);
  assert.equal(audit.admitted.find(row => row.systemID === f.mine[2][0]).effect, "confirmed");
});

test("the generated table's own revision never moves, and the overlay carries its own", (t) => {
  const f = fixture();
  drawing(t, document([{ systemID: f.mine[0][0], regionID: f.mine[0][2] }], HOME, 9));
  // `empireTerritoryRevision` is what saved policies are pinned to. Bumping it because somebody
  // saved a drawing would invalidate every plan on disk to say something the audit beside it
  // already says, so the overlay reports a second revision instead of moving this one.
  assert.equal(geography.revision, data.revision);
  assert.equal(geography.authoredAudit(f.world).revision, 9);
  assert.equal(geography.authoredAudit(f.world).schema, authoredMap.SCHEMA);
  // And the authority's own accessor answers with the tree's document, memoised per world.
  const authority = geography.createAuthority(f.world);
  assert.equal(authority.authoredTerritory(), authority.authoredTerritory());
});
