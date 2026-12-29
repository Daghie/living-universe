"use strict";
// Perf N2. A pack is checked once per file content and checking code, not at every start and not a second time
// in the merge (about 19 s for the shipped packs). Since stock 261223.2 stock keeps the receipts itself
// (content-packs/validated.json); LU lets the merge use them too (_secondary/contentPackBoot.js receiptOf).
//   (1) unchanged packs + same checking code: nothing is checked, neither at load nor in the merge
//   (2) other checking code: every pack is checked once and the new receipts are stored
//   (3) one pack changed: only that pack is checked
// How a row sees it: a receipt's payload hash is replaced by a mark. The merge reports the mark for a pack it
// took from the receipt, the true hash for a pack it checked.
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

const IDS = ["fixture.a", "fixture.b", "fixture.c"];
const receiptsFile = root => path.join(root, "validated.json");
const readReceipts = root => JSON.parse(fs.readFileSync(receiptsFile(root), "utf8"));

function markReceipts(root, change = () => {}) {
  const stored = readReceipts(root);
  for (const receipt of Object.values(stored.byRawSha256)) receipt.payloadSha256 = `receipt of ${receipt.id}`;
  change(stored);
  fs.writeFileSync(receiptsFile(root), JSON.stringify(stored));
}

const merge = loaded => manager.applyDungeonContentPacks({ templatesByID: {}, spawnProfiles: { families: {} } },
  loaded, { takeOwnership: true });

// One server start: the packs the merge took from a receipt, and the ones it has the true hash of.
function boot(root, packs) {
  manager.clearContentPackSnapshotForTests(); // a new process: receipts come from disk
  const merged = merge(manager.initializeContentPacks({ contentPacksRoot: root, engineVersion: ENGINE }));
  const result = { reused: [], checked: [] };
  for (const applied of merged.meta.installedContentPacks) {
    const pack = packs.find(entry => entry.manifest.id === applied.id);
    if (applied.payloadSha256 === `receipt of ${applied.id}`) result.reused.push(applied.id);
    else {
      assert.equal(applied.payloadSha256, pack.manifest.payloadSha256);
      result.checked.push(applied.id);
    }
    assert.equal(merged.templatesByID[`${applied.id}:t`].marker, pack.payload.dungeon.templatesByID[`${applied.id}:t`].marker);
  }
  return result;
}

test("Perf N2: receipts are reused only for the same bytes and the same validator", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-validator-receipts-"));
  try {
    const packs = IDS.map(id => makePack(id, 1));
    install(root, packs);
    assert.deepEqual(boot(root, packs), { reused: [], checked: IDS }, "first boot checks every pack");
    assert.deepEqual(Object.values(readReceipts(root).byRawSha256).map(row => row.id).sort(), IDS, "and stores receipts");

    markReceipts(root);
    assert.deepEqual(boot(root, packs), { reused: IDS, checked: [] },
      "(1) unchanged packs + same validator: nothing is checked, at load or in the merge");

    const current = readReceipts(root).compatibility;
    markReceipts(root, stored => {
      const other = JSON.parse(stored.compatibility);
      assert.match(other.validatorSha256, /^[a-f0-9]{64}$/);
      stored.compatibility = JSON.stringify({ ...other, validatorSha256: "0".repeat(64) });
    });
    assert.deepEqual(boot(root, packs), { reused: [], checked: IDS }, "(2) a different validator checks every pack");
    assert.equal(readReceipts(root).compatibility, current);
    markReceipts(root);
    assert.deepEqual(boot(root, packs), { reused: IDS, checked: [] }, "(2) and stores the new receipts");

    const changed = [packs[0], makePack("fixture.b", 2), packs[2]];
    install(root, changed);
    assert.deepEqual(boot(root, changed), { reused: ["fixture.a", "fixture.c"], checked: ["fixture.b"] },
      "(3) only the changed pack is checked");
  } finally {
    manager.clearContentPackSnapshotForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a merge of envelopes that did not come from the file reader always validates", () => {
  const pack = makePack("fixture.loose", 1);
  const claimed = { id: "fixture.loose", version: "1.0.0", packSha256: manager.sha256Canonical(pack), payloadSha256: "claimed" };
  const applied = more => merge([{ pack, validation: claimed, ...more }]).meta.installedContentPacks[0].payloadSha256;
  assert.equal(applied({}), pack.manifest.payloadSha256, "no file: not a file receipt");
  assert.equal(applied({ filePath: "/pack.json", bytes: 1, validation: { ...claimed, id: "fixture.other" } }),
    pack.manifest.payloadSha256, "the receipt of another pack");
  const broken = makePack("fixture.loose", 1);
  broken.payload.dungeon.templatesByID["fixture.loose:t"].marker = 2; // no longer what its hash says
  assert.throws(() => merge([{ pack: broken, validation: claimed }]), /payloadSha256 does not match payload/);
});
