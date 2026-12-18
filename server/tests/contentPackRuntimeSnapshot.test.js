"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const manager = require("../src/contentPacks/contentPackManager");

test("streaming canonical hash matches the public canonical JSON", () => {
  const value = { z: [3, { beta: true, alpha: "ice",
    numericKeys: { 10: "ten", 2: "two", 0: "zero", "02": "text" } }], a: null };
  const expected = crypto.createHash("sha256").update(manager.canonicalJson(value)).digest("hex");
  assert.equal(manager.sha256Canonical(value), expected);
});

test("runtime snapshot retains descriptors while dungeon iteration yields payloads", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-content-runtime-"));
  try {
    const payload = { dungeon: { templatesByID: {}, spawnProfilesByFamily: {} } };
    const pack = {
      schema: "evejs.content-pack.v1",
      manifest: {
        id: "test.runtime-snapshot",
        version: "1.0.0",
        contentApi: 1,
        engine: { minVersion: "0.0.0" },
        counts: { dungeonTemplates: 0, spawnProfiles: 0 },
        payloadSha256: manager.sha256Canonical(payload),
      },
      payload,
    };
    const packSha256 = manager.sha256Canonical(pack);
    const packPath = path.join(root, "packs", "test.runtime-snapshot", "1.0.0", "pack.json");
    fs.mkdirSync(path.dirname(packPath), { recursive: true });
    fs.writeFileSync(packPath, JSON.stringify(pack));
    fs.writeFileSync(path.join(root, "installed.json"), JSON.stringify({
      schema: "evejs.content-pack-registry.v1",
      installed: [{ id: "test.runtime-snapshot", version: "1.0.0", packSha256 }],
    }));

    manager.clearContentPackSnapshotForTests();
    const snapshot = manager.initializeContentPacks({ contentPacksRoot: root, engineVersion: "0.12.9" });
    assert.equal(snapshot.length, 1);
    assert.equal(snapshot[0].validation.id, "test.runtime-snapshot");
    assert.equal(Object.hasOwn(snapshot[0], "pack"), false);

    const loaded = [...manager.iterateInstalledContentPacks({ contentPacksRoot: root, engineVersion: "0.12.9" })];
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].pack.payload.dungeon.templatesByID instanceof Object, true);
    assert.equal(loaded[0].validation.packSha256, packSha256);
  } finally {
    manager.clearContentPackSnapshotForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runtime dungeon merge can take ownership without weakening default isolation", () => {
  const makeBase = () => ({
    counts: {},
    indexes: {},
    meta: {},
    templatesByID: {
      base: { templateID: "base", source: "fixture", siteFamily: "ice",
        nested: { marker: "base" } },
    },
    spawnProfiles: { families: {} },
  });
  // Port 261108.1: stock re-validates every pack in the merge (a loaded
  // envelope's validation is no longer trusted), so the fixture is a real,
  // valid pack rather than a fake envelope.
  const makeLoaded = () => {
    const payload = {
      dungeon: {
        templatesByID: {
          packed: { templateID: "packed", source: "fixture", siteFamily: "ice",
            nested: { marker: "pack" } },
        },
        spawnProfilesByFamily: { ice: { waves: [{ count: 1 }] } },
      },
    };
    const pack = {
      schema: "evejs.content-pack.v1",
      manifest: {
        id: "fixture.pack",
        version: "1.0.0",
        contentApi: 1,
        engine: { minVersion: "0.0.0" },
        counts: { dungeonTemplates: 1, spawnProfiles: 1 },
        payloadSha256: manager.sha256Canonical(payload),
      },
      payload,
    };
    return { validation: { id: "fixture.pack", version: "1.0.0", packSha256: manager.sha256Canonical(pack) }, pack };
  };

  const isolatedBase = makeBase();
  const isolatedLoaded = makeLoaded();
  const isolated = manager.applyDungeonContentPacks(isolatedBase, [isolatedLoaded]);
  assert.equal(Object.hasOwn(isolatedBase, "counts"), true);
  assert.notEqual(isolated, isolatedBase);
  assert.notEqual(isolated.templatesByID.base.nested, isolatedBase.templatesByID.base.nested);
  assert.notEqual(
    isolated.templatesByID.packed.nested,
    isolatedLoaded.pack.payload.dungeon.templatesByID.packed.nested,
  );

  const ownedBase = makeBase();
  const ownedLoaded = makeLoaded();
  const ownedPackTemplate = ownedLoaded.pack.payload.dungeon.templatesByID.packed;
  const ownedProfile = ownedLoaded.pack.payload.dungeon.spawnProfilesByFamily.ice;
  const owned = manager.applyDungeonContentPacks(
    ownedBase,
    [ownedLoaded],
    { takeOwnership: true },
  );
  assert.equal(owned, ownedBase);
  assert.equal(owned.templatesByID.packed.nested, ownedPackTemplate.nested);
  assert.equal(owned.spawnProfiles.families.ice, ownedProfile);
  assert.equal(owned.indexes.templateIDsByFamily.ice.includes("packed"), true);
});
