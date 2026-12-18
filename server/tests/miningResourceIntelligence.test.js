"use strict";

// "Which systems carry Veldspar" used to have no answer.
//
// The table has been in the tree since the game database was first generated --
// 3,974 systems, 36 asteroid types, 24,071 assignments -- and exactly one thing
// read it, in one direction, to paint belts, with a silent {} fallback when it
// was missing. These cases pin both directions, the count assertions that catch
// a truncated or wrong-build file, and the fact that an absent table now says so
// instead of quietly answering "no ore anywhere".
//
// No gameStore: the repository is injected, so this is arithmetic over a plain
// object and runs in the fast lane.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  createResourceIntelligenceService,
  EXPECTED_ASSIGNMENT_COUNT,
  EXPECTED_DISTINCT_TYPE_COUNT,
  EXPECTED_SYSTEM_COUNT,
} = require(path.join(repoRoot, "server/src/services/mining/miningResourceIntelligence"));

const VELDSPAR = 1_230;
const SCORDITE = 1_228;
const PYROXERES = 1_224;
const WHITE_GLAZE = 16_265;

const JITA = 30_000_142;
const PERIMETER = 30_000_144;
const AMARR = 30_002_187;

// Deliberately unsorted and carrying a duplicate: the index has to answer in a
// stable order whatever the generator emitted.
const SAMPLE_SYSTEMS = {
  [JITA]: [SCORDITE, VELDSPAR, VELDSPAR],
  [PERIMETER]: [VELDSPAR],
  [AMARR]: [PYROXERES, SCORDITE],
};

const TYPE_RECORDS = {
  [VELDSPAR]: { typeID: VELDSPAR, name: "Veldspar" },
  [SCORDITE]: { typeID: SCORDITE, name: "Scordite" },
  [PYROXERES]: { typeID: PYROXERES, name: "Pyroxeres" },
};

function buildService(payload = { systems: SAMPLE_SYSTEMS }, iceRows = [
  { solarSystemID: 30_002_781, iceTypeIDs: [WHITE_GLAZE] },
], iceDefinitions = new Map([
  [30_002_781, [{ resourceTypeIDs: [WHITE_GLAZE] }]],
])) {
  const logs = { warn: [], error: [] };
  const service = createResourceIntelligenceService({
    repo: {
      read: (table, pathArg) => {
        if (table !== "asteroidTypesBySolarSystemID") return { success: false };
        if (pathArg === "/") {
          return payload === null
            ? { success: false }
            : { success: true, data: payload };
        }
        return { success: false };
      },
    },
    itemTypeRegistry: {
      resolveItemByTypeID: (typeID) => TYPE_RECORDS[Number(typeID)] || null,
      resolveItemByName: (name) => (
        Object.values(TYPE_RECORDS).find((entry) => entry.name === name) || null
      ),
    },
    logger: {
      info() {},
      warn: (message) => logs.warn.push(String(message)),
      error: (message) => logs.error.push(String(message)),
    },
    iceAuthority: {
      listIceSystemAuthorityRows: () => iceRows,
    },
    listIceSiteDefinitions: systemID => iceDefinitions.get(Number(systemID)) || [],
  });
  return { service, logs };
}

test("a system's ore and an ore's systems are both answerable", () => {
  const { service } = buildService();

  assert.deepEqual(
    service.asteroidTypesForSystem(JITA),
    [SCORDITE, VELDSPAR],
    "type-ordered, and the duplicate counted once",
  );
  assert.deepEqual(
    service.systemsForAsteroidType(VELDSPAR),
    [JITA, PERIMETER],
    "the direction nothing could answer before",
  );
  assert.deepEqual(service.systemsForAsteroidType(PYROXERES), [AMARR]);
  assert.deepEqual(
    service.allAsteroidTypes(),
    [PYROXERES, SCORDITE, VELDSPAR],
    "the full authorised set",
  );
});

test("an ore nowhere carries, and a system that is not in the table, are empty rather than an error", () => {
  const { service } = buildService();
  assert.deepEqual(service.systemsForAsteroidType(20), []);
  assert.deepEqual(service.asteroidTypesForSystem(30_009_999), []);
  assert.deepEqual(service.systemsForAsteroidType(0), []);
  assert.deepEqual(service.asteroidTypesForSystem("not a system"), []);
});

// CLAUDE.md: never type a type ID. The table is type-ID keyed at rest, which is
// CCP's data, but everything leaving this module for authoring or a log line
// carries the name.
test("ore can be asked for by name, and everything exported carries one", () => {
  const { service } = buildService();

  assert.deepEqual(service.systemsForAsteroidName("Veldspar"), [JITA, PERIMETER]);
  assert.deepEqual(service.systemsForAsteroidName("  Veldspar  "), [JITA, PERIMETER]);
  assert.deepEqual(service.systemsForAsteroidName("Bistot"), [], "an ore the table does not carry");
  assert.deepEqual(service.systemsForAsteroidName(""), []);

  assert.deepEqual(
    service.describeAsteroidType(VELDSPAR),
    { typeID: VELDSPAR, name: "Veldspar" },
  );
  assert.deepEqual(
    service.describeAsteroidType(99_999),
    { typeID: 99_999, name: "type 99999" },
    "an unresolvable type still names itself rather than reading as undefined",
  );
  assert.deepEqual(
    service.describeAllAsteroidTypes().map((entry) => entry.name),
    ["Pyroxeres", "Scordite", "Veldspar"],
  );
});

