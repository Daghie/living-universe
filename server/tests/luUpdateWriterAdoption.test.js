"use strict";

// PR #696 on the owner line 261207.x: the preserving updater refuses an installed writer that
// predates its journal-aware admission (LU_WORLD_WRITER_BASELINE_UNSUPPORTED) and an installed
// market program without the writer-fence protocol. An install written by an older LU release has
// neither, so its FIRST update would be refused. The one-time offline adoption lets exactly that
// install update; after it the installed program carries the guard and a second update is normal.
// These rows use the REAL baseline checks; every other dependency is the shared fixture.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const F = require("./helpers/luUpdateP5Fakes");

const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const worldUpgrade = require(path.join(repoRoot, "tools", "lu-update", "worldUpgrade.js"));
const marketProgram = require(path.join(repoRoot, "tools", "lu-update", "marketProgram.js"));

const { abs, makeInstall, makePackage, fakeDeps, nextNow } = F;

const GUARD_FILE = "server/src/_secondary/luWriterStartGuard.js";
const STORE_FILE = "server/src/gameStore/sqliteStore.js";
// The updater's baseline check requires the helper file and at least three admission calls in the
// installed store. A release this line ships has the real ones; the fixture only needs the shape.
const GUARD_STUB = `"use strict";
const luWriterStartGuard = require("../_secondary/luWriterStartGuard");
function admitOne() { luWriterStartGuard.assertLuWriterStartAllowed({}); }
function admitTwo() { luWriterStartGuard.assertLuWriterStartAllowed({}); }
function admitThree() { luWriterStartGuard.assertLuWriterStartAllowed({}); }
module.exports = { admitOne, admitTwo, admitThree };
`;

function fencedPackage(t, options = {}) {
  return makePackage(t, { ...options, extraFiles: {
    [GUARD_FILE]: fs.readFileSync(path.join(repoRoot, GUARD_FILE)),
    [STORE_FILE]: GUARD_STUB,
    ...(options.extraFiles || {}),
  } });
}

function realBaselineDeps() {
  return { ...fakeDeps(),
    checkWorldWriterBaseline: (root) => worldUpgrade.checkWriterBaseline(root),
    checkWriterBaseline: (root, options) => marketProgram.checkWriterFenceBaseline(root, options) };
}

function run(root, pkg, deps, extra = {}) {
  return update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), ...extra });
}

test("an install written before the writer journal is adopted once and updates", async (t) => {
  const root = makeInstall(t);
  const pkg = fencedPackage(t);
  assert.equal(fs.existsSync(abs(root, GUARD_FILE)), false, "the old install has no writer guard");
  assert.equal(worldUpgrade.checkWriterBaseline(root).ok, false, "the old install is refused before the update");
  const result = await run(root, pkg, realBaselineDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.existsSync(abs(root, GUARD_FILE)), true, "the update installed the fenced writer");
  assert.equal(worldUpgrade.checkWriterBaseline(root).ok, true, "the installed program now passes the baseline");
  assert.ok(result.notices.some((line) => /One-time writer-baseline adoption/.test(line)),
    `the plan names the one-time adoption:\n${result.notices.join("\n")}`);
});

test("after the adoption, a second update is not refused for the writer baseline", async (t) => {
  const root = makeInstall(t);
  const deps = realBaselineDeps();
  const first = await run(root, fencedPackage(t), deps);
  assert.equal(first.ok, true, JSON.stringify(first.refusals));
  await F.publishFixtureReady(root);
  // Confirming needs a verified native market build (the operator's build-market step; the rebuilt
  // market is the subject of its own rows). This row is about the world writer baseline, so model
  // the verified market program and keep the world baseline checks real.
  const built = { ...deps, checkWriterBaseline: () => ({ ok: true, protocol: 1, state: "verified" }) };
  assert.equal((await update.confirmUpdate(root, { deps: built })).phase, "confirmed");

  const next = await update.updateInstall(root, fencedPackage(t, { release: "261121.1" }), { deps, dryRun: true });
  assert.equal(next.ok, true, JSON.stringify(next.refusals));
  // The fixture install has no verified native market build, so only the market may still be
  // adopted; the WORLD writer is never adopted twice because the installed tree now carries it.
  assert.ok(!next.notices.some((line) => /world writer/.test(line)),
    `the world writer is not adopted again:\n${next.notices.join("\n")}`);
});

test("a package without the fenced writer cannot adopt an old install", async (t) => {
  const root = makeInstall(t);
  const result = await run(root, makePackage(t), realBaselineDeps(), { dryRun: true });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LU_WORLD_WRITER_BASELINE_UNSUPPORTED");
});

test("a package without fenced market sources cannot adopt an unfenced market", async (t) => {
  const root = makeInstall(t);
  const pkg = fencedPackage(t, { extraFiles: {
    "externalservices/market-server/crates/market-common/src/store_fence.rs": "// no writer protocol here\n",
  } });
  const result = await run(root, pkg, realBaselineDeps(), { dryRun: true });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LU_WORLD_WRITER_BASELINE_UNSUPPORTED",
    "the world baseline still refuses; the package cannot fence the adopted market");
});
