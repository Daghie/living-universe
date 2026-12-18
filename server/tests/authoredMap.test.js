"use strict";
// The authored starting map's document: one hand-written good document and one deliberately
// illegal one, which is the completion check step 1 of docs/MAP-AUTHORING-PLAN.md asks for.
//
// Nothing here touches a world. This validator answers "well-formed and internally consistent"
// and no more -- whether an authored lowsec system is actually lowsec is the corridor authority's
// question, asked against a world, and lowsecCorridorsAuthored.test.js is where that is proved.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const authoredMap = require("../src/space/npc/ambientTraffic/authoredMap");
const corridorPolicy = require("../src/space/npc/ambientTraffic/lowsecCorridorPolicy.json");

const CORRIDOR = corridorPolicy.corridors[0].corridorID;
const OTHER = corridorPolicy.corridors[1].corridorID;

// Every layer populated, because the cross-layer checks are most of what one document buys and
// a fixture with three empty layers proves none of them.
function good(overrides = {}) {
  return {
    schema: authoredMap.SCHEMA,
    revision: 3,
    build: 3396210,
    note: ["a hand-written document"],
    territory: [
      { factionID: 500001, systems: [{ systemID: 30000142, regionID: 10000002 }] },
      { factionID: 500003, systems: [{ systemID: 30002187, regionID: 10000043 }] },
    ],
    bases: [
      { corporationID: 1000035, stationID: 60003760, systemID: 30000142,
        role: "headquarters", specialty: "logistics", reason: "the trade hub" },
      { corporationID: 1000035, stationID: 60003761, systemID: 30002187,
        role: "outpost", reason: "forward repair" },
    ],
    huntingGrounds: [
      { corridorID: CORRIDOR, systemIDs: [30002659, 30045349] },
      { corridorID: OTHER, systemIDs: [30003504] },
    ],
    camps: [
      { corridorID: CORRIDOR, systemID: 30002659, gateToSystemID: 30045349 },
      { corridorID: CORRIDOR, systemID: 30045349, gateToSystemID: 30002659 },
    ],
    ...overrides,
  };
}

test("the shipped document is valid and every layer it carries is empty", () => {
  assert.deepEqual(authoredMap.validateDocument(authoredMap.document), { valid: true, errors: [] });
  assert.equal(authoredMap.document.schema, authoredMap.SCHEMA);
  for (const layer of authoredMap.LAYERS) {
    assert.deepEqual(authoredMap.document[layer], [],
      `${layer} ships empty: a tree that has never been authored behaves exactly as before`);
  }
  assert.deepEqual(authoredMap.validateDocument(authoredMap.EMPTY_DOCUMENT), { valid: true, errors: [] });
});

test("a hand-written good document passes whole", () => {
  assert.deepEqual(authoredMap.validateDocument(good()), { valid: true, errors: [] });
  assert.deepEqual(authoredMap.huntingGroundsFor(good(), CORRIDOR), [30002659, 30045349]);
  assert.deepEqual(authoredMap.huntingGroundsFor(good(), "nothing-by-that-name"), []);
  assert.deepEqual(authoredMap.campsFor(good(), CORRIDOR),
    [{ systemID: 30002659, gateToSystemID: 30045349 },
      { systemID: 30045349, gateToSystemID: 30002659 }]);
  assert.deepEqual(authoredMap.campsFor(good(), OTHER), []);
});

test("a deliberately illegal document is refused, and says every reason at once", () => {
  const result = authoredMap.validateDocument({
    schema: "something-else",
    revision: 0,
    build: "3396210",
    note: "one string, not a list",
    layers: "a key nothing reads",
    territory: [
      { factionID: 500001, systems: [{ systemID: 30000142, regionID: 10000002 }] },
      // Same system, second owner; and a claim with no region to pair against.
      { factionID: 500003, systems: [{ systemID: 30000142, regionID: 10000002 }, { systemID: 30002187 }] },
      { factionID: 500001, systems: [] },
    ],
    bases: [
      { corporationID: 1000035, stationID: 60003760, systemID: 30000142, role: "headquarters", reason: "first" },
      { corporationID: 1000035, stationID: 60003760, systemID: 30002187, role: "headquarters", reason: "second" },
      { corporationID: 1000035, stationID: 60003762, systemID: 30002187, role: "citadel", reason: "   " },
    ],
    huntingGrounds: [
      { corridorID: "no-such-corridor", systemIDs: [30002659] },
      { corridorID: CORRIDOR, systemIDs: [30002659, 30002659] },
      { corridorID: CORRIDOR, systemIDs: [30045349] },
    ],
    camps: [
      { corridorID: CORRIDOR, systemID: 30002659, gateToSystemID: 30002659 },
      { corridorID: CORRIDOR, systemID: 30045349, gateToSystemID: 30002659 },
      { corridorID: CORRIDOR, systemID: 30045349, gateToSystemID: 30002659 },
    ],
  });
  assert.equal(result.valid, false);
  for (const fragment of [
    `schema must be ${authoredMap.SCHEMA}`,
    "revision must be a positive integer",
    "build must be a positive integer",
    "note must be a list of strings",
    "unknown key layers",
    "already claimed by faction 500001",
    "regionID must be a positive integer",
    "duplicate factionID 500001",
    "duplicate stationID 60003760",
    "already has a headquarters",
    "role must be one of headquarters, outpost",
    "reason must be a non-empty string",
    "unknown corridorID no-such-corridor",
    "systemIDs repeats a system",
    `duplicate corridorID ${CORRIDOR}`,
    "cannot lead to its own system",
    `duplicate camp ${CORRIDOR}:30045349:30002659`,
  ]) {
    assert.ok(result.errors.some(error => error.includes(fragment)),
      `${fragment} not reported: ${result.errors.join(" | ")}`);
  }
});

