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

// A real, valid pack: stock validates an envelope that did not come from its file reader.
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

// Stock 261223.2 keeps every parsed pack for the life of the process. LU gives the dungeon part back after the
// merge (_secondary/contentPackBoot.js, called by dungeonAuthority.buildCache); it is read again when asked for.
test("after the merge the snapshot holds no dungeon payload; the merge keeps its own, and a later merge is the same", () => {
  const { release } = require("../src/_secondary/contentPackBoot");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-content-runtime-"));
  try {
    const { pack, validation } = makeLoaded();
    const packPath = path.join(root, "packs", validation.id, validation.version, "pack.json");
    fs.mkdirSync(path.dirname(packPath), { recursive: true });
    fs.writeFileSync(packPath, JSON.stringify(pack));
    fs.writeFileSync(path.join(root, "installed.json"), JSON.stringify({
      schema: "evejs.content-pack-registry.v1", installed: [validation],
    }));
    const base = () => ({ templatesByID: {}, spawnProfiles: { families: {} } });

    manager.clearContentPackSnapshotForTests();
    const snapshot = manager.initializeContentPacks({ contentPacksRoot: root, engineVersion: "0.12.9" });
    assert.equal(snapshot.length, 1);
    const held = () => Object.getOwnPropertyDescriptor(snapshot[0].pack.payload, "dungeon");
    assert.ok(held().value, "stock's snapshot holds the parsed payload");
    const merged = manager.applyDungeonContentPacks(base(), snapshot, { takeOwnership: true });
    release(snapshot);
    assert.equal(held().value, undefined, "nothing of it stays in the snapshot");
    assert.equal(typeof held().get, "function");
    assert.equal(snapshot[0].validation.id, validation.id);
    assert.equal(snapshot[0].validation.packSha256, validation.packSha256);
    assert.equal(merged.templatesByID.packed.nested.marker, "pack");
    assert.equal(merged.spawnProfiles.families.ice.waves[0].count, 1);

    assert.deepEqual(snapshot[0].pack.payload.dungeon, pack.payload.dungeon, "read from the file again");
    assert.deepEqual(manager.applyDungeonContentPacks(base(), snapshot, { takeOwnership: true }), merged);
    release(snapshot); // a second merge releases again without harm
    assert.equal(held().value, undefined);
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

  // Ownership is of the base only (stock's base with its generated tables): no second copy.
  // Pack rows are stock's own copies since 261223.2; the pack's side is given back by release (row above).
  const ownedBase = makeBase();
  const ownedLoaded = makeLoaded();
  const ownedNested = ownedBase.templatesByID.base.nested;
  const owned = manager.applyDungeonContentPacks(
    ownedBase,
    [ownedLoaded],
    { takeOwnership: true },
  );
  assert.equal(owned, ownedBase);
  assert.equal(owned.templatesByID.base.nested, ownedNested);
  assert.deepEqual(owned.templatesByID.packed.nested, { marker: "pack" });
  assert.deepEqual(owned.spawnProfiles.families.ice, { waves: [{ count: 1 }] });
  assert.deepEqual(ownedLoaded.pack, makeLoaded().pack, "the pack is as it was");
  assert.equal(owned.indexes.templateIDsByFamily.ice.includes("packed"), true);
});
