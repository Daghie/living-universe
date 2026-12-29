"use strict";

require("./helpers/testEnv")({ testWorld: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const iceAuthority = require("../src/services/mining/iceSystemAuthority");
const sites = require("../src/services/mining/miningResourceSiteService");
const {
  getDefaultResourceIntelligenceService,
} = require("../src/services/mining/miningResourceIntelligence");

const unavailable = reference.available ? false : (
  reference.reason || "static universe and generated item data are not linked in"
);

const EXPECTED_SYSTEMS_BY_TYPE = new Map([
  [16_262, 74],
  [16_263, 30],
  [16_264, 42],
  [16_265, 35],
  [16_266, 702],
  [16_267, 596],
  [16_268, 596],
  [16_269, 151],
  [17_975, 197],
  [17_976, 126],
  [17_977, 143],
  [17_978, 130],
]);

test("every configured known-space slot and exact field composition is discoverable", {
  skip: unavailable,
}, () => {
  // Stock 261223.2 also lists the shattered wormholes' fields; LU's search stays in known space.
  const allRows = iceAuthority.listIceSystemAuthorityRows();
  const rows = allRows.filter(row => row.solarSystemID < 31_000_000);
  const intelligence = getDefaultResourceIntelligenceService();
  intelligence.reload();
  const definitions = [];
  const missingSlots = [];
  const omittedSystemTypePairs = new Map();
  const mismatchedFields = [];
  for (const row of rows) {
    const generated = sites.buildGeneratedResourceSiteDefinitionsForSystem(row.solarSystemID);
    if (generated.length !== row.slotCount) {
      missingSlots.push({
        systemID: row.solarSystemID,
        expected: row.slotCount,
        actual: generated.length,
      });
    }
    const authorityTypes = new Set(row.iceTypeIDs || []);
    for (const definition of generated) {
      definitions.push(definition);
      const unexpected = definition.resourceTypeIDs.filter(typeID => !authorityTypes.has(typeID));
      if (unexpected.length > 0) {
        mismatchedFields.push({ systemID: row.solarSystemID, siteID: definition.siteID, unexpected });
      }
      for (const typeID of definition.resourceTypeIDs) {
        assert.ok(
          intelligence.systemsForIceType(typeID).includes(row.solarSystemID),
          `${row.solarSystemID}/${typeID} field composition is absent from discovery`,
        );
        if (!authorityTypes.has(typeID)) {
          const key = `${row.solarSystemID}:${typeID}`;
          omittedSystemTypePairs.set(key, { systemID: row.solarSystemID, typeID });
        }
      }
    }
  }

  assert.equal(rows.length, 777);
  assert.equal(definitions.length, 870);
  assert.deepEqual(missingSlots, []);
  assert.equal(mismatchedFields.length, 650);
  assert.equal(omittedSystemTypePairs.size, 845);
  for (const [typeID, expectedSystems] of EXPECTED_SYSTEMS_BY_TYPE) {
    assert.equal(intelligence.systemsForIceType(typeID).length, expectedSystems, String(typeID));
  }
  assert.equal(
    [...omittedSystemTypePairs.values()].filter(row => row.typeID === 16_266).length,
    401,
  );
  assert.equal(
    [...omittedSystemTypePairs.values()].filter(row => row.typeID === 16_267).length,
    174,
  );
  assert.equal(
    [...omittedSystemTypePairs.values()].filter(row => row.typeID === 16_268).length,
    270,
  );

  const lz = intelligence.candidateIceLocations(16_266)
    .find(location => location.systemID === 30_000_208);
  assert.deepEqual(lz, {
    systemID: 30_000_208,
    family: "ice",
    sources: ["generated-ice-definition"],
    authorityAdvertised: false,
  });
  const shattered = allRows.filter(row => row.solarSystemID >= 31_000_000);
  assert.ok(shattered.length > 0, "stock lists shattered wormhole ice");
  for (const typeID of new Set(shattered.flatMap(row => row.iceTypeIDs))) {
    assert.equal(intelligence.systemsForIceType(typeID).some(systemID => systemID >= 31_000_000), false,
      `wormhole field admitted to the search for ${typeID}`);
  }
  assert.deepEqual(intelligence.systemsForIceType(28_627), [], "Azure Ice entered known-space scope");
  assert.deepEqual(
    intelligence.systemsForIceType(28_628),
    [],
    "Crystalline Icicle entered known-space scope",
  );
});
