"use strict";
// Port 261108.1, Perf N2. Stock re-validates every content pack on each dungeon merge (~19 s at
// boot for the shipped packs) because a stored receipt could come from an older validator. LU
// trusts a receipt only when it was written for the same raw bytes by the same validator
// (getValidatorVersion = hash of the content-pack sources).
//   (1) unchanged packs + same validator: zero validations at the merge, receipts reused
//   (2) validator changed: every pack re-validates once and the new receipts are stored
//   (3) one pack changed: only that pack re-validates
//   mutant: trusting a receipt without a validator match -> (2) goes RED
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const manager = require("../src/contentPacks/contentPackManager");

const ENGINE = "0.12.9";

function makePack(id, marker) {
  const payload = { dungeon: { templatesByID: { [`${id}:t`]: { templateID: `${id}:t`, source: "fixture",
    siteFamily: "ice", marker } }, spawnProfilesByFamily: {} } };
  return { schema: "evejs.content-pack.v1",
    manifest: { id, version: "1.0.0", contentApi: 1, engine: { minVersion: "0.0.0" },
      counts: { dungeonTemplates: 1, spawnProfiles: 0 }, payloadSha256: manager.sha256Canonical(payload) },
    payload };
}

function install(root, packs) {
  const installed = [];
  for (const pack of packs) {
    const file = path.join(root, "packs", pack.manifest.id, "1.0.0", "pack.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(pack));
    installed.push({ id: pack.manifest.id, version: "1.0.0", packSha256: manager.sha256Canonical(pack) });
  }
  fs.writeFileSync(path.join(root, "installed.json"),
    JSON.stringify({ schema: "evejs.content-pack-registry.v1", installed }));
}

function bootMerge(root) {
  manager.clearContentPackSnapshotForTests(); // a new process: receipts come from disk
  manager._resetValidationStatsForTests();
  const options = { contentPacksRoot: root, engineVersion: ENGINE };
  manager.applyDungeonContentPacks({ templatesByID: {}, spawnProfiles: { families: {} } },
    manager.iterateInstalledContentPacks(options), { takeOwnership: true });
  return manager._validationStatsForTests();
}

test("Perf N2: receipts are reused only for the same bytes and the same validator", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-validator-receipts-"));
  try {
    install(root, [makePack("fixture.a", 1), makePack("fixture.b", 1), makePack("fixture.c", 1)]);
    const first = bootMerge(root);
    assert.equal(first.calls, 3, "first boot validates every pack once and stores receipts");

    const second = bootMerge(root);
    assert.equal(second.calls, 0, "(1) unchanged packs + same validator: nothing re-validates");
    assert.equal(second.reused, 3);

    manager._setValidatorVersionForTests("older-or-newer-validator");
    const changed = bootMerge(root);
    assert.equal(changed.calls, 3, "(2) a different validator re-validates every pack");
    const again = bootMerge(root);
    assert.equal(again.calls, 0, "(2) and stores the new receipts");

    manager._setValidatorVersionForTests(null);
    bootMerge(root); // back to the real validator: re-validated and stored once
    install(root, [makePack("fixture.a", 1), makePack("fixture.b", 2), makePack("fixture.c", 1)]);
    const onePack = bootMerge(root);
    assert.equal(onePack.calls, 1, "(3) only the changed pack re-validates");
    assert.equal(onePack.reused, 2);
  } finally {
    manager._setValidatorVersionForTests(null);
    manager.clearContentPackSnapshotForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a merge of envelopes that did not come from the file reader always validates", () => {
  manager._resetValidationStatsForTests();
  const pack = makePack("fixture.loose", 1);
  manager.applyDungeonContentPacks({ templatesByID: {}, spawnProfiles: { families: {} } },
    [{ pack, validation: { id: "fixture.loose", version: "1.0.0", validatorVersion: manager.getValidatorVersion() } }]);
  assert.equal(manager._validationStatsForTests().calls, 1, "no rawSha256: not a file receipt");
});
