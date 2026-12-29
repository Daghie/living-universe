"use strict";

require("./helpers/testEnv")();
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const manager = require("../src/contentPacks/contentPackManager");
const gas = require("../src/_secondary/gasSiteCatalog");
const real = require("./helpers/realDungeonBase");
const { resolveResourceBinding } = require("../src/contentPacks/generatedResourceBinding");

// Stock 261126.2 gas rows are bindings resolved against the base payload's generated pack resources,
// so the hand-built legacy base carries the real generated resources of the target build.
// Since stock 261223.2 the reference table itself says which rows a pack took over (meta.extractedContentPacks);
// LU 1.0.2 guessed it from the rows. `recorded: false` = a table that says nothing.
function legacyBase({ recorded = true } = {}) {
  const core = real.coreBase();
  return {
    meta: recorded ? { extractedContentPacks: [{ id: "evejs.gas-sites", version: "1.0.0",
      templateIDs: gas.SITE_ROWS.map(row => `client-dungeon:${row.dungeonID}`),
      sourceDungeonIDs: gas.SITE_ROWS.map(row => row.dungeonID), spawnFamilies: ["gas_nebula", "wormhole_gas"] }] } : {},
    clientData: core.clientData,
    generatedPackResources: core.generatedPackResources,
    templatesByID: Object.fromEntries([
      ...gas.SITE_ROWS.map(row => [`client-dungeon:${row.dungeonID}`, {
        templateID: `client-dungeon:${row.dungeonID}`, source: "client",
        sourceDungeonID: row.dungeonID, siteFamily: "gas", siteKind: "signature",
        populationHints: { rawClientData: true },
      }]),
      ["client-dungeon:999999", { templateID: "client-dungeon:999999",
        source: "client", sourceDungeonID: 999999, siteFamily: "gas", siteKind: "signature" }],
    ]),
    spawnProfiles: { families: {
      gas: { enabled: true }, gas_nebula: { rawClientData: true },
      wormhole_gas: { rawClientData: true }, ice: { enabled: true },
    } },
  };
}

test("the shipped reference table gives all 74 gas rows and both families to the gas pack", { skip: real.skipReason() }, () => {
  const core = real.coreBase();
  const entry = (core.meta.extractedContentPacks || []).find(row => row.id === "evejs.gas-sites");
  assert.ok(entry, "else an old raw row would collide with the pack and stop the server");
  const templateIDs = new Set(entry.templateIDs), dungeonIDs = new Set(entry.sourceDungeonIDs.map(Number)), families = new Set(entry.spawnFamilies);
  for (const row of gas.SITE_ROWS) assert.ok(templateIDs.has(`client-dungeon:${row.dungeonID}`) || dungeonIDs.has(row.dungeonID), String(row.dungeonID));
  for (const family of ["gas_nebula", "wormhole_gas"]) {
    assert.ok(families.has(family)); assert.equal(core.spawnProfiles?.families?.[family], undefined);
  }
  assert.doesNotThrow(() => manager.applyDungeonContentPacks(core, [real.readPack("evejs-gas-sites-1.2.2.json")]));
});

test("legacy raw gas rows belong to the shipped pack", { skip: real.skipReason() }, () => {
  const base = legacyBase(), before = structuredClone(base);
  const pack = JSON.parse(fs.readFileSync(path.join(__dirname,
    "../../content-packs/evejs-gas-sites-1.2.2.json"), "utf8"));
  const merged = manager.applyDungeonContentPacks(base, [pack]);
  assert.deepEqual(base, before, "the default merge never mutates shared reference input");
  assert.equal(Object.keys(merged.templatesByID).length, 75);
  for (const row of gas.SITE_ROWS) {
    const id = `client-dungeon:${row.dungeonID}`, current = merged.templatesByID[id];
    assert.equal(current._contentPack.id, "evejs.gas-sites");
    assert.deepEqual(current.populationHints, resolveResourceBinding(pack.payload.dungeon.templatesByID[id], base).populationHints);
    assert.equal(merged.indexes.templateIDsBySourceDungeonID[row.dungeonID], id);
    assert.equal(current.populationHints.rawClientData, undefined);
  }
  assert.deepEqual(merged.templatesByID["client-dungeon:999999"], before.templatesByID["client-dungeon:999999"]);
  for (const family of ["gas_nebula", "wormhole_gas"])
    assert.deepEqual(merged.spawnProfiles.families[family], pack.payload.dungeon.spawnProfilesByFamily[family]);
  assert.deepEqual(merged.spawnProfiles.families.ice, before.spawnProfiles.families.ice);
});

test("an absent gas pack removes only its legacy bundled rows and profiles", () => {
  const base = legacyBase(), merged = manager.applyDungeonContentPacks(base, []);
  assert.deepEqual(Object.keys(merged.templatesByID), ["client-dungeon:999999"]);
  assert.equal(merged.spawnProfiles.families.gas_nebula, undefined);
  assert.equal(merged.spawnProfiles.families.wormhole_gas, undefined);
  assert.deepEqual(merged.spawnProfiles.families.gas, base.spawnProfiles.families.gas);
  assert.deepEqual(merged.spawnProfiles.families.ice, base.spawnProfiles.families.ice);
});

test("custom gas ownership still refuses a colliding pack", { skip: real.skipReason() }, () => {
  const pack = JSON.parse(fs.readFileSync(path.join(__dirname,
    "../../content-packs/evejs-gas-sites-1.2.2.json"), "utf8"));
  const id = `client-dungeon:${gas.SITE_ROWS[0].dungeonID}`;
  const base = legacyBase({ recorded: false });
  for (const other of Object.keys(base.templatesByID)) if (other !== id) delete base.templatesByID[other];
  delete base.spawnProfiles.families.gas_nebula; delete base.spawnProfiles.families.wormhole_gas;
  base.templatesByID[id].source = "custom";
  assert.throws(() => manager.applyDungeonContentPacks(base, [pack]),
    { code: "CONTENT_PACK_TEMPLATE_CONFLICT" });
  base.templatesByID.custom = { ...base.templatesByID[id], templateID: "custom" };
  delete base.templatesByID[id];
  assert.throws(() => manager.applyDungeonContentPacks(base, [pack]),
    { code: "CONTENT_PACK_SOURCE_DUNGEON_CONFLICT" });
});
