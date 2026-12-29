"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

test("dungeon cache shares private payload records while public reads stay isolated", () => {
  const managerPath = require.resolve("../src/contentPacks/contentPackManager");
  const payloadPath = require.resolve("../src/services/dungeon/dungeonAuthorityPayload");
  const authorityPath = require.resolve("../src/services/dungeon/dungeonAuthority");
  const priorManager = require.cache[managerPath];
  const priorPayload = require.cache[payloadPath];
  const priorAuthority = require.cache[authorityPath];
  const template = {
    source: " Client ",
    siteFamily: " ICE ",
    sourceDungeonID: "42",
    archetypeID: "7",
    dungeonNameID: 8,
    resourceComposition: { iceTypeIDs: [16265] },
  };
  let mergeOptions = null;
  const objectiveChain = { objectiveChainID: 11, steps: [1] };
  const objectiveType = { objectiveTypeID: 12, name: "mine" };
  const spawnProfile = { waves: [{ count: 1 }] };
  const payload = {
    counts: {},
    coverage: { source: "fixture" },
    indexes: {},
    templatesByID: { "fixture:ice": template },
    spawnProfiles: { families: { ice: spawnProfile } },
    clientData: {
      tables: {
        archetypesByID: {},
        dungeonsByID: {},
        objectiveChainsByID: { 11: objectiveChain },
        objectiveTypesByID: { 12: objectiveType },
      },
    },
  };

  try {
    require.cache[managerPath] = {
      id: managerPath,
      filename: managerPath,
      loaded: true,
      exports: {
        applyDungeonContentPacks: (value, packs, options) => { mergeOptions = options; return value; },
        initializeContentPacks: () => [],
      },
    };
    require.cache[payloadPath] = {
      id: payloadPath,
      filename: payloadPath,
      loaded: true,
      exports: {
        mergeClientContentPayload: value => value,
        readCoreDungeonAuthorityPayload: () => payload,
      },
    };
    delete require.cache[authorityPath];
    const authority = require(authorityPath);
    authority.initializeDungeonAuthority();

    // No second copy of the base: the merge owns it, and the cache keeps the records' contents.
    assert.deepEqual(mergeOptions, { takeOwnership: true });
    template.resourceComposition.iceTypeIDs.push(777);
    assert.deepEqual(authority.getTemplateByID("fixture:ice").resourceComposition.iceTypeIDs, [16265, 777],
      "the cache holds the payload's own nested records");
    template.resourceComposition.iceTypeIDs.pop();

    // Stock 261223.2 writes the cleaned fields to a new outer record; the source row stays as read.
    const cached = authority.getTemplateByID("fixture:ice");
    assert.equal(cached.templateID, "fixture:ice");
    assert.equal(cached.source, "client");
    assert.equal(cached.siteFamily, "ice");
    assert.equal(cached.sourceDungeonID, 42);
    assert.equal(cached.archetypeID, 7);
    assert.equal(template.source, " Client ");
    assert.deepEqual(authority.listTemplatesByResourceTypeID(16265), [cached]);

    const publicTemplate = authority.getTemplateByID("fixture:ice");
    const publicChain = authority.getObjectiveChainByID(11);
    const publicType = authority.getObjectiveTypeByID(12);
    const publicProfile = authority.getSpawnProfile("ICE");
    publicTemplate.resourceComposition.iceTypeIDs.push(999);
    publicChain.steps.push(2);
    publicType.name = "changed";
    publicProfile.waves[0].count = 9;

    assert.deepEqual(authority.getTemplateByID("fixture:ice").resourceComposition.iceTypeIDs, [16265]);
    assert.deepEqual(authority.getObjectiveChainByID(11).steps, [1]);
    assert.equal(authority.getObjectiveTypeByID(12).name, "mine");
    assert.equal(authority.getSpawnProfile("ice").waves[0].count, 1);
  } finally {
    if (priorManager) require.cache[managerPath] = priorManager;
    else delete require.cache[managerPath];
    if (priorPayload) require.cache[payloadPath] = priorPayload;
    else delete require.cache[payloadPath];
    if (priorAuthority) require.cache[authorityPath] = priorAuthority;
    else delete require.cache[authorityPath];
  }
});