test("a missing table says so once, instead of answering 'no ore anywhere'", () => {
  const { service, logs } = buildService(null);

  assert.deepEqual(service.allAsteroidTypes(), []);
  assert.deepEqual(service.systemsForAsteroidType(VELDSPAR), []);
  assert.equal(service.getLoadState().absent, true);
  assert.equal(
    logs.warn.length,
    1,
    "reported exactly once, at first read -- not per query and not never",
  );
  assert.match(logs.warn[0], /asteroidTypesBySolarSystemID/);
  assert.throws(() => service.assertLoaded(), /absent or empty/);
});

test("a table that does not match the build is loud, and does not throw the server over", () => {
  const { service, logs } = buildService();

  // Three systems against 3,974: this is what a truncated file looks like.
  const state = service.getLoadState();
  assert.equal(state.mismatch, true);
  assert.equal(state.systemCount, 3);
  assert.equal(state.expectedSystemCount, EXPECTED_SYSTEM_COUNT);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /does not match build 3396210/);
  // Loud, but not fatal: a server whose database has not been generated yet
  // still boots and says what is missing. assertLoaded is the hard form, for a
  // verify script that wants a failure.
  assert.throws(() => service.assertLoaded(), /count mismatch/);
});

test("both entry shapes the generator has emitted are read", () => {
  for (const payload of [
    { systems: SAMPLE_SYSTEMS },
    { data: SAMPLE_SYSTEMS },
    SAMPLE_SYSTEMS,
    // Objects carrying the type ID rather than bare numbers.
    { systems: { [JITA]: [{ typeID: VELDSPAR }, { asteroidTypeID: SCORDITE }] } },
  ]) {
    const { service } = buildService(payload);
    assert.ok(
      service.asteroidTypesForSystem(JITA).includes(VELDSPAR),
      `payload shape not read: ${JSON.stringify(payload).slice(0, 60)}`,
    );
  }
});

test("resource-family lookup keeps ice out of the asteroid table", () => {
  const { service } = buildService();

  assert.deepEqual(
    service.systemsForResourceType(WHITE_GLAZE, "ice"),
    [30_002_781],
  );
  assert.deepEqual(
    service.candidateResourceLocations(WHITE_GLAZE, "ice"),
    [{
      systemID: 30_002_781,
      family: "ice",
      sources: ["generated-ice-definition"],
      authorityAdvertised: true,
    }],
  );
  assert.deepEqual(service.systemsForIceType(VELDSPAR), []);
  assert.deepEqual(service.getIceLoadState(), {
    systemCount: 1,
    distinctTypeCount: 1,
    fieldDefinitionCount: 1,
    compositionMismatchCount: 0,
  });
});

test("ice discovery follows exact generated field composition, while exposing authority drift", () => {
  const LZ_6SU = 30_000_208;
  const GLARE_CRUST = 16_266;
  const GELIDUS = 16_268;
  const { service } = buildService(
    { systems: SAMPLE_SYSTEMS },
    [{ solarSystemID: LZ_6SU, iceTypeIDs: [GELIDUS] }],
    new Map([[LZ_6SU, [
      { resourceTypeIDs: [GELIDUS, GLARE_CRUST] },
      { members: [{ yieldTypeID: GLARE_CRUST }] },
    ]]]),
  );

  assert.deepEqual(service.systemsForIceType(GLARE_CRUST), [LZ_6SU]);
  assert.deepEqual(service.candidateResourceLocations(GLARE_CRUST, "ice"), [{
    systemID: LZ_6SU,
    family: "ice",
    sources: ["generated-ice-definition"],
    authorityAdvertised: false,
  }]);
  assert.deepEqual(service.getIceLoadState(), {
    systemCount: 1,
    distinctTypeCount: 2,
    fieldDefinitionCount: 2,
    compositionMismatchCount: 1,
  });
});

// The count constants are only worth anything if they are the counts of the
// file the server actually opens. This reads the generated copy directly rather
// than through the store, so it stays in the fast lane, and skips on a checkout
// whose game database has not been generated.
const INSTALLED_ORE_TABLE = path.join(
  repoRoot,
  "_local/gameStore/data/asteroidTypesBySolarSystemID/data.json",
);
test(
  "the three constants are the installed table's own counts",
  { skip: fs.existsSync(INSTALLED_ORE_TABLE) ? false : "no generated game database" },
  () => {
    const payload = JSON.parse(fs.readFileSync(INSTALLED_ORE_TABLE, "utf8"));
    const { service } = buildService(payload);
    const state = service.getLoadState();

    assert.equal(state.systemCount, EXPECTED_SYSTEM_COUNT);
    assert.equal(state.distinctTypeCount, EXPECTED_DISTINCT_TYPE_COUNT);
    assert.equal(state.assignmentCount, EXPECTED_ASSIGNMENT_COUNT);
    assert.equal(state.mismatch, false);
    assert.equal(state.absent, false);
    assert.equal(service.assertLoaded(), true);
  },
);
