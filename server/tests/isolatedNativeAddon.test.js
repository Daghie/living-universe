"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { approveIsolatedSqlite, probeIsolatedSqlite } = require("../../tools/xeve-port/isolated-native-addon");
const VERSION = "12.11.1";

function fixture(t, policy) {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "port-native-addon-")), install = path.join(run, "install");
  t.after(() => fs.rmSync(run, { recursive: true, force: true }));
  fs.mkdirSync(path.join(install, "server/node_modules/better-sqlite3"), { recursive: true });
  fs.writeFileSync(path.join(run, ".evejs-port-install.json"), JSON.stringify({ kind: "evejs-port-run-v1" }));
  const manifestFile = path.join(install, "server/package.json"), lockFile = path.join(install, "server/package-lock.json");
  const manifest = { name: "fixture", dependencies: { "better-sqlite3": "^12.11.1" }, ...(policy === undefined ? {} : { allowScripts: policy }) };
  const lock = { lockfileVersion: 3, packages: { "node_modules/better-sqlite3": { version: VERSION,
    resolved: `https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-${VERSION}.tgz`, integrity: "sha512-" + "A".repeat(86) + "==" } } };
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(lockFile, JSON.stringify(lock));
  fs.writeFileSync(path.join(install, "server/node_modules/better-sqlite3/package.json"), JSON.stringify({ name: "better-sqlite3", version: VERSION, main: "index.js" }));
  return { run, install, manifestFile, lockFile, manifest, lock };
}

test("isolated native approval adds only the locked SQLite version and preserves denials, bytes on replay and captured lock", (t) => {
  const f = fixture(t, { "unrelated-package": false, "another-package@1.2.3": true });
  const before = fs.readFileSync(f.manifestFile), lockBefore = fs.readFileSync(f.lockFile);
  const result = approveIsolatedSqlite(f.run, f.install);
  const approved = fs.readFileSync(f.manifestFile);
  assert.deepEqual(JSON.parse(approved).allowScripts, { "unrelated-package": false, "another-package@1.2.3": true, "better-sqlite3@12.11.1": true });
  assert.notDeepEqual(approved, before);
  assert.notEqual(result.originalManifestSha256, result.approvedManifestSha256);
  assert.equal(result.generatedOnly, true);
  assert.equal(approveIsolatedSqlite(f.run, f.install).originalManifestSha256, result.approvedManifestSha256);
  assert.deepEqual(fs.readFileSync(f.manifestFile), approved);
  assert.deepEqual(fs.readFileSync(f.lockFile), lockBefore);
});

for (const key of ["better-sqlite3", "better-sqlite3@12.11.1", "better-sqlite3@^11 || ^12",
  "https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-12.11.1.tgz"]) {
  test(`isolated native approval preserves the explicit denial ${key}`, (t) => {
    const f = fixture(t, { [key]: false }), before = fs.readFileSync(f.manifestFile);
    assert.throws(() => approveIsolatedSqlite(f.run, f.install), /explicitly denied/);
    assert.deepEqual(fs.readFileSync(f.manifestFile), before);
  });
}

for (const policy of [null, [], "all", { "unrelated-package": "yes" }]) {
  test(`malformed native script policy ${JSON.stringify(policy)} refuses without rewriting`, (t) => {
    const f = fixture(t, policy), before = fs.readFileSync(f.manifestFile);
    assert.throws(() => approveIsolatedSqlite(f.run, f.install), /Malformed/);
    assert.deepEqual(fs.readFileSync(f.manifestFile), before);
  });
}

test("native approval rejects mismatched installed identity, aliases and non-registry or unpinned lock records", (t) => {
  const f = fixture(t), before = fs.readFileSync(f.manifestFile);
  const installed = path.join(f.install, "server/node_modules/better-sqlite3/package.json");
  fs.writeFileSync(installed, JSON.stringify({ name: "other-package", version: VERSION }));
  assert.throws(() => approveIsolatedSqlite(f.run, f.install), /lock identity/);
  fs.writeFileSync(installed, JSON.stringify({ name: "better-sqlite3", version: VERSION }));
  for (const patch of [{ version: "latest" }, { resolved: "file:../played" }, { integrity: "" }, { link: true }]) {
    const entry = { ...f.lock.packages["node_modules/better-sqlite3"], ...patch };
    fs.writeFileSync(f.lockFile, JSON.stringify({ ...f.lock, packages: { "node_modules/better-sqlite3": entry } }));
    assert.throws(() => approveIsolatedSqlite(f.run, f.install));
    assert.deepEqual(fs.readFileSync(f.manifestFile), before);
  }
  fs.writeFileSync(f.lockFile, JSON.stringify(f.lock));
  fs.writeFileSync(f.manifestFile, JSON.stringify({ ...f.manifest, dependencies: { "better-sqlite3": "npm:other-package@12.11.1" } }));
  assert.throws(() => approveIsolatedSqlite(f.run, f.install), /lock identity/);
});

test("native approval refuses ordinary checkouts and redirected manifests", (t) => {
  const f = fixture(t), before = fs.readFileSync(f.manifestFile);
  fs.unlinkSync(path.join(f.run, ".evejs-port-install.json"));
  assert.throws(() => approveIsolatedSqlite(f.run, f.install));
  assert.deepEqual(fs.readFileSync(f.manifestFile), before);
  fs.writeFileSync(path.join(f.run, ".evejs-port-install.json"), JSON.stringify({ kind: "evejs-port-run-v1" }));
  const protectedDir = path.join(f.run, "protected"); fs.mkdirSync(protectedDir);
  fs.renameSync(path.join(f.install, "server"), path.join(protectedDir, "server"));
  fs.symlinkSync(path.join(protectedDir, "server"), path.join(f.install, "server"), "junction");
  assert.throws(() => approveIsolatedSqlite(f.run, f.install), /Linked/);
  assert.deepEqual(fs.readFileSync(path.join(protectedDir, "server/package.json")), before);
});

test("native probe constructs SQLite: a loadable JS wrapper without a binding fails", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.install, "server/node_modules/better-sqlite3/index.js"), 'module.exports = class { constructor() { throw new Error("MISSING_NATIVE_BINDING"); } };\n');
  assert.equal(typeof require(path.join(f.install, "server/node_modules/better-sqlite3")), "function", "require alone gives a false positive");
  assert.throws(() => probeIsolatedSqlite(f.run, f.install), /MISSING_NATIVE_BINDING/);
});
