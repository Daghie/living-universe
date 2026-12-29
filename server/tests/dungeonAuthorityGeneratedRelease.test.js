"use strict";

// Port 261126.2 memory pin (P2c-18). Stock's dungeonClientContent carries ~240 MB of generatedPack*
// tables that only resolve*Binding reads while packs merge. buildCache must not keep them in the
// cached payload: they held ~650 MB of heap for the life of the process (gas world fixtures OOMed
// at their 1024/1536 MB child caps). The pack-resolved template must still be there.

const assert = require("node:assert/strict");
const test = require("node:test");

test("the cached dungeon payload holds no generatedPack* tables after the merge, but keeps resolved templates", () => {
  const managerPath = require.resolve("../src/contentPacks/contentPackManager");
  const payloadPath = require.resolve("../src/services/dungeon/dungeonAuthorityPayload");
  const authorityPath = require.resolve("../src/services/dungeon/dungeonAuthority");
  const prior = [managerPath, payloadPath, authorityPath].map((file) => require.cache[file]);
  const payload = {
    counts: {}, coverage: { source: "fixture" }, indexes: {},
    templatesByID: { "fixture:gas": { source: "pack", siteFamily: "gas", sourceDungeonID: 7,
      populationHints: { resolved: true } } },
    spawnProfiles: { families: {} },
    clientData: { tables: { archetypesByID: {}, dungeonsByID: {}, objectiveChainsByID: {}, objectiveTypesByID: {} } },
    generatedPackResources: { schema: "evejs.generated-pack-resources.v1", templatesByID: { big: new Array(10).fill("x") } },
    generatedPackSecurityMissions: { templatesByID: { big: [1, 2, 3] } },
  };
  // A pack as the file reader hands it over: its parsed dungeon part must not stay either (contentPackBoot.release).
  const installed = [{ filePath: "/pack.json", bytes: 1, pack: { payload: { dungeon: { templatesByID: {} } } } }];
  const stub = (file, exports) => { require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
  try {
    stub(managerPath, {
      applyDungeonContentPacks: (value) => value,
      initializeContentPacks: () => installed,
    });
    stub(payloadPath, { mergeClientContentPayload: (value) => value, readCoreDungeonAuthorityPayload: () => payload });
    delete require.cache[authorityPath];
    const authority = require(authorityPath);
    authority.initializeDungeonAuthority();
    const cached = authority.getPayload();
    assert.deepEqual(Object.keys(cached).filter((key) => key.startsWith("generatedPack")), [],
      "generated pack tables are released after the merge");
    const left = Object.getOwnPropertyDescriptor(installed[0].pack.payload, "dungeon");
    assert.equal(left.value, undefined, "the installed pack's parsed templates are released after the merge");
    assert.equal(typeof left.get, "function", "and are read from the file again when asked for");
    assert.equal(cached.templatesByID["fixture:gas"].populationHints.resolved, true, "the resolved template stays");
    assert.equal(authority.getTemplateByID("fixture:gas").siteFamily, "gas");
  } finally {
    [managerPath, payloadPath, authorityPath].forEach((file, index) => {
      if (prior[index]) require.cache[file] = prior[index];
      else delete require.cache[file];
    });
  }
});
