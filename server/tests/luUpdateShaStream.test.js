"use strict";

// FW5 sha stream fix: fs.readFileSync throws above 2 GiB, and the world store is ~3.4 GB, so the
// fast verify ("matches its snapshot bytes") rolled back on a full 10k copy. Every whole-file hash
// in tools/lu-update must stream. Rows use a >2 GiB SPARSE file (ftruncate, no real disk use).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const lu = (name) => require(path.join(repoRoot, "tools", "lu-update", name));
const SPARSE_BASE = process.env.LU_SHA_SPARSE_DIR || "/srv/drive1/lu/test-tmp/fw5-sha";
const BIG = 2 * 1024 ** 3 + 5 * 1024 ** 2 + 123; // > 2 GiB (2^31)

function makeSparse(t, name) {
  fs.mkdirSync(SPARSE_BASE, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SPARSE_BASE, "sparse-"));
  const file = path.join(dir, name);
  const fd = fs.openSync(file, "w");
  fs.ftruncateSync(fd, BIG);
  fs.writeSync(fd, Buffer.from("tail-bytes"), 0, 10, BIG - 10); // non-zero tail: a truncated hash differs
  fs.closeSync(fd);
  t.after(() => { fs.rmSync(file, { force: true }); fs.rmdirSync(dir); });
  return file;
}

function referenceHash(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", (c) => hash.update(c)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });
}

test("S1 update.sha256File hashes a >2 GiB file like a reference stream", async (t) => {
  const file = makeSparse(t, "gamestore.sqlite");
  assert.ok(fs.statSync(file).size > 2 ** 31);
  const expected = await referenceHash(file);
  assert.equal(lu("update.js").sha256File(file), expected);
});

test("S2 every module sha256File / hash helper handles a >2 GiB file", async (t) => {
  const file = makeSparse(t, "big.bin");
  const expected = await referenceHash(file);
  for (const name of ["fullTree.js", "marketProgram.js", "prebuiltModules.js", "repair.js"]) {
    const mod = lu(name);
    if (typeof mod.sha256File !== "function") continue;
    assert.equal(mod.sha256File(file), expected, `${name} sha256File`);
  }
  assert.equal(lu("fileHash.js").sha256FileStream(file), expected);
});

test("S3 fast verify (data identity) passes on a >2 GiB store: 'matches its snapshot bytes'", async (t) => {
  const root = path.dirname(makeSparse(t, "gamestore.sqlite"));
  const file = path.join(root, "gamestore.sqlite");
  const hotBackup = lu("hotBackup.js");
  const manifest = { entries: [{ type: "file", path: "gamestore.sqlite", sourceStat: hotBackup.sourceStat(file), sha256: await referenceHash(file), sidecars: [] }] };
  const problems = lu("fastUpdate.js").dataIdentityProblems(root, manifest, new Set(), "gamestore.sqlite", null);
  assert.deepEqual(problems, []);
  // bite: the same check still catches changed bytes (same size, stat kept equal is impossible, so a stale hash)
  const bad = { entries: [{ ...manifest.entries[0], sha256: "0".repeat(64) }] };
  assert.deepEqual(lu("fastUpdate.js").dataIdentityProblems(root, bad, new Set(), "gamestore.sqlite", null),
    ["gamestore.sqlite no longer matches its snapshot bytes"]);
});