test("a camp outside its corridor's own authored grounds is a cross-layer refusal", () => {
  // The whole argument for one document rather than four. Four files could not see this.
  const result = authoredMap.validateDocument(good({
    camps: [{ corridorID: CORRIDOR, systemID: 30003504, gateToSystemID: 30002659 }],
  }));
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(error =>
    error.includes(`system 30003504 is not in ${CORRIDOR}'s authored hunting grounds`)));

  // A corridor with no authored grounds at all may still be camped: it reaches its systems
  // through its own regions, and refusing that would mean authoring a ground list to draw a camp.
  assert.deepEqual(authoredMap.validateDocument(good({
    huntingGrounds: [],
    camps: [{ corridorID: CORRIDOR, systemID: 30002659, gateToSystemID: 30045349 }],
  })), { valid: true, errors: [] });
});

test("a system cannot be empire highsec and a pirate hunting ground at once", () => {
  // The other two cross-layer refusals one document buys. Empire territory is highsec and a
  // hunting ground is lowsec, so a system drawn as both is a map disagreeing with itself -- and
  // no world build would report it as one: the corridor would refuse the system for being
  // highsec, the planner would place the base, and half the drawing would quietly not happen.
  const claimed = authoredMap.validateDocument(good({
    huntingGrounds: [{ corridorID: CORRIDOR, systemIDs: [30000142] }],
    camps: [],
  }));
  assert.equal(claimed.valid, false);
  assert.ok(claimed.errors.some(error =>
    error.includes("system 30000142 is claimed by faction 500001 and drawn as")),
  claimed.errors.join(" | "));

  const based = authoredMap.validateDocument(good({
    territory: [],
    huntingGrounds: [{ corridorID: CORRIDOR, systemIDs: [30002187] }],
    camps: [],
  }));
  assert.equal(based.valid, false);
  assert.ok(based.errors.some(error =>
    error.includes("station 60003761 sits in system 30002187, drawn as")), based.errors.join(" | "));

  // And with no hunting grounds drawn at all, neither check has anything to say.
  assert.deepEqual(authoredMap.validateDocument(good({ huntingGrounds: [], camps: [] })),
    { valid: true, errors: [] });
});

test("the territory and base accessors hand the consumers what they check against", () => {
  // Every claim carries its region, because owner() checks the pairing and a row that dropped it
  // would be silently inert while looking exactly like a row that worked.
  assert.deepEqual(authoredMap.territoryClaims(good()), [
    { systemID: 30000142, regionID: 10000002, factionID: 500001 },
    { systemID: 30002187, regionID: 10000043, factionID: 500003 },
  ]);
  assert.deepEqual(authoredMap.territoryClaims(authoredMap.EMPTY_DOCUMENT), []);

  // Headquarters first, whatever order the document was written in: the planner takes a base's
  // kind from its position in this list, so the order the author meant has to survive.
  const shuffled = good({ bases: [good().bases[1], good().bases[0]] });
  assert.deepEqual(authoredMap.basesFor(shuffled, 1000035).map(row => row.role),
    ["headquarters", "outpost"]);
  assert.deepEqual(authoredMap.basesFor(good(), 999).length, 0);
});

test("a missing file is the empty document; a broken one is reported, not thrown", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "authored-map-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const absent = path.join(dir, "nothing.json");

  assert.equal(authoredMap.readDocument(absent).present, false);
  assert.deepEqual(authoredMap.readDocument(absent).document, authoredMap.EMPTY_DOCUMENT);
  assert.deepEqual(authoredMap.loadDocument(absent), authoredMap.EMPTY_DOCUMENT);

  const broken = path.join(dir, "broken.json");
  fs.writeFileSync(broken, "{ not json", "utf8");
  assert.equal(authoredMap.readDocument(broken).errors.length, 1);
  assert.match(authoredMap.readDocument(broken).errors[0], /^not JSON/);

  const invalid = path.join(dir, "invalid.json");
  fs.writeFileSync(invalid, JSON.stringify(good({ revision: -1 })), "utf8");
  assert.ok(authoredMap.readDocument(invalid).errors.some(e => e.includes("revision")));
  // Reading reports; loading refuses. A world built from a document nobody could read is a
  // world whose geography is a surprise, which is the same rule loadPolicy follows.
  assert.throws(() => authoredMap.loadDocument(invalid), /AUTHORED_MAP_INVALID/);

  const valid = path.join(dir, "valid.json");
  fs.writeFileSync(valid, JSON.stringify(good()), "utf8");
  assert.equal(authoredMap.loadDocument(valid).revision, 3);
});
